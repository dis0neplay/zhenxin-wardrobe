/**
 * 标签自动分类与分组管理纯函数核心。
 * 独立保存「分组词典 + 手动/AI 覆盖映射」，不改写服饰原本的 `item.tags` 字符串，
 * 保证与旧筛选规则、自动衣柜及备份数据 100% 兼容。
 */

export const UNCATEGORIZED_GROUP_ID = '__uncategorized__';
export const UNCATEGORIZED_GROUP_NAME = '未分类';

/** 默认 7 大服饰标签分组（覆盖原版 AI 识图封闭词表与常见中文/二次元标签）。 */
export const DEFAULT_TAG_GROUPS = [
  {
    id: 'style',
    name: '风格与主题',
    keywords: [
      '通勤', '知性', '学院', '甜美', '暗黑', '古风', '旗袍', '洛丽塔', '赛博', '日系',
      '辣妹', '极简', '复古', '舞衣', '角色扮演', '二次元', '哥特', '民国', '汉服', '朋克',
      '法式', '韩系', '森系', '宫廷', '优雅', '摩登', '街头', '机能', '田园', '和风',
      '新中式', '轻奢', '运动风', '军装', '水手',
    ],
  },
  {
    id: 'scene',
    name: '场景与职业',
    keywords: [
      '日常', '职场', '校园', '居家', '睡衣', '礼服', '派对', '约会', '运动', '泳装',
      '比基尼', '女仆', '护士服', '制服', '海滩', '度假', '舞台', '宴会', '婚纱', '正装',
      '演出', 'cos', '健身', '瑜伽', '校园风', 'ol', '女巫', '修女', '兔女郎', '空姐', '警服',
    ],
  },
  {
    id: 'color',
    name: '色系与配色',
    keywords: [
      '纯白', '米白', '奶白', '象牙', '白', '纯黑', '墨黑', '黑', '灰', '银',
      '酒红', '绯红', '红', '樱花粉', '浅粉', '玫瑰', '粉', '香芋紫', '紫', '藏青',
      '天蓝', '浅蓝', '宝蓝', '蓝', '墨绿', '薄荷', '绿', '青', '鹅黄', '黄',
      '香槟', '金', '棕', '咖', '驼', '卡其', '米色', '杏色', '裸色', '格纹',
      '条纹', '波点', '印花', '碎花', '撞色', '渐变', '拼色', '纯色', '半透明', '透明',
    ],
  },
  {
    id: 'material',
    name: '材质与工艺',
    keywords: [
      '蕾丝', '真丝', '丝绸', '丝缎', '缎面', '雪纺', '针织衫', '针织', '毛呢', '牛仔',
      '漆皮', '皮质', '皮革', '欧根纱', '薄纱', '透视', '网纱', '网眼', '天鹅绒', '金丝绒',
      '丝绒', '灯芯绒', '棉麻', '纯棉', '亚麻', '亮片', '刺绣', '提花', '毛绒', '皮草',
      '羽绒', '羊绒', '乳胶', '氨纶', '莱卡', '绸缎',
    ],
  },
  {
    id: 'detail',
    name: '版型与元素',
    keywords: [
      '高腰', '低腰', '收腰', '修身', '紧身', '宽松', 'oversize', '一字肩', '斜肩', '露肩',
      '露背', '露腰', '深v', 'v领', '方领', '圆领', '高领', '挂脖', '抹胸', '无肩带',
      '吊带', '连体衣', '连衣裙', '泡泡袖', '灯笼袖', '喇叭袖', '无袖', '长袖', '短袖', '百褶',
      '包臀', 'a字', '蓬蓬', '鱼尾', '高开衩', '开叉', '挖空', '镂空', '蝴蝶结', '荷叶边',
      '木耳边', '流苏', '系带', '绑带', '抽绳', '拉链', '纽扣', '金属饰品', '符纸', '发饰',
      '过膝袜', '连裤袜', '吊袜带', '丝袜', '网袜', '高跟鞋', '长靴', '短靴', '玛丽珍', '过膝',
      '超短', '中长', '长款', '短款', '不对称', '多层', '蛋糕裙', '百搭', '内衣',
    ],
  },
  {
    id: 'season',
    name: '季节与厚薄',
    keywords: [
      '春季', '夏季', '秋季', '冬季', '春夏', '秋冬', '四季', '春', '夏', '秋', '冬',
      '清凉', '轻薄', '透气', '保暖', '加绒', '加厚', '防晒', '厚实',
    ],
  },
  {
    id: 'mood',
    name: '氛围与尺度',
    keywords: [
      '清纯', '性感', '纯欲', '酷飒', '慵懒', '轻熟', '御姐', '少女', '俏皮', '温柔',
      '冷艳', '魅惑', '挑逗', '情趣', '禁忌', '显瘦', '显高', '甜酷', '禁欲', '妩媚',
      '可爱', '干练', '利落', '华丽', '精致',
    ],
  },
];

