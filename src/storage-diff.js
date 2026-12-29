/**
 * 纯函数衣柜分片差分引擎。
 * 利用 `createItemStore` 提交时保留未改动单品对象引用的不可变特性，
 * 以 O(N) 引用比较精准定位真正发生变化的衣柜分片，避免每次改动重写全库。
 */

export const FALLBACK_SHARD_ID = 'default';

/**
 * 将服饰数组按所属 `wardrobeId` 归类为 Map，保留原始遍历顺序。
 * @param {object[]} items 服饰列表。
 * @returns {Map<string, object[]>} 以衣柜 ID 为键的分片映射。
 */
export function groupItemsByWardrobe(items) {
  const shards = new Map();
  if (!Array.isArray(items)) return shards;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.wardrobeId === 'string' && item.wardrobeId.trim()
      ? item.wardrobeId
      : FALLBACK_SHARD_ID;
    let bucket = shards.get(key);
    if (!bucket) {
      bucket = [];
      shards.set(key, bucket);
    }
    bucket.push(item);
  }
  return shards;
}

/**
 * 提取不含 `items` 的轻量元数据对象，用于元信息变化比对与索引写盘。
 * @param {object} snapshot 完整衣柜快照。
 * @returns {object} 元信息快照。
 */
export function extractMeta(snapshot) {
  return {
    settings: snapshot?.settings ?? null,
    wardrobes: Array.isArray(snapshot?.wardrobes) ? snapshot.wardrobes : [],
    wardrobeGroups: Array.isArray(snapshot?.wardrobeGroups) ? snapshot.wardrobeGroups : [],
    wearSlots: Array.isArray(snapshot?.wearSlots) ? snapshot.wearSlots : [],
    smartWardrobes: Array.isArray(snapshot?.smartWardrobes) ? snapshot.smartWardrobes : [],
    pendingImageCleanup: Array.isArray(snapshot?.pendingImageCleanup) ? snapshot.pendingImageCleanup : [],
  };
}

/**
 * 根据完整快照生成差分基线。
 * @param {object} snapshot 完整衣柜快照。
 * @returns {{ metaJson: string, shards: Map<string, object[]> }} 差分基线。
 */
export function createDiffBaseline(snapshot) {
  const meta = extractMeta(snapshot);
  return {
    metaJson: JSON.stringify(meta),
    shards: groupItemsByWardrobe(snapshot?.items ?? []),
  };
}

/**
 * 判断同一个衣柜分片前后两个数组是否完全一致。
 * 先走 O(N) 引用相等快路径；对导入/重载场景也能准确判别。
 * @param {object[]|undefined} prevArr 旧分片数组。
 * @param {object[]} nextArr 新分片数组。
 * @returns {boolean} 是否未发生任何变化。
 */
function isShardUnchanged(prevArr, nextArr) {
  if (!prevArr || prevArr.length !== nextArr.length) return false;
  for (let i = 0; i < nextArr.length; i++) {
    if (prevArr[i] !== nextArr[i]) return false;
  }
  return true;
}

/**
 * 计算新快照相对上一基线的增量变更（脏分片、待删分片与元信息变化）。
 * @param {{ metaJson: string|null, shards: Map<string, object[]> }|null} prevBaseline 上一次基线。
 * @param {object} nextSnapshot 本次完整快照。
 * @returns {{ delta: { metaChanged: boolean, meta: object|null, changedShards: { wardrobeId: string, items: object[] }[], deletedShardIds: string[] }, nextBaseline: { metaJson: string, shards: Map<string, object[]> }, hasChanges: boolean }}
 */
export function diffWardrobeSnapshot(prevBaseline, nextSnapshot) {
  const meta = extractMeta(nextSnapshot);
  const metaJson = JSON.stringify(meta);
  const nextShards = groupItemsByWardrobe(nextSnapshot?.items ?? []);
  const prevShards = prevBaseline?.shards ?? new Map();
  const prevMetaJson = prevBaseline?.metaJson ?? null;

  const metaChanged = metaJson !== prevMetaJson;
  const changedShards = [];
  const deletedShardIds = [];

  for (const [wardrobeId, nextItems] of nextShards) {
    if (!isShardUnchanged(prevShards.get(wardrobeId), nextItems)) {
      changedShards.push({ wardrobeId, items: nextItems });
    }
  }
  for (const wardrobeId of prevShards.keys()) {
    if (!nextShards.has(wardrobeId)) {
      deletedShardIds.push(wardrobeId);
    }
  }

  return {
    delta: {
      metaChanged,
      meta: metaChanged ? meta : null,
      changedShards,
      deletedShardIds,
    },
    nextBaseline: { metaJson, shards: nextShards },
    hasChanges: metaChanged || changedShards.length > 0 || deletedShardIds.length > 0,
  };
}
