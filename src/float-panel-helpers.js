/**
 * 聊天悬浮窗（非模态快捷衣柜）纯函数与本轮待穿状态管理。
 * 与主面板、主聊天注入链解耦，方便单独进行单元测试与维护。
 */

export const FLOAT_PREFS_KEY = 'zhenxin.wardrobe.floatPanel';
export const FLOAT_PAGE_SIZE = 30;
export const FLOAT_SIZE_PRESETS = { compact: 320, standard: 388, wide: 488 };
const VALID_FLOAT_SIZE_PRESETS = new Set(Object.keys(FLOAT_SIZE_PRESETS));
const VALID_FLOAT_RATINGS = new Set(['', 'SFW', 'R15', 'R18', '__unrated__']);

/**
 * 返回悬浮窗默认本地偏好。
 * @returns {{ open: boolean, collapsed: boolean, showWear: boolean, showSendCfg: boolean, viewMode: 'grid'|'list', sizePreset: 'compact'|'standard'|'wide', width: number|null, height: number|null, owner: 'Char'|'User', candidateOnly: boolean, rating: string, tags: string[], left: number|null, top: number|null }}
 */
export function createDefaultFloatPrefs() {
  return {
    open: false,
    collapsed: false,
    showWear: true,
    showSendCfg: false,
    viewMode: 'grid',
    sizePreset: 'standard',
    width: null,
    height: null,
    owner: 'Char',
    candidateOnly: false,
    rating: '',
    tags: [],
    left: null,
    top: null,
  };
}

/**
 * 校验并规范化从 `localStorage` 读取的悬浮窗偏好。
 * @param {unknown} raw 原始对象。
 * @returns {{ open: boolean, collapsed: boolean, showWear: boolean, showSendCfg: boolean, viewMode: 'grid'|'list', sizePreset: 'compact'|'standard'|'wide', width: number|null, height: number|null, owner: 'Char'|'User', candidateOnly: boolean, rating: string, tags: string[], left: number|null, top: number|null }}
 */
