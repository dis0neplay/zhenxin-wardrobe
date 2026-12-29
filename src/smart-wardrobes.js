/**
 * 自动衣柜（持久化虚拟筛选组）纯函数核心。
 * 不物理挪动任何服饰的 `wardrobeId`，仅保存一组可逐步缩小、随时编辑的筛选规则，
 * 新识图或修改属性后的服饰只要命中规则即自动出现在该自动衣柜中。
 */

import { PART_STATUS_VALUES, matchesPartStatusFilter } from './part-composition.js';

export const SMART_WARDROBE_LABEL = '自动衣柜';
export const ALL_WARDROBES_SCOPE = '__all__';
export const UNRATED_FILTER_KEY = '__unrated__';
export const UNSORTED_CATEGORY_KEY = '__unsorted__';
export const VALID_SMART_QUICKS = new Set(['all', 'candidate', 'recent', 'unsorted', 'favorite']);
export const VALID_SMART_RATINGS = new Set(['SFW', 'R15', 'R18', UNRATED_FILTER_KEY]);
export const VALID_TAG_MODES = new Set(['all', 'any']);

/**
 * 清理字符串数组：去除首尾空白、可选去除标签井号前缀并去重保序。
 * @param {unknown} raw 输入数组。
 * @param {boolean} [stripHash=false] 是否去除 `#` 前缀。
 * @returns {string[]}
 */
export function normalizeFilterStrings(raw, stripHash = false) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    let text = value.trim();
    if (stripHash) text = text.replace(/^(?:#\s*)+/, '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 在三态筛选值之间循环切换：`off`（不选中）→ `include`（选中）→ `exclude`（排除）→ `off`。
 * 非法输入值回退为 `include`。
 * @param {string} state 当前状态。
 * @returns {'off'|'include'|'exclude'} 下一状态。
 */
export function nextTriState(state) {
  if (state === 'off') return 'include';
  if (state === 'include') return 'exclude';
  if (state === 'exclude') return 'off';
  return 'include';
}

/**
 * 返回空白默认筛选规则。
 * @returns {object}
 */
export function createDefaultSmartFilters() {
  return {
    quick: 'all',
    partStatus: 'all',
    sourceWardrobes: [],
    excludeSourceWardrobes: [],
    ratings: [],
    excludeRatings: [],
    categories: [],
    excludeCategories: [],
    wearSlots: [],
    excludeWearSlots: [],
    tags: [],
    tagMode: 'all',
    excludeTags: [],
    query: '',
  };
}

/**
 * 规范化并校验单个自动衣柜记录；缺少有效 ID 或名称时返回 null。
 * @param {unknown} raw 原始记录。
 * @returns {object|null}
 */
export function normalizeSmartWardrobe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!id || !name) return null;

  const sourceScope = typeof raw.sourceScope === 'string' && raw.sourceScope.trim()
    ? raw.sourceScope.trim()
    : ALL_WARDROBES_SCOPE;
  const rawFilters = raw.filters && typeof raw.filters === 'object' && !Array.isArray(raw.filters)
    ? raw.filters
    : {};

  const excludeSourceWardrobes = normalizeFilterStrings(rawFilters.excludeSourceWardrobes);
  const excludeSourceSet = new Set(excludeSourceWardrobes);
  const sourceWardrobes = normalizeFilterStrings(rawFilters.sourceWardrobes)
    .filter(id => !excludeSourceSet.has(id));

  const excludeRatings = normalizeFilterStrings(rawFilters.excludeRatings).filter(r => VALID_SMART_RATINGS.has(r));
  const excludeRatingSet = new Set(excludeRatings);
  const ratings = normalizeFilterStrings(rawFilters.ratings)
    .filter(r => VALID_SMART_RATINGS.has(r) && !excludeRatingSet.has(r));

  const excludeCategories = normalizeFilterStrings(rawFilters.excludeCategories);
  const excludeCategorySet = new Set(excludeCategories);
  const categories = normalizeFilterStrings(rawFilters.categories)
    .filter(c => !excludeCategorySet.has(c));

  const excludeWearSlots = normalizeFilterStrings(rawFilters.excludeWearSlots);
  const excludeWearSlotSet = new Set(excludeWearSlots);
  const wearSlots = normalizeFilterStrings(rawFilters.wearSlots)
    .filter(s => !excludeWearSlotSet.has(s));

  const excludeTags = normalizeFilterStrings(rawFilters.excludeTags, true);
  const excludeTagFolded = new Set(excludeTags.map(t => foldText(t)));
  const tags = normalizeFilterStrings(rawFilters.tags, true)
    .filter(t => !excludeTagFolded.has(foldText(t)));

  const quick = VALID_SMART_QUICKS.has(rawFilters.quick) ? rawFilters.quick : 'all';
  const partStatus = PART_STATUS_VALUES.has(rawFilters.partStatus) ? rawFilters.partStatus : 'all';
  const tagMode = VALID_TAG_MODES.has(rawFilters.tagMode) ? rawFilters.tagMode : 'all';

  return {
    id,
    name,
    sourceScope,
    filters: {
      quick,
      partStatus,
      sourceWardrobes,
      excludeSourceWardrobes,
      ratings,
      excludeRatings,
      categories,
      excludeCategories,
      wearSlots,
      excludeWearSlots,
      tags,
      tagMode,
      excludeTags,
      query: typeof rawFilters.query === 'string' ? rawFilters.query.trim() : '',
    },
  };
}

