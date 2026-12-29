/**
 * 一键识图增强纯函数引擎。
 * 统一管理 9 项识别字段、风格与预设版本选择、附加识图要求、仅识别勾选队列筛选、
 * 预计件数预览、单次合并 JSON 请求构造以及结果校验与 `workshop` 补丁合并。
 */

import { getItemPartStatus, parseBracketParts } from './part-composition.js';

export const CLIPBOARD_ITEM_TITLE_DEFAULT = '粘贴的服饰';
const DEFAULT_BRACKET_PART_NAMES = ['外套', '上装', '下装', '连身', '内衣', '袜品', '鞋履', '头部', '颈部', '手部', '腰部', '配饰'];

/** 分组后的 9 项批量识别字段定义 */
export const BATCH_VISION_FIELD_GROUPS = [
  {
    id: 'basic',
    label: '基础属性',
    fields: [
      ['title', '服饰标题'],
      ['category', '服饰分类'],
      ['wearSlot', '部位分类'],
      ['rating', '尺度分级'],
      ['tags', '特征标签'],
    ],
  },
  {
    id: 'text',
    label: '文本与提示词',
    fields: [
      ['desc', '服饰描述'],
      ['prompt', '生图提示词'],
      ['moss', 'MOSS 提示词'],
      ['novelTags', 'NovelAI Tags'],
    ],
  },
];

export const BATCH_VISION_FIELDS = new Map(BATCH_VISION_FIELD_GROUPS.flatMap(group => group.fields));
export const BATCH_VISION_TEXT_FIELDS = new Set(['desc', 'prompt', 'moss', 'novelTags']);

/** 批量识图支持的生成风格选项 */
export const BATCH_VISION_STYLE_OPTIONS = [
  ['auto', '自动判断（单品 / 整套）'],
  ['item-description', '单品描述 Prompt'],
  ['outfit-description', '整套描述 Prompt'],
  ['moss', 'MOSS 中文生图提示词增强'],
  ['tags', 'NovelAI / SD 英文视觉特征 Tags'],
];

/** 风格值到 `settings.presetPrompts` 分组键的映射 */
export const STYLE_TO_PROMPT_GROUP = new Map([
  ['item-description', 'itemDescription'],
  ['outfit-description', 'outfitDescription'],
  ['moss', 'mossDescription'],
  ['tags', 'novelDescription'],
]);

const VALID_RATING_MAP = new Map([
  ['SFW', 'SFW'],
  ['R-15', 'R15'],
  ['R-18', 'R18'],
  ['R15', 'R15'],
  ['R18', 'R18'],
]);

/**
 * 解析某张卡片在本次批量识图中的实际生效风格。
 * @param {string} requestedStyle 用户选择的风格（`auto` 或具体风格键）。
 * @param {{ outfit: boolean, item: object, singleParts: Set<string> }} context 卡片上下文。
 * @returns {'item-description'|'outfit-description'|'moss'|'tags'}
 */
export function resolveEffectiveVisionStyle(requestedStyle, { outfit, item, singleParts }) {
  if (requestedStyle && requestedStyle !== 'auto' && STYLE_TO_PROMPT_GROUP.has(requestedStyle)) {
    return requestedStyle;
  }
  return !outfit && (singleParts.has(item.wearSlot) || item.workshop?.style === 'item-description')
    ? 'item-description'
    : 'outfit-description';
}

/**
 * 构造临时覆写当前风格激活预设版本的 `presetPrompts` 副本（绝不修改全局设置）。
 * @param {Record<string, { prompts: object[], activeId: string }>} presetPrompts 原设置分组。
 * @param {string} style 具体风格键。
 * @param {string} [promptPresetId] 用户临时选中的预设 ID。
 * @returns {Record<string, { prompts: object[], activeId: string }>}
 */
export function buildEffectivePresetPrompts(presetPrompts, style, promptPresetId) {
  const groupKey = STYLE_TO_PROMPT_GROUP.get(style);
  if (!groupKey || !promptPresetId || !presetPrompts?.[groupKey]) return presetPrompts;
  const group = presetPrompts[groupKey];
  if (!group.prompts?.some(entry => entry.id === promptPresetId)) return presetPrompts;
  return {
    ...presetPrompts,
    [groupKey]: { ...group, activeId: promptPresetId },
  };
}

