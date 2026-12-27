// Rad Music - 导航数据模型（P0/P1 共用，纯函数可在 Node 中单测）
// 规则（docs/frontend-redesign-spec.md §8.5 / §9.5）：
//  * 核心导航只有宿主自己的页面；任何插件（包括随应用内置的 equalizer / ffmpeg / recommend）的侧边栏按钮
//    都不写死在核心列表里，而是由 GET /music/plugins 返回的 plugin.sidebar 元数据动态生成。
//  * 仅当 plugin.enabled !== false 且 plugin.sidebar.enabled === true 时生成入口；按 sidebar.order 升序，
//    同 order 按标题 / pakagename 字典序，保证确定性。
//  * 设置入口固定显示、不可隐藏（即使 nav_hidden 中出现 'settings' 也忽略）。
//  * 图标解析顺序：sidebar.icon_svg（内联 SVG，需消毒）→ sidebar.icon（文件，svg 可着色）→
//    顶层 icon（插件包图标）→ 默认语义图标 'plugin'（由当前主题图标集渲染）。

export const DEFAULT_PLUGIN_ICON = 'plugin';
export const SETTINGS_NAV_ID = 'settings';

/** 宿主自己的导航项；不含任何插件入口（包括 convert / 均衡器等）。 */
export const CORE_NAV_ITEMS = Object.freeze([
  Object.freeze({ id: 'home', route: 'home', group: 'primary', icon: 'home', order: 10, hideable: true, fixed: false }),
  Object.freeze({ id: 'library', route: 'library', group: 'primary', icon: 'library', order: 20, hideable: true, fixed: false }),
  Object.freeze({ id: 'search', route: 'search', group: 'primary', icon: 'search', order: 30, hideable: true, fixed: false }),
  Object.freeze({ id: 'discover', route: 'discover', group: 'primary', icon: 'globe', order: 40, hideable: true, fixed: false }),
  Object.freeze({ id: 'fm', route: 'fm', group: 'secondary', icon: 'sparkles', order: 44, hideable: true, fixed: false }),
  Object.freeze({ id: 'recent', route: 'recent', group: 'secondary', icon: 'clock', order: 45, hideable: true, fixed: false }),
  Object.freeze({ id: 'stats', route: 'stats', group: 'secondary', icon: 'equalizer', order: 46, hideable: true, fixed: false }),
  Object.freeze({ id: 'playlists', route: 'playlists', group: 'secondary', icon: 'playlist', order: 50, hideable: true, fixed: false }),
  Object.freeze({ id: 'albums', route: 'albums', group: 'secondary', icon: 'album', order: 60, hideable: true, fixed: false }),
  Object.freeze({ id: 'artists', route: 'artists', group: 'secondary', icon: 'star', order: 70, hideable: true, fixed: false }),
  Object.freeze({ id: 'mv', route: 'mv', group: 'secondary', icon: 'video', order: 80, hideable: true, fixed: false }),
  Object.freeze({ id: 'downloads', route: 'downloads', group: 'secondary', icon: 'download', order: 90, hideable: true, fixed: false }),
  Object.freeze({ id: 'import', route: 'import', group: 'secondary', icon: 'upload', order: 95, hideable: true, fixed: false }),
  // 设置固定显示、不可隐藏（D12）
  Object.freeze({ id: SETTINGS_NAV_ID, route: 'settings', group: 'primary', icon: 'settings', order: 10000, hideable: false, fixed: true }),
]);