/**
 * 从存档列表中批量读取并去重自动衣柜。
 * @param {unknown} raw 原始列表。
 * @returns {object[]}
 */
export function readSmartWardrobes(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of raw) {
    const normalized = normalizeSmartWardrobe(entry);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    result.push(normalized);
  }
  return result;
}

/**
 * 解析自动衣柜的数据来源真实衣柜 ID 集合；原来源已被删除时安全回退为全部衣柜。
 * @param {object} smart 自动衣柜记录。
 * @param {Map<string, object>} wardrobesMap 当前全部真实衣柜。
 * @param {Map<string, object>} groupsMap 当前全部组合衣柜。
 * @returns {Set<string>} 允许参与筛选的真实衣柜 ID 集合。
 */
export function resolveSmartWardrobeSourceIds(smart, wardrobesMap, groupsMap) {
  const scope = smart?.sourceScope || ALL_WARDROBES_SCOPE;
  if (scope === ALL_WARDROBES_SCOPE) return new Set(wardrobesMap.keys());
  if (wardrobesMap.has(scope)) return new Set([scope]);
  const group = groupsMap?.get?.(scope);
  if (group && Array.isArray(group.wardrobeIds)) {
    const valid = group.wardrobeIds.filter(id => wardrobesMap.has(id));
    if (valid.length) return new Set(valid);
  }
  return new Set(wardrobesMap.keys());
}

/**
 * 归一化比较文本（全角转半角 + 小写），用于关键词与标签精确匹配。
 * @param {string} value 输入文字。
 * @returns {string}
 */
function foldText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

/**
 * 判断单件服饰是否命中自动衣柜的完整筛选规则。
 * @param {object} item 服饰记录。
 * @param {object} smart 自动衣柜记录。
 * @param {object} helpers 宿主分类与部位解析辅助。
 * @param {Set<string>} [helpers.sourceIds] 预展开的来源衣柜 ID 集合（批量筛选时复用避免 O(n²)）。
 * @param {(category: string) => string} [helpers.categoryKey] 提取规范分类键。
 * @param {(slot: string, wardrobeId: string) => string} [helpers.slotLabel] 解析部位显示名。
 * @returns {boolean}
 */