/**
 * 读取指定风格下选中预设的正文口径（用于字段识图对齐文风）。
 * @param {Record<string, { prompts: object[], activeId: string }>} presetPrompts 预设分组。
 * @param {string} style 具体风格键。
 * @param {string} [promptPresetId] 可选临时预设 ID。
 * @returns {string}
 */
export function getActivePresetText(presetPrompts, style, promptPresetId) {
  const effective = buildEffectivePresetPrompts(presetPrompts, style, promptPresetId);
  const groupKey = STYLE_TO_PROMPT_GROUP.get(style);
  const group = groupKey ? effective?.[groupKey] : null;
  if (!group || !Array.isArray(group.prompts)) return '';
  return (group.prompts.find(p => p.id === group.activeId)?.text ?? '').trim();
}

/**
 * 判断某张服饰的指定字段是否视为空缺（待补齐）。
 * @param {object} item 已保存服饰。
 * @param {string} field 9 项字段键之一，或 `'full'`。
 * @param {object} [options] 附加判定上下文。
 * @param {string} [options.style] 完整识图模式下的有效风格。
 * @param {(category: string) => string} [options.categoryKey] 分类键归一化函数。
 * @param {string} [options.placeholderTitle='粘贴的服饰'] 占位标题。
 * @returns {boolean}
 */
export function isBatchVisionMissing(item, field, options = {}) {
  const catKeyFn = options.categoryKey ?? (v => (typeof v === 'string' && v.trim() && v.trim() !== '待整理' ? v.trim() : ''));
  const placeholderTitle = options.placeholderTitle ?? CLIPBOARD_ITEM_TITLE_DEFAULT;
  const workshop = item.workshop ?? {};
  switch (field) {
    case 'title':
      return !String(item.title ?? '').trim() || item.title === placeholderTitle;
    case 'category':
      return !catKeyFn(item.category);
    case 'wearSlot':
      return !item.wearSlot || item.wearSlot === 'pending';
    case 'rating':
      return item.rating === null || item.rating === undefined;
    case 'tags':
      return !Array.isArray(item.tags) || !item.tags.some(tag => String(tag ?? '').trim());
    case 'desc':
      return !String(item.desc ?? '').trim();
    case 'prompt':
      return !String(workshop.prompt ?? '').trim();
    case 'moss':
      return !String(workshop.moss ?? '').trim();
    case 'novelTags':
      return !String(workshop.novelTags ?? '').trim();
    case 'full':
      if (options.style === 'moss') return !String(workshop.moss ?? '').trim();
      if (options.style === 'tags') return !String(workshop.novelTags ?? '').trim();
      return !String(workshop.description ?? '').trim() && !String(workshop.prompt ?? '').trim();
    default:
      return false;
  }
}

/**
 * 收集本轮批量识图的待处理队列，支持「仅识别勾选」与「自动衣柜/组合/单柜」范围筛选。
 * @param {object} params 筛选参数。
 * @param {Iterable<object>} params.items 全部库存。
 * @param {(item: object) => boolean} params.scopePredicate 当前顶栏衣柜范围判定函数。
 * @param {boolean} params.onlyChecked 是否仅处理画廊已勾选卡片。
 * @param {Set<string>} params.checkedIds 画廊当前勾选的服饰 ID 集合。
 * @param {string[]} params.selectedFields 按字段识别选中的字段键。
 * @param {boolean} params.full 是否完整识图模式。
 * @param {boolean} params.overwrite 是否允许覆盖已有内容。
 * @param {string} [params.requestedStyle='auto'] 用户选定的风格键。
 * @param {(item: object) => boolean} params.isOutfit 套装卡判定函数。
 * @param {(item: object) => boolean} [params.isSplitChild] 已拆分母卡判定函数（完整描述类跳过）。
 * @param {(item: object) => { source: string, label: string }[]} params.getImages 提取卡片参考图。
 * @param {(wardrobeId: string) => Set<string>} params.getSingleParts 获取衣柜部位 ID 集合。
 * @param {(category: string) => string} [params.categoryKey] 分类归一化。
 * @returns {{ item: object, images: { source: string, label: string }[], outfit: boolean, fields: string[], effectiveStyle: string }[]}
 */
