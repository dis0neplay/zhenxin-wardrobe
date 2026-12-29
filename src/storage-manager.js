/**
 * 双模存储协调器（本地服务端分片存储 / 浏览器 IndexedDB 自动切换）。
 * 负责启动模式判定、只读损坏保护、旧 `extensionSettings` 与 IndexedDB 无损迁移、
 * `settings.json` 瘦身指针写回，以及同步调用、异步串行合并落盘的写队列。
 */

import { createDiffBaseline, diffWardrobeSnapshot, groupItemsByWardrobe, extractMeta } from './storage-diff.js';
import { SERVER_IMAGE_ROOT } from './storage-server.js';

export const STORAGE_KEY = 'zhenxin.wardrobe';
export const SLIM_POINTER_FLAG = '_externalStorage';

/**
 * 判断对象是否为外部存储瘦身指针，避免把瘦身指针误当成待迁移的旧库存。
 * @param {unknown} raw `extensionSettings['zhenxin.wardrobe']` 原值。
 * @returns {boolean}
 */
export function isSlimPointer(raw) {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && raw[SLIM_POINTER_FLAG] === true);
}

/**
 * 判断旧配置或快照中是否包含真实业务数据（非空数组或非空设置）。
 * @param {unknown} raw 待检查快照。
 * @returns {boolean}
 */
export function hasLegacyContent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || isSlimPointer(raw)) return false;
  if (Array.isArray(raw.items) && raw.items.length > 0) return true;
  if (Array.isArray(raw.wardrobes) && raw.wardrobes.length > 0) return true;
  if (Array.isArray(raw.wardrobeGroups) && raw.wardrobeGroups.length > 0) return true;
  if (Array.isArray(raw.wearSlots) && raw.wearSlots.length > 0) return true;
  if (Array.isArray(raw.smartWardrobes) && raw.smartWardrobes.length > 0) return true;
  if (Array.isArray(raw.pendingImageCleanup) && raw.pendingImageCleanup.length > 0) return true;
  if (raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) && Object.keys(raw.settings).length > 0) {
    return true;
  }
  return false;
}

/**
 * 判断目标存储后端快照是否为空库。
 * 已提交过版本号（revision > 0）说明用户已显式使用该存储，不视为可自动覆写的空库。
 * @param {object|null|undefined} snapshot 快照对象。
 * @returns {boolean}
 */
function isSnapshotEmpty(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return true;
  if (typeof snapshot.revision === 'number' && snapshot.revision > 0) return false;
  return !hasLegacyContent(snapshot);
}

/**
 * 将完整旧数据构造为一次全量提交 delta。
 * @param {object} source 旧快照或待迁移数据。
 * @returns {{ metaChanged: true, meta: object, changedShards: { wardrobeId: string, items: object[] }[], deletedShardIds: string[] }}
 */
function buildFullCommitDelta(source) {
  const shards = groupItemsByWardrobe(source?.items ?? []);
  const changedShards = Array.from(shards, ([wardrobeId, items]) => ({ wardrobeId, items }));
  return {
    metaChanged: true,
    meta: extractMeta(source),
    changedShards,
    deletedShardIds: [],
  };
}

/**
 * 规范化快照供上层 `wardrobe-core.js` 直接水合。
 * @param {object|null|undefined} raw 快照。
 * @returns {object}
 */
function normalizeLoadedState(raw) {
  return {
    items: Array.isArray(raw?.items) ? raw.items : [],
    settings: raw?.settings && typeof raw.settings === 'object' ? raw.settings : undefined,
    wardrobes: Array.isArray(raw?.wardrobes) ? raw.wardrobes : [],
    wardrobeGroups: Array.isArray(raw?.wardrobeGroups) ? raw.wardrobeGroups : [],
    wearSlots: Array.isArray(raw?.wearSlots) ? raw.wearSlots : [],
    smartWardrobes: Array.isArray(raw?.smartWardrobes) ? raw.smartWardrobes : [],
    pendingImageCleanup: Array.isArray(raw?.pendingImageCleanup) ? raw.pendingImageCleanup : [],
    revision: typeof raw?.revision === 'number' ? raw.revision : 0,
  };
}

