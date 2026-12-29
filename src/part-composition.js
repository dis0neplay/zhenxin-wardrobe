/**
 * 结构化部件组合协议纯函数核心。
 * 统一「AI 视觉解析 ↔ 整套拆分 ↔ 全身搭配台/选衣器」三方对 `【部位】` 标记的解析、
 * 槽位映射、匹配筛选与双向描述合成，兼容无 `extra.outfitParts` 的旧版服饰卡。
 */

export const PART_HEADING_RE = /【([^【】\r\n]+)】/g;
/** 严格标记名称：1~8 个有效汉字/字母/数字，禁止空白、标点及长说明性标题。 */
const VALID_PART_LABEL_RE = /^[\p{Script=Han}A-Za-z0-9]{1,8}$/u;
/** 合法标记前导字符：仅允许位于文本开头、行首，或空白/换行/句末标点之后。 */
const VALID_HEADING_PREDECESSOR_RE = /[\s。！？；.!?;]/;
/** 空壳占位正文（去首尾标点后忽略大小写比对）。 */
const STRICT_PLACEHOLDER_BODY_RE = /^(?:无|暂无|没有|无此部位|略|同上|待补|待补充|待完善|未指定|未知|不适用|n\/a|none|null|-+|—+|\.+)$/i;
/** 有效中文/字母/数字字符计数，严格要求至少 2 个实质字符。 */
const MEANINGFUL_CHARS_RE = /[\p{Script=Han}A-Za-z0-9]/gu;
/** 剥离正文前导分隔符（冒号、破折号、空白）。 */
const LEADING_SEP_RE = /^[:：\-—\s]+/;
/** 剥离占位比较用的首尾标点。 */
const EDGE_PUNCT_RE = /^[。，、；：,.!?;:()（）[\]【】"'“”‘’\s]+|[。，、；：,.!?;:()（）[\]【】"'“”‘’\s]+$/g;

/** 搭配台默认 8 槽位 ID / 名称到标准部位键的映射。 */
export const DEFAULT_SLOT_TO_PART_KEY = new Map([
  ['s1', 'outer'], ['外套', 'outer'],
  ['s2', 'top'], ['上装', 'top'],
  ['s3', 'bottom'], ['下装', 'bottom'],
  ['s4', 'dress'], ['连身', 'dress'],
  ['s5', 'inner'], ['内衣', 'inner'],
  ['s6', 'socks'], ['袜品', 'socks'],
  ['s7', 'shoes'], ['鞋履', 'shoes'],
  ['s8', 'accessory'], ['配饰', 'accessory'],
]);

/** 细分饰品部位归并兼容到搭配台「配饰」槽。 */
export const PART_KEY_COMPAT_GROUP = new Map([
  ['head', 'accessory'],
  ['neck', 'accessory'],
  ['hand', 'accessory'],
  ['waist', 'accessory'],
]);

/** 严格穿戴部位别名映射表（仅保留明确穿戴部位词，排除易混用的普通单品名词）。 */
export const PART_LABEL_ALIASES = new Map([
  ['外套', 'outer'], ['外搭', 'outer'],
  ['上装', 'top'], ['上衣', 'top'], ['内搭', 'top'],
  ['下装', 'bottom'], ['裤装', 'bottom'], ['裙装', 'bottom'],
  ['连身', 'dress'], ['连身衣', 'dress'], ['连衣裙', 'dress'],
  ['内衣', 'inner'], ['文胸', 'inner'], ['内裤', 'inner'],
  ['袜品', 'socks'], ['袜子', 'socks'], ['袜', 'socks'],
  ['鞋履', 'shoes'], ['鞋子', 'shoes'], ['鞋', 'shoes'],
  ['头部', 'head'], ['头饰', 'head'],
  ['颈部', 'neck'], ['颈饰', 'neck'],
  ['手部', 'hand'], ['手饰', 'hand'],
  ['腰部', 'waist'], ['腰饰', 'waist'],
  ['配饰', 'accessory'], ['饰品', 'accessory'], ['腿饰', 'accessory'],
]);

function cleanPartBody(raw) {
  return String(raw ?? '').trim().replace(LEADING_SEP_RE, '').trim();
}

function isValidStrictPartBody(text) {
  const cleaned = cleanPartBody(text);
  if (!cleaned) return false;
  const bare = cleaned.replace(EDGE_PUNCT_RE, '').trim();
  if (!bare || STRICT_PLACEHOLDER_BODY_RE.test(bare)) return false;
  const meaningful = bare.match(MEANINGFUL_CHARS_RE);
  return Boolean(meaningful && meaningful.length >= 2);
}

function isValidHeadingPosition(description, index) {
  if (index === 0) return true;
  return VALID_HEADING_PREDECESSOR_RE.test(description[index - 1]);
}

function fold(raw) {
  return String(raw ?? '').normalize('NFKC').trim().toLowerCase();
}

/**
 * 解析部位显示名对应的标准部位键。
 * @param {string} label 标记名称或槽位名称。
 * @param {(name: string) => string} [slotResolver] 可选的宿主部位索引解析器。
 * @returns {string}
 */
export function resolvePartKey(label, slotResolver) {
  const key = fold(label);
  if (!key) return '';
  const fromHost = slotResolver?.(key);
  if (fromHost) return fromHost;
  if (PART_LABEL_ALIASES.has(key)) return PART_LABEL_ALIASES.get(key);
  if (DEFAULT_SLOT_TO_PART_KEY.has(key)) return DEFAULT_SLOT_TO_PART_KEY.get(key);
  return '';
}

/**
 * 解析服饰描述文本内所有 `【标记】正文` 片段（遇到 `【复刻补全】` 截断）。
 * 默认启用严格模式，必须同时满足：位置合法、标记名简短规范、命中标准/已配置部位键、正文实质有效。
 * @param {string} description 服饰主描述。
 * @param {(name: string) => string} [slotResolver] 可选的部位名->键解析函数。
 * @param {{ strict?: boolean }} [options] 是否启用严格校验（默认 `true`）。
 * @returns {{ label: string, slot: string, text: string }[]}
 */
export function parseBracketParts(description, slotResolver, { strict = true } = {}) {
  if (typeof description !== 'string' || !description.includes('【')) return [];
  const headings = Array.from(description.matchAll(PART_HEADING_RE));
  const parts = [];
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    const label = heading[1].trim();
    if (!label) continue;
    if (label === '复刻补全') break;
    const rawText = description.slice(heading.index + heading[0].length, headings[i + 1]?.index);
    const text = cleanPartBody(rawText);
    const slot = resolvePartKey(label, slotResolver);
    if (strict) {
      if (!isValidHeadingPosition(description, heading.index)) continue;
      if (!VALID_PART_LABEL_RE.test(label)) continue;
      if (!slot) continue;
      if (!isValidStrictPartBody(text)) continue;
    } else if (!text) {
      continue;
    }
    parts.push({ label, slot, text });
  }
  return parts;
}

