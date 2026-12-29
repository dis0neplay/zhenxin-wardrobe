/**
 * 甄心甄意·衣柜（双模存储扩展版）SillyTavern 原生扩展入口。
 * 注意：SillyTavern 加载三方扩展 ES 模块时会等待顶层同步执行完成，
 * 因此严禁在顶层 `await APP_READY`（会死锁 `initExtensions()`），必须通过 `void bootstrap()` 异步启动。
 */

import { createHostAdapter } from './src/host-adapter.js';
import { createIdbStorage, getWardrobeAccountScope } from './src/storage-idb.js';
import { createServerStorage } from './src/storage-server.js';
import { createStorageManager } from './src/storage-manager.js';
import { startZhenxinWardrobe } from './src/wardrobe-core.js';

const EXTENSION_VERSION = '2.5.0-ext.6';

/**
 * 等待酒馆上下文与 `APP_READY` 就绪，兼容扩展加载早于或晚于 `APP_READY` 的两种时序。
 * @returns {Promise<object>} SillyTavern 上下文对象。
 */
async function waitForSillyTavernReady() {
  const deadline = Date.now() + 15000;
  while (!window.SillyTavern?.getContext && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const getContext = () => window.SillyTavern?.getContext?.();
  const context = getContext();
  if (!context) {
    throw new Error('未检测到 SillyTavern.getContext()，无法启动甄心甄意扩展。');
  }

  const eventSource = context.eventSource;
  const appReadyEvent = context.eventTypes?.APP_READY ?? context.event_types?.APP_READY;
  if (eventSource && appReadyEvent) {
    await new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        if (typeof eventSource.removeListener === 'function') {
          eventSource.removeListener(appReadyEvent, done);
        }
        resolve();
      };
      // APP_READY 属于 EventEmitter autoFireAfterEmit 事件，若已触发会立即回调；兜底定时防止极少数宿主版本未派发。
      const fallbackTimer = setTimeout(done, 3000);
      eventSource.on(appReadyEvent, done);
    });
  }
  return getContext();
}

/**
 * 动态加载酒馆原生世界书模块；单元测试或受限宿主下失败时优雅降级为 null。
 * @returns {Promise<object|null>}
 */
async function loadWorldInfoModule() {
  try {
    return await import('../../../../scripts/world-info.js');
  } catch (err) {
    console.warn('[甄心甄意·衣柜] 无法直接加载 world-info.js，将退回 context 基础世界书接口。', err);
    return null;
  }
}

/**
 * 异步引导扩展：建立原生宿主适配、初始化双模存储并挂载衣柜核心界面。
 * @returns {Promise<void>}
 */
async function bootstrap() {
  try {
    const context = await waitForSillyTavernReady();
    const worldInfoModule = await loadWorldInfoModule();
    const host = createHostAdapter({
      win: window,
      getContext: () => window.SillyTavern.getContext(),
      worldInfoModule,
    });
    const accountScope = await getWardrobeAccountScope(host);
    const serverClient = createServerStorage({
      accountScope,
      fetchImpl: window.fetch.bind(window),
      getHeaders: () => window.SillyTavern.getContext().getRequestHeaders(),
    });
    const idbClient = createIdbStorage({ indexedDB: window.indexedDB, accountScope });
    const storage = createStorageManager({
      context,
      getContext: () => window.SillyTavern.getContext(),
      serverClient,
      idbClient,
      win: window,
    });

    await storage.init();
    await startZhenxinWardrobe({
      accountScope,
      host,
      storage,
      version: EXTENSION_VERSION,
    });
  } catch (err) {
    console.error('[甄心甄意·衣柜] 原生扩展启动失败：', err);
  }
}

void bootstrap();
