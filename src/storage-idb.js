/**
 * 纯前端 IndexedDB 分片存储适配器。
 * 无后端插件时自动作为默认存储引擎，将元信息与按衣柜分片的单品隔离存放于浏览器 IndexedDB，
 * 彻底摆脱 SillyTavern `settings.json` 的体积与序列化负担。
 */

const DEFAULT_DB_NAME = 'ZhenxinWardrobeDB';
const DB_VERSION = 1;
const META_STORE = 'meta';
const SHARDS_STORE = 'shards';
const INDEX_KEY = 'index';

/**
 * 读取宿主在初始化账号控件时已核实的身份。未开启账号时才允许沿用旧库。
 * 启用账号后，管理员也不继承归属不明的旧库存。同名账号重建后使用新的创建时间。
 * @param {{ importHostModule: (path: string) => Promise<object> }} host 当前宿主适配器。
 * @returns {Promise<string>} 固定在本次加载时的账号标识。
 */
export async function getWardrobeAccountScope(host) {
  const { accountsEnabled, currentUser } = await host.importHostModule('/scripts/user.js');
  if (accountsEnabled === false) return 'single';
  if (accountsEnabled !== true || typeof currentUser?.handle !== 'string'
    || !currentUser.handle || !Number.isSafeInteger(currentUser.created)) {
    throw new Error('未能确认当前酒馆账号。请登录后刷新，衣柜未读取或迁移旧库存。');
  }
  return `user:${currentUser.created}:${encodeURIComponent(currentUser.handle)}`;
}

/**
 * 将 IDBRequest 包装为 Promise。
 * @template T
 * @param {IDBRequest<T>} request IndexedDB 请求对象。
 * @returns {Promise<T>}
 */
function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败。'));
  });
}

/**
 * 等待整个 IndexedDB 事务提交或中止。
 * @param {IDBTransaction} tx 事务对象。
 * @returns {Promise<void>}
 */
function waitTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务执行失败。'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止。'));
  });
}

/**
 * 创建 IndexedDB 分片存储实例。
 * @param {{ indexedDB?: IDBFactory, dbName?: string, accountScope?: string }} [options] 宿主 IDB 工厂、库名与账号。
 * @returns {object} IndexedDB 读写接口。
 */