/**
 * 校验并规范化存档中的 `extra.outfitParts` 数组。
 * 默认严格校验：必须具备合法部位键与实质有效正文，防止脏数据绕过筛选。
 * @param {unknown} raw 原始数组。
 * @param {{ strict?: boolean, slotResolver?: (name: string) => string }} [options] 校验选项。
 * @returns {{ label: string, slot: string, text: string }[]}
 */
export function normalizeOutfitParts(raw, { strict = true, slotResolver } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const part of raw) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const label = typeof part.label === 'string' ? part.label.trim() : '';
    const text = cleanPartBody(part.text);
    const rawSlot = typeof part.slot === 'string' ? part.slot.trim() : '';
    const slot = rawSlot || resolvePartKey(label, slotResolver);
    if (!label || !text) continue;
    if (strict) {
      if (!VALID_PART_LABEL_RE.test(label)) continue;
      if (!slot) continue;
      if (!isValidStrictPartBody(text)) continue;
    }
    out.push({ label, slot, text });
  }
  return out;
}

/**
 * 统一读取任意服饰卡的结构化部件清单，兼容旧版无 `outfitParts` 的卡片。
 * @param {object} item 服饰记录。
 * @param {(name: string) => string} [slotResolver] 宿主部位名->键解析器。
 * @param {(slotKey: string, wardrobeId?: string) => string} [slotLabelFn] 部位键->显示名解析器。
 * @returns {{ label: string, slot: string, text: string }[]}
 */
