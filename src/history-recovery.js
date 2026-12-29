// 历史库存始终以候选副本处理。扫描只留下摘要及重新读取入口，不保留整份酒馆设置。
const KEY = 'zhenxin.wardrobe';
const MAX_BYTES = 128 * 1024 * 1024;
const plain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = value => typeof value === 'string';
const strings = value => Array.isArray(value) && value.every(text);
const validId = id => text(id) && id.trim() && !Object.hasOwn(Object.prototype, id);
const stable = value => JSON.stringify(value, (_, v) => plain(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const fail = message => { throw new HistoryError(message); };
class HistoryError extends Error {}

function inventory(raw, ctx, legacy = false) {
  if (!raw || raw._externalStorage === true || raw.format || raw.type === 'script'
    || (raw.schemaVersion != null && raw.schemaVersion !== 1)
    || (raw.accountScope && raw.accountScope !== ctx.accountScope)
    || !Array.isArray(raw.items) || !raw.items.length) return readInventory(raw, ctx, legacy);
  // 先隔离同一来源内所有重号项，绝不在两条不同记录间猜测归属。
  const seen = new Set(), repeated = new Set();
  for (const it of raw.items) {
    if (seen.has(it?.id)) repeated.add(it?.id);
    seen.add(it?.id);
  }
  const rows = raw.items.filter(it => validId(it?.id) && !repeated.has(it.id));
  const convertOld = legacy || (Array.isArray(raw.wardrobeGroups) && raw.items.some(it =>
    plain(it) && !it.extra && ['frontUrl','backUrl','splitParent','splitParts'].some(key => Object.hasOwn(it,key))));
  let result;
  try {
    result = readInventory({ ...raw, items: rows }, ctx, convertOld);
  } catch (error) {
    // 仅抢救可逐条独立校验的记录，不放宽账号、版本、图片和关联字段校验。
    if (rows.length < 2) throw error;
    const valid = [];
    for (const row of rows) {
      try {
        if (readInventory({ ...raw, items:[row] }, ctx, convertOld)?.items.length === 1) valid.push(row);
      } catch { /* 保留原件，明确列出未通过检查的件数。 */ }
    }
    if (!valid.length) throw error;
    result = readInventory({ ...raw, items:valid }, ctx, convertOld);
  }
  if (!result?.items?.length) fail('没有可核实的服饰，请保留原文件。');
  result.skipped = raw.items.length - result.items.length;
  return result;
}

function readInventory(raw, ctx, legacy) {
  if (!raw) return null;
  if (raw.accountScope && raw.accountScope !== ctx.accountScope) fail('账号不匹配，已跳过');
  if (raw._externalStorage === true) {
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    const time = typeof raw.migratedAt === 'number' ? raw.migratedAt
      : text(raw.migratedAt) && /^\d{4}-\d\d-\d\dT/.test(raw.migratedAt) ? Date.parse(raw.migratedAt) : NaN;
    return {
      pointer: true, count: count(raw.itemCount), cupboards: count(raw.wardrobeCount),
      mode: ['indexeddb', 'server'].includes(raw.storageMode) ? raw.storageMode : 'unknown',
      time: time > 0 && Number.isFinite(new Date(time).getTime()) ? time : null,
    };
  }
  if (raw.schemaVersion != null && raw.schemaVersion !== 1) fail('不支持的库存版本');
  if (raw.format || raw.type === 'script') fail('导出包请使用「导入 / 导出」');
  if (legacy) raw = ctx.readLegacyWardrobeInventory(raw);
  if (!raw) return null;
  if (!Array.isArray(raw.items)) fail('未找到库存明细');
  if (!raw.items.length) return null;
  if (raw.wardrobes !== undefined && !Array.isArray(raw.wardrobes)) fail('衣柜结构无效');
  const wardrobes = new Map();
  for (const w of raw.wardrobes ?? []) {
    if (!validId(w?.id) || wardrobes.has(w.id) || !text(w.name)) fail('衣柜编号或名称无效');
    wardrobes.set(w.id, { id: w.id, name: w.name, categories: w.categories });
  }
  const seen = new Set();
  const items = raw.items.map(record => {
    if (!validId(record?.id) || seen.has(record.id) || !text(record.title)
      || !strings(record.tags) || (record.boundChars !== undefined && !strings(record.boundChars))
      || ['owner', 'category', 'wearSlot', 'desc', 'rating', 'frontImg', 'backImg', 'boundWorldbook']
        .some(k => record[k] !== undefined && !(k === 'rating' && record[k] === null) && !text(record[k]))
      || (record.extra !== undefined && !plain(record.extra))
      || (record.workshop !== undefined && !plain(record.workshop))) fail('服饰字段或编号无效');
    seen.add(record.id);
    const wardrobeId = record.wardrobeId || raw.wardrobeId || 'wb-main';
    if (!validId(wardrobeId)) fail('衣柜归属无效');
    if (!wardrobes.has(wardrobeId)) wardrobes.set(wardrobeId, { id: wardrobeId, name: '旧衣柜' });
    const item = ctx.readStoredItem({ ...record, wardrobeId });
    for (const path of [item.frontImg, item.backImg]) {
      if (path && (!ctx.isLocalWardrobeImage(path) || path.slice(1).split('/').some(segment =>
        !segment || segment === '.' || segment === '..' || /[\\\x00-\x1f]/.test(segment)))) fail('本地图片路径无效');
    }
    for (const url of [item.extra.frontUrl, item.extra.backUrl]) {
      if (url && (!text(url) || !ctx.isImageUrl(url))) fail('图片链接无效');
    }
    for (const key of ['description','prompt','moss','novelTags','instruction']) {
      if (item.workshop[key] != null && !text(item.workshop[key])) fail('工坊记录格式不兼容');
    }
    if (item.extra.outfit && !ctx.getItemOutfit(item)) fail('套装记录无效');
    return item;
  });
  return { items, wardrobes };
}

function redirectLinks(item, resolve, ctx) {
  let extra = ctx.mapOutfitSplitLinks(item.extra, resolve);
  const outfit = ctx.getItemOutfit(item);
  if (outfit) {
    const slots = outfit.slots.map(slot => slot.itemId ? { ...slot, itemId: resolve(slot.itemId) } : slot);
    extra = { ...extra, outfit: { ...outfit, slots } };
  }
  return { ...item, extra };
}

// 完整内容一对一匹配，保留来源中同款多件。套装/拆分引用再按匹配结果校验，防止指到同号异物。
function compare(source, current, ctx) {
  const key = item => {
    const { id, wardrobeId, ...content } = redirectLinks(item, () => null, ctx);
    return stable(content);
  };
  const incoming = new Map(source.items.map(row => [row.id, row]));
  const existing = new Map(current.items.map(row => [row.id, row]));
  const buckets = new Map();
  const keys = new Map();
  const links = new Map();
  for (const item of [...current.items, ...source.items]) {
    keys.set(item, key(item));
    links.set(item, [
      item.extra.outfitSplitParentId,
      ...(item.extra.outfitSplitParts ?? []).map(row => row.itemId),
      ...(ctx.getItemOutfit(item)?.slots ?? []).map(row => row.itemId),
    ]);
  }
  const order = (a, b) => links.get(b).length - links.get(a).length || a.id.localeCompare(b.id);
  for (const item of [...current.items].sort(order)) {
    const k = keys.get(item);
    if (!buckets.has(k)) buckets.set(k, new Set());
    buckets.get(k).add(item.id);
  }
  const matches = new Map();
  const used = new Set();
  // 同号父卡的正文可能没变，子卡却已经编辑过。沿每个槽位验证整组双向映射，
  // 失败只丢弃这次尝试，继续查找已恢复的另一版本。拆分父子互指时也要验证目标一致。
  function tryMatch(start, target) {
    const pairs = new Map();
    const claimed = new Set();
    const todo = [[start, target]];
    while (todo.length) {
      const [from, to] = todo.pop();
      const known = matches.get(from) ?? pairs.get(from);
      if (known !== undefined) {
        if (known !== to) return false;
        continue;
      }
      const left = incoming.get(from), right = existing.get(to);
      if (!right || used.has(to) || claimed.has(to) || keys.get(left) !== keys.get(right)) return false;
      pairs.set(from, to);
      claimed.add(to);
      const a = links.get(left), b = links.get(right);
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (incoming.has(a[i])) todo.push([a[i], b[i]]);
        else if (b[i]) return false;
      }
    }
    for (const [from, to] of pairs) {
      matches.set(from, to);
      used.add(to);
      buckets.get(keys.get(incoming.get(from))).delete(to);
    }
    return true;
  }
  const ordered = [...source.items].sort(order);
  for (const byId of [true, false]) {
    for (const item of ordered) {
      if (matches.has(item.id)) continue;
      const candidates = buckets.get(keys.get(item));
      if (!candidates?.size) continue;
      if (byId) {
        if (candidates.has(item.id)) tryMatch(item.id, item.id);
      } else {
        for (const id of candidates) if (tryMatch(item.id, id)) break;
      }
    }
  }

  const pending = source.items.filter(item => !matches.has(item.id));
  const conflicts = pending.filter(item => existing.has(item.id)).length;
  const nextIds = new Map(matches);
  for (const item of pending) nextIds.set(item.id, ctx.createId('item-'));
  const destinations = new Map();
  const names = new Set(current.wardrobes.map(w => w.name));
  let broken = 0;
  const items = pending.map(item => {
    if (!destinations.has(item.wardrobeId)) {
      const from = source.wardrobes.get(item.wardrobeId);
      const base = '找回 · ' + (from.name.trim().replace(/^(?:找回 · )+/, '') || '旧衣柜');
      let name = base;
      for (let i = 2; names.has(name); i++) name = base + ' (' + i + ')';
      names.add(name);
      destinations.set(item.wardrobeId, { ...from, id: ctx.createId('wb-'), name });
    }
    const copy = redirectLinks(item, id => {
      if (!nextIds.has(id)) broken++;
      return nextIds.get(id) ?? null;
    }, ctx);
    return { ...copy, id: nextIds.get(item.id), wardrobeId: destinations.get(item.wardrobeId).id };
  });
  const wardrobes = ctx.prepareCategories([...destinations.values()], items);
  return { items, wardrobes, conflicts, duplicate: matches.size, broken };
}

async function checkImages(items, ctx) {
  const paths = [...new Set(items.flatMap(row => [row.frontImg, row.backImg]).filter(Boolean))];
  const links = items.filter(row => row.extra.frontUrl || row.extra.backUrl).length;
  let missing = 0;
  const worker = async () => {
    while (paths.length && !ctx.signal.aborted) {
      const path = paths.pop();
      const control = new ctx.P.AbortController();
      const stop = () => control.abort();
      ctx.signal.addEventListener('abort', stop, { once: true });
      const timer = ctx.P.setTimeout(stop, 7000);
      try {
        const r = await ctx.P.fetch(ctx.imageUrl(path), {
          method: 'HEAD', cache: 'no-store', redirect: 'error', signal: control.signal,
        });
        if (!r.ok || !r.headers.get('content-type')?.startsWith('image/')) missing++;
      } catch { missing++; }
      finally {
        ctx.P.clearTimeout(timer);
        ctx.signal.removeEventListener('abort', stop);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(paths.length, 6) }, worker));
  return (missing ? '缺图或无法核实 ' + missing + ' 张，将保留路径，原图需另找。' : '未发现失效的本地图片引用。')
    + (links ? '另有 ' + links + ' 件带链接，未访问外链。' : '');
}

export function bindHistoryRecovery(ctx) {
  const { P, $, accountScope, storage, signal } = ctx;
  const scan = $('historyScan'), choose = $('historyChoose'), files = $('historyFiles');
  const status = $('historyStatus'), results = $('historyResults'), preview = $('historyPreview');
  const confirm = $('historyConfirm'), cancel = $('historyCancel'), summary = $('historySummary');
  const pointers = $('historyPointers');
  const acceptPartial = $('historyAcceptPartial'), partialNotice = $('historyPartialNotice');
  const options = { signal };
  let busy = false;
  let checked = false;
  let selected = null;
  const reset = () => {
    selected = null;
    confirm.disabled = true;
    summary.textContent = '';
    acceptPartial.checked = false;
    partialNotice.hidden = true;
    preview.hidden = true;
  };
  const run = async task => {
    if (busy || signal.aborted) return;
    busy = scan.disabled = choose.disabled = cancel.disabled = confirm.disabled = true;
    try { await task(); }
    catch (error) {
      reset();
      results.replaceChildren();
      pointers.replaceChildren();
      status.textContent = error instanceof HistoryError ? error.message : '读取失败，请核对登录状态、文件和酒馆连接后重新扫描。';
    } finally {
      busy = scan.disabled = choose.disabled = cancel.disabled = false;
      confirm.disabled = !selected || (selected.partial && !acceptPartial.checked);
    }
  };

  async function read(path, data) {
    const response = await P.fetch(path, {
      method: data ? 'POST' : 'GET', headers: ctx.getRequestHeaders(),
      body: data ? JSON.stringify(data) : undefined, cache: 'no-store', redirect: 'error', signal,
    });
    if (response.status === 404 && path === ctx.legacyPath) return null;
    if (!response.ok) fail('未能读取，HTTP ' + response.status);
    if (Number(response.headers.get('content-length')) > MAX_BYTES) fail('文件大于 128 MB，已跳过');
    return response.json();
  }

  async function account() {
    const user = await read('/api/users/me');
    if (accountScope === 'single' ? user?.handle !== 'default-user'
      : 'user:' + user?.created + ':' + encodeURIComponent(user?.handle) !== accountScope) {
      fail('登录账号已变化，请刷新后再操作。');
    }
    return user;
  }

  function blocker() {
    const state = storage.getStatusSummary();
    if (state.readOnly || state.saveStatus === 'error') return '当前库存受只读保护或保存失败，请先核对存储状态。';
    if (state.isServerMode && !supportsAppend(state.serverVersion, 5)) return '请保留原 data 目录并升级到后端 1.0.5 或更高兼容版本，再执行追加。';
    if (state.hasPendingWrites) return '仍有修改正在保存，请稍后重新预览。';
    return '';
  }
  function supportsAppend(version = '', minPatch = 3) {
    const [major, minor, patch] = version.split('.').map(Number);
    return major === 1 && (minor > 0 || (minor === 0 && patch >= minPatch));
  }
  function describe(plan) {
    return '可追加 ' + plan.items.length + ' 件 · 重复 ' + plan.duplicate + ' 件 · 同编号不同内容 ' + plan.conflicts + ' 件';
  }

  const sourceIdentity = candidate => stable([candidate.items, [...candidate.wardrobes.values()], candidate.skipped]);

  async function inspect(source) {
    reset();
    status.textContent = '正在核对历史库存及本地图片…';
    await account();
    const state = storage.getStatusSummary();
    const current = ctx.current();
    const candidate = await source.get();
    if (!candidate?.items) fail('此来源已变化或没有明细，请重新扫描。');
    const plan = compare(candidate, current, ctx);
    const partial = candidate.skipped > 0;
    const images = await checkImages(plan.items, ctx);
    await account();
    if (state.revision !== storage.getStatusSummary().revision) fail('库存已变更，请重新扫描。');
    const reason = blocker();
    const next = current.items.length + plan.items.length;
    const names = plan.wardrobes.map(w => w.name).join('、');
    const sample = plan.items.slice(0, 5).map(item => item.title || '未命名').join('、');
    summary.textContent = [
      source.label + '　' + candidate.items.length + ' 件',
      state.mode === 'server-error' ? '当前库存无法核实，仅展示历史来源。' : '当前 ' + current.items.length + ' 件 → 追加后 ' + next + ' 件。' + describe(plan) + '。',
      state.mode !== 'server-error' && names && '新衣柜　' + names,
      sample && '待找回　' + sample + (plan.items.length > 5 ? ' 等' : ''),
      plan.broken ? '有 ' + plan.broken + ' 处关联缺少原件，将解除这些链接。' : '',
      plan.items.length ? images : '没有需要追加的服饰。',
      partial && '仅能部分找回。另有 ' + candidate.skipped + ' 件无法核实或编号重复，已跳过，请保留原件。',
      state.mode !== 'server-error' && (state.isServerMode ? '追加位置 · 当前账号服务端' : '追加位置 · 本浏览器 IndexedDB'),
      source.caution,
      source.manual ? '请确认文件属于当前账号，旧文件可能没有账号标识。' : '',
      '原有服饰和同编号版本都保留。仅追加服饰及所属分类，不覆盖设置、分组、穿戴记录或源文件。',
      reason,
    ].filter(Boolean).join('\n');
    if (!reason && plan.items.length) {
      partialNotice.hidden = !partial;
      selected = { plan, revision: state.revision, partial, source, original: sourceIdentity(candidate) };
    }
    preview.hidden = false;
    status.textContent = reason || '请核对下方预览，确认后才会写入。';
    preview.scrollIntoView({ block: 'nearest' });
  }

  function row(label, detail, source) {
    const el = P.document.createElement('div');
    el.className = 'history-source';
    const body = P.document.createElement('div');
    const title = P.document.createElement('b');
    title.textContent = label;
    const note = P.document.createElement('small');
    note.textContent = detail;
    body.append(title, note);
    el.append(body);
    if (source) {
      const button = P.document.createElement('button');
      button.className = 'btn sm';
      button.type = 'button';
      button.textContent = storage.getStatusSummary().mode === 'server-error' ? '查看明细' : '查看差异';
      button.addEventListener('click', () => run(() => inspect(source)));
      el.append(button);
    }
    results.append(el);
  }

  // 指针本身绝不能成为追加来源。只在本页固定的存储适配器中查找，不跟随文件里的地址。
  function showPointer(pointer, found, locations, currentCount) {
    const el = P.document.createElement('section');
    el.className = 'history-pointer';
    const line = (tag, content) => {
      const node = P.document.createElement(tag);
      node.textContent = content;
      el.append(node);
      return node;
    };
    const { mode, count, time, cupboards, labels } = pointer;
    const place = mode === 'indexeddb' ? '浏览器 IndexedDB'
      : mode === 'server' ? '酒馆服务端分片（旧版位于插件 data/）' : '旧指针未记录可识别的存储方式';
    line('b', '原存储位置 · ' + place);
    const timeText = time ? new Date(time).toLocaleString() + '（本机时间，按指针写入时间）' : '未记录或无效';
    line('p', '迁移时间 · ' + timeText + '\n指针记录 ' + (count ?? '未知') + ' 件'
      + (cupboards == null ? '' : ' · ' + cupboards + ' 个衣柜')
      + (currentCount == null ? '，当前库存无法核实。' : '，当前 ' + currentCount + ' 件。'));
    if (mode !== 'server') line('p', '本次查找 · ' + locations.indexeddb);
    if (mode !== 'indexeddb') line('p', '本次查找 · ' + locations.server);
    const matching = found.filter(r => !r.skipped && r.count === count);
    const sameStore = found.filter(r => r.source.mode === mode);
    const first = matching[0] || sameStore[0] || found.find(r => r.add);
    if (first) {
      line('p', (matching.length ? matching.length + ' 个候选来源件数相符，仍需核对内容。' : '可核对其他库存。')
        + '下方「' + first.source.label + '」共 ' + first.count + ' 件' + (currentCount == null ? '。' : '，可追加 ' + first.add + ' 件。'));
    }
    if (!matching.length && count !== currentCount) {
      line('p', (count == null ? '件数不详。' : '本次未找到与记录件数相符的明细。')
        + (mode === 'indexeddb' ? '请用原设备、原浏览器配置和原酒馆地址（含协议与端口）重试。'
          : mode === 'server' ? '请检查酒馆账号的 zhenxin-wardrobe 目录和旧插件 data 备份。'
          : '请检查原浏览器和原服务端备份。')
        + '也可扫描历史库存或选择含明细的 JSON。');
    }
    const details = line('details', '');
    const title = P.document.createElement('summary');
    title.textContent = '指针来源 · ' + labels[0] + (labels.length > 1 ? ' 等 ' + labels.length + ' 份（相同记录已合并）' : '');
    const body = P.document.createElement('small');
    body.textContent = labels.join('\n') + '\n指针不含服饰明细、原网址或磁盘绝对路径。数量是迁移时的记录，可能已变化。';
    details.append(title, body);
    pointers.append(el);
  }

  async function search(local, quick = false) {
    reset();
    results.replaceChildren();
    pointers.replaceChildren();
    status.textContent = '正在只读扫描历史库存…';
    const user = await account();
    const state = storage.getStatusSummary();
    const current = ctx.current();
    const sources = [];
    const notes = [];
    const queue = (label, get, time, size, meta = {}) => {
      const date = time ? ' · ' + new Date(time).toLocaleString() : '';
      sources.push({ label: label + date, get, size, ...meta });
    };
    if (local) {
      for (const file of local) {
        queue('本地文件 · ' + file.name, async () => {
          const named = /^settings_(.+)_\d{8}-\d{6}(?:\.\d+)?\.json$/i.exec(file.name);
          if (named ? named[1] !== user.handle
            : file.name.startsWith('settings_') && !file.name.startsWith('settings_' + user.handle + '_')) {
            fail('文件名中的账号与当前账号不符');
          }
          const raw = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
          if (raw?.accountScope && raw.accountScope !== accountScope) fail('账号不匹配');
          if (raw?.extension_settings) return inventory(raw.extension_settings[KEY], ctx);
          const old = file.name === 'zhenxin.wardrobe.v1.json';
          return inventory(raw, ctx, old);
        }, file.lastModified, file.size, { manual: true });
      }
    } else {
      queue('当前酒馆设置', () => inventory(P.SillyTavern.getContext().extensionSettings?.[KEY], ctx),
        null, null, { currentSettings:true, caution:'原设置继续保留。这里只会追加核实过的差异。' });
      for (const draft of storage.listRecoveryDrafts()) {
        queue('本标签页冲突救援稿' + (draft.memory ? '（仅内存）' : ''), () => {
          const raw = draft.read();
          if (!raw) fail('暂存不可读或已变化，原件没有删除。');
          return inventory(raw, ctx);
        }, draft.time, null, { caution:'救援稿只在本标签页内可用，请在离开前导出备份。' });
      }
      queue('旧版 v1 文件', async () => inventory(await read(ctx.legacyPath), ctx, true));
      if (!quick) try {
        const snapshots = await read('/api/settings/get-snapshots', {});
        for (const file of snapshots.sort((a, b) => b.date - a.date)) {
          if (!file.name.startsWith('settings_' + user.handle + '_')) continue;
          queue('酒馆设置备份 · ' + file.name, async () => {
            const raw = await read('/api/settings/load-snapshot', { name: file.name });
            return inventory(raw?.extension_settings?.[KEY], ctx);
          }, file.date, file.size);
        }
      } catch { notes.push('无法列出酒馆备份，可选择本地 settings JSON。'); }
    }
    // 先合并相同的指针，再对每个可访问的存储做一次只读查询。
    const groups = new Map(), found = [], errors = [];
    async function collect() {
      for (const source of sources) {
        if (signal.aborted) return;
        try {
          if (source.size > MAX_BYTES) fail('文件大于 128 MB，已跳过');
          const data = await source.get();
          if (data?.pointer) {
            const key = JSON.stringify(data);
            if (!groups.has(key)) groups.set(key, { ...data, labels: [] });
            groups.get(key).labels.push(source.label);
          } else if (!data) {
            if (source.manual) errors.push([source.label, '未找到服饰明细']);
          } else {
            const plan = compare(data, current, ctx);
            found.push({ source, count: data.items.length, skipped:data.skipped, add: plan.items.length, detail: describe(plan) });
          }
        } catch (error) {
          errors.push([source.label, error instanceof HistoryError ? error.message : '读取失败或格式无效，已跳过']);
        }
      }
      sources.length = 0;
    }
    await collect();
    if (signal.aborted) return;
    const records = [...groups.values()];
    const locations = {
      indexeddb: P.location.origin + ' → ' + storage.browserHistoryName,
      server: state.serverLocation || '原安装目录 data/ 或当前酒馆用户目录 zhenxin-wardrobe/（待核实）',
    };
    const targets = new Set(records.map(p => p.mode));
    const shouldLook = !local || records.length > 0;
    if (shouldLook && (state.isServerMode || records.length)) {
      // 即使指针类型与活动库相同，核对实际存储。活动库只显示数量，绝不作为自己的恢复源。
      try {
        const browser = await storage.readBrowserHistory();
        locations.indexeddb += browser ? ' · 实读 ' + browser.items.length + ' 件' : ' · 未找到原库';
        if (state.mode === 'indexeddb') locations.indexeddb += '（当前库）';
        else if (browser?.items?.length) {
          const label = '本浏览器 IndexedDB';
          const data = inventory(browser, ctx);
          const plan = compare(data, current, ctx);
          const source = { mode: 'indexeddb', label, get: async () => inventory(await storage.readBrowserHistory(), ctx) };
          found.push({ source, count: data.items.length, skipped:data.skipped, add: plan.items.length, detail: describe(plan) });
        }
      } catch { locations.indexeddb += ' · 读取失败'; notes.push('无法读取本浏览器 IndexedDB，请核对原浏览器和版本。'); }
    }
    if (shouldLook) {
      const probe = await storage.probeHistoryServer(signal);
      if (probe?.health === 'account-error') fail('服务端账号核对未通过，请刷新后重试。');
      const inspectingDamage = state.mode === 'server-error' && state.readOnly && probe?.health === 'corrupted';
      if (probe?.health === 'corrupted' && !state.readOnly) fail('服务端刚发生异常，已停止操作。请刷新后再核对。');
      if (!probe?.available || (probe.health !== 'ok' && !inspectingDamage)) {
        locations.server += ' · ' + (probe?.available ? '服务端存储异常' : '服务端未连接');
        if (state.isServerMode || probe?.available || targets.has('server') || targets.has('unknown')) {
          notes.push('无法核对服务端，请检查原酒馆后端及账号数据目录。');
        } else if (!quick) notes.push('本次未连接服务端，仅检查本地和酒馆可用来源。');
      } else {
        if (state.isServerMode && probe.revision !== state.revision) fail('服务端库存已变化，请刷新后再扫描。');
        const live = inspectingDamage ? ' · 在用索引或分片异常，仅供核对，禁止写入'
          : ' · 在用索引 ' + probe.itemCount + ' 件' + (state.isServerMode ? '（当前库）' : '');
        if (probe.location) locations.server = probe.location;
        if (state.mode === 'indexeddb') {
          notes.push('发现已上线的后端。本页仍使用浏览器库存。请先备份本页，再重新进入酒馆核对服务端。');
        }
        if (!state.isServerMode && !inspectingDamage && probe.itemCount) {
          queue('服务端在用库存', async () => inventory(await storage.readServerHistory(signal), ctx), null, null, { mode: 'server' });
        }
        if (supportsAppend(probe.version)) {
          try {
            const { snapshots } = await storage.listHistory(signal);
            for (const snap of snapshots) queue('服务端快照 · ' + snap.name,
              async () => inventory(await storage.readHistory(snap.name, signal), ctx), snap.mtime, snap.size, { mode: 'server' });
          } catch { notes.push('未能读取服务端快照列表。'); }
        }
        if (supportsAppend(probe.version, 4)) {
          try {
            const { location, candidates, warnings } = await storage.listPointerHistory(signal);
            if (location) locations.server = location;
            const names = { legacy:'迁移保留库', previous: '服务端旧索引', orphans: '服务端遗留分片合集', shard: '服务端遗留分片' };
            for (const c of candidates) {
              if (!Object.hasOwn(names, c.kind) || !c.itemCount) continue;
              queue(names[c.kind] + ' · ' + c.name,
                async () => inventory(await storage.readPointerHistory(c.id, signal), ctx), c.mtime, c.size,
                { mode: 'server', caution: c.kind === 'legacy' ? '此库存来自升级前的独立副本。请核对同账号的原件与当前库存。'
                  : c.kind === 'previous' ? '旧索引可能与现库共用分片，请核对内容。'
                  : '遗留分片可能来自不同时间或已删除的衣柜，请核对后再追加。' });
            }
            notes.push(...warnings);
          } catch { notes.push('未能核对服务端旧索引和遗留分片。请检查连接或升级后端。'); }
        } else if (records.length) {
          notes.push('当前后端无法查找旧索引和遗留分片。请保留 data 并升级到 1.0.5 或更高兼容版本。');
        }
        locations.server += live;
      }
    }
    await collect();
    if (signal.aborted) return;
    await account();
    if (state.revision !== storage.getStatusSummary().revision) fail('扫描期间库存发生变化，请重新扫描。');
    const counts = new Set(records.map(p => p.count));
    const score = row => (row.source.currentSettings ? 4 : 0) + (!row.skipped && counts.has(row.count) ? 2 : 0) + (targets.has(row.source.mode) ? 1 : 0);
    found.sort((a, b) => score(b) - score(a) || b.add - a.add);
    for (const pointer of records) showPointer(pointer, found, locations, state.mode === 'server-error' ? null : current.items.length);
    for (const { source, count, detail, skipped } of found) {
      row(source.label, '共 ' + count + ' 件 · ' + (state.mode === 'server-error' ? '仅供查看' : detail) + (skipped
        ? ' · 另有 ' + skipped + ' 件异常或重号，需单独确认'
        : counts.has(count) ? ' · 与指针件数相符，请核对内容' : ''), source);
    }
    for (const args of errors) row(...args);
    status.textContent = [
      '扫描完成 · ' + (state.mode === 'server-error' ? '当前库存无法核实' : '当前 ' + current.items.length + ' 件')
        + ' · 找到 ' + found.length + ' 份库存',
      records.length ? '存储指针 ' + records.length + ' 组。指针只记录迁移信息，须有实际明细才能恢复。' : '',
      quick ? '已自动查找。点「扫描历史库存」还可查找酒馆设置备份。' : '',
      found.length ? (state.mode === 'server-error' ? '当前仅可查看历史明细。' : '请查看差异，确认前不会写入。') : '可选择自己的 settings、快照或旧分片 JSON，或回原浏览器查找。',
      errors.length ? errors.length + ' 个来源无明细或未能读取，详见下方。' : '',
      ...notes, blocker(),
    ].filter(Boolean).join('\n');
  }

  scan.addEventListener('click', () => run(() => search()), options);
  choose.addEventListener('click', () => files.click(), options);
  files.addEventListener('change', () => {
    const list = Array.from(files.files);
    files.value = '';
    if (list.length) void run(() => search(list));
  }, options);
  cancel.addEventListener('click', () => {
    reset();
    status.textContent = '已取消，没有写入任何数据。';
  }, options);
  acceptPartial.addEventListener('change', () => {
    confirm.disabled = busy || !selected || (selected.partial && !acceptPartial.checked);
  }, options);
  confirm.addEventListener('click', () => run(async () => {
    if (!selected || (selected.partial && !acceptPartial.checked)) return;
    const { plan, revision, source, original } = selected;
    await account();
    const latest = await source.get();
    if (!latest?.items || sourceIdentity(latest) !== original) fail('历史来源已变化，请重新扫描并核对差异。');
    await account();
    if (signal.aborted) return;
    const reason = blocker();
    if (reason) fail(reason);
    status.textContent = '正在追加并回读核对，请勿关闭页面…';
    try { await storage.appendHistory(plan, revision, () => ctx.publish(plan)); }
    catch (error) { fail(error.message); }
    reset();
    results.replaceChildren();
    pointers.replaceChildren();
    checked = false;
    status.textContent = '已追加 ' + plan.items.length + ' 件，现有 ' + ctx.current().items.length
      + ' 件。请在衣柜列表中查看「找回」开头的新衣柜。';
  }), options);

  return (force = false) => {
    const state = storage.getStatusSummary();
    if (busy || (!force && (checked || !(storage.hasExternalPointer() || state.hasUnclaimedLegacySettings
      || state.hasLegacySources || state.recovery)))) return;
    checked = true;
    void run(() => search(null, !force));
  };
}
