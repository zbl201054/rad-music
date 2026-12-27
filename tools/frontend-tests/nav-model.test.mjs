// 插件侧边栏导航模型单测：node --test tools/frontend-tests/nav-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_NAV_ITEMS, buildNavModel, pluginNavEntry, resolvePluginSidebarIcon, sanitizeSvgMarkup,
  DEFAULT_PLUGIN_ICON, SETTINGS_NAV_ID,
} from '../../web/core/nav-model.js';

const plugins = () => ([
  {
    id: 'equalizer.dsp', pakagename: 'com.radmusic.equalizer', name: '均衡器音效', version: '0.2.0',
    enabled: true, icon: 'icon.png',
    sidebar: { enabled: true, title: '均衡器', order: 60 },
  },
  {
    id: 'ffmpeg.tools', pakagename: 'com.radmusic.ffmpeg', name: '格式转换', version: '1.0.0',
    enabled: true, icon: 'icon.png',
    sidebar: { enabled: false, title: '格式转换', order: 70 },
  },
  {
    id: 'recommend.assistant', pakagename: 'com.radmusic.recommend', name: '智能推荐', version: '0.1.0',
    enabled: true, icon: 'icon.png', sidebar: false,
  },
  {
    id: 'com.example.disabled', pakagename: 'com.example.disabled', name: '已停用插件', version: '1.0.0',
    enabled: false, icon: 'icon.png',
    sidebar: { enabled: true, title: '不该出现', order: 1 },
  },
]);

test('nav-model: 核心列表不含任何插件按钮（包括内置 convert / equalizer）', () => {
  const ids = CORE_NAV_ITEMS.map((item) => item.id);
  assert.deepEqual(ids, ['home', 'library', 'search', 'discover', 'fm', 'recent', 'stats', 'playlists', 'albums', 'artists', 'mv', 'downloads', 'import', 'settings']);
  for (const pluginId of ['convert', 'equalizer', 'recommend', 'plugin:com.radmusic.equalizer']) {
    assert.equal(ids.includes(pluginId), false, pluginId);
  }
  const settings = CORE_NAV_ITEMS.find((item) => item.id === SETTINGS_NAV_ID);
  assert.equal(settings.fixed, true);
  assert.equal(settings.hideable, false);
});

test('nav-model: 仅 sidebar.enabled 且插件启用时生成入口，并按 order 排序', () => {
  const extra = {
    id: 'com.example.tool', pakagename: 'com.example.tool', name: '示例工具', version: '1.0.0',
    enabled: true, sidebar: { enabled: true, title: '示例工具', order: 20 },
  };
  const extraSameOrder = {
    id: 'com.example.aaa', pakagename: 'com.example.aaa', name: 'A 工具', version: '1.0.0',
    enabled: true, sidebar: { enabled: true, order: 20 },
  };
  const model = buildNavModel({ plugins: [...plugins(), extra, extraSameOrder] });
  const ids = model.nav.map((item) => item.id);
  assert.deepEqual(ids, [
    'home', 'library', 'search', 'discover',
    'plugin:com.example.tool', 'plugin:com.example.aaa', 'plugin:com.radmusic.equalizer',
    'settings',
  ]);
  assert.equal(ids.includes('plugin:com.radmusic.ffmpeg'), false, 'sidebar.enabled=false 不加入');
  assert.equal(ids.includes('plugin:com.radmusic.recommend'), false, 'sidebar:false 不加入');
  assert.equal(ids.includes('plugin:com.example.disabled'), false, 'enabled=false 插件不加入');

  const eq = model.nav.find((item) => item.id === 'plugin:com.radmusic.equalizer');
  assert.equal(eq.kind, 'plugin');
  assert.equal(eq.title, '均衡器');
  assert.equal(eq.order, 60);
  assert.equal(eq.hideable, true);
  assert.deepEqual(eq.action, { type: 'open-plugin-panel', pluginId: 'equalizer.dsp' });

  // 没有 title 时回退插件 name；没有 name 时回退 pakagename
  const noTitle = pluginNavEntry({ id: 'a', pakagename: 'p.a', name: 'A', sidebar: { enabled: true } });
  assert.equal(noTitle.title, 'A');
  assert.equal(noTitle.order, 100);
  assert.equal(pluginNavEntry({ id: 'x', pakagename: 'p.x', sidebar: { enabled: false } }), null);
});