export function collectBatchVisionQueue({
  items,
  scopePredicate,
  onlyChecked,
  checkedIds,
  selectedFields,
  full,
  overwrite,
  onlyMissingParts = false,
  requestedStyle = 'auto',
  isOutfit,
  isSplitChild,
  getImages,
  getSingleParts,
  getSlotResolver,
  categoryKey,
}) {
  const queue = [];
  for (const item of items) {
    if (!item) continue;
    if (onlyChecked) {
      if (!checkedIds?.has(item.id)) continue;
    } else if (scopePredicate && !scopePredicate(item)) {
      continue;
    }

    const slotResolver = getSlotResolver ? getSlotResolver(item.wardrobeId) : undefined;
    const partStatus = onlyMissingParts ? getItemPartStatus(item, slotResolver) : '';
    if (onlyMissingParts && partStatus === 'structured') continue;

    const outfit = isOutfit(item);
    const singleParts = getSingleParts(item.wardrobeId);
    const effectiveStyle = (onlyMissingParts && (!requestedStyle || requestedStyle === 'auto'))
      ? 'outfit-description'
      : resolveEffectiveVisionStyle(requestedStyle, { outfit, item, singleParts });
    const isTextStyle = effectiveStyle === 'moss' || effectiveStyle === 'tags';

    if (full) {
      // 完整描述类保持原规则跳过已拆分母卡；MOSS / NovelAI 增强允许带封面图的套装卡参与。
      if (!isTextStyle && isSplitChild?.(item)) continue;
      const missingForFull = (onlyMissingParts && !isTextStyle)
        ? true
        : isBatchVisionMissing(item, 'full', { style: effectiveStyle, categoryKey });
      if (!overwrite && !missingForFull) continue;
    }

    const fields = full
      ? []
      : selectedFields.filter(
        field => !(field === 'wearSlot' && outfit)
          && (
            overwrite
            || (onlyMissingParts && field === 'desc')
            || isBatchVisionMissing(item, field, { categoryKey })
          ),
      );
    if (!full && !fields.length) continue;

    const images = getImages(item);
    if (!images.length) continue;

    queue.push({ item, images, outfit, fields, effectiveStyle });
  }
  return queue;
}

/**
 * 构建单张卡片的合并多模态「按字段识别」请求。
 * 无论勾选多少项，每张卡仅发 1 次 API 请求，同时支持附加要求和预设风格口径对齐。
 * @param {object} params 构造参数。
 * @returns {{ systemPrompt: string, userPrompt: string, images: string[], privateTexts: string[] }}
 */