export function resolveItemParts(item, slotResolver, slotLabelFn) {
  if (!item || typeof item !== 'object') return [];
  const saved = normalizeOutfitParts(item.extra?.outfitParts, { strict: true, slotResolver });
  if (saved.length) return saved;
  const legacySplit = normalizeOutfitParts(item.extra?.outfitSplitParts, { strict: true, slotResolver });
  if (legacySplit.length) return legacySplit;
  if (typeof item.desc === 'string' && item.desc.includes('【')) {
    const parsed = parseBracketParts(item.desc, slotResolver, { strict: true });
    if (parsed.length) return parsed;
  }
  const slot = typeof item.wearSlot === 'string' ? item.wearSlot.trim() : '';
  if (slot && slot !== 'outfit' && slot !== 'pending') {
    const label = slotLabelFn?.(slot, item.wardrobeId) || slot;
    return [{ label, slot, text: typeof item.desc === 'string' ? item.desc.trim() : '' }];
  }
  return [];
}

/**
 * 判断两个部位键是否相等或兼容（例如 `head`/`neck`/`hand`/`waist` 兼容到 `accessory`）。
 * @param {string} partSlot 部件部位键。
 * @param {string} targetSlot 目标槽位部位键。
 * @returns {boolean}
 */
export function isCompatiblePartSlot(partSlot, targetSlot) {
  if (!partSlot || !targetSlot) return false;
  if (partSlot === targetSlot) return true;
  if (targetSlot === 'accessory' && PART_KEY_COMPAT_GROUP.get(partSlot) === 'accessory') return true;
  return false;
}

/**
 * 判断单张服饰卡（单品或多部件套装）是否包含目标槽位对应的部件。
 * @param {object} item 服饰记录。
 * @param {string} targetPartKey 目标标准部位键（如 `outer`）。
 * @param {string} targetSlotName 目标槽位显示名（如 `外套` 或自定义 `披风`）。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @param {(slotKey: string, wardrobeId?: string) => string} [slotLabelFn] 部位显示名函数。
 * @returns {boolean}
 */
export function itemMatchesTargetSlot(item, targetPartKey, targetSlotName, slotResolver, slotLabelFn) {
  const parts = resolveItemParts(item, slotResolver, slotLabelFn);
  if (!parts.length) return false;
  const targetNameFold = fold(targetSlotName);
  const resolvedTargetKey = targetPartKey || resolvePartKey(targetSlotName, slotResolver);
  return parts.some(part => {
    const pSlot = part.slot || resolvePartKey(part.label, slotResolver);
    if (resolvedTargetKey && isCompatiblePartSlot(pSlot, resolvedTargetKey)) return true;
    if (targetNameFold && fold(part.label) === targetNameFold) return true;
    return false;
  });
}

/**
 * 判断服饰卡是否未完善 `【部位】` 标记（用于「未标记（待补全）」筛选）。
 * 与画廊「未完善【部位】」及一键识图缺标专补口径一致：缺少严格有效 `【部位】` 标记（含纯图卡、旧纯文本卡、噪声括号卡、以及仅设单品 `wearSlot` 但无 `【部位】` 的卡片）均判定为未标记。
 * @param {object} item 服饰记录。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @returns {boolean}
 */
export function isItemUnmarked(item, slotResolver) {
  return getItemPartStatus(item, slotResolver) !== 'structured';
}

/** 合法的部位标记状态筛选项。 */
export const PART_STATUS_VALUES = new Set(['all', 'structured', 'single_only', 'missing', 'no_bracket']);

/**
 * 自动判断服饰卡当前的【部位】标记状态（老卡无需重存即可精准区分）：
 * - `'structured'`：已具备 `extra.outfitParts`、`extra.outfitSplitParts` 或 `desc` 内有效 `【部位】` 片段；
 * - `'single_only'`：仅具备单品 `wearSlot`（无多部位 `【…】` 标记）；
 * - `'missing'`：既无 `【部位】` 标记，也无单品部位（纯图卡或仅有纯文本描述的旧整套卡）。
 * @param {object} item 服饰记录。
 * @param {(name: string) => string} [slotResolver] 宿主部位名->键解析器。
 * @returns {'structured'|'single_only'|'missing'}
 */
export function getItemPartStatus(item, slotResolver) {
  if (!item || typeof item !== 'object') return 'missing';
  if (normalizeOutfitParts(item.extra?.outfitParts, { strict: true, slotResolver }).length > 0) return 'structured';
  if (normalizeOutfitParts(item.extra?.outfitSplitParts, { strict: true, slotResolver }).length > 0) return 'structured';
  if (typeof item.desc === 'string' && item.desc.includes('【') && parseBracketParts(item.desc, slotResolver, { strict: true }).length > 0) {
    return 'structured';
  }
  const slot = typeof item.wearSlot === 'string' ? item.wearSlot.trim() : '';
  if (slot && slot !== 'outfit' && slot !== 'pending') return 'single_only';
  return 'missing';
}

