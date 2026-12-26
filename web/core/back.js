// Rad Music - 统一返回控制器（P0 核心：纯栈逻辑，DOM / history / 原生桥接在 P1 注入）
// 设计依据：docs/frontend-redesign-spec.md §8.6
//  * 严格层级：浮层（LIFO）→ 路由上一级 → 根（交给系统退出）。
//  * 一级页面（library/search/discover/settings 子页退尽）返回 → home。
//  * 任何界面返回按钮 / Esc / 安卓返回 / 浏览器 Back 都必须走同一入口。
//  * 本模块不直接触碰 window.history / DOM，便于单测；P1 由 history 适配层与 RadMusicBack 桥接。

const HOME = () => ({ route: 'home', params: {} });

function cloneParams(params) {
  if (!params || typeof params !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function freezeEntry(entry) {
  return Object.freeze({ route: entry.route, params: Object.freeze(cloneParams(entry.params)) });
}

function sameEntry(a, b) {
  if (!a || !b || a.route !== b.route) return false;
  const ak = Object.keys(a.params || {});
  const bk = Object.keys(b.params || {});
  if (ak.length !== bk.length) return false;
  return ak.every((k) => a.params[k] === b.params[k]);
}

const TOP_LEVEL = new Set(['library', 'search', 'discover']);

/** 设置页路由的祖先：settings/plugins/<id> → settings/plugins → settings/<tab> → settings → home */
function settingsParent(params) {
  if (params && params.sub) return { route: 'settings', params: { id: params.id || 'plugins' } };
  if (params && params.id) return { route: 'settings', params: {} };
  return HOME();
}

/** 严格层级：返回当前路由的父级（null 表示根）。 */
export function parentOf(route, params = {}) {
  switch (route) {
    case 'home':
      return null;
    case 'settings':
      return settingsParent(params);
    case 'library':
    case 'search':
    case 'discover':
      return HOME();
    // 曲库内的二级列表：返回曲库（而不是互相跳转）
    case 'playlists':
    case 'albums':
    case 'artists':
    case 'mv':
      return { route: 'library', params: {} };
    // 详情页：返回对应列表
    case 'playlist':
      return { route: 'playlists', params: {} };
    case 'album':
      return { route: 'albums', params: {} };
    case 'artist':
      return { route: 'artists', params: {} };
    // 低频入口：归属设置
    case 'downloads':
    case 'import':
    case 'convert':
      return { route: 'settings', params: {} };
    default:
      return HOME();
  }
}

/** 由任意路由（含深链）构造从 home 到目标的规范祖先链。 */
export function buildRouteChain(route, params = {}) {
  const chain = [];
  let current = { route: typeof route === 'string' && route ? route : 'home', params: cloneParams(params) };
  if (current.route === 'home') return [freezeEntry(HOME())];
  let guard = 0;
  while (current && guard++ < 24) {
    chain.unshift(freezeEntry(current));
    const parent = parentOf(current.route, current.params);
    if (!parent) break;
    if (sameEntry(parent, current)) break;
    current = parent;
  }
  if (!chain.length || chain[0].route !== 'home') chain.unshift(freezeEntry(HOME()));
  // 去掉相邻重复项（防御性）
  const deduped = chain.filter((entry, index) => index === 0 || !sameEntry(entry, chain[index - 1]));
  return Object.freeze(deduped);
}

function isTopLevel(route, params = {}) {
  if (route === 'home') return true;
  if (TOP_LEVEL.has(route)) return true;
  return route === 'settings' && !params.id && !params.sub;
}

export class BackController {
  /**
   * @param {{onChange?: (snapshot: object, meta: object) => void}} options
   */
  constructor({ onChange = null } = {}) {
    this._onChange = typeof onChange === 'function' ? onChange : null;
    this._layers = [];
    this._routes = [freezeEntry(HOME())];
    this._seq = 0;
  }

  get layers() {
    return this._layers.slice();
  }

  get routeStack() {
    return this._routes.slice();
  }

  get currentRoute() {
    return this._routes[this._routes.length - 1];
  }

  canGoBack() {
    return this._layers.length > 0 || this._routes.length > 1;
  }

  snapshot() {
    return Object.freeze({
      routes: this._routes.slice(),
      layers: this._layers.slice(),
      canGoBack: this.canGoBack(),
      topLayer: this.peekLayer(),
      currentRoute: this.currentRoute,
    });
  }

  routes() {
    return this._routes.slice();
  }

  peekLayer() {
    return this._layers.length ? this._layers[this._layers.length - 1] : null;
  }

  /** 重置到初始状态（启动 / 登出 / 测试用）。 */
  reset(route = 'home', params = {}) {
    this._layers = [];
    this._routes = Array.from(buildRouteChain(route, params));
    this._emit('reset');
    return this.snapshot();
  }

  /**
   * 切换到某个路由：
   *  - 一级页：栈重置为 [home, 目标]（home 为 [home]），tab 切换不累积旧详情；
   *  - 详情 / 设置子页 / 深链：按 parentOf 构造完整祖先链。
   */
  pushRoute(route, params = {}) {
    const normalized = cloneParams(params);
    if (route === 'home') {
      this._routes = [freezeEntry(HOME())];
    } else if (isTopLevel(route, normalized)) {
      this._routes = [freezeEntry(HOME()), freezeEntry({ route, params: normalized })];
    } else {
      this._routes = Array.from(buildRouteChain(route, normalized));
    }
    this._emit('push-route', { route, params: normalized });
    return this.currentRoute;
  }

  /** 仅替换栈顶参数（搜索关键词 / 语言重渲染等，不新增返回层）。 */
  replaceTop(route, params = {}) {
    const top = this.currentRoute;
    if (route && route !== top.route) return this.pushRoute(route, params);
    this._routes[this._routes.length - 1] = freezeEntry({ route: top.route, params: cloneParams(params) });
    this._emit('replace-top');
    return this.currentRoute;
  }

  /** 压入浮层 / 全屏层；必须经此处登记，BackController 才能按 LIFO 关闭。 */
  pushLayer(layer = {}) {
    if (!layer || typeof layer !== 'object') throw new TypeError('layer must be an object');
    const id = layer.id || `layer:${++this._seq}`;
    if (this._layers.some((item) => item.id === id)) throw new Error(`layer already open: ${id}`);
    const entry = Object.freeze({
      ...layer,
      id,
      kind: layer.kind || 'dialog',
      dismissible: layer.dismissible !== false,
    });
    this._layers.push(entry);
    this._emit('push-layer', { layer: entry });
    return entry;
  }

  /** 按 id 移除任意层（路由切换 / 外部强制清理用，不走关闭动画）。 */
  removeLayer(id) {
    const index = this._layers.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this._layers.splice(index, 1);
    this._emit('remove-layer', { id });
    return true;
  }

  clearLayers() {
    if (!this._layers.length) return;
    this._layers = [];
    this._emit('clear-layers');
  }

  /**
   * 唯一返回入口：关闭栈顶层（触发其 onDismiss）或退回上一路由；根路由返回 false。
   * @param {{via?: 'back'|'escape'|'predictive'|'ui'}} options
   */
  requestBack({ via = 'back' } = {}) {
    if (this._layers.length) {
      const layer = this._layers[this._layers.length - 1];
      if (layer.dismissible === false) {
        return { handled: false, blocked: true, reason: 'layer-locked', layer, via };
      }
      this._layers.pop();
      if (typeof layer.onDismiss === 'function') {
        try {
          layer.onDismiss({ via, layer });
        } catch (error) {
          // 关闭回调异常不应阻塞返回栈；交给全局错误处理
          if (typeof console !== 'undefined') console.error('[back] layer onDismiss failed', error);
        }
      }
      this._emit('dismiss-layer', { layer, via });
      return { handled: true, type: 'layer', layer, via };
    }
    if (this._routes.length > 1) {
      const from = this._routes.pop();
      const to = this.currentRoute;
      this._emit('route-back', { from, to, via });
      return { handled: true, type: 'route', from, to, via };
    }
    return { handled: false, blocked: false, type: 'root', via };
  }

  _emit(type, meta = {}) {
    if (!this._onChange) return;
    try {
      this._onChange(this.snapshot(), { type, ...meta });
    } catch (error) {
      if (typeof console !== 'undefined') console.error('[back] onChange failed', error);
    }
  }
}

export { HOME, isTopLevel, sameEntry };
export default BackController;