export function buildBatchFieldPayload({
  fields,
  images,
  style,
  instruction = '',
  presetPrompts,
  promptPresetId = '',
  categories = [],
  parts = [],
  item = {},
  wearSlotRule = '',
  ratingRule = '',
  tagRule = '',
  requireBracketParts = false,
}) {
  const single = style === 'item-description' || (fields.length === 1 && fields[0] === 'wearSlot');
  const scope = single ? '目标单品' : '整套服饰';
  const extra = String(instruction ?? '').trim();
  const input = { 参考图顺序: images.map(({ label }) => label) };
  if (extra) input.附加要求 = extra;

  const rules = [];
  for (const field of fields) {
    switch (field) {
      case 'title':
        rules.push(`title 为简明准确的${scope}中文名称（建议 4 到 16 字），不包含引号、序号或解释。`);
        break;
      case 'category':
        input.可用分类 = categories;
        rules.push('category 按服饰用途和整体设计，从可用分类中选一个名称。没有合适分类时使用「待整理」。');
        break;
      case 'wearSlot':
        input.可用部位 = parts;
        rules.push(wearSlotRule || 'wearSlot 从可用部位中返回一个 ID，无法判断时返回 null。');
        break;
      case 'rating':
        rules.push(ratingRule || 'rating 返回 SFW、R15 或 R18 之一。');
        break;
      case 'tags':
        rules.push(tagRule || 'tags 返回简短中文特征标签字符串数组（不含 #）。');
        break;
      case 'desc': {
        const refText = getActivePresetText(presetPrompts, style, promptPresetId);
        const useBracketFormat = requireBracketParts || style === 'outfit-description';
        const extractedNames = Array.isArray(parts)
          ? parts
            .map(entry => (Array.isArray(entry) ? entry[1] : entry))
            .filter(name => typeof name === 'string' && name.trim())
            .map(name => name.trim())
          : [];
        const partNames = extractedNames.length ? [...new Set(extractedNames)] : DEFAULT_BRACKET_PART_NAMES;
        const bracketRule = useBracketFormat
          ? [
            '【部位】硬性分段规则：开头第一段先写一句不带任何方括号的整体总述，概括整体服装风格、主配色及主要组合（件数明确时可写出件数；只写服装本身，不写人物气质或情绪）。',
            '随后换行，每件可见衣物独占一行段落，行首严格使用「【部位名】」开头（例如：一套米白与深蓝配色的通勤穿搭。\\n【外套】……\\n【上装】……\\n【下装】……）。',
            `部位名只能从输入中的「可用部位名称」中选择：${partNames.join('、')}。`,
            '禁止编造【风格】、【整体】、【亮点】、【备注】等非部位标题；禁止输出【上装】无、【下装】暂无等空壳占位；未出现的部位直接省略，每段正文须包含至少 2 个实质外观细节描述。',
          ].join('')
          : '';
        if (useBracketFormat) input.可用部位名称 = partNames;
        rules.push(
          `desc 为自然流畅的${scope}中文视觉细节描述，聚焦版型、材质、配色与穿戴效果。`
            + (bracketRule ? `\n${bracketRule}` : '')
            + (refText ? `\n完整描写口径参考（仅把描述正文填入 JSON 的 desc 字段，不要嵌套输出其他未勾选字段或多余 JSON）：\n${refText}` : ''),
        );
        break;
      }
      case 'prompt': {
        const refText = getActivePresetText(presetPrompts, style, promptPresetId);
        rules.push(
          `prompt 为适合文生图使用的${scope}服饰提示词字符串。`
            + (refText ? `风格参考（仅输出本键的纯文本值）：${refText.slice(0, 400)}` : ''),
        );
        break;
      }
      case 'moss': {
        const mossRef = getActivePresetText(presetPrompts, 'moss', promptPresetId);
        if (item.title || item.desc) {
          input.已有参考资料 = { 标题: item.title || '', 描述: item.desc || '' };
        }
        rules.push(
          `moss 为适合 MOSS 生图模型的${scope}中文视觉提示词字符串。`
            + (mossRef ? `要求参考：${mossRef.slice(0, 500)}` : ''),
        );
        break;
      }
      case 'novelTags': {
        const tagRef = getActivePresetText(presetPrompts, 'tags', promptPresetId);
        if (item.title || item.desc) {
          input.已有参考资料 = { 标题: item.title || '', 描述: item.desc || '' };
        }
        rules.push(
          `novelTags 为英文逗号分隔的 Danbooru/NovelAI 服饰视觉特征 Tags 字符串。`
            + (tagRef ? `要求参考：${tagRef.slice(0, 500)}` : ''),
        );
        break;
      }
    }
  }

  const extraRule = extra
    ? '\n\n请优先遵循输入中的「附加要求」，但仍须满足上述 JSON 字段格式与可用选项约束。'
    : '';

  return {
    systemPrompt: `根据参考图识别${scope}的所选字段。只返回含有以下键的 JSON 对象：${fields.join('、')}。\n${rules.join('\n\n')}${extraRule}`,
    userPrompt: JSON.stringify(input),
    images: images.map(({ source }) => source),
    privateTexts: extra ? [extra] : [],
  };
}

/**
 * 校验并提取 9 项字段中的有效结果，允许部分成功并准确合并 `workshop`。
 * @param {object} params 校验参数。
 * @returns {{ patch: object, missing: string[] }}
 */