/**
 * 按「部位标记状态」筛选项判断服饰是否命中。
 * @param {object} item 服饰记录。
 * @param {string} partStatus `'all' | 'structured' | 'single_only' | 'missing' | 'no_bracket'`。
 * @param {(name: string) => string} [slotResolver] 宿主部位名->键解析器。
 * @returns {boolean}
 */
export function matchesPartStatusFilter(item, partStatus, slotResolver) {
  if (!partStatus || partStatus === 'all') return true;
  const status = getItemPartStatus(item, slotResolver);
  if (partStatus === 'no_bracket') return status !== 'structured';
  return status === partStatus;
}

/**
 * 将选中的多个部件映射到搭配台现有槽位（精准匹配优先，其次兼容归并到配饰槽）。
 * @param {{ label: string, slot: string, text: string }[]} parts 选中的部件数组。
 * @param {{ id: string, name: string }[]} slotsList 当前搭配台槽位列表。
 * @param {{ allowCreate?: boolean, slotResolver?: (name: string) => string }} [options] 选项。
 * @returns {{ assignments: { slotId: string, slotName: string, part: object, isNewSlot: boolean }[], unmatched: object[] }}
 */
export function mapPartsToMatrixSlots(parts, slotsList, { allowCreate = false, slotResolver } = {}) {
  const assignments = [];
  const unmatched = [];
  const usedSlotIds = new Set();

  const slotEntries = (slotsList ?? []).map(s => ({
    ...s,
    foldedName: fold(s.name),
    partKey: DEFAULT_SLOT_TO_PART_KEY.get(s.id) || DEFAULT_SLOT_TO_PART_KEY.get(fold(s.name)) || resolvePartKey(s.name, slotResolver),
  }));

  for (const part of parts ?? []) {
    const partKey = part.slot || resolvePartKey(part.label, slotResolver);
    const labelFold = fold(part.label);

    // 1. 名称精确匹配（优先未被占用的）
    let target = slotEntries.find(s => !usedSlotIds.has(s.id) && s.foldedName === labelFold)
      ?? slotEntries.find(s => s.foldedName === labelFold);

    // 2. 标准部位键精确匹配
    if (!target && partKey) {
      target = slotEntries.find(s => !usedSlotIds.has(s.id) && s.partKey === partKey)
        ?? slotEntries.find(s => s.partKey === partKey);
    }

    // 3. 兼容归并（如 head/neck/hand/waist -> accessory）
    if (!target && partKey) {
      target = slotEntries.find(s => !usedSlotIds.has(s.id) && isCompatiblePartSlot(partKey, s.partKey))
        ?? slotEntries.find(s => isCompatiblePartSlot(partKey, s.partKey));
    }

    if (target) {
      usedSlotIds.add(target.id);
      assignments.push({ slotId: target.id, slotName: target.name, part, isNewSlot: false });
    } else if (allowCreate) {
      assignments.push({ slotId: '', slotName: part.label, part, isNewSlot: true });
    } else {
      unmatched.push(part);
    }
  }
  return { assignments, unmatched };
}

/**
 * 将搭配台槽位按标准 `【槽位名】描述` 格式合成为套装描述。
 * @param {Iterable<{ id: string, name: string, itemId: string|null, partLabel?: string, text?: string }>} slots 槽位列表。
 * @param {Map<string, object>} itemsById 全量服饰索引。
 * @returns {string}
 */
export function formatMatrixSlotsToDescription(slots, itemsById) {
  const lines = [];
  for (const slot of slots ?? []) {
    const item = slot.itemId ? itemsById?.get?.(slot.itemId) : undefined;
    const text = typeof slot.text === 'string' && slot.text.trim()
      ? slot.text.trim()
      : (item ? (item.desc?.trim() || item.title?.trim() || '') : '');
    if (!item && !text) continue;
    lines.push(`【${slot.name}】${text}`);
  }
  return lines.join('\n');
}

/**
 * 将同一次分配中命中同一个已有槽位的多项部件保序聚合，避免后写覆盖先写（如「头部」+「颈部」同时归入「配饰」槽）。
 * `isNewSlot === true` 的条目保持原样独立。
 * @param {{ slotId: string, slotName: string, part: { label: string, slot: string, text: string }, isNewSlot: boolean }[]} assignments `mapPartsToMatrixSlots()` 返回值。
 * @returns {{ slotId: string, slotName: string, isNewSlot: boolean, partLabel: string, text: string, parts: { label: string, slot: string, text: string }[] }[]}
 */
