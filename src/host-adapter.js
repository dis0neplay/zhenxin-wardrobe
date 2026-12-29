/**
 * 原生 SillyTavern 宿主适配器。
 * 将甄心甄意原版依赖的酒馆助手事件总线与世界书查询函数，桥接到酒馆原生 context 与 world-info 模块，
 * 彻底移除 TavernHelper 依赖，同时保持调用方契约（含 `{ stop() }` 清理句柄）不变。
 */

/**
 * 构建原生酒馆宿主适配器。
 * @param {object} options 适配器依赖项。
 * @param {Window} [options.win=window] 酒馆主窗口对象。
 * @param {() => object} [options.getContext] 读取 `SillyTavern.getContext()` 的函数。
 * @param {object|null} [options.worldInfoModule=null] 动态导入的 `/scripts/world-info.js` 模块。
 * @param {'native'|'tavernhelper'} [options.runtimeMode='native'] 当前运行形态标记。
 * @returns {object} 供 `wardrobe-core.js` 使用的宿主接口。
 */
export function createHostAdapter({ win = globalThis.window, getContext, worldInfoModule = null, runtimeMode = 'native' } = {}) {
  const resolveContext = typeof getContext === 'function'
    ? getContext
    : () => win?.SillyTavern?.getContext?.() ?? {};

  /**
   * 动态导入宿主 SillyTavern 模块；在 iframe/srcdoc 中运行时委托父窗口执行 `import()` 以复用宿主实例。
   * @param {string} specifier 模块路径（如 `/scripts/openai.js`）。
   * @returns {Promise<any>}
   */
  function importHostModule(specifier) {
    if (win && win !== globalThis.window && typeof win.eval === 'function') {
      return win.eval(`import(${JSON.stringify(specifier)})`);
    }
    return import(specifier);
  }

  /**
   * 统一订阅酒馆原生 `eventSource`，并返回幂等的 `{ stop() }` 卸载句柄。
   * @param {'on'|'makeFirst'|'makeLast'} method 订阅优先级方法名。
   * @param {string} event 事件名。
   * @param {(...args: unknown[]) => unknown} listener 回调函数。
   * @returns {{ stop: () => void }} 解除订阅句柄。
   */
  function subscribe(method, event, listener) {
    const source = resolveContext().eventSource;
    if (!source || !event || typeof listener !== 'function') {
      return { stop() {} };
    }
    const register = typeof source[method] === 'function' ? source[method] : source.on;
    register.call(source, event, listener);
    let stopped = false;
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        if (typeof source.removeListener === 'function') {
          source.removeListener(event, listener);
        }
      },
    };
  }

  /** @param {string} event 事件名。 @param {Function} listener 回调。 @returns {{ stop: () => void }} */
  const eventOn = (event, listener) => subscribe('on', event, listener);
  /** @param {string} event 事件名。 @param {Function} listener 回调。 @returns {{ stop: () => void }} */
  const eventMakeFirst = (event, listener) => subscribe('makeFirst', event, listener);
  /** @param {string} event 事件名。 @param {Function} listener 回调。 @returns {{ stop: () => void }} */
  const eventMakeLast = (event, listener) => subscribe('makeLast', event, listener);

  /**
   * 返回酒馆全部可用世界书名称列表。
   * @returns {string[]} 去重后的世界书名称数组。
   */
  function getWorldbookNames() {
    const context = resolveContext();
    const raw = Array.isArray(worldInfoModule?.world_names)
      ? worldInfoModule.world_names
      : (typeof context.getWorldInfoNames === 'function' ? context.getWorldInfoNames() : []);
    return [...new Set((raw ?? []).filter(name => typeof name === 'string' && name.trim()))];
  }

  /**
   * 返回当前已启用的全局世界书名称列表。
   * @returns {string[]}
   */
  function getGlobalWorldbookNames() {
    const raw = worldInfoModule?.selected_world_info;
    return Array.isArray(raw) ? raw.filter(name => typeof name === 'string' && name.trim()) : [];
  }

  /**
   * 返回当前聊天绑定的世界书名称。
   * @returns {string|null} 未绑定时返回 null。
   */
  function getChatWorldbookName() {
    const context = resolveContext();
    const key = worldInfoModule?.METADATA_KEY || 'world_info';
    const name = context.chatMetadata?.[key];
    return typeof name === 'string' && name.trim() ? name : null;
  }

  /**
   * 返回当前角色卡绑定的主世界书与附加世界书名称，与酒馆原生 `world-info.js` 查找规则一致。
   * @returns {{ primary: string|null, additional: string[] }}
   */
  function getCharWorldbookNames() {
    const context = resolveContext();
    const chid = context.characterId;
    const character = chid != null ? context.characters?.[chid] : null;
    if (!character) return { primary: null, additional: [] };

    const primaryRaw = character.data?.extensions?.world;
    const primary = typeof primaryRaw === 'string' && primaryRaw.trim() ? primaryRaw : null;

    const avatar = typeof character.avatar === 'string' ? character.avatar : '';
    const baseName = avatar.replace(/\.[^/.]+$/, '');
    const charLore = worldInfoModule?.world_info?.charLore;
    const matched = Array.isArray(charLore)
      ? charLore.find(entry => entry && (entry.name === baseName || entry.name === avatar))
      : null;
    const additional = Array.isArray(matched?.extraBooks)
      ? [...new Set(matched.extraBooks.filter(name => typeof name === 'string' && name.trim()))]
      : [];

    return { primary, additional };
  }

  const initialContext = resolveContext();
  const tavern_events = initialContext.eventTypes ?? initialContext.event_types ?? {};

  return {
    win,
    runtimeMode,
    importHostModule,
    getContext: resolveContext,
    eventOn,
    eventMakeFirst,
    eventMakeLast,
    tavern_events,
    getWorldbookNames,
    getGlobalWorldbookNames,
    getChatWorldbookName,
    getCharWorldbookNames,
  };
}
