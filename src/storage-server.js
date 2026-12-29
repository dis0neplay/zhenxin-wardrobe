/**
 * 本地服务端插件 HTTP 客户端（`/api/plugins/zhenxin-wardrobe/*`）。
 * 自动附加酒馆 CSRF 请求头，负责状态探测、快照读取、分片增量提交、SHA-1 图片上传/删除及维护操作。
 */

export const SERVER_API_PREFIX = '/api/plugins/zhenxin-wardrobe';
export const SERVER_IMAGE_ROOT = `${SERVER_API_PREFIX}/images/`;

/**
 * 创建带超时的 AbortController，并与调用方可选取消信号联动。
 * @param {number} timeoutMs 超时毫秒数。
 * @param {AbortSignal} [parentSignal] 外部取消信号。
 * @returns {{ signal: AbortSignal, dispose: () => void }}
 */
function createTimedSignal(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * 解析服务端 JSON 响应；非 2xx 时抛出带 status 的可读错误。
 * @param {Response} response Fetch 响应对象。
 * @param {string} action 操作中文名称。
 * @returns {Promise<any>}
 */
async function readJsonResponse(response, action) {
  const text = await response.text();
  let parsed = null;
  let parseFailed = false;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parseFailed = true;
    // 非 JSON 响应保留文本摘要便于排查反代、登录页或酒馆错误。
  }
  if (!response.ok) {
    const detail = parsed?.error || text.slice(0, 180) || `HTTP ${response.status}`;
    const err = new Error(`${action}失败 (HTTP ${response.status})：${detail}`);
    err.status = response.status;
    throw err;
  }
  if (!text || parseFailed || !parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.ok === false) {
    const detail = parsed?.error || (text ? text.slice(0, 160) : '空响应体');
    const err = new Error(`${action}返回了无效的 JSON 响应：${detail}`);
    err.status = response.status;
    throw err;
  }
  return parsed;
}

/**
 * 创建服务端存储客户端实例。
 * @param {{ fetchImpl?: typeof fetch, getHeaders?: () => Record<string, string>, accountScope?: string }} options 宿主请求与加载时的账号标识。
 * @returns {object} 服务端存储 API 封装。
 */