export function mergeSlotAssignments(assignments) {
  const result = [];
  const bySlotId = new Map();
  for (const entry of assignments ?? []) {
    if (!entry?.part) continue;
    if (entry.isNewSlot || !entry.slotId) {
      result.push({
        slotId: entry.slotId || '',
        slotName: entry.slotName || entry.part.label || '',
        isNewSlot: Boolean(entry.isNewSlot),
        partLabel: entry.part.label || '',
        text: entry.part.text || '',
        parts: [entry.part],
      });
      continue;
    }
    let group = bySlotId.get(entry.slotId);
    if (!group) {
      group = {
        slotId: entry.slotId,
        slotName: entry.slotName || '',
        isNewSlot: false,
        partLabel: '',
        text: '',
        parts: [],
      };
      bySlotId.set(entry.slotId, group);
      result.push(group);
    }
    group.parts.push(entry.part);
  }
  for (const group of bySlotId.values()) {
    if (group.parts.length === 1) {
      group.partLabel = group.parts[0].label || '';
      group.text = group.parts[0].text || '';
    } else {
      const labels = [...new Set(group.parts.map(p => p.label).filter(Boolean))];
      group.partLabel = labels.join(' / ');
      group.text = group.parts.map(p => (p.label ? `${p.label}：${p.text}` : p.text)).filter(Boolean).join('；');
    }
  }
  return result;
}

/**
 * 将用户在右侧手动编辑的 `【槽位名】描述` 反向同步到对应槽位的 `text` 字段。
 * 同槽多部位归并写入，返回实际更新的槽位数。
 * @param {string} description 右侧套装描述文本。
 * @param {{ id: string, name: string, partLabel?: string, text?: string }[]} slots 槽位对象数组（原地更新）。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @returns {{ updatedCount: number, unmatched: { label: string, slot: string, text: string }[] }}
 */
export function syncDescriptionToMatrixSlots(description, slots, slotResolver) {
  const parts = parseBracketParts(description, slotResolver);
  if (!parts.length) return { updatedCount: 0, unmatched: [] };
  const { assignments, unmatched } = mapPartsToMatrixSlots(parts, slots, { allowCreate: false, slotResolver });
  const merged = mergeSlotAssignments(assignments);
  const slotMap = new Map(slots.map(s => [s.id, s]));
  let updatedCount = 0;
  for (const entry of merged) {
    if (entry.isNewSlot) continue;
    const slot = slotMap.get(entry.slotId);
    if (!slot) continue;
    slot.partLabel = entry.partLabel;
    slot.text = entry.text;
    updatedCount++;
  }
  return { updatedCount, unmatched };
}

/**
 * 统一格式化画廊卡面与选衣器卡面的【部位】底部深色条三态文案，绝不使用 `+N` 截断。
 * - `structured`：严格解析部位名去重按序以 ` · ` 连接
 * - `single_only`：`未完善【部位】 · 部位名`（警示态）
 * - `missing`：`未完善【部位】`（警示态）
 * @param {object} item 服饰记录。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @param {(slotKey: string, wardrobeId?: string) => string} [slotLabelFn] 部位显示名函数。
 * @returns {{ status: 'structured'|'single_only'|'missing', text: string, title: string, isMissing: boolean }}
 */
export function formatPartBadgeSummary(item, slotResolver, slotLabelFn) {
  const status = getItemPartStatus(item, slotResolver);
  if (status === 'structured') {
    const parts = resolveItemParts(item, slotResolver, slotLabelFn);
    const labels = [...new Set(parts.map(p => p.label).filter(Boolean))];
    return {
      status,
      text: labels.join(' · '),
      title: labels.map(l => `【${l}】`).join(' '),
      isMissing: false,
    };
  }
  if (status === 'single_only') {
    const slotKey = typeof item?.wearSlot === 'string' ? item.wearSlot.trim() : '';
    const label = slotLabelFn?.(slotKey, item?.wardrobeId) || slotKey;
    const text = label ? `未完善【部位】 · ${label}` : '未完善【部位】';
    return { status, text, title: text, isMissing: true };
  }
  return {
    status: 'missing',
    text: '未完善【部位】',
    title: '未完善【部位】',
    isMissing: true,
  };
}