export function createIdbStorage({ indexedDB = globalThis.indexedDB, dbName = DEFAULT_DB_NAME, accountScope } = {}) {
  if (accountScope && accountScope !== 'single') dbName += ':' + accountScope;
  let dbPromise = null;

  /**
   * 打开并按需升级 IndexedDB 数据库。
   * @returns {Promise<IDBDatabase>}
   */
  function openDb() {
    if (!indexedDB || typeof indexedDB.open !== 'function') {
      return Promise.reject(new Error('当前浏览器环境不支持 IndexedDB。'));
    }
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(SHARDS_STORE)) {
            db.createObjectStore(SHARDS_STORE, { keyPath: 'wardrobeId' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error ?? new Error('无法打开 IndexedDB 衣柜数据库。'));
        };
      });
    }
    return dbPromise;
  }

  /**
   * 从 IndexedDB 聚合加载完整衣柜快照。
   * @returns {Promise<object>} 完整快照（首次空库时返回空数组与 revision=0）。
   */
  async function loadSnapshot() {
    return readSnapshot(await openDb());
  }

  async function readSnapshot(db) {
    const tx = db.transaction([META_STORE, SHARDS_STORE], 'readonly');
    const [indexRecord, shardRecords] = await Promise.all([
      requestToPromise(tx.objectStore(META_STORE).get(INDEX_KEY)),
      requestToPromise(tx.objectStore(SHARDS_STORE).getAll()),
    ]);
    await waitTransaction(tx);

    const items = [];
    for (const shard of shardRecords ?? []) {
      if (Array.isArray(shard?.items)) {
        for (const item of shard.items) items.push(item);
      }
    }

    return {
      schemaVersion: indexRecord?.schemaVersion ?? 1,
      revision: indexRecord?.revision ?? 0,
      updatedAt: indexRecord?.updatedAt ?? 0,
      settings: indexRecord?.settings ?? null,
      wardrobes: Array.isArray(indexRecord?.wardrobes) ? indexRecord.wardrobes : [],
      wardrobeGroups: Array.isArray(indexRecord?.wardrobeGroups) ? indexRecord.wardrobeGroups : [],
      wearSlots: Array.isArray(indexRecord?.wearSlots) ? indexRecord.wearSlots : [],
      smartWardrobes: Array.isArray(indexRecord?.smartWardrobes) ? indexRecord.smartWardrobes : [],
      pendingImageCleanup: Array.isArray(indexRecord?.pendingImageCleanup) ? indexRecord.pendingImageCleanup : [],
      items,
      shardCount: (shardRecords ?? []).length,
    };
  }

  /**
   * 在单次 `readwrite` 事务中原子提交增量分片与元信息变更。
   * @param {object} delta 增量变更对象。
   * @returns {Promise<{ ok: true, revision: number, writtenShards: number, deletedShards: number }>}
   */
  async function commitDelta(delta) {
    const changedShards = Array.isArray(delta?.changedShards) ? delta.changedShards : [];
    const deletedShardIds = Array.isArray(delta?.deletedShardIds) ? delta.deletedShardIds : [];
    const metaChanged = Boolean(delta?.metaChanged && delta?.meta);
    if (!metaChanged && !changedShards.length && !deletedShardIds.length) {
      return { ok: true, revision: 0, writtenShards: 0, deletedShards: 0 };
    }

    const db = await openDb();
    const tx = db.transaction([META_STORE, SHARDS_STORE], 'readwrite');
    const metaStore = tx.objectStore(META_STORE);
    const shardsStore = tx.objectStore(SHARDS_STORE);

    const existing = await requestToPromise(metaStore.get(INDEX_KEY));
    const currentRevision = existing?.revision ?? 0;
    if (Number.isInteger(delta?.expectedRevision) && currentRevision !== delta.expectedRevision) {
      try {
        tx.abort();
      } catch {
        // 事务可能已自动中止。
      }
      const err = new Error('衣柜数据已被其他标签页更新（版本冲突），请刷新页面后重试。');
      err.status = 409;
      throw err;
    }
    const now = Date.now();
    const nextRevision = currentRevision + 1;

    for (const entry of changedShards) {
      shardsStore.put({
        wardrobeId: entry.wardrobeId,
        items: entry.items,
        updatedAt: now,
      });
    }
    for (const wardrobeId of deletedShardIds) {
      shardsStore.delete(wardrobeId);
    }

    const nextIndex = {
      key: INDEX_KEY,
      schemaVersion: 1,
      revision: nextRevision,
      updatedAt: now,
      settings: metaChanged ? (delta.meta.settings ?? null) : (existing?.settings ?? null),
      wardrobes: metaChanged ? (delta.meta.wardrobes ?? []) : (existing?.wardrobes ?? []),
      wardrobeGroups: metaChanged ? (delta.meta.wardrobeGroups ?? []) : (existing?.wardrobeGroups ?? []),
      wearSlots: metaChanged ? (delta.meta.wearSlots ?? []) : (existing?.wearSlots ?? []),
      smartWardrobes: metaChanged ? (delta.meta.smartWardrobes ?? []) : (existing?.smartWardrobes ?? []),
      pendingImageCleanup: metaChanged
        ? (delta.meta.pendingImageCleanup ?? [])
        : (existing?.pendingImageCleanup ?? []),
    };
    metaStore.put(nextIndex);

    await waitTransaction(tx);
    return {
      ok: true,
      revision: nextRevision,
      writtenShards: changedShards.length,
      deletedShards: deletedShardIds.length,
    };
  }

  /**
   * 清空 IndexedDB 中的元信息与分片数据（供测试或显式重置使用）。
   * @returns {Promise<void>}
   */
  async function clearAll() {
    const db = await openDb();
    const tx = db.transaction([META_STORE, SHARDS_STORE], 'readwrite');
    tx.objectStore(META_STORE).clear();
    tx.objectStore(SHARDS_STORE).clear();
    await waitTransaction(tx);
  }

  // 扫描不能创建空库，尤其要避免触发旧库升级。回退浏览器也只按原版本打开。
  async function readHistory() {
    if (dbPromise) return loadSnapshot();
    if (indexedDB.databases && !(await indexedDB.databases()).some(entry => entry.name === dbName)) return null;
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => req.transaction.abort();
      req.onerror = () => req.error?.name === 'AbortError' ? resolve(null) : reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    if (!db) return null;
    try {
      if (db.version !== DB_VERSION) throw Error('浏览器库存版本不兼容。');
      return await readSnapshot(db);
    } finally { db.close(); }
  }

  // 与普通保存隔离。仅 add 新分片，索引在同一个读写事务内基于实时值追加。
  async function appendHistory(delta) {
    const db = await openDb();
    const tx = db.transaction([META_STORE, SHARDS_STORE], 'readwrite');
    const done = waitTransaction(tx);
    const meta = tx.objectStore(META_STORE);
    const shards = tx.objectStore(SHARDS_STORE);
    try {
      const [old, all] = await Promise.all([
        requestToPromise(meta.get(INDEX_KEY)), requestToPromise(shards.getAll()),
      ]);
      const revision = old?.revision ?? 0;
      const known = new Set([...(old?.wardrobes ?? []), ...(old?.smartWardrobes ?? []),
        ...(old?.wardrobeGroups ?? [])].map(w => w.id));
      const ids = new Set(all.flatMap(s => s.items.map(item => item.id)));
      const additions = new Set(delta.meta.wardrobes.map(w => w.id));
      if (revision !== delta.expectedRevision || !delta.appendOnly || !additions.size
        || additions.size !== delta.meta.wardrobes.length || [...additions].some(id => known.has(id))) {
        throw Object.assign(Error('库存版本或衣柜编号冲突，请刷新核对。'), { status: 409 });
      }
      const updatedAt = Date.now();
      for (const group of delta.changedShards) {
        if (!additions.delete(group.wardrobeId) || !group.items.length) throw Error('待追加分片无效。');
        for (const item of group.items) {
          if (ids.has(item.id) || item.wardrobeId !== group.wardrobeId) throw Error('服饰编号或归属冲突。');
          ids.add(item.id);
        }
        shards.add({ ...group, updatedAt });
      }
      if (additions.size) throw Error('待追加分片不完整。');
      meta.put({ key: INDEX_KEY, schemaVersion: 1, ...old, revision: revision + 1, updatedAt,
        wardrobes: [...(old?.wardrobes ?? []), ...delta.meta.wardrobes] });
      await done;
      return { ok: true, revision: revision + 1 };
    } catch (error) {
      try { tx.abort(); } catch { /* 事务已中止 */ }
      await done.catch(() => {});
      throw error;
    }
  }

  return {
    readHistory, appendHistory,
    recoveryScope: accountScope ? dbName : '',
    loadSnapshot,
    commitDelta,
    clearAll,
  };
}