export function matchesSmartWardrobe(item, smart, helpers = {}) {
  if (!item || !smart) return false;
  if (helpers.sourceIds && !helpers.sourceIds.has(item.wardrobeId)) return false;

  const filters = smart.filters ?? createDefaultSmartFilters();
  const catKeyFn = helpers.categoryKey ?? (v => (typeof v === 'string' && v.trim() && v.trim() !== '待整理' ? v.trim() : ''));
  const catKey = catKeyFn(item.category);

  // 额外按来源衣柜筛选（排除优先于包含）
  if (filters.excludeSourceWardrobes?.length && filters.excludeSourceWardrobes.includes(item.wardrobeId)) {
    return false;
  }
  if (filters.sourceWardrobes?.length && !filters.sourceWardrobes.includes(item.wardrobeId)) {
    return false;
  }

  // 快捷状态筛选
  switch (filters.quick) {
    case 'candidate':
      if (!item.equippedUser && !item.equippedChar) return false;
      break;
    case 'recent':
      if (!item.lastUsedAt) return false;
      break;
    case 'unsorted':
      if (catKey) return false;
      break;
    case 'favorite':
      if (!item.fav) return false;
      break;
  }

  // 【部位】标记状态筛选（向后兼容旧规则）
  if (filters.partStatus && filters.partStatus !== 'all') {
    if (!matchesPartStatusFilter(item, filters.partStatus, helpers.slotResolver)) return false;
  }

  // 尺度分级（排除优先，包含为多选 OR）
  if (filters.excludeRatings?.length || filters.ratings?.length) {
    const ratingKey = item.rating === null || item.rating === undefined || item.rating === ''
      ? UNRATED_FILTER_KEY
      : item.rating;
    if (filters.excludeRatings?.length && filters.excludeRatings.includes(ratingKey)) return false;
    if (filters.ratings?.length && !filters.ratings.includes(ratingKey)) return false;
  }

  // 服饰分类（排除优先，包含为多选 OR）
  if (filters.excludeCategories?.length || filters.categories?.length) {
    const itemCatToken = catKey || UNSORTED_CATEGORY_KEY;
    if (filters.excludeCategories?.length && filters.excludeCategories.includes(itemCatToken)) return false;
    if (filters.categories?.length && !filters.categories.includes(itemCatToken)) return false;
  }

  // 穿戴部位（排除优先，包含为多选 OR，同时匹配部位 ID 与显示名称以兼容跨柜同名部位）
  if (filters.excludeWearSlots?.length || filters.wearSlots?.length) {
    const itemSlot = typeof item.wearSlot === 'string' ? item.wearSlot : '';
    const itemSlotLabel = itemSlot && helpers.slotLabel ? helpers.slotLabel(itemSlot, item.wardrobeId) : '';
    const matchesSlot = token => token === itemSlot || (itemSlotLabel && token === itemSlotLabel);
    if (filters.excludeWearSlots?.length && filters.excludeWearSlots.some(matchesSlot)) return false;
    if (filters.wearSlots?.length && !filters.wearSlots.some(matchesSlot)) return false;
  }

  // 标签包含与排除
  const itemTagsFolded = new Set(
    (Array.isArray(item.tags) ? item.tags : [])
      .map(t => foldText(String(t ?? '').trim().replace(/^(?:#\s*)+/, '')))
      .filter(Boolean),
  );
  if (filters.excludeTags?.length) {
    for (const tag of filters.excludeTags) {
      if (itemTagsFolded.has(foldText(tag))) return false;
    }
  }
  if (filters.tags?.length) {
    if (filters.tagMode === 'any') {
      if (!filters.tags.some(tag => itemTagsFolded.has(foldText(tag)))) return false;
    } else {
      if (!filters.tags.every(tag => itemTagsFolded.has(foldText(tag)))) return false;
    }
  }

  // 关键词（空格分词 AND，匹配标题、描述或标签）
  if (filters.query) {
    const terms = foldText(filters.query).split(/\s+/u).filter(Boolean);
    if (terms.length) {
      const hay = foldText([
        item.title || '',
        item.desc || '',
        ...(Array.isArray(item.tags) ? item.tags : []),
      ].join(' '));
      if (!terms.every(term => hay.includes(term))) return false;
    }
  }

  return true;
}

/**
 * 将当前画廊筛选条件捕获为自动衣柜筛选规则草稿。
 * @param {object} criteria 画廊当前筛选条件。
 * @param {string} sourceScope 来源衣柜范围 ID。
 * @param {(slot: string) => string} [resolveSlotToken] 将画廊部位筛选值转换为可保存标记。
 * @returns {object} 可直接用于新建自动衣柜的 `sourceScope` + `filters`。
 */
export function captureSmartFiltersFromCriteria(criteria, sourceScope = ALL_WARDROBES_SCOPE, resolveSlotToken) {
  const quick = VALID_SMART_QUICKS.has(criteria?.quick) ? criteria.quick : 'all';
  const partStatus = PART_STATUS_VALUES.has(criteria?.partStatus) ? criteria.partStatus : 'all';
  const ratings = (Array.isArray(criteria?.ratings) ? criteria.ratings : [])
    .map(r => (r === null || r === '' ? UNRATED_FILTER_KEY : r))
    .filter(r => VALID_SMART_RATINGS.has(r));

  const categories = [];
  if (criteria?.category === null) categories.push(UNSORTED_CATEGORY_KEY);
  else if (typeof criteria?.category === 'string' && criteria.category.trim()) categories.push(criteria.category.trim());

  const wearSlots = [];
  if (typeof criteria?.wearSlot === 'string' && criteria.wearSlot.trim()) {
    const rawSlot = criteria.wearSlot.trim();
    const token = resolveSlotToken ? resolveSlotToken(rawSlot) : rawSlot;
    if (token) wearSlots.push(token);
  }

  const sourceWardrobes = typeof criteria?.sourceWardrobeId === 'string' && criteria.sourceWardrobeId.trim()
    ? [criteria.sourceWardrobeId.trim()]
    : [];

  const tags = normalizeFilterStrings(criteria?.tags, true);
  const query = typeof criteria?.query === 'string' ? criteria.query.trim() : '';

  return {
    sourceScope: sourceScope || ALL_WARDROBES_SCOPE,
    filters: {
      quick,
      partStatus,
      sourceWardrobes,
      excludeSourceWardrobes: [],
      ratings: [...new Set(ratings)],
      excludeRatings: [],
      categories,
      excludeCategories: [],
      wearSlots,
      excludeWearSlots: [],
      tags,
      tagMode: 'all',
      excludeTags: [],
      query,
    },
  };
}

/**
 * 将画廊内叠加的新筛选条件合并进已有自动衣柜，用于「更新当前自动衣柜」。
 * @param {object} existingSmart 已有自动衣柜。
 * @param {object} criteria 当前画廊附加筛选。
 * @param {(slot: string) => string} [resolveSlotToken] 部位标记解析器。
 * @returns {object} 合并后的新自动衣柜副本。
 */
export function mergeSmartFiltersWithCriteria(existingSmart, criteria, resolveSlotToken) {
  const base = existingSmart.filters ?? createDefaultSmartFilters();
  const captured = captureSmartFiltersFromCriteria(criteria, existingSmart.sourceScope, resolveSlotToken).filters;
  const nextSources = captured.sourceWardrobes.length ? captured.sourceWardrobes : (base.sourceWardrobes ?? []);
  const nextSourceSet = new Set(nextSources);
  const nextRatings = captured.ratings.length ? captured.ratings : base.ratings;
  const nextRatingSet = new Set(nextRatings);
  const nextCategories = captured.categories.length ? captured.categories : base.categories;
  const nextCategorySet = new Set(nextCategories);
  const nextWearSlots = captured.wearSlots.length ? captured.wearSlots : base.wearSlots;
  const nextWearSlotSet = new Set(nextWearSlots);
  const nextTags = normalizeFilterStrings([...base.tags, ...captured.tags], true);
  const capturedTagFolded = new Set(captured.tags.map(t => foldText(t)));

  return normalizeSmartWardrobe({
    ...existingSmart,
    filters: {
      quick: captured.quick !== 'all' ? captured.quick : base.quick,
      partStatus: captured.partStatus !== 'all' ? captured.partStatus : (base.partStatus || 'all'),
      sourceWardrobes: nextSources,
      excludeSourceWardrobes: (base.excludeSourceWardrobes ?? []).filter(id => !nextSourceSet.has(id)),
      ratings: nextRatings,
      excludeRatings: (base.excludeRatings ?? []).filter(r => !nextRatingSet.has(r)),
      categories: nextCategories,
      excludeCategories: (base.excludeCategories ?? []).filter(c => !nextCategorySet.has(c)),
      wearSlots: nextWearSlots,
      excludeWearSlots: (base.excludeWearSlots ?? []).filter(s => !nextWearSlotSet.has(s)),
      tags: nextTags,
      tagMode: base.tagMode,
      excludeTags: (base.excludeTags ?? []).filter(t => !capturedTagFolded.has(foldText(t))),
      query: captured.query || base.query,
    },
  });
}

/**
 * 生成用于列表展示的简洁中文条件摘要。
 * @param {object} smart 自动衣柜记录。
 * @param {{ slotName?: (id: string) => string }} [helpers] 可选部位名称解析器。
 * @returns {string[]} 摘要标签列表。
 */
export function summarizeSmartWardrobe(smart, helpers = {}) {
  const f = smart?.filters ?? createDefaultSmartFilters();
  const chips = [];
  const quickLabels = { candidate: '候选服饰', recent: '最近使用', unsorted: '待整理', favorite: '常用收藏' };
  if (f.quick && f.quick !== 'all' && quickLabels[f.quick]) chips.push(quickLabels[f.quick]);
  const partStatusLabels = {
    structured: '已有【部位】',
    single_only: '仅单品部位',
    missing: '缺【部位】标记',
    no_bracket: '无【部位】标记',
  };
  if (f.partStatus && f.partStatus !== 'all' && partStatusLabels[f.partStatus]) chips.push(partStatusLabels[f.partStatus]);
  if (f.sourceWardrobes?.length) {
    chips.push(`来源 ${f.sourceWardrobes.map(id => helpers.wardrobeName?.(id) || id).join('/')}`);
  }
  if (f.excludeSourceWardrobes?.length) {
    chips.push(`排除来源 ${f.excludeSourceWardrobes.map(id => helpers.wardrobeName?.(id) || id).join('/')}`);
  }
  if (f.ratings?.length) {
    chips.push(f.ratings.map(r => (r === UNRATED_FILTER_KEY ? '未分级' : r)).join('/'));
  }
  if (f.excludeRatings?.length) {
    chips.push(`排除 ${f.excludeRatings.map(r => (r === UNRATED_FILTER_KEY ? '未分级' : r)).join('/')}`);
  }
  if (f.categories?.length) {
    chips.push(f.categories.map(c => (c === UNSORTED_CATEGORY_KEY ? '待整理' : c)).join('/'));
  }
  if (f.excludeCategories?.length) {
    chips.push(`排除 ${f.excludeCategories.map(c => (c === UNSORTED_CATEGORY_KEY ? '待整理' : c)).join('/')}`);
  }
  if (f.wearSlots?.length) {
    chips.push(f.wearSlots.map(s => helpers.slotName?.(s) || s).join('/'));
  }
  if (f.excludeWearSlots?.length) {
    chips.push(`排除 ${f.excludeWearSlots.map(s => helpers.slotName?.(s) || s).join('/')}`);
  }
  if (f.tags?.length) {
    const joiner = f.tagMode === 'any' ? ' 或 ' : ' ';
    chips.push(f.tags.map(t => `#${t}`).join(joiner));
  }
  if (f.excludeTags?.length) {
    chips.push(`排除 ${f.excludeTags.map(t => `#${t}`).join(' ')}`);
  }
  if (f.query) chips.push(`含「${f.query}」`);
  return chips;
}