/** 搭配台整套 AI 视觉合成约束规则，确保模型严格按槽位与参考图归属组合输出。 */
export const MATRIX_OUTFIT_SYNTHESIS_RULE = '本次为搭配台整套合成任务，优先级高于预设中的单卡规则：\n'
  + '1. 严格以「搭配槽位清单」为准，仅描写清单内列出的槽位。若某张参考图标注为「供【外套】【上装】参考」，只能提取该图中对应的这些部位，严禁混入参考图里未分配给该图的其他衣物。\n'
  + '2. 清单内已有「槽位描述」的槽位请保留核心款式、色彩、材质并与其他槽位协调融合；缺少「槽位描述」的槽位请结合对应参考图补全。\n'
  + '3. description 字段请输出「首段不带方括号的整体穿搭总述 + 换行逐槽位【槽位名】细节描述」，覆盖清单内全部槽位；prompt 字段请合成整套连贯的生图提示词。';

/**
 * 构建搭配台整套 AI 视觉工坊的精确上下文：
 * - 只取每个槽位实际选中的 `slot.text`（仅当为空且原卡无【部位】结构时回退纯文本 `item.desc`），绝不混入原卡其他未选中部位；
 * - 对所有参考图去重，并聚合标注每张图服务的槽位（例如 `图1（供【外套】【上装】参考）`）。
 * @param {Iterable<{ id?: string, name: string, itemId?: string|null, partLabel?: string, text?: string }>} slotsIterable 搭配台槽位列表。
 * @param {Map<string, object>} itemsById 全量服饰索引。
 * @param {(item: object) => (Blob|string)[]} [getItemImagesFn] 获取某件服饰参考图数组的函数。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @returns {{ slotEntries: object[], images: { label: string, source: Blob|string }[], hasTextContext: boolean }}
 */
export function buildMatrixVisionContext(slotsIterable, itemsById, getItemImagesFn, slotResolver) {
  const rawSlots = [];
  const sourceOrder = [];
  const sourceToSlots = new Map();

  for (const slot of slotsIterable ?? []) {
    const item = slot.itemId ? itemsById?.get?.(slot.itemId) : undefined;
    const rawSlotText = typeof slot.text === 'string' ? slot.text.trim() : '';
    let slotDesc = rawSlotText;
    if (!slotDesc && item && getItemPartStatus(item, slotResolver) !== 'structured') {
      const itemDesc = typeof item.desc === 'string' ? item.desc.trim() : '';
      if (itemDesc && !itemDesc.includes('【')) slotDesc = itemDesc;
    }
    if (!item && !slotDesc) continue;

    const assignedRefs = [];
    if (item && typeof getItemImagesFn === 'function') {
      for (const source of getItemImagesFn(item) ?? []) {
        if (!source) continue;
        if (!sourceToSlots.has(source)) {
          sourceToSlots.set(source, new Set());
          sourceOrder.push(source);
        }
        sourceToSlots.get(source).add(slot.name);
        assignedRefs.push(source);
      }
    }

    rawSlots.push({
      slotName: slot.name,
      partLabel: slot.partLabel || slot.name,
      itemTitle: item?.title || '',
      slotDesc,
      assignedRefs,
    });
  }

  const sourceLabelMap = new Map();
  const images = sourceOrder.map((source, index) => {
    const idx = index + 1;
    const slotTags = [...sourceToSlots.get(source)].map(name => `【${name}】`).join('');
    const label = `图${idx}（供${slotTags}参考）`;
    sourceLabelMap.set(source, `图${idx}`);
    return { label, source };
  });

  const slotEntries = rawSlots.map(entry => ({
    槽位: entry.slotName,
    部位标记: entry.partLabel,
    服饰名称: entry.itemTitle || undefined,
    槽位描述: entry.slotDesc || undefined,
    参考图: entry.assignedRefs.length ? [...new Set(entry.assignedRefs.map(src => sourceLabelMap.get(src)))] : undefined,
  }));

  const hasTextContext = slotEntries.some(entry => Boolean(entry.槽位描述));
  return { slotEntries, images, hasTextContext };
}

/**
 * 解析搭配台槽位对应的标准部位键。
 * @param {{ id?: string, name?: string }} slot 槽位对象。
 * @param {(name: string) => string} [slotResolver] 宿主部位名->键解析器。
 * @returns {string}
 */