export function normalizeFloatPrefs(raw) {
  const defaults = createDefaultFloatPrefs();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const clampNum = (value, min, max) => (typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : null);
  const tagSeen = new Set();
  const tags = [];
  if (Array.isArray(raw.tags)) {
    for (const t of raw.tags) {
      if (typeof t !== 'string') continue;
      const cleaned = t.trim().replace(/^(?:#\s*)+/, '').trim();
      if (!cleaned || tagSeen.has(cleaned)) continue;
      tagSeen.add(cleaned);
      tags.push(cleaned);
    }
  }
  return {
    open: Boolean(raw.open),
    collapsed: Boolean(raw.collapsed),
    showWear: typeof raw.showWear === 'boolean' ? raw.showWear : defaults.showWear,
    showSendCfg: Boolean(raw.showSendCfg),
    viewMode: raw.viewMode === 'list' ? 'list' : 'grid',
    sizePreset: VALID_FLOAT_SIZE_PRESETS.has(raw.sizePreset) ? raw.sizePreset : defaults.sizePreset,
    width: clampNum(raw.width, 300, 640),
    height: clampNum(raw.height, 360, 860),
    owner: raw.owner === 'User' ? 'User' : 'Char',
    candidateOnly: Boolean(raw.candidateOnly),
    rating: VALID_FLOAT_RATINGS.has(raw.rating) ? raw.rating : '',
    tags,
    left: typeof raw.left === 'number' && Number.isFinite(raw.left) ? raw.left : null,
    top: typeof raw.top === 'number' && Number.isFinite(raw.top) ? raw.top : null,
  };
}

/**
 * 管理「下轮静默待穿」队列：按 `role:itemId` 去重，发送并确认回复后仅消费本轮已发送条目。
 * @returns {object} 待穿队列接口。
 */
export function createPendingWearStore() {
  const entries = new Map();
  const listeners = new Set();

  const notify = () => {
    const snapshot = [...entries.values()];
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch {
        // 单个 UI 回调异常不影响状态队列。
      }
    }
  };

  const makeKey = (role, itemId) => `${role === 'user' ? 'user' : 'char'}:${itemId}`;

  return {
    /** 切换指定角色的待穿服饰；返回切换后是否处于待穿状态。 */
    toggle(role, itemId) {
      if (!itemId) return false;
      const normalizedRole = role === 'user' ? 'user' : 'char';
      const key = makeKey(normalizedRole, itemId);
      if (entries.has(key)) {
        entries.delete(key);
        notify();
        return false;
      }
      entries.set(key, { key, role: normalizedRole, itemId });
      notify();
      return true;
    },
    /** 加入待穿队列（重复项幂等）。 */
    add(role, itemId) {
      if (!itemId) return false;
      const normalizedRole = role === 'user' ? 'user' : 'char';
      const key = makeKey(normalizedRole, itemId);
      if (entries.has(key)) return true;
      entries.set(key, { key, role: normalizedRole, itemId });
      notify();
      return true;
    },
    /** 移除单条待穿项（传入 key 或 role+itemId）。 */
    remove(roleOrKey, itemId) {
      const key = itemId === undefined ? roleOrKey : makeKey(roleOrKey, itemId);
      if (!entries.delete(key)) return false;
      notify();
      return true;
    },
    /** 判断某角色某服饰是否已在待穿队列中。 */
    has(role, itemId) {
      return entries.has(makeKey(role, itemId));
    },
    /** 清空全部待穿项。 */
    clear() {
      if (!entries.size) return false;
      entries.clear();
      notify();
      return true;
    },
    /** 按本轮实际发送的 keys 精准消费，避免误删回复生成期间用户新加入的下一轮待穿。 */
    consumeKeys(keys) {
      if (!keys?.length) return 0;
      let removed = 0;
      for (const key of keys) {
        if (entries.delete(key)) removed++;
      }
      if (removed) notify();
      return removed;
    },
    /** 一次勾选只对应一个对象。发送中取消再勾即使键相同，也属于下一轮。 */
    consumeConfirmed(selection, updates) {
      const sent = new Set();
      for (const update of updates) {
        for (const item of update.entries) sent.add(makeKey(update.role, item.itemId));
      }
      const keys = selection.entries
        .filter(entry => sent.has(entry.key) && entries.get(entry.key) === entry)
        .map(entry => entry.key);
      return this.consumeKeys(keys);
    },
    /** 库存删除后清理已不存在的无效 itemId。 */
    prune(itemsById) {
      let removed = 0;
      for (const [key, entry] of entries) {
        if (!itemsById?.has?.(entry.itemId)) {
          entries.delete(key);
          removed++;
        }
      }
      if (removed) notify();
      return removed;
    },
    list: () => [...entries.values()],
    size: () => entries.size,
    hasPending: () => entries.size > 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * 构造插入酒馆聊天输入框的自然语言换装指令，兼容现有「衣柜指定选装」解析规则。
 * @param {{ title?: string }} item 目标服饰。
 * @param {'user'|'char'} role 穿戴方。
 * @param {{ userName?: string, charName?: string }} [names] 当前聊天角色名。
 * @returns {string}
 */
export function buildChatWearCommand(item, role, { charName = '' } = {}) {
  const title = String(item?.title ?? '').trim();
  if (!title) return '';
  if (role === 'user') return `我换上「${title}」。`;
  const target = String(charName ?? '').trim() || '她';
  return `${target}换上「${title}」。`;
}

/**
 * 从候选池随机抽取 1 件；候选 >= 2 件时尽量避免连续抽中同一件。
 * @template T
 * @param {T[]} items 候选服饰列表。
 * @param {string} [excludeId=''] 上次抽中的服饰 ID。
 * @param {() => number} [rng=Math.random] 可注入随机源便于单测。
 * @returns {T|null}
 */
export function pickRandomItem(items, excludeId = '', rng = Math.random) {
  if (!Array.isArray(items) || !items.length) return null;
  if (items.length === 1) return items[0];
  const pool = excludeId ? items.filter(it => it?.id !== excludeId) : items;
  const source = pool.length ? pool : items;
  const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * source.length);
  return source[idx] ?? source[0];
}

/**
 * 将「静默待穿」队列分组为与 `prepareMainChatPatch` 内 `format()` 完全兼容的选装结果结构。
 * @param {{ key: string, role: 'user'|'char', itemId: string }[]} entries 待穿条目。
 * @param {Map<string, object>} itemsById 库存 Map。
 * @param {{ userName?: string, charName?: string }} [names] 当前对话双方名称。
 * @returns {{ groups: object[], references: object[], outcome: object, entries: object[], consumedKeys: string[] }|null}
 */
export function buildPendingSelection(entries, itemsById, { userName = '用户', charName = '角色' } = {}) {
  if (!Array.isArray(entries) || !entries.length || !itemsById) return null;
  const userTargets = [];
  const charTargets = [];
  const consumedKeys = [];
  const uniqueItemIds = new Set();

  for (const entry of entries) {
    const item = itemsById.get(entry?.itemId);
    if (!item || !item.title) continue;
    const isUser = entry.role === 'user';
    const wearer = isUser ? (userName || '用户') : (charName || '角色');
    const target = {
      role: isUser ? 'user' : 'char',
      wearRole: isUser ? 'user' : 'char',
      wearer,
      items: [item],
      alternatives: false,
      choice: false,
    };
    if (isUser) userTargets.push(target);
    else charTargets.push(target);
    consumedKeys.push(entry.key);
    uniqueItemIds.add(item.id);
  }

  const groups = [
    { role: 'user', wearer: userName || '用户', targets: userTargets },
    { role: 'char', wearer: charName || '角色', targets: charTargets },
  ];
  if (!userTargets.length && !charTargets.length) return null;

  return {
    groups,
    references: [],
    outcome: {
      matched: uniqueItemIds.size,
      count: consumedKeys.length,
      reasons: new Map(),
      source: 'float_pending',
    },
    // 兼容旧版选择摘要。实际消费由已写入回复的 updates 确认。
    consumedKeys,
    entries,
  };
}

const GENERIC_PLAYER_NAME_ALIASES = new Set(['user', '{{user}}', '<user>', '玩家', '玩家实际姓名', '当前玩家']);

function foldPlayerName(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase();
}

/**
 * 校验并安全归一化额外选衣回包中的 `role: "user"` 姓名：
 * 1. 精确匹配（NFKC + trim + lowercase）；
 * 2. 剥离 `storyText` 发言标签可能诱导的「（玩家）」/「(玩家)」尾缀后匹配；
 * 3. 若命中通用玩家占位名且不与任何已知剧情角色名冲突，安全对齐为当前玩家姓名；
 * 其余未知或疑似角色名返回 `{ matched: false }`。
 * @param {unknown} rawName 模型返回的 `row.name`。
 * @param {string} playerName 当前酒馆玩家姓名。
 * @param {Set<string>} [forbiddenCharNames] 已确认/候选/同轮出现的归一化角色名集合。
 * @returns {{ matched: boolean, normalized?: boolean }}
 */
export function resolveExtraPlayerName(rawName, playerName, forbiddenCharNames = new Set()) {
  const foldedRaw = foldPlayerName(rawName);
  const foldedPlayer = foldPlayerName(playerName);
  if (!foldedRaw || !foldedPlayer) return { matched: false };
  if (foldedRaw === foldedPlayer) return { matched: true, normalized: false };

  const strippedSuffix = foldedRaw.replace(/\s*[（(]玩家[）)]$/u, '').trim();
  if (strippedSuffix && strippedSuffix === foldedPlayer) {
    return { matched: true, normalized: true };
  }

  if (GENERIC_PLAYER_NAME_ALIASES.has(foldedRaw) && !forbiddenCharNames?.has?.(foldedRaw)) {
    return { matched: true, normalized: true };
  }

  return { matched: false };
}