/**
 * 统一规范化标签文本（去除首尾空白和 `#` 前缀）。
 * @param {unknown} raw 原始标签。
 * @returns {string}
 */
function cleanTagName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^(?:#\s*)+/, '').trim();
}

/**
 * 归一化比较文本（NFKC + 小写）。
 * @param {unknown} raw 原始文本。
 * @returns {string}
 */
function fold(raw) {
  return String(raw ?? '').normalize('NFKC').toLowerCase();
}

/**
 * 生成深拷贝后的默认标签分类配置。
 * @returns {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }}
 */
export function createDefaultTagTaxonomy() {
  return {
    groups: DEFAULT_TAG_GROUPS.map(g => ({ id: g.id, name: g.name, keywords: [...g.keywords] })),
    overrides: {},
  };
}

/**
 * 规范化从存档或备份读取的标签分类配置。
 * @param {unknown} raw 原始配置对象。
 * @returns {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }}
 */
export function normalizeTagTaxonomy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultTagTaxonomy();
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : DEFAULT_TAG_GROUPS;
  const seenIds = new Set();
  const groups = [];
  for (const entry of rawGroups) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!id || !name || id === UNCATEGORIZED_GROUP_ID || seenIds.has(id)) continue;
    seenIds.add(id);
    const kwSeen = new Set();
    const keywords = [];
    if (Array.isArray(entry.keywords)) {
      for (const kw of entry.keywords) {
        const cleaned = cleanTagName(kw);
        const key = fold(cleaned);
        if (!cleaned || kwSeen.has(key)) continue;
        kwSeen.add(key);
        keywords.push(cleaned);
      }
    }
    groups.push({ id, name, keywords });
  }
  const finalGroups = groups.length ? groups : createDefaultTagTaxonomy().groups;
  const validIds = new Set(finalGroups.map(g => g.id));
  const overrides = {};
  if (raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) {
    for (const [k, v] of Object.entries(raw.overrides)) {
      const tag = cleanTagName(k);
      if (!tag || typeof v !== 'string') continue;
      if (v === UNCATEGORIZED_GROUP_ID || validIds.has(v)) overrides[tag] = v;
    }
  }
  return { groups: finalGroups, overrides };
}

/**
 * 判断单个标签所属的分组 ID（手动/AI 覆盖优先，其次最长关键词子串匹配，未命中归未分类）。
 * @param {string} tag 标签名。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 分类配置。
 * @returns {{ groupId: string, isOverride: boolean }}
 */
export function classifyTagInfo(tag, taxonomy) {
  const safe = taxonomy ?? createDefaultTagTaxonomy();
  const cleaned = cleanTagName(tag);
  if (!cleaned) return { groupId: UNCATEGORIZED_GROUP_ID, isOverride: false };
  const validIds = new Set(safe.groups.map(g => g.id));
  const overrides = safe.overrides ?? {};

  if (Object.hasOwn(overrides, cleaned)) {
    const target = overrides[cleaned];
    if (target === UNCATEGORIZED_GROUP_ID || validIds.has(target)) {
      return { groupId: target, isOverride: true };
    }
  }
  const foldedTag = fold(cleaned);
  for (const [k, v] of Object.entries(overrides)) {
    if (fold(k) === foldedTag && (v === UNCATEGORIZED_GROUP_ID || validIds.has(v))) {
      return { groupId: v, isOverride: true };
    }
  }

  let bestGroupId = UNCATEGORIZED_GROUP_ID;
  let bestLen = -1;
  for (const group of safe.groups) {
    for (const kw of group.keywords ?? []) {
      const fk = fold(kw);
      if (!fk) continue;
      if (foldedTag.includes(fk) && fk.length > bestLen) {
        bestLen = fk.length;
        bestGroupId = group.id;
      }
    }
  }
  return { groupId: bestGroupId, isOverride: false };
}

/**
 * 返回单个标签所属的分组 ID。
 * @param {string} tag 标签名。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 分类配置。
 * @returns {string}
 */
export function classifyTag(tag, taxonomy) {
  return classifyTagInfo(tag, taxonomy).groupId;
}

/**
 * 将标签统计列表按分类聚合为二级菜单所需结构。
 * @param {{ tag: string, count: number }[]} chips 标签计数列表。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 分类配置。
 * @param {{ includeEmpty?: boolean }} [options] 是否保留空分组。
 * @returns {{ id: string, name: string, tags: { tag: string, count: number, groupId: string, groupName: string, isOverride: boolean }[] }[]}
 */