const SVG_MAX_BYTES = 16 * 1024;
const ALLOWED_SVG_TAGS = new Set(['svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
const ALLOWED_SVG_ATTRS = new Set([
  'xmlns', 'viewbox', 'width', 'height', 'fill', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'fill-opacity', 'fill-rule',
  'clip-rule', 'opacity', 'transform', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1',
  'x2', 'y1', 'y2', 'points', 'vector-effect', 'aria-hidden', 'focusable', 'preserveaspectratio',
]);
const SVG_ALLOWED_ATTR_LOCAL = new Set([...ALLOWED_SVG_ATTRS].map((name) => name.toLowerCase()));

/**
 * 保守消毒插件内联 SVG：只保留白名单标签 / 属性，拒绝脚本、事件、外链、样式、foreignObject 等。
 * 不合法返回空字符串（调用方回退到默认图标）。纯字符串实现，便于无 DOM 环境单测。
 */
export function sanitizeSvgMarkup(markup, { maxBytes = SVG_MAX_BYTES } = {}) {
  if (typeof markup !== 'string') return '';
  const text = markup.trim();
  if (!text || text.length > maxBytes) return '';
  if (!/^<svg[\s>]/i.test(text) || !/<\/svg>$/i.test(text)) return '';
  if (/<!--|<!\[CDATA\[|<!DOCTYPE|<\?/i.test(text)) return '';
  if (/(?:javascript|vbscript|data)\s*:/i.test(text)) return '';
  if (/url\s*\(/i.test(text)) return '';
  if (/\bon[a-z]+\s*=/i.test(text)) return '';
  if (/<\s*(script|style|foreignobject|iframe|image|use|a|animate|set|title|desc)\b/i.test(text)) return '';

  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/g;
  let match;
  let tagCount = 0;
  while ((match = tagRe.exec(text))) {
    const name = match[2].toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(name)) return '';
    const attrs = match[3] || '';
    if (/\/\s*$/.test(attrs) === false && match[1] === '' && name !== 'svg' && attrs === '') {
      // 无属性的普通标签也合法（如 <g>），无需额外处理
    }
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=/g;
    let attr;
    while ((attr = attrRe.exec(attrs))) {
      const rawName = attr[1].toLowerCase();
      if (rawName.includes(':')) return ''; // 禁止 xlink: / xml: 命名空间属性（xmlns 除外）
      if (!SVG_ALLOWED_ATTR_LOCAL.has(rawName)) return '';
    }
    tagCount++;
  }
  if (!tagCount) return '';
  const outside = text.replace(tagRe, '');
  if (/[<>]/.test(outside)) return '';
  return text;
}

function pluginKey(plugin) {
  return String((plugin && (plugin.pakagename || plugin.id)) || '').trim();
}

/**
 * 解析插件侧边栏图标描述符。不返回可直接注入的 URL 之外的内容；
 * svg-inline 已经过消毒，svg-url 由加载器 fetch 后再次消毒并支持 currentColor 着色。
 */
export function resolvePluginSidebarIcon(plugin = {}) {
  const sidebar = plugin && plugin.sidebar && typeof plugin.sidebar === 'object' ? plugin.sidebar : {};
  const apiId = String(plugin.id || pluginKey(plugin) || '').trim();
  const version = String(plugin.version || '');

  const inline = sidebar.icon_svg != null ? sidebar.icon_svg : sidebar.iconSvg;
  if (typeof inline === 'string' && inline.trim()) {
    const svg = sanitizeSvgMarkup(inline);
    if (svg) return Object.freeze({ kind: 'svg-inline', svg, tint: 'currentColor' });
  }

  if (apiId && typeof sidebar.icon === 'string' && sidebar.icon.trim()) {
    const path = sidebar.icon.trim();
    const src = `/music/plugins/${encodeURIComponent(apiId)}/sidebar-icon?v=${encodeURIComponent(version)}`;
    return /\.svg(?:\?|#|$)/i.test(path)
      ? Object.freeze({ kind: 'svg-url', src, tint: 'currentColor' })
      : Object.freeze({ kind: 'img', src });
  }

  if (apiId && typeof plugin.icon === 'string' && plugin.icon.trim()) {
    const path = plugin.icon.trim();
    const src = `/music/plugins/${encodeURIComponent(apiId)}/icon?v=${encodeURIComponent(version)}`;
    return /\.svg(?:\?|#|$)/i.test(path)
      ? Object.freeze({ kind: 'svg-url', src, tint: 'currentColor' })
      : Object.freeze({ kind: 'img', src });
  }

  return Object.freeze({ kind: 'default', icon: DEFAULT_PLUGIN_ICON });
}

/** 单个插件 → 侧边栏条目；未启用或未声明 sidebar.enabled 时返回 null。 */
export function pluginNavEntry(plugin) {
  if (!plugin || typeof plugin !== 'object') return null;
  const key = pluginKey(plugin);
  if (!key) return null;
  if (plugin.enabled === false) return null;
  const sidebar = plugin.sidebar;
  if (!sidebar || sidebar.enabled !== true) return null;
  const apiId = String(plugin.id || key);
  const order = Number.isFinite(Number(sidebar.order)) ? Number(sidebar.order) : 100;
  const title = String(sidebar.title || plugin.name || key).trim() || key;
  return Object.freeze({
    id: `plugin:${key}`,
    kind: 'plugin',
    pluginKey: key,
    pluginId: apiId,
    route: null,
    title,
    icon: resolvePluginSidebarIcon(plugin),
    order,
    group: 'plugin',
    hideable: true,
    fixed: false,
    action: Object.freeze({ type: 'open-plugin-panel', pluginId: apiId }),
  });
}

function comparePluginEntries(a, b) {
  if (a.order !== b.order) return a.order - b.order;
  const byTitle = a.title.localeCompare(b.title, 'zh-CN');
  if (byTitle !== 0) return byTitle;
  return a.pluginKey < b.pluginKey ? -1 : a.pluginKey > b.pluginKey ? 1 : 0;
}

/**
 * 生成完整导航模型。
 * @param {object} opts
 * @param {Array} opts.plugins  GET /music/plugins 的 plugins 列表
 * @param {string[]} opts.hidden  nav_hidden（settings 会被忽略）
 * @param {'desktop'|'mobile'} opts.mode
 */
export function buildNavModel({ plugins = [], hidden = [], mode = 'desktop' } = {}) {
  const hiddenSet = new Set((Array.isArray(hidden) ? hidden : []).filter((id) => typeof id === 'string' && id !== SETTINGS_NAV_ID));

  const core = CORE_NAV_ITEMS.map((item) => Object.freeze({
    ...item,
    kind: 'core',
    hidden: item.hideable ? hiddenSet.has(item.id) : false,
  }));

  const pluginEntries = (Array.isArray(plugins) ? plugins : [])
    .map(pluginNavEntry)
    .filter(Boolean)
    .sort(comparePluginEntries)
    .map((entry) => Object.freeze({ ...entry, hidden: hiddenSet.has(entry.id) }));

  // 桌面 / 面板顺序：一级 core（按 order）→ 可见插件（按 sidebar.order）→ 设置（永远最后）
  const nav = [
    ...core.filter((item) => item.group === 'primary' && item.id !== SETTINGS_NAV_ID && !item.hidden),
    ...pluginEntries.filter((entry) => !entry.hidden),
    ...core.filter((item) => item.id === SETTINGS_NAV_ID),
  ].sort((a, b) => {
    if (a.id === SETTINGS_NAV_ID) return 1;
    if (b.id === SETTINGS_NAV_ID) return -1;
    return 0; // 保留上面三段拼接顺序（core 已按 order；插件按 order）
  });

  // 移动底栏只放宿主一级页；插件入口与二级入口进入「全部功能」/ 更多面板
  const dockCore = core
    .filter((item) => item.group === 'primary')
    .sort((a, b) => a.order - b.order)
    .filter((item) => item.id === SETTINGS_NAV_ID || !item.hidden);

  // 全部功能：全部核心项（含隐藏）+ 启用插件入口（含隐藏）+ 设置固定项
  const all = [
    ...core.filter((item) => item.group === 'primary' && item.id !== SETTINGS_NAV_ID),
    ...pluginEntries,
    ...core.filter((item) => item.group === 'secondary'),
    ...core.filter((item) => item.id === SETTINGS_NAV_ID),
  ];

  const hiddenEntries = [...core, ...pluginEntries].filter((item) => item.hidden && item.hideable);
  const hasPluginEntries = pluginEntries.length > 0;

  return Object.freeze({
    mode,
    nav: Object.freeze(nav),
    dock: Object.freeze(dockCore),
    all: Object.freeze(all),
    plugins: Object.freeze(pluginEntries.filter((entry) => !entry.hidden)),
    hidden: Object.freeze(hiddenEntries),
    // 存在隐藏项或移动端有插件 / 二级入口（dock 放不下）时需要「更多 / 全部功能」
    overflow: Object.freeze({
      desktop: hiddenEntries.length > 0,
      mobile: hiddenEntries.length > 0 || hasPluginEntries || core.some((item) => item.group === 'secondary'),
    }),
  });
}

export default { buildNavModel, resolvePluginSidebarIcon, sanitizeSvgMarkup, pluginNavEntry, CORE_NAV_ITEMS };