export function parseBatchFieldResult({
  data,
  fields,
  item,
  categoryNames,
  singleParts,
  categoryKey,
  normalizeTags,
  createError,
  requireBracketParts = false,
  slotResolver,
}) {
  const patch = {};
  const missing = [];
  let workshopPatch = null;
  const ensureWorkshop = () => {
    workshopPatch ??= { ...(item.workshop ?? {}) };
    return workshopPatch;
  };
  const readText = val => (typeof val === 'string' ? val.trim() : '');
  const catKeyFn = categoryKey ?? (v => (typeof v === 'string' && v.trim() && v.trim() !== '待整理' ? v.trim() : ''));

  for (const field of fields) {
    const raw = data?.[field];
    const text = readText(raw);
    let valid = false;

    switch (field) {
      case 'title':
        if (text) {
          patch.title = text;
          valid = true;
        }
        break;
      case 'category':
        if (categoryNames.has(text)) {
          patch.category = catKeyFn(text);
          valid = true;
        }
        break;
      case 'wearSlot':
        if (singleParts.has(text)) {
          patch.wearSlot = text;
          valid = true;
        }
        break;
      case 'rating': {
        const mapped = VALID_RATING_MAP.get(text);
        if (mapped) {
          patch.rating = mapped;
          valid = true;
        }
        break;
      }
      case 'tags':
        if (Array.isArray(raw) && raw.every(tag => typeof tag === 'string' && tag.trim().replace(/^(?:#\s*)+/, '').trim())) {
          patch.tags = normalizeTags ? normalizeTags(raw) : raw.map(t => t.trim().replace(/^(?:#\s*)+/, '').trim());
          valid = true;
        }
        break;
      case 'desc':
        if (text) {
          if (requireBracketParts && parseBracketParts(text, slotResolver, { strict: true }).length === 0) {
            missing.push('服饰描述（缺少有效【部位】标记）');
            continue;
          }
          patch.desc = text;
          ensureWorkshop().description = text;
          valid = true;
        }
        break;
      case 'prompt':
        if (text) {
          ensureWorkshop().prompt = text;
          valid = true;
        }
        break;
      case 'moss':
        if (text) {
          ensureWorkshop().moss = text;
          valid = true;
        }
        break;
      case 'novelTags':
        if (text) {
          ensureWorkshop().novelTags = text;
          valid = true;
        }
        break;
    }
    if (!valid) missing.push(BATCH_VISION_FIELDS.get(field) ?? field);
  }

  if (workshopPatch) patch.workshop = workshopPatch;
  if (missing.length === fields.length) {
    const err = createError
      ? createError(`缺少有效的${missing.join('、')}。`)
      : new Error(`缺少有效的${missing.join('、')}。`);
    throw err;
  }
  return { patch, missing };
}

/**
 * 组装完整识图模式下的库存补丁，区分纯文本增强（MOSS / NovelAI）与描述类结构化识图。
 * @param {object} params 补丁参数。
 * @returns {object}
 */
export function buildFullVisionPatch({
  item,
  style,
  parsedResult,
  overwrite = false,
  overwriteMetadata = false,
  forceUpdateDescription = false,
  requireBracketParts = false,
  slotResolver,
  createError,
  categoryKey,
  placeholderTitle = CLIPBOARD_ITEM_TITLE_DEFAULT,
}) {
  const catKeyFn = categoryKey ?? (v => (typeof v === 'string' && v.trim() && v.trim() !== '待整理' ? v.trim() : ''));
  const workshop = { ...(item.workshop ?? {}) };

  if (style === 'moss') {
    return { workshop: { ...workshop, moss: parsedResult.text } };
  }
  if (style === 'tags') {
    return { workshop: { ...workshop, novelTags: parsedResult.text } };
  }

  const { description, prompt, metadata = {} } = parsedResult;
  if (requireBracketParts && parseBracketParts(description, slotResolver, { strict: true }).length === 0) {
    const err = createError
      ? createError('识图描述缺少有效的【部位】标记。')
      : new Error('识图描述缺少有效的【部位】标记。');
    throw err;
  }
  const nextWorkshop = { ...workshop, style };
  if (overwrite || forceUpdateDescription || !String(workshop.description ?? '').trim()) {
    nextWorkshop.description = description;
  }
  if (overwrite || !String(workshop.prompt ?? '').trim()) {
    nextWorkshop.prompt = prompt;
  }
  const patch = { workshop: nextWorkshop };
  if (overwrite || forceUpdateDescription || !String(item.desc ?? '').trim()) patch.desc = description;

  const replaceMeta = overwrite && overwriteMetadata;
  if (metadata.title && (replaceMeta || !String(item.title ?? '').trim() || item.title === placeholderTitle)) {
    patch.title = metadata.title;
  }
  const category = catKeyFn(metadata.category);
  if (category && (replaceMeta || !catKeyFn(item.category))) {
    patch.category = category;
  }
  if (metadata.wearSlot && (replaceMeta || !item.wearSlot || item.wearSlot === 'pending')) {
    patch.wearSlot = metadata.wearSlot;
  }
  if (metadata.rating && (replaceMeta || item.rating === null || item.rating === undefined)) {
    patch.rating = metadata.rating;
  }
  if (metadata.tags && (replaceMeta || !Array.isArray(item.tags) || !item.tags.some(t => String(t ?? '').trim()))) {
    patch.tags = metadata.tags;
  }
  return patch;
}