function resolveMatrixSlotPartKey(slot, slotResolver) {
  const name = typeof slot?.name === 'string' ? slot.name : '';
  return DEFAULT_SLOT_TO_PART_KEY.get(slot?.id)
    || DEFAULT_SLOT_TO_PART_KEY.get(fold(name))
    || resolvePartKey(name, slotResolver);
}

/**
 * 从单张服饰卡中按「精确部位名 → 精确标准部位键 → 兼容归并部位键」查找首个匹配目标槽位的部件。
 * @param {object} item 服饰记录。
 * @param {string} targetPartKey 目标标准部位键。
 * @param {string} targetSlotName 目标槽位显示名。
 * @param {(name: string) => string} [slotResolver] 部位解析器。
 * @param {(slotKey: string, wardrobeId?: string) => string} [slotLabelFn] 部位显示名函数。
 * @returns {{ label: string, slot: string, text: string }|null}
 */
export function findMatchingPartForSlot(item, targetPartKey, targetSlotName, slotResolver, slotLabelFn) {
  const parts = resolveItemParts(item, slotResolver, slotLabelFn);
  if (!parts.length) return null;
  const targetNameFold = fold(targetSlotName);
  const resolvedTargetKey = targetPartKey || resolvePartKey(targetSlotName, slotResolver);

  if (targetNameFold) {
    const byName = parts.find(part => fold(part.label) === targetNameFold);
    if (byName) return byName;
  }
  if (resolvedTargetKey) {
    const byKey = parts.find(part => (part.slot || resolvePartKey(part.label, slotResolver)) === resolvedTargetKey);
    if (byKey) return byKey;
    const byCompat = parts.find(part => isCompatiblePartSlot(part.slot || resolvePartKey(part.label, slotResolver), resolvedTargetKey));
    if (byCompat) return byCompat;
  }
  return null;
}

/**
 * 为单个搭配台槽位随机抽取一件匹配服饰及对应部件。
 * - `poolMode === 'marked'`（默认）：严格仅从已完善【部位】（`structured`）的服饰中匹配抽取；
 * - `poolMode === 'all'`：从全部服饰中抽取——已完善【部位】卡须命中槽位；未完善【部位】卡若带旧单品 `wearSlot`（非 `outfit`/`pending`）则按兼容部位筛选，否则作为通用未标记卡纳入并标 `isUnmarked: true`。
 * 若候选数 ≥ 2 且指定了 `excludeItemId`，会优先避开当前已穿卡以保证重抽有变化。
 * @param {Iterable<object>} candidates 候选服饰列表。
 * @param {{ id?: string, name: string }} slot 目标槽位。
 * @param {{ excludeItemId?: string, poolMode?: 'marked'|'all', slotResolver?: (name: string) => string, slotLabelFn?: (slotKey: string, wardrobeId?: string) => string, rng?: () => number }} [options] 选项。
 * @returns {{ item: object, part: { label: string, slot: string, text: string }, isUnmarked: boolean }|null}
 */
export function pickRandomSlotCandidate(candidates, slot, {
  excludeItemId = '',
  poolMode = 'marked',
  slotResolver,
  slotLabelFn,
  rng = Math.random,
} = {}) {
  if (!slot) return null;
  const targetKey = resolveMatrixSlotPartKey(slot, slotResolver);
  const allowUnmarked = poolMode === 'all';
  const matches = [];
  for (const item of candidates ?? []) {
    if (!item || typeof item !== 'object') continue;
    const itemResolver = slotResolver ? name => slotResolver(name, item.wardrobeId) : undefined;
    const status = getItemPartStatus(item, itemResolver);
    if (status === 'structured') {
      const part = findMatchingPartForSlot(item, targetKey, slot.name, itemResolver, slotLabelFn);
      if (part) matches.push({ item, part, isUnmarked: false });
      continue;
    }
    if (!allowUnmarked) continue;
    if (status === 'single_only') {
      const itemSlot = typeof item.wearSlot === 'string' ? item.wearSlot.trim() : '';
      if (targetKey && !isCompatiblePartSlot(itemSlot, targetKey)) continue;
      matches.push({ item, part: { label: '', slot: '', text: '' }, isUnmarked: true });
    } else {
      matches.push({ item, part: { label: '', slot: '', text: '' }, isUnmarked: true });
    }
  }
  if (!matches.length) return null;
  const pool = excludeItemId && matches.length > 1
    ? matches.filter(entry => entry.item.id !== excludeItemId)
    : matches;
  const effectivePool = pool.length ? pool : matches;
  const idx = Math.min(effectivePool.length - 1, Math.max(0, Math.floor(rng() * effectivePool.length)));
  return effectivePool[idx];
}