export function groupTagChips(chips, taxonomy, { includeEmpty = false } = {}) {
  const safe = taxonomy ?? createDefaultTagTaxonomy();
  const buckets = new Map();
  for (const g of safe.groups) {
    buckets.set(g.id, { id: g.id, name: g.name, tags: [] });
  }
  buckets.set(UNCATEGORIZED_GROUP_ID, { id: UNCATEGORIZED_GROUP_ID, name: UNCATEGORIZED_GROUP_NAME, tags: [] });

  for (const chip of chips ?? []) {
    if (!chip?.tag) continue;
    const { groupId, isOverride } = classifyTagInfo(chip.tag, safe);
    const bucket = buckets.get(groupId) ?? buckets.get(UNCATEGORIZED_GROUP_ID);
    bucket.tags.push({
      tag: chip.tag,
      count: chip.count ?? 0,
      groupId: bucket.id,
      groupName: bucket.name,
      isOverride,
    });
  }

  const ordered = [];
  for (const g of safe.groups) {
    const b = buckets.get(g.id);
    if (b.tags.length || includeEmpty) ordered.push(b);
  }
  const unc = buckets.get(UNCATEGORIZED_GROUP_ID);
  if (unc.tags.length || includeEmpty) ordered.push(unc);
  return ordered;
}

/**
 * 标签管理执行重命名/删除后，同步迁移或清理 `overrides` 映射。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 原配置。
 * @param {Map<string, string|null>} changesMap 原名 -> 新名（null 表示删除）。
 * @returns {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }}
 */
export function syncTaxonomyOverridesOnTagChanges(taxonomy, changesMap) {
  const safe = taxonomy ?? createDefaultTagTaxonomy();
  if (!changesMap || !changesMap.size) return safe;
  const nextOverrides = {};
  let changed = false;
  for (const [tag, groupId] of Object.entries(safe.overrides ?? {})) {
    if (!changesMap.has(tag)) {
      nextOverrides[tag] = groupId;
      continue;
    }
    changed = true;
    const target = changesMap.get(tag);
    if (typeof target === 'string' && target.trim()) {
      nextOverrides[target.trim()] = groupId;
    }
  }
  if (!changed) return safe;
  return { groups: safe.groups, overrides: nextOverrides };
}

/**
 * 构造发送给 AI 的「未分类标签自动归类」请求载荷。
 * @param {string[]} uncategorizedTags 待归类标签名列表。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 当前分类配置。
 * @returns {{ systemPrompt: string, userPrompt: string, images: [], privateTexts: string[] }}
 */
export function buildAiTagClassifyPayload(uncategorizedTags, taxonomy) {
  const safe = taxonomy ?? createDefaultTagTaxonomy();
  const groupSummary = safe.groups.map(g => ({ id: g.id, name: g.name }));
  const cleanTags = [...new Set((uncategorizedTags ?? []).map(cleanTagName).filter(Boolean))];
  const systemPrompt = [
    '你是服饰标签分类助手。请把用户给出的服饰标签归入最合适的一个现有分组。',
    '只允许输出纯 JSON 对象，格式为：{ "标签名": "分组id" }。',
    '只能使用提供的分组 id；确实无法归类的标签不要编造新分组，可直接省略或映射为 "__uncategorized__"。',
    '不要输出 Markdown 解释或其他多余文字。',
  ].join('\n');
  const userPrompt = JSON.stringify({
    可用分组: groupSummary,
    待归类标签: cleanTags,
  });
  return {
    systemPrompt,
    userPrompt,
    images: [],
    privateTexts: cleanTags,
  };
}

/**
 * 容错解析 AI 返回的标签分类 JSON，将分组 ID 或分组名称映射为有效的分组 ID。
 * @param {string} rawText 模型原始输出文本。
 * @param {{ groups: { id: string, name: string, keywords: string[] }[], overrides: Record<string, string> }} taxonomy 当前分类配置。
 * @returns {Map<string, string>} 标签名 -> 分组 ID。
 */
export function parseAiTagClassifyResult(rawText, taxonomy) {
  const result = new Map();
  if (typeof rawText !== 'string' || !rawText.trim()) return result;
  const safe = taxonomy ?? createDefaultTagTaxonomy();
  const validIds = new Set(safe.groups.map(g => g.id));
  const nameToId = new Map(safe.groups.map(g => [fold(g.name), g.id]));
  const idFoldToId = new Map(safe.groups.map(g => [fold(g.id), g.id]));

  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return result;

  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;

  for (const [rawTag, rawGroup] of Object.entries(parsed)) {
    const tag = cleanTagName(rawTag);
    if (!tag || typeof rawGroup !== 'string') continue;
    const gText = rawGroup.trim();
    if (!gText || gText === UNCATEGORIZED_GROUP_ID) continue;
    let groupId = '';
    if (validIds.has(gText)) groupId = gText;
    else if (idFoldToId.has(fold(gText))) groupId = idFoldToId.get(fold(gText));
    else if (nameToId.has(fold(gText))) groupId = nameToId.get(fold(gText));
    if (groupId) result.set(tag, groupId);
  }
  return result;
}