/**
 * 创建双模存储协调器。
 * @param {object} options 注入的酒馆上下文与前后端适配器。
 * @param {object} options.context `SillyTavern.getContext()` 返回值。
 * @param {object} options.serverClient 服务端客户端。
 * @param {object} options.idbClient IndexedDB 客户端。
 * @param {Window} [options.win=globalThis.window] 窗口对象（用于注册 beforeunload 防丢保护）。
 * @param {AbortSignal} [options.signal] 卸载取消信号。
 * @returns {object} 存储协调器实例。
 */
export function createStorageManager({ context, getContext, serverClient, idbClient, win = globalThis.window, signal }) {
  const resolveContext = typeof getContext === 'function' ? getContext : () => context;
  let mode = 'indexeddb';
  let readOnly = false;
  let serverVersion = '';
  let serverLocation = '';
  let hasLegacySources = false;
  let healthIssues = [];
  let warnings = [];
  let migrationInfo = '';
  let hasUnclaimedLegacySettings = false;
  let initialState = normalizeLoadedState(null);
  let pendingImageCleanupCache = [];
  let lastDiffBaseline = createDiffBaseline(initialState);

  // 串行合并写队列状态：pendingDelta 始终聚合尚未成功落盘的脏分片与元数据。
  let pendingDelta = null;
  let inFlightPromise = null;
  let saveStatus = 'idle'; // 'idle' | 'saving' | 'saved' | 'error'
  let lastError = '';
  let lastRevision = 0;
  let shardCount = 0;
  let itemCount = 0;
  let conflict = false;
  let restoring = false;
  let recovery = null;
  const statusListeners = new Set();

  // 救援快照仅在本标签页、同一账号内可见。绝不包含 API 配置，不自动回写原库存。
  const recoveryPrefix = () => idbClient?.recoveryScope
    ? 'zhenxin.wardrobe.recovery:' + encodeURIComponent(idbClient.recoveryScope) + ':' : '';

  function recoveryKeys() {
    const prefix = recoveryPrefix();
    if (!prefix) return [];
    try {
      return Object.keys(win.sessionStorage)
        .filter(key => key.startsWith(prefix) && /^\d{1,16}$/.test(key.slice(prefix.length)))
        .sort((a,b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
    } catch { return []; }
  }

  function readDraft(key) {
    if (key === null) return recovery?.key === null ? recovery.draft : null;
    if (!recoveryKeys().includes(key)) return null;
    try {
      const draft = JSON.parse(win.sessionStorage.getItem(key));
      if (Array.isArray(draft?.items) && Array.isArray(draft.wardrobes)) return draft;
    } catch { /* 逐份处理，保留无法读取的原件。 */ }
    return null;
  }

  function readRecovery() {
    for (const key of recoveryKeys()) {
      const draft = readDraft(key);
      if (draft) return { key, draft };
    }
    return null;
  }

  function listRecoveryDrafts() {
    const keys = recoveryKeys();
    if (recovery?.key === null) keys.unshift(null);
    return keys.map(key => ({
      time: key === null ? recovery.draft.time : Number(key.slice(recoveryPrefix().length)),
      memory: key === null, read: () => readDraft(key),
    }));
  }

  function stageRecovery() {
    // 基线始终是最后一次已接纳的本地快照，包含请求在途时新增的修改。
    const { wardrobes, wardrobeGroups, smartWardrobes } = JSON.parse(lastDiffBaseline.metaJson);
    const draft = {
      time: Date.now(), wardrobes, wardrobeGroups, smartWardrobes,
      items: [...lastDiffBaseline.shards.values()].flat(),
    };
    recovery = { key: null, draft };
    const prefix = recoveryPrefix();
    if (!prefix) return;
    try {
      while (win.sessionStorage.getItem(prefix + draft.time) !== null) draft.time++;
      const key = prefix + draft.time;
      win.sessionStorage.setItem(key, JSON.stringify(draft));
      recovery.key = key;
    } catch { /* 超出配额时仍允许在本页导出，界面明确提示刷新风险。 */ }
  }

  function discardRecovery() {
    if (!recovery || readOnly) return false;
    if (recovery.key) {
      try { win.sessionStorage.removeItem(recovery.key); } catch { return false; }
    }
    recovery = readRecovery();
    emitStatus();
    return true;
  }

  /** 触发状态变更通知。 */
  function emitStatus() {
    const summary = getStatusSummary();
    for (const listener of statusListeners) {
      try {
        listener(summary);
      } catch {
        // 单个 UI 回调异常不影响存储核心状态流转。
      }
    }
  }

  /** 页面存在未完成或失败的写盘时阻止意外关闭标签页。 */
  const onBeforeUnload = event => {
    if (!hasPendingWrites() && saveStatus !== 'error') return;
    event.preventDefault();
    event.returnValue = '';
  };

  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('beforeunload', onBeforeUnload);
  }

  /** 返回当前激活的存储驱动（server 或 indexeddb）。 */
  function activeBackend() {
    return mode === 'server' ? serverClient : idbClient;
  }

  /**
   * 将 `extensionSettings['zhenxin.wardrobe']` 替换为极简瘦身指针并触发一次酒馆设置保存。
   * 仅在外部存储回读校验通过后调用，彻底解除 `settings.json` 的体积拖累。
   * @param {number} migratedItems 已验证落盘的服饰数量。
   * @param {number} migratedWardrobes 已验证落盘的衣柜数量。
   * @returns {void}
   */
  function writeSlimPointer(migratedItems, migratedWardrobes) {
    const ctx = resolveContext();
    if (!ctx?.extensionSettings) return;
    ctx.extensionSettings[STORAGE_KEY] = {
      [SLIM_POINTER_FLAG]: true,
      storageMode: mode,
      schemaVersion: 2,
      migratedAt: Date.now(),
      itemCount: migratedItems,
      wardrobeCount: migratedWardrobes,
    };
    hasUnclaimedLegacySettings = false;
    ctx.saveSettingsDebounced?.();
  }

  /**
   * 执行一次性迁移并回读校验件数，确保目标落盘完全无损后再返回。
   * @param {object} targetBackend 目标存储适配器。
   * @param {object} sourceData 待迁移数据。
   * @param {string} label 迁移来源说明。
   * @param {number} expectedRevision 先前实际读取的目标库版本。
   * @returns {Promise<object>} 回读校验后的完整快照。
   */
  async function migrateAndVerify(targetBackend, sourceData, label, expectedRevision) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new Error(`${label}无法确认目标版本，已取消迁移。`);
    }
    const normalized = normalizeLoadedState(sourceData);
    const sourceText = JSON.stringify(sourceData);
    const snapshotText = snapshot => JSON.stringify({
      ...extractMeta(snapshot),
      // IDB 按分片键顺序返回，按 ID 逐件比较，避免误判跨柜顺序差异。
      items: [...snapshot.items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    });
    for (const name of ['items', 'wardrobes', 'wardrobeGroups', 'wearSlots', 'smartWardrobes', 'pendingImageCleanup']) {
      if (sourceData[name] != null && !Array.isArray(sourceData[name])) throw Error('旧库存结构异常，已保留原始数据。');
    }
    for (const rows of [normalized.items, normalized.wardrobes]) {
      const ids = new Set();
      for (const row of rows) {
        if (typeof row?.id !== 'string' || !row.id.trim() || ids.has(row.id)) throw Error('原有编号缺失或重复，已保留原始数据。');
        ids.add(row.id);
      }
    }
    const expected = snapshotText(normalized);
    // 首次探测和真正提交之间，其他浏览器可能已完成迁移。同样按目标版本条件写入。
    const result = await targetBackend.commitDelta({ ...buildFullCommitDelta(normalized), expectedRevision }, signal);
    const verified = normalizeLoadedState(await targetBackend.loadSnapshot(signal));
    if (verified.revision !== result.revision) {
      throw Object.assign(new Error(`${label}回读时目标版本已变化。`), { status: 409 });
    }
    if (verified.items.length !== normalized.items.length || verified.wardrobes.length !== normalized.wardrobes.length) {
      throw new Error(`${label}回读校验失败（预期 ${normalized.items.length} 件，实际 ${verified.items.length} 件）。`);
    }
    if (expected !== snapshotText(verified) || sourceText !== JSON.stringify(sourceData)) {
      throw Error('迁入前后服饰内容、衣柜资料或来源发生变化，原始数据已保留。');
    }
    return verified;
  }

  /**
   * 启动探测、双模切换与旧数据自动无损迁移。
   * @returns {Promise<object>} 初始化后的状态摘要。
   */
  async function init() {
    healthIssues = [];
    warnings = [];
    migrationInfo = '';
    hasUnclaimedLegacySettings = false;
    readOnly = false;

    const probe = serverClient ? await serverClient.probeStatus(2500, signal) : { available: false };
    recovery = readRecovery();
    serverLocation = probe.location || '';
    hasLegacySources = Boolean(probe.hasLegacySources);
    if (probe.available && probe.health === 'ok') {
      mode = 'server';
      serverVersion = probe.version || '';
      if (probe.warnings?.length) warnings.push(...probe.warnings);
    } else if (probe.available && probe.health !== 'ok') {
      // 服务端报告异常或账号未通过校验时禁止降级或迁移。
      mode = 'server-error';
      readOnly = true;
      serverVersion = probe.version || '';
      const accountError = probe.health === 'account-error';
      healthIssues = probe.issues?.length ? [...probe.issues] : [accountError ? '无法确认当前账号' : '服务端索引或分片损坏'];
      saveStatus = 'error';
      lastError = `${accountError ? '账号核对未通过' : '服务端存储损坏'}，已进入只读保护：${healthIssues.join('；')}`;
      initialState = normalizeLoadedState(null);
      pendingImageCleanupCache = [];
      lastDiffBaseline = createDiffBaseline(initialState);
      emitStatus();
      return getStatusSummary();
    } else {
      mode = 'indexeddb';
      serverVersion = '';
    }

    const backend = activeBackend();
    let activeSnapshot = normalizeLoadedState(await backend.loadSnapshot(signal));

    // 外部指针存在时，空库可能来自换浏览器、换目录或旧索引丢失。由用户核对后再追加。
    const rawExt = resolveContext()?.extensionSettings?.[STORAGE_KEY];
    const hasPointer = isSlimPointer(rawExt);
    if (hasPointer && (!activeSnapshot.items.length || rawExt.itemCount > activeSnapshot.items.length)) {
      warnings.push('当前服饰少于迁移记录或本库为空。请前往「设置 → 关于 → 历史库存恢复」核对原库，已暂停自动迁入。');
    }
    if (!hasPointer && !hasLegacySources && mode === 'server' && isSnapshotEmpty(activeSnapshot) && idbClient) {
      let idbSnap;
      try {
        idbSnap = normalizeLoadedState(await idbClient.loadSnapshot(signal));
        if (hasLegacyContent(idbSnap)) {
          activeSnapshot = await migrateAndVerify(serverClient, idbSnap, 'IndexedDB 迁入服务端', activeSnapshot.revision);
          migrationInfo = `已自动将浏览器 IndexedDB 中的 ${activeSnapshot.items.length} 件服饰迁入本地服务端分片存储。`;
        }
      } catch (err) {
        if (err?.status === 409 && idbSnap) {
          // 只读展示原库存，允许使用正常的导出入口。绝不向旧空快照继续写入其他来源。
          readOnly = true;
          saveStatus = 'error';
          lastError = '首次迁入服务端出现版本冲突（409），已停止迁移。本页只读显示原浏览器库存，IndexedDB 已保留。请先导出所需服饰，再刷新核对服务端。';
          activeSnapshot = idbSnap;
        } else {
          warnings.push(`IndexedDB 迁入服务端未完成（本地数据保留）：${err.message}`);
        }
      }
    }

    // 检查旧版 `extensionSettings['zhenxin.wardrobe']` 是否仍有完整库存。
    if (!readOnly && hasLegacyContent(rawExt)) {
      if (!hasLegacySources && isSnapshotEmpty(activeSnapshot)) {
        try {
          activeSnapshot = await migrateAndVerify(backend, rawExt, '旧 settings.json 迁入独立存储', activeSnapshot.revision);
          if (resolveContext()?.extensionSettings?.[STORAGE_KEY] !== rawExt || signal?.aborted) {
            throw Error('原设置已变化，未替换为指针。');
          }
          writeSlimPointer(activeSnapshot.items.length, activeSnapshot.wardrobes.length);
          migrationInfo = `已从酒馆 settings.json 无损迁出 ${activeSnapshot.items.length} 件服饰并瘦身配置。`;
        } catch (err) {
          // 迁移或回读校验失败：绝不修改原 extensionSettings，降级进入只读提醒防覆盖。
          readOnly = true;
          healthIssues.push(err.message);
          saveStatus = 'error';
          lastError = err?.status === 409
            ? '旧数据迁移出现版本冲突（409），已停止迁移。本页只读显示原 settings.json 库存，请先导出所需服饰，再刷新核对。'
            : `旧数据迁移校验失败，已保留原 settings.json 数据：${err.message}`;
          activeSnapshot = normalizeLoadedState(rawExt);
        }
      } else {
        // 两侧均非空：严禁静默覆盖任一方，保留旧数据并提示用户在「关于」页确认。
        hasUnclaimedLegacySettings = true;
        warnings.push('旧设置中仍有衣柜数据。请核对下方「当前酒馆设置」，仅追加缺少的服饰，原始设置将保留。');
      }
    }

    if (mode === 'server' && !canArchiveImages()) {
      warnings.push('请保留 data 目录并升级后端至 1.0.5，旧后端暂不开放历史追加与图片归档。');
    }
    initialState = activeSnapshot;
    pendingImageCleanupCache = [...activeSnapshot.pendingImageCleanup];
    lastDiffBaseline = createDiffBaseline(initialState);
    lastRevision = activeSnapshot.revision ?? 0;
    shardCount = lastDiffBaseline.shards.size;
    itemCount = activeSnapshot.items.length;
    if (!readOnly) {
      saveStatus = 'saved';
      lastError = '';
    }
    emitStatus();
    return getStatusSummary();
  }

  /**
   * 合并一份增量变更到待写缓冲区 `pendingDelta`。
   * @param {object} delta 待合入的新增量。
   * @returns {void}
   */
  function mergeIntoPending(delta) {
    if (!pendingDelta) {
      pendingDelta = {
        metaChanged: false,
        meta: null,
        changedShards: new Map(),
        deletedShardIds: new Set(),
      };
    }
    if (delta.metaChanged && delta.meta) {
      pendingDelta.metaChanged = true;
      pendingDelta.meta = delta.meta;
    }
    for (const entry of delta.changedShards ?? []) {
      pendingDelta.changedShards.set(entry.wardrobeId, entry.items);
      pendingDelta.deletedShardIds.delete(entry.wardrobeId);
    }
    for (const wardrobeId of delta.deletedShardIds ?? []) {
      pendingDelta.deletedShardIds.add(wardrobeId);
      pendingDelta.changedShards.delete(wardrobeId);
    }
  }

  /**
   * 写入失败时把未落盘的批次合并回 `pendingDelta`，且不覆盖在途期间新产生的更新。
   * @param {object} failedBatch 本次发送失败的批次。
   * @returns {void}
   */
  function requeueFailedBatch(failedBatch) {
    if (!pendingDelta) {
      pendingDelta = {
        metaChanged: failedBatch.metaChanged,
        meta: failedBatch.meta,
        changedShards: new Map(failedBatch.changedShards.map(e => [e.wardrobeId, e.items])),
        deletedShardIds: new Set(failedBatch.deletedShardIds),
      };
      return;
    }
    if (failedBatch.metaChanged && !pendingDelta.metaChanged) {
      pendingDelta.metaChanged = true;
      pendingDelta.meta = failedBatch.meta;
    }
    for (const entry of failedBatch.changedShards) {
      if (!pendingDelta.changedShards.has(entry.wardrobeId) && !pendingDelta.deletedShardIds.has(entry.wardrobeId)) {
        pendingDelta.changedShards.set(entry.wardrobeId, entry.items);
      }
    }
    for (const wardrobeId of failedBatch.deletedShardIds) {
      if (!pendingDelta.changedShards.has(wardrobeId)) {
        pendingDelta.deletedShardIds.add(wardrobeId);
      }
    }
  }

  /**
   * 串行后台写盘循环：同一时刻至多一个写请求在途，期间产生的新改动自动合并到下一轮。
   * @returns {Promise<void>}
   */
  function scheduleFlush() {
    if (inFlightPromise || !pendingDelta || readOnly) return inFlightPromise ?? Promise.resolve();

    inFlightPromise = (async () => {
      while (pendingDelta && !readOnly && !signal?.aborted) {
        const batch = {
          expectedRevision: lastRevision,
          metaChanged: pendingDelta.metaChanged,
          meta: pendingDelta.meta,
          changedShards: Array.from(pendingDelta.changedShards, ([wardrobeId, items]) => ({ wardrobeId, items })),
          deletedShardIds: [...pendingDelta.deletedShardIds],
        };
        pendingDelta = null;

        if (!batch.metaChanged && !batch.changedShards.length && !batch.deletedShardIds.length) {
          continue;
        }

        saveStatus = 'saving';
        lastError = '';
        emitStatus();

        try {
          const result = await activeBackend().commitDelta(batch, signal);
          if (typeof result?.revision === 'number' && result.revision > 0) {
            lastRevision = result.revision;
          }
          if (!pendingDelta) {
            saveStatus = 'saved';
            lastError = '';
            emitStatus();
          }
        } catch (err) {
          if (err?.status === 409) {
            // 检测到跨端/多标签版本冲突：立即进入只读保护态，禁止盲目重入队覆盖对端新数据。
            conflict = true;
            readOnly = true;
            saveStatus = 'error';
            stageRecovery();
            lastError = '衣柜出现版本冲突（409），本页只读，本次修改未保存。请先导出本页服饰，再刷新核对。';
            emitStatus();
            break;
          }
          requeueFailedBatch(batch);
          saveStatus = 'error';
          lastError = err?.message || '独立存储写入失败，请重试。';
          emitStatus();
          break;
        }
      }
    })().finally(() => {
      inFlightPromise = null;
    });

    return inFlightPromise;
  }

  /**
   * 同步校验并入队保存，保持与原版 `persistState` 相同的同步布尔返回语义。
   * 绝不调用 `saveSettingsDebounced()`，彻底避免触发酒馆全局 `settings.json` 重写。
   * @param {object} snapshot 本次完整衣柜快照。
   * @returns {boolean} 是否接受本次提交请求（只读保护态或已卸载时返回 false）。
   */
  function enqueueSave(snapshot) {
    if (readOnly || restoring || signal?.aborted) return false;
    const { delta, nextBaseline, hasChanges } = diffWardrobeSnapshot(lastDiffBaseline, snapshot);
    lastDiffBaseline = nextBaseline;
    pendingImageCleanupCache = Array.isArray(snapshot?.pendingImageCleanup) ? [...snapshot.pendingImageCleanup] : [];
    shardCount = nextBaseline.shards.size;
    itemCount = Array.isArray(snapshot?.items) ? snapshot.items.length : 0;

    if (!hasChanges) return true;
    mergeIntoPending(delta);
    void scheduleFlush();
    return true;
  }

  /**
   * 当 `wardrobe-core.js` 完成启动期单品规范化后同步一次基线引用，确保首笔编辑也能精准单分片落盘。
   * @param {object} snapshot 水合规范化后的当前内存快照。
   * @returns {void}
   */
  function syncBaseline(snapshot) {
    lastDiffBaseline = createDiffBaseline(snapshot);
    pendingImageCleanupCache = Array.isArray(snapshot?.pendingImageCleanup) ? [...snapshot.pendingImageCleanup] : [];
    shardCount = lastDiffBaseline.shards.size;
    itemCount = Array.isArray(snapshot?.items) ? snapshot.items.length : 0;
  }

  /**
   * 将旧 `/user/files/zhenxin.wardrobe.v1.json` 恢复结果直接写入外部存储（不写 `settings.json`）。
   * @param {object} inventory 旧库解析结果。
   * @returns {Promise<boolean>}
   */
  async function importLegacyInventory(inventory) {
    if (readOnly || !inventory) return false;
    const merged = normalizeLoadedState({ ...initialState, ...inventory });
    let verified;
    try {
      verified = await migrateAndVerify(activeBackend(), merged, 'v1 旧文件恢复', lastRevision);
    } catch (err) {
      if (err?.status === 409) {
        readOnly = true;
        saveStatus = 'error';
        lastError = 'v1 旧文件恢复出现版本冲突（409），已停止迁移并保留原文件。本页只读，请刷新核对目标库存。';
        emitStatus();
      }
      throw err;
    }
    initialState = verified;
    pendingImageCleanupCache = [...verified.pendingImageCleanup];
    lastDiffBaseline = createDiffBaseline(verified);
    lastRevision = verified.revision ?? lastRevision;
    shardCount = lastDiffBaseline.shards.size;
    itemCount = verified.items.length;
    migrationInfo = `已从旧版 v1 文件恢复 ${verified.items.length} 件服饰至独立存储。如果数量不符，请在下方扫描历史库存。`;
    emitStatus();
    return true;
  }

  /** 等待当前队列内全部写操作完成（用于测试和显式刷盘）。 */
  async function flush() {
    while (inFlightPromise || (pendingDelta && saveStatus !== 'error' && !readOnly)) {
      if (inFlightPromise) await inFlightPromise;
      else if (pendingDelta && !readOnly) await scheduleFlush();
      else break;
    }
    return { ok: !restoring && saveStatus !== 'error' && !pendingDelta, saveStatus, lastError, revision: lastRevision };
  }

  // 恢复不经过可重试的通用写队列。只追加新柜，网络结果不确定时禁止再提交旧页面。
  async function appendHistory({ wardrobes, items }, revision, publish) {
    if (readOnly || hasPendingWrites() || saveStatus === 'error' || signal?.aborted || revision !== lastRevision) {
      throw Error('库存已变更或仍在保存，请刷新核对后重新扫描。');
    }
    if (mode === 'server' && !canArchiveImages()) throw Error('请先更新服务端到 1.0.5 再追加。');
    const delta = {
      appendOnly: true, expectedRevision: revision, metaChanged: true, meta: { wardrobes },
      changedShards: Array.from(groupItemsByWardrobe(items), ([wardrobeId, records]) => ({ wardrobeId, items: records })),
      deletedShardIds: [],
    };
    if (mode === 'server' && new Blob([JSON.stringify(delta)]).size > 64 * 1024 * 1024) {
      throw Error('追加内容超过服务端 64 MB 限制，请分别选择历史分片。未写入库存。');
    }
    restoring = true;
    saveStatus = 'saving';
    emitStatus();
    try {
      const backend = activeBackend();
      const receipt = await backend.appendHistory(delta, signal);
      if (!receipt?.ok || receipt.revision !== revision + 1) throw Error('追加回执无效。');
      const check = await backend.loadSnapshot(signal);
      const saved = new Map(check.items.map(item => [item.id, item]));
      if (check.revision !== receipt.revision || check.items.length !== itemCount + items.length
        || !items.every(item => JSON.stringify(saved.get(item.id)) === JSON.stringify(item))
        || !wardrobes.every(w => check.wardrobes.some(row => row.id === w.id && row.name === w.name))) {
        throw Error('回读库存与本次追加不一致。');
      }
      lastRevision = receipt.revision;
      syncBaseline(publish());
      migrationInfo = `已从历史库存追加 ${items.length} 件服饰，原衣柜及设置均保留。`;
      lastError = '';
      saveStatus = 'saved';
    } catch (error) {
      readOnly = true;
      conflict = error?.status === 409;
      saveStatus = 'error';
      lastError = conflict ? '库存版本冲突，已停止追加，请刷新后重新扫描。'
        : '未能确认追加结果，本页已只读。请刷新核对库存，再决定是否重新扫描。';
      throw Error(lastError);
    } finally {
      restoring = false;
      emitStatus();
    }
  }

  /** 手动重试失败的待写队列。 */
  async function retrySave() {
    if (readOnly || !pendingDelta) return flush();
    saveStatus = 'saving';
    lastError = '';
    emitStatus();
    await scheduleFlush();
    return flush();
  }

  /** 是否有未完成落盘的脏数据。 */
  function hasPendingWrites() {
    return Boolean(conflict || restoring || inFlightPromise || pendingDelta);
  }

  function canArchiveImages() {
    const [major, minor, patch] = serverVersion.split('.').map(Number);
    return mode === 'server' && !readOnly && major === 1 && (minor > 0 || (minor === 0 && patch >= 5));
  }

  /** 返回当前 UI 与诊断展示所需的状态摘要。 */
  function getStatusSummary() {
    const extValue = resolveContext()?.extensionSettings?.[STORAGE_KEY];
    const settingsStatus = hasUnclaimedLegacySettings
      ? '旧库存已保留，可在下方核对'
      : (isSlimPointer(extValue) || !hasLegacyContent(extValue) ? '已剥离库存，零配置负担' : '待瘦身');
    return {
      mode,
      isServerMode: mode === 'server',
      canArchiveImages: canArchiveImages(),
      readOnly,
      conflict,
      recovery: recovery ? {
        survivesReload: Boolean(recovery.key), time: recovery.draft.time, count: recovery.draft.items.length,
      } : null,
      serverVersion, serverLocation, hasLegacySources,
      saveStatus,
      lastError,
      revision: lastRevision,
      shardCount,
      itemCount,
      hasPendingWrites: hasPendingWrites(),
      hasUnclaimedLegacySettings,
      settingsStatus,
      migrationInfo,
      healthIssues: [...healthIssues],
      warnings: [...warnings],
    };
  }

  /** 卸载监听，避免热重载或重复挂载造成内存泄漏。 */
  function dispose() {
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('beforeunload', onBeforeUnload);
    }
    statusListeners.clear();
  }

  return {
    serverImageRoot: SERVER_IMAGE_ROOT,
    init,
    getMode: () => mode,
    isServerMode: () => mode === 'server',
    isReadOnly: () => readOnly || restoring,
    appendHistory,
    hasExternalPointer: () => isSlimPointer(resolveContext()?.extensionSettings?.[STORAGE_KEY]),
    browserHistoryName: idbClient?.recoveryScope,
    readBrowserHistory: () => idbClient.readHistory(),
    probeHistoryServer: signal => serverClient?.probeStatus(3500, signal),
    readServerHistory: signal => serverClient.loadSnapshot(signal),
    listPointerHistory: signal => serverClient.listPointerHistory(signal),
    readPointerHistory: (id, signal) => serverClient.readPointerHistory(id, signal),
    listHistory: signal => serverClient.listHistory(signal),
    readHistory: (name, signal) => serverClient.readHistory(name, signal),
    isEmpty: () => isSnapshotEmpty(initialState),
    getInitialState: () => initialState,
    getPendingImageCleanup: () => [...pendingImageCleanupCache],
    getStatusSummary,
    getRecoveryDraft: () => recovery?.draft,
    listRecoveryDrafts,
    discardRecovery,
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    enqueueSave,
    syncBaseline,
    importLegacyInventory,
    flush,
    retrySave,
    hasPendingWrites,
    async uploadImage(blob, format, readDataUrl) {
      if (mode !== 'server') {
        throw new Error('当前非服务端存储模式，无法调用服务端图片上传。');
      }
      const dataUrl = await readDataUrl(blob);
      const commaIdx = dataUrl.indexOf(',');
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      return serverClient.uploadImage(base64, format, signal);
    },
    deleteImage(path, reqSignal) {
      if (!serverClient || !canArchiveImages()) return Promise.resolve(false);
      return serverClient.deleteImage(path, reqSignal ?? signal);
    },
    runGc() {
      if (!canArchiveImages()) throw new Error('需使用可写的 1.0.5 或更高兼容版本后端才能归档图片。');
      return serverClient.runGc(signal);
    },
    createBackup() {
      if (mode !== 'server') throw new Error('仅服务端存储模式支持服务端快照备份。');
      return serverClient.createBackup(signal);
    },
    diagnose() {
      if (mode !== 'server') return Promise.resolve(getStatusSummary());
      return serverClient.diagnose(signal);
    },
    dispose,
  };
}