export function createServerStorage({ fetchImpl = globalThis.fetch?.bind(globalThis), getHeaders, accountScope } = {}) {
  const buildHeaders = () => {
    const base = typeof getHeaders === 'function' ? { ...getHeaders() } : {};
    if (accountScope) base['X-Zhenxin-Account'] = accountScope;
    if (!base['Content-Type'] && !base['content-type']) {
      base['Content-Type'] = 'application/json';
    }
    return base;
  };

  /**
   * 探测本地服务端插件是否安装且可用。404 或网络错误返回 `{ available: false }`。
   * @param {number} [timeoutMs=2500] 探测超时毫秒数。
   * @param {AbortSignal} [parentSignal] 外部取消信号。
   * @returns {Promise<{ available: boolean, health?: string, version?: string, revision?: number, shardCount?: number, itemCount?: number, issues?: string[], warnings?: string[] }>}
   */
  async function probeStatus(timeoutMs = 2500, parentSignal) {
    const timed = createTimedSignal(timeoutMs, parentSignal);
    try {
      const response = await fetchImpl(`${SERVER_API_PREFIX}/status`, {
        method: 'GET',
        headers: buildHeaders(),
        cache: 'no-store',
        signal: timed.signal,
      });
      if (response.status === 404) return { available: false };
      if ([401, 403, 409].includes(response.status)) {
        return { available: true, health: 'account-error', issues: ['酒馆登录状态已改变，请核对当前账号后刷新。'] };
      }
      if (!response.ok) return { available: false };
      const data = await response.json();
      if (!data || data.id !== 'zhenxin-wardrobe') return { available: false };
      // 多用户不得降级到没有账号隔离能力的旧版后端，也不得从旧公共库自动导入。
      if (accountScope && (data.accountScope ?? 'single') !== accountScope) {
        return { available: true, health: 'account-error', version: data.version,
          issues: ['服务端账号不匹配或未启用隔离，请配套安装 1.0.2 或更高版本并重新登录。'] };
      }
      return {
        available: true,
        health: data.health ?? 'ok',
        version: data.version ?? '',
        location: typeof data.location === 'string' ? data.location : '',
        hasLegacySources: data.hasLegacySources === true,
        revision: data.revision ?? 0,
        shardCount: data.shardCount ?? 0,
        itemCount: data.itemCount ?? 0,
        issues: Array.isArray(data.issues) ? data.issues : [],
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
      };
    } catch {
      return { available: false };
    } finally {
      timed.dispose();
    }
  }

  /**
   * 拉取完整聚合快照。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<object>}
   */
  async function loadSnapshot(signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/snapshot`, {
      method: 'GET',
      headers: buildHeaders(),
      cache: 'no-store',
      signal,
    });
    const result = await readJsonResponse(response, '读取服务端衣柜快照');
    if (!Array.isArray(result?.items) || !Array.isArray(result?.wardrobes)) {
      throw new Error('读取服务端衣柜快照失败：响应缺少有效的 items 或 wardrobes 数组。');
    }
    return result;
  }

  /**
   * 增量提交脏分片与元信息变更。
   * @param {object} delta 增量对象。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<object>}
   */
  async function commitDelta(delta, signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/commit`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(delta),
      signal,
    });
    const result = await readJsonResponse(response, '保存服务端衣柜分片');
    if (result?.ok !== true || !Number.isInteger(result?.revision)) {
      throw new Error('保存服务端衣柜分片失败：响应缺少有效的 ok 或 revision 字段。');
    }
    return result;
  }

  /**
   * 上传图片至服务端 SHA-1 独立图片目录。
   * @param {string} base64Data 图片 Base64（可含 data URL 前缀）。
   * @param {string} format 已识别的图片格式。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<string>} 以 `/api/plugins/zhenxin-wardrobe/images/` 开头的路径。
   */
  async function uploadImage(base64Data, format, signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/images`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({ data: base64Data, format }),
      signal,
    });
    const result = await readJsonResponse(response, '上传图片至服务端插件');
    if (typeof result?.path !== 'string' || !result.path.startsWith(SERVER_IMAGE_ROOT)) {
      throw new Error('服务端插件返回了无效的图片路径。');
    }
    return result.path;
  }

  /**
   * 将服务端独立目录中的未引用图片归档，保留读取能力。
   * @param {string} imagePath 服务端图片路径。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<boolean>} 已归档、无需处理或已无文件时返回 true。
   */
  async function deleteImage(imagePath, signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/images/delete`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({ path: imagePath }),
      signal,
    });
    const result = await readJsonResponse(response, '清理服务端图片');
    return Boolean(result?.ok && (result.archived || result.deleted || result.reason === 'still-referenced'));
  }

  /**
   * 触发服务端孤儿图片清理。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<object>}
   */
  async function runGc(signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/gc`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({}),
      signal,
    });
    return readJsonResponse(response, '清理孤儿图片');
  }

  /**
   * 请求服务端只读诊断报告。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<object>}
   */
  async function diagnose(signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/diagnose`, {
      method: 'GET',
      headers: buildHeaders(),
      cache: 'no-store',
      signal,
    });
    return readJsonResponse(response, '读取服务端诊断信息');
  }

  /**
   * 创建服务端磁盘快照备份。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<object>}
   */
  async function createBackup(signal) {
    const response = await fetchImpl(`${SERVER_API_PREFIX}/backups`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({}),
      signal,
    });
    return readJsonResponse(response, '创建服务端快照');
  }

  async function historyRequest(path, signal, data) {
    const response = await fetchImpl(SERVER_API_PREFIX + '/history' + path, {
      method: data ? 'POST' : 'GET', headers: buildHeaders(), signal,
      body: data ? JSON.stringify(data) : undefined, cache: 'no-store', redirect: 'error',
    });
    return readJsonResponse(response, '访问历史库存');
  }

  return {
    listPointerHistory: signal => historyRequest('/pointers', signal),
    readPointerHistory: (id, signal) => historyRequest('/pointers/' + encodeURIComponent(id), signal),
    listHistory: signal => historyRequest('', signal),
    readHistory: (name, signal) => historyRequest('/' + encodeURIComponent(name), signal),
    appendHistory: (delta, signal) => historyRequest('/append', signal, delta),
    serverImageRoot: SERVER_IMAGE_ROOT,
    probeStatus,
    loadSnapshot,
    commitDelta,
    uploadImage,
    deleteImage,
    runGc,
    diagnose,
    createBackup,
  };
}