/**
 * 为搭配台指定槽位（或全部槽位）智能随机抽选：
 * - 若传入非空 `selectedSlotIds`，仅对选中槽位抽选，未选中槽位保持不变；
 * - 仅当选中槽位同时包含「连身（dress）」与「上装（top）/下装（bottom）」且 `respectDressExclusivity` 为真时触发互斥；
 * - 支持 `poolMode: 'marked' | 'all'`，并在抽中未标记【部位】卡片时汇总到 `unmarkedPicks` 以便提醒补齐。
 * @param {Iterable<{ id: string, name: string, itemId?: string|null }>} slotsIterable 槽位列表。
 * @param {Iterable<object>} candidates 候选服饰列表。
 * @param {{ selectedSlotIds?: Iterable<string>|null, poolMode?: 'marked'|'all', slotResolver?: (name: string) => string, slotLabelFn?: (slotKey: string, wardrobeId?: string) => string, rng?: () => number, respectDressExclusivity?: boolean }} [options] 选项。
 * @returns {{ picks: Map<string, { itemId: string, partLabel: string, text: string, isUnmarked: boolean }>, skippedSlotIds: Set<string>, unmarkedPicks: { slotId: string, slotName: string, itemId: string, itemTitle: string }[], bodyMode: 'dress'|'separates'|'any', filledCount: number }}
 */
export function rollRandomMatrixOutfit(slotsIterable, candidates, {
  selectedSlotIds = null,
  poolMode = 'marked',
  slotResolver,
  slotLabelFn,
  rng = Math.random,
  respectDressExclusivity = true,
} = {}) {
  const slots = [...(slotsIterable ?? [])];
  const candidateList = [...(candidates ?? [])];
  const selectedSet = selectedSlotIds ? new Set([...selectedSlotIds].filter(Boolean)) : null;
  const slotMeta = slots
    .filter(slot => !selectedSet || selectedSet.has(slot.id))
    .map(slot => ({ slot, partKey: resolveMatrixSlotPartKey(slot, slotResolver) }));

  const hasMatchingForSlot = slot => Boolean(
    pickRandomSlotCandidate(candidateList, slot, { poolMode, slotResolver, slotLabelFn, rng: () => 0 }),
  );

  let bodyMode = 'any';
  if (respectDressExclusivity) {
    const dressSlots = slotMeta.filter(m => m.partKey === 'dress');
    const sepSlots = slotMeta.filter(m => m.partKey === 'top' || m.partKey === 'bottom');
    if (dressSlots.length && sepSlots.length) {
      const hasDress = dressSlots.some(m => hasMatchingForSlot(m.slot));
      const hasSep = sepSlots.some(m => hasMatchingForSlot(m.slot));
      if (hasDress && hasSep) {
        bodyMode = rng() < 0.5 ? 'dress' : 'separates';
      } else if (hasDress) {
        bodyMode = 'dress';
      } else if (hasSep) {
        bodyMode = 'separates';
      }
    }
  }

  const picks = new Map();
  const skippedSlotIds = new Set();
  const unmarkedPicks = [];
  for (const { slot, partKey } of slotMeta) {
    if (bodyMode === 'dress' && (partKey === 'top' || partKey === 'bottom')) {
      skippedSlotIds.add(slot.id);
      continue;
    }
    if (bodyMode === 'separates' && partKey === 'dress') {
      skippedSlotIds.add(slot.id);
      continue;
    }
    const picked = pickRandomSlotCandidate(candidateList, slot, {
      excludeItemId: slot.itemId || '',
      poolMode,
      slotResolver,
      slotLabelFn,
      rng,
    });
    if (!picked) continue;
    picks.set(slot.id, {
      itemId: picked.item.id,
      partLabel: picked.isUnmarked ? '' : (picked.part.label || slot.name),
      text: picked.isUnmarked ? '' : (picked.part.text || ''),
      isUnmarked: Boolean(picked.isUnmarked),
    });
    if (picked.isUnmarked) {
      unmarkedPicks.push({
        slotId: slot.id,
        slotName: slot.name,
        itemId: picked.item.id,
        itemTitle: picked.item.title || '未命名服饰',
      });
    }
  }

  return { picks, skippedSlotIds, unmarkedPicks, bodyMode, filledCount: picks.size };
}