test('nav-model: 隐藏规则（settings 不可隐藏、插件入口可隐藏、全部功能保留）', () => {
  const model = buildNavModel({
    plugins: plugins(),
    hidden: ['search', 'library', 'plugin:com.radmusic.equalizer', 'settings', 'not-a-real-item'],
  });
  const navIds = model.nav.map((item) => item.id);
  assert.deepEqual(navIds, ['home', 'discover', 'settings']);
  // 设置仍然固定存在且未被标记隐藏
  const settings = model.nav.find((item) => item.id === 'settings');
  assert.equal(settings.hidden, false);
  // 隐藏项进入 hidden 列表（settings 除外）
  const hiddenIds = model.hidden.map((item) => item.id).sort();
  assert.deepEqual(hiddenIds, ['library', 'plugin:com.radmusic.equalizer', 'search']);
  assert.equal(model.overflow.desktop, true);
  assert.equal(model.overflow.mobile, true);
  // 「全部功能」保留全部入口（含隐藏项）
  const allIds = model.all.map((item) => item.id);
  assert.ok(allIds.includes('plugin:com.radmusic.equalizer'));
  assert.ok(allIds.includes('search') && allIds.includes('library') && allIds.includes('playlists'));
  assert.equal(allIds[allIds.length - 1], 'settings');

  // 移动 dock：只放宿主一级页，插件入口不进 dock；设置固定保留
  const dockIds = model.dock.map((item) => item.id);
  assert.deepEqual(dockIds, ['home', 'discover', 'settings']);

  // 无隐藏项时，桌面不需要「更多」；但存在插件入口 / 二级入口时移动端仍需要
  const clean = buildNavModel({ plugins: plugins(), hidden: [] });
  assert.equal(clean.overflow.desktop, false);
  assert.equal(clean.overflow.mobile, true);
  assert.deepEqual(clean.plugins.map((item) => item.id), ['plugin:com.radmusic.equalizer']);
  const bare = buildNavModel({ plugins: [], hidden: [] });
  assert.equal(bare.overflow.desktop, false);
  assert.equal(bare.overflow.mobile, true); // 二级入口仍需全部功能可达
});

test('nav-model: SVG 消毒只放行白名单图形', () => {
  const good = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4z" fill="currentColor"/></svg>';
  assert.equal(sanitizeSvgMarkup(good), good);
  const circle = '<svg viewBox="0 0 24 24"><g transform="translate(2 2)"><circle cx="10" cy="10" r="8" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></g></svg>';
  assert.equal(sanitizeSvgMarkup(circle), circle);

  const bad = [
    '<svg onload="alert(1)"></svg>',
    '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg viewBox="0 0 24 24"><image href="https://evil.test/x.png"/></svg>',
    '<svg viewBox="0 0 24 24"><use href="#x"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill:red"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="url(#g)"/></svg>',
    '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0"/></svg>',
    '<svg viewBox="0 0 24 24"><a href="javascript:alert(1)"><path d="M0 0"/></a></svg>',
    '<img src="x" onerror="alert(1)">',
    '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg><script>alert(1)</script>',
    `<svg>${'<path d="M0 0"/>'.repeat(1200)}</svg>`,
    '<div><svg viewBox="0 0 24 24"></svg></div>',
  ];
  for (const markup of bad) {
    assert.equal(sanitizeSvgMarkup(markup), '', markup.slice(0, 80));
  }
  assert.equal(sanitizeSvgMarkup(null), '');
});

test('nav-model: 插件图标解析顺序（svg 内联 → sidebar.icon → 顶层 icon → 默认图标）', () => {
  const svg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" fill="currentColor"/></svg>';
  // 1) 内联 SVG 优先，消毒后返回
  const inline = resolvePluginSidebarIcon({
    id: 'equalizer.dsp', pakagename: 'com.radmusic.equalizer', version: '0.2.0', icon: 'icon.png',
    sidebar: { enabled: true, icon: 'icon.png', icon_svg: svg },
  });
  assert.equal(inline.kind, 'svg-inline');
  assert.equal(inline.svg, svg);
  assert.equal(inline.tint, 'currentColor');

  // 内联 SVG 非法时退回 sidebar.icon
  const fallbackFromBadSvg = resolvePluginSidebarIcon({
    id: 'x.y', pakagename: 'p.x', version: '1.0', icon: 'icon.png',
    sidebar: { enabled: true, icon_svg: '<svg onload="evil()"><path d="M0 0"/></svg>', icon: 'assets/eq.svg' },
  });
  assert.equal(fallbackFromBadSvg.kind, 'svg-url');
  assert.equal(fallbackFromBadSvg.src, '/music/plugins/x.y/sidebar-icon?v=1.0');
  assert.equal(fallbackFromBadSvg.tint, 'currentColor');

  // 2) sidebar.icon 位图
  const raster = resolvePluginSidebarIcon({
    id: 'x.y', pakagename: 'p.x', version: '1.0', icon: 'icon.png',
    sidebar: { enabled: true, icon: 'assets/icon.webp' },
  });
  assert.equal(raster.kind, 'img');
  assert.equal(raster.src, '/music/plugins/x.y/sidebar-icon?v=1.0');

  // 3) 未声明 sidebar 图标时使用顶层 icon
  const topLevel = resolvePluginSidebarIcon({ id: 'x.y', pakagename: 'p.x', version: '1.0', icon: 'icon.png', sidebar: { enabled: true } });
  assert.equal(topLevel.kind, 'img');
  assert.equal(topLevel.src, '/music/plugins/x.y/icon?v=1.0');

  // 4) 完全没有图标 → 默认图标（由当前主题图标集渲染）
  const none = resolvePluginSidebarIcon({ id: 'x.y', pakagename: 'p.x', sidebar: { enabled: true } });
  assert.deepEqual({ ...none }, { kind: 'default', icon: DEFAULT_PLUGIN_ICON });
  assert.equal(DEFAULT_PLUGIN_ICON, 'plugin');

  // 生成条目时携带图标描述符
  const entry = pluginNavEntry({
    id: 'x.y', pakagename: 'p.x', name: '无图标插件', enabled: true,
    sidebar: { enabled: true, title: '无图标' },
  });
  assert.equal(entry.icon.kind, 'default');
  assert.equal(entry.icon.icon, 'plugin');
});
