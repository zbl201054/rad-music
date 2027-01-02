// Rad Music - 设置页（主题 / 播放 / 音源 / 插件 / 调音 / 缓存 / 日志 / 数据 / API）
import { api, esc, errText, fmtBytes, fmtTime, toast, openFilePicker, saveText,
  qualityLabel, qualityDetail, sortQualities, pluginCategory } from './api.js';
import { icon } from './icons.js';
import {
  state, player, $, $$, openModal, closeModal, confirmDialog, promptDialog,
  saveSettings, loadSettings, applySettings, refreshConnection, loadLibrary,
  stop as stopPlayback, NAV_ITEMS, ROUTE_META, animateContentSwap, isHandheld,
  renderNav, refreshNavPlugins, openDependencyDialog
} from './app.js';
import { CORE_NAV_ITEMS, buildNavModel } from './core/nav-model.js';
import { pluginIconMarkup, hydratePluginIcons } from './ui/plugin-icon.js';
import { setUpdateWatchEnabled, requestUpdateCheck, releaseNotesSummary } from './core/update-watch.js';
import { mountDayNightToggle } from './ui/day-night-toggle.js';
import {
  DEFAULT_APPEARANCE, APPEARANCE_PRESETS, RAINBOW_SPEED_OPTIONS, normalizeAppearance, applyAppearance,
  derivePalette, readLocalBg, writeLocalBg, shrinkImage, appearanceImage, pickColorFromImage,
  backgroundKind, backgroundSnapshot, mediaPoster, clampBgSpeed, setBackgroundSpeed,
  BG_SPEED_MIN, BG_SPEED_MAX
} from './appearance.js';
import { buildSkinFile, parseSkinFile, downloadBytes, safeFileName } from './skinfile.js';
import { downloadExportFile } from './share.js';
import { drawQr } from './qr.js';
import { logoutLocalAccount } from './auth.js';
import {
  listSkins, getSkin, saveSkin, removeSkin, updateSkinMeta, updateSkinContent, skinFilePayload,
  currentSkinId, setCurrentSkinId, shrinkDataUrl, makeThumb, MAX_SKINS
} from './skins.js';
import {
  getAuthor, setAuthor, backupNow, listBackups, readBackup, openBackupFolder, queueAutoBackup,
  flushSkinsForBackup, backupGallerySkins
} from './skinbackup.js';
import {
  listLanguages, setLanguage, currentLanguage, importLanguageFile, removeLanguage,
  exportLanguage, languageStats
} from './i18n.js';

export const THEMES = [
  {id: 'violet', name: '紫罗兰', colors: ['#9a7bff', '#6a5bff', '#c9a6ff']},
  {id: 'ocean', name: '深海', colors: ['#45b3ff', '#2f7cf6', '#8fdcff']},
  {id: 'sunset', name: '日落', colors: ['#ff8059', '#ff4d79', '#ffbe8f']},
  {id: 'forest', name: '森林', colors: ['#46d39a', '#1fa97a', '#a4f0cd']},
  {id: 'sakura', name: '樱花', colors: ['#ff8ab5', '#e0508c', '#ffd0e2']},
  {id: 'mono', name: '极简', colors: ['#c3c9d4', '#8b93a1', '#e6eaf1']},
  {id: 'rainbow', name: '炫彩 · 光谱', colors: ['#ff6b6b', '#6bffb8', '#b76bff'], rainbow: true},
  {id: 'custom', name: '自定义', colors: ['#9a7bff', '#191820', '#1e1c25'], custom: true}
];

// 竖屏（≤900）把设置拆成「分类主页 → 子页」两页，按 group 分区。
// desc 只用在竖屏分类列表里（安卓设置那种「标题 + 一行说明」），桌面侧栏仍只显示 name。
const SETTINGS_GROUPS = [
  {id: 'personal', name: '个性化'},
  {id: 'content', name: '内容与来源'},
  {id: 'system', name: '系统'}
];

const TABS = [
  {id: 'accounts', name: '账号', icon: 'user', desc: '本地账户、插件账号与曲库权限', group: 'personal'},
  {id: 'appearance', name: '外观', icon: 'palette', desc: '主题、皮肤与自定义配色', group: 'personal'},
  {id: 'language', name: '语言', icon: 'globe', desc: '界面语言与语言包', group: 'personal'},
  {id: 'playback', name: '播放体验', icon: 'play', desc: '音量、淡入淡出与循环', group: 'personal'},
  {id: 'audio', name: '调音', icon: 'equalizer', desc: '均衡器与音效', group: 'personal'},
  {id: 'sources', name: '音源', icon: 'globe', desc: '音源平台与可选音质', group: 'content'},
  {id: 'plugins', name: '插件', icon: 'plugin', desc: '安装、启用与插件登录', group: 'content'},
  {id: 'lan', name: '局域网', icon: 'link', desc: '局域网开放、设备、账号权限与连接其它客户端', group: 'content'},
  {id: 'cache', name: '缓存', icon: 'folder', desc: '下载目录与缓存清理', group: 'content'},
  {id: 'data', name: '数据', icon: 'trash', desc: '曲库迁移、备份与重置', group: 'system'},
  {id: 'logs', name: '日志', icon: 'list', desc: '运行记录与问题诊断', group: 'system'},
  {id: 'version', name: '版本', icon: 'sparkles', desc: '检查更新与更新日志', group: 'system'},
  {id: 'about', name: '关于 / API', icon: 'info', desc: '接口说明与项目信息', group: 'system'}
];

let activeTab = 'appearance';
// 插件详情子页（#settings/plugins/<pluginId>）：独立一页，不再用弹窗
let activePluginId = '';
// 子页是不是从设置主页点进来的（是才 history.back()，深链直接进子页时退回 #settings）
let mobileFromHome = false;
let migrateTimer = null;   // 迁移进度轮询定时器
// 插件扫码登录的轮询定时器收口点：它活在 renderPluginDetail 的闭包里，
// 每次重画设置页都会新建一个 setInterval。旧的不清掉就会一直用选择器命中新的
// canvas，于是每重画一次就多一条 2 秒一次的 login_qr_check —— 宿主是单线程同步
// 转发插件的，几条轮询叠起来足够把 /music/request 拖到超时，表现出来就是「扫码
// 一直没反应 / 登录失效」。所以离开页面前必须先停掉上一个。
let pluginQrStop = null;
let pluginDetailSeq = 0;   // 详情页渲染序号，用于丢弃过期的异步渲染

function card(title, hint, content) {
  return '<div class="set-card"><h4>' + esc(title) + '</h4>' +
    (hint ? '<p class="hint">' + hint + '</p>' : '') + content + '</div>';
}

function fieldRow(name, desc, control) {
  return '<div class="field"><div class="field-info"><strong>' + esc(name) + '</strong>' +
    (desc ? '<span>' + desc + '</span>' : '') + '</div><div class="field-control">' + control + '</div></div>';
}

function themeSwatches() {
  const ap = normalizeAppearance(state.settings.appearance);
  const apLive = !!ap.enabled;
  return '<div class="theme-grid">' + THEMES.map((theme) => {
    const active = state.settings.theme === theme.id;
    // 自定义色板只在自定义外观真的生效时显示当前配色，否则用中性色，
    // 免得它的预览色和别的主题撞上、看起来像被选中
    const colors = theme.custom
      ? (apLive ? [ap.accent, ap.sidebar_color, ap.card_color] : ['#9a7bff', '#191820', '#1e1c25'])
      : theme.colors;
    const background = theme.rainbow
      ? 'conic-gradient(from 210deg, #ff6b6b, #ffd166, #6bffb8, #6bd5ff, #b76bff, #ff6bcb, #ff6b6b)'
      : 'linear-gradient(135deg, ' + colors[0] + ', ' + colors[1] + ')';
    const idle = theme.custom && !apLive && !active;
    return '<button class="theme-swatch' + (active ? ' active' : '') + (idle ? ' idle' : '') +
      '" data-theme-id="' + theme.id + '">' +
      '<span class="swatch-bar" style="background:' + background + '"></span>' +
      '<span>' + esc(theme.name) + '</span></button>';
  }).join('') + '</div>';
}

// 主题栏里的「我的皮肤」：只做快速切换与删除，改名 / 导出 / 应用放在下面的「皮肤与分享」里管理。
// 点卡片主体 = 应用整套；右上角小垃圾桶 = 删除（带二次确认）。
function skinGallery() {
  const skins = listSkins();
  if (!skins.length) return '';
  const current = currentSkinId();
  return '<div class="skin-gallery-label">我的皮肤<span class="skin-gallery-count">' + skins.length + '/' + MAX_SKINS + '</span></div>' +
    '<div class="skin-gallery">' + skins.map((skin) => {
    const ap = skin.appearance || {};
    const thumb = skin.thumb
      ? "background-image:url('" + skin.thumb + "');background-size:cover;background-position:center"
      : 'background-image:linear-gradient(135deg, ' + hex6(ap.accent || '#9a7bff') + ', ' + hex6(ap.bg_color || '#141317') + ')';
    const colors = [hex6(ap.bg_color || '#141317'), hex6(ap.card_color || '#1e1c25'), hex6(ap.accent || '#9a7bff')];
    const title = esc(skin.name) + (skin.author ? ' · 署名：' + esc(skin.author) : '');
    return '<div class="skin-card' + (skin.id === current ? ' active' : '') + '" data-skin="' + skin.id + '" title="' + title + '">' +
      '<span class="skin-thumb" style="' + thumb + '"></span>' +
      '<span class="skin-colors">' +
      colors.map((color) => '<i style="background:' + color + '"></i>').join('') +
      '</span>' +
      '<span class="skin-name">' + esc(skin.name) + '</span>' +
      (skin.author ? '<span class="skin-author">' + esc(skin.author) + '</span>' : '') +
      '<button class="skin-del" data-skin-del="' + skin.id + '" title="从皮肤栏删除">' + icon('trash', 12) + '</button>' +
      '</div>';
  }).join('') + '</div>';
}

// 皮肤管理列表（在「皮肤与分享」卡片里）：应用 / 修改 / 导出，全用图标按钮
function skinManager() {
  const skins = listSkins();
  if (!skins.length) {
    return '<p class="note" style="margin:0 0 10px">皮肤栏还是空的：用下面的「保存当前外观到皮肤栏」或「导入」加一张。</p>';
  }
  const current = currentSkinId();
  return '<div class="skin-manage">' + skins.map((skin) => {
    const ap = skin.appearance || {};
    const swatch = skin.thumb
      ? "background-image:url('" + skin.thumb + "');background-size:cover;background-position:center"
      : 'background-image:linear-gradient(135deg, ' + hex6(ap.accent || '#9a7bff') + ', ' + hex6(ap.bg_color || '#141317') + ')';
    const isCurrent = skin.id === current;
    const meta = [];
    meta.push(skin.author ? '署名 ' + skin.author : '未署名');
    if (isCurrent) meta.push('当前使用');
    if (skin.encrypted) meta.push('加密导入');
    return '<div class="skin-manage-row' + (isCurrent ? ' active' : '') + '">' +
      '<span class="skin-manage-thumb" style="' + swatch + '"></span>' +
      '<span class="skin-manage-meta"><strong>' + esc(skin.name) + '</strong>' +
      '<span>' + esc(meta.join(' · ')) + '</span></span>' +
      '<span class="skin-manage-actions">' +
      '<button class="icon-btn sm' + (isCurrent ? ' active' : '') + '" data-skin-apply="' + skin.id +
        '" title="' + (isCurrent ? '当前正在使用' : '应用这套皮肤') + '">' + icon('play', 15) + '</button>' +
      '<button class="icon-btn sm" data-skin-edit="' + skin.id + '" title="修改名称 / 署名 / 备注">' + icon('edit', 15) + '</button>' +
      '<button class="icon-btn sm" data-skin-export="' + skin.id + '" title="导出为 .rsk">' + icon('download', 15) + '</button>' +
      '</span></div>';
  }).join('') + '</div>';
}

// 竖屏分类主页：按分组拼「图标 + 名称 + 说明 + 右箭头」的列表（安卓设置那种行）。
// 分组标题、说明、箭头在桌面由 CSS 藏掉，桌面仍是原来的窄侧栏。
function settingsTabsHtml() {
  let lastGroup = '';
  return TABS.map((tab) => {
    const group = SETTINGS_GROUPS.find((entry) => entry.id === tab.group);
    const head = tab.group !== lastGroup
      ? '<div class="set-group-label">' + esc(group ? group.name : '') + '</div>'
      : '';
    lastGroup = tab.group;
    return head +
      '<button class="settings-tab' + (tab.id === activeTab ? ' active' : '') + '" data-tab="' + tab.id + '">' +
      '<span class="set-tab-ico">' + icon(tab.icon, 20) + '</span>' +
      '<span class="set-tab-text"><span class="set-tab-name">' + esc(tab.name) + '</span>' +
      '<span class="set-tab-desc">' + esc(tab.desc) + '</span></span>' +
      '<span class="set-tab-arrow">' + icon('chevronRight', 18) + '</span></button>';
  }).join('');
}

export async function renderSettingsView(root, params = {}) {
  // 子页用 #settings/<tab>：能刷新、能深链，安卓物理返回键也能从子页退回设置主页。
  // 语言切换 / 语言包导入后会不带参数重渲染，这时从 state.routeParams 把子页找回来。
  const subId = (params && params.id) || (state.routeParams && state.routeParams.id) || '';
  const tab = TABS.find((entry) => entry.id === subId);
  if (tab) activeTab = tab.id;
  // #settings/plugins/<pluginId>：插件设置是独立子页（与原生设置共用同一套骨架与样式），
  // 不再是盖在列表上的弹窗
  activePluginId = tab && tab.id === 'plugins'
    ? String((params && params.sub) || (state.routeParams && state.routeParams.sub) || '')
    : '';
  const handheld = isHandheld();
  const mobileDetail = handheld && !!tab;
  if (handheld && !mobileDetail) mobileFromHome = false;

  // 重建 DOM 前先停掉上个页面的轮询，否则定时器还攥着已经移除的节点
  stopMigratePoll();
  stopUpdatePoll();
  stopLanPoll();
  updateHost = null;

  root.innerHTML = '<div class="settings-layout" data-mobile-detail="' + (mobileDetail ? '1' : '0') +
    '" data-plugin-detail="' + (activePluginId ? '1' : '0') + '">' +
    '<div class="settings-mobile-head">' +
      '<button class="icon-btn" data-settings-back title="返回设置">' + icon('chevronLeft', 22) + '</button>' +
      '<div class="sm-head-text"><span class="eyebrow">设置</span>' +
      '<strong>' + esc(tab ? tab.name : '') + '</strong>' +
      '<span class="sm-head-desc">' + esc(tab ? tab.desc : '') + '</span></div>' +
    '</div>' +
    '<div class="settings-tabs" id="settings-tabs">' + settingsTabsHtml() + '</div>' +
    '<div class="settings-panel" id="settings-panel"></div></div>';
  $$('[data-tab]', root).forEach((button) => {
    button.addEventListener('click', () => openSettingsTab(root, button.dataset.tab));
  });
  const back = $('[data-settings-back]', root);
  if (back) back.addEventListener('click', () => {
    // 插件详情 → 插件列表 → 设置主页，一层一层退
    if (activePluginId) goPluginList();
    else goSettingsHome();
  });
  // 竖屏分类主页不渲染面板：一进设置就并发拉数据 / 起轮询没必要
  if (!handheld || mobileDetail) renderTab(root);
}

// 切分类：桌面原地换面板；竖屏走 hash 子路由，由 app.js 的 hashchange 重渲染出子页
function openSettingsTab(root, id) {
  if (!TABS.some((entry) => entry.id === id)) return;
  // 点分类 = 回到该分类的列表页，别把上一层的插件详情留在面板里
  activePluginId = '';
  // 从插件详情点侧栏 / 分类回来时，URL 里的 /<pluginId> 也要去掉，
  // 否则下次重渲染（切语言、设置更新）会按 hash 又落回详情页
  if (state.routeParams && state.routeParams.sub) {
    state.routeParams = {id: state.routeParams.id};
    if (location.hash.indexOf('#settings/plugins/') === 0) {
      history.replaceState(null, '', '#settings/' + id);
    }
  }
  if (isHandheld()) {
    const target = '#settings/' + id;
    if (location.hash === target) {
      activeTab = id;
      renderTab(root);
      return;
    }
    // 只有从分类主页进来时，历史里才压了一条可返回的记录；
    // 深链直接落在子页、或从别的子页跳过来，返回时得直接换回 #settings
    mobileFromHome = location.hash === '#settings' || location.hash === '#settings/' || !location.hash;
    location.hash = target;
    return;
  }
  activeTab = id;
  $$('[data-tab]', root).forEach((entry) => entry.classList.toggle('active', entry.dataset.tab === id));
  renderTab(root);
}

function goSettingsHome() {
  if (mobileFromHome) {
    mobileFromHome = false;
    history.back();      // 回 #settings；安卓物理返回键走 back 也会触发 hashchange
    return;
  }
  // 深链直接落在子页（或刷新）时前面没有设置主页可退
  location.hash = '#settings';
}

// 插件详情 → 插件列表（保持设置页骨架，只换面板内容）
function goPluginList() {
  const target = '#settings/plugins';
  if (location.hash === target) {
    activePluginId = '';
    renderTab($('#view-root'));
    return;
  }
  location.hash = target;
}

function renderTab(root) {
  const host = $('#settings-panel', root);
  if (!host) return;
  // 切换标签页时停掉上一个页面的轮询（迁移进度 / 更新进度 / 插件扫码）
  stopMigratePoll();
  stopUpdatePoll();
  stopLanPoll();
  if (pluginQrStop) {
    try { pluginQrStop(); } catch (error) { /* 定时器已停：忽略 */ }
    pluginQrStop = null;
  }
  ++pluginDetailSeq;   // 让还在 await 里的旧详情渲染作废
  updateHost = null;
  host.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  const renderer = TABS.find((tab) => tab.id === activeTab);
  if (!renderer) return;
  const map = {
    accounts: renderAccounts,
    appearance: renderAppearance,
    language: renderLanguage,
    playback: renderPlayback,
    sources: renderSources,
    plugins: renderPlugins,
    lan: renderLan,
    audio: renderAudio,
    cache: renderCache,
    logs: renderLogs,
    data: renderData,
    version: renderVersion,
    about: renderAbout
  };
  const done = (activeTab === 'plugins' && activePluginId)
    ? renderPluginDetail(host, activePluginId, root)
    : map[activeTab](host, root);
  // 标签页切换给面板一个轻量淡入；等渲染函数填入内容后再播，否则动画打在「加载中」占位上
  const playPanelIn = () => animateContentSwap(host);
  if (done && typeof done.then === 'function') done.then(playPanelIn, playPanelIn);
  else playPanelIn();
}

// 从「关于」跳到别的标签页（关于页里的「打开版本页」用）；
// 竖屏下这会切到对应子页，而不是让当前子页顶着别的标题显示别的内容
function switchTab(root, id) {
  if (!root) return;
  openSettingsTab(root, id);
}

// ---------------------------------------------------------------- 外观
// 动态壁纸（GIF / MP4）：文件存服务端曲库目录，本地只留 URL。
// 静态图仍然压缩进 localStorage（体积小、可跨设备用 URL 同步）。
const WALLPAPER_URL_PREFIX = '/music/wallpaper/';

function wallpaperNameFromUrl(url) {
  const text = String(url || '');
  const index = text.indexOf(WALLPAPER_URL_PREFIX);
  if (index < 0) return '';
  const name = text.slice(index + WALLPAPER_URL_PREFIX.length).split(/[?#]/)[0];
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : '';
}

// 按 MIME / 后缀判断要不要走「动态壁纸」通道
function dynamicKindOfFile(file) {
  const type = String((file && file.type) || '');
  const name = String((file && file.name) || '');
  if (/^video\//i.test(type) || /\.(mp4|webm|m4v)$/i.test(name)) return 'video';
  if (type === 'image/gif' || /\.gif$/i.test(name)) return 'gif';
  return '';
}

async function uploadWallpaperFile(file, kind) {
  const fallbackName = 'wallpaper.' + (kind === 'video' ? 'mp4' : 'gif');
  const filename = String(file.name || fallbackName);
  const result = await api('POST', '/music/wallpaper?filename=' + encodeURIComponent(filename), file);
  if (!result || result.code !== 0) return {ok: false, error: errText(result)};
  const data = result.data || {};
  if (!data.url) return {ok: false, error: '服务端没有返回壁纸地址'};
  return {ok: true, url: String(data.url), kind: data.kind || kind, bytes: Number(data.bytes) || 0};
}

async function deleteWallpaperUrl(url) {
  const name = wallpaperNameFromUrl(url);
  if (!name) return;
  await api('POST', '/music/wallpaper/remove', {name});
}

let apDraft = null;        // 外观编辑草稿（拖动滑块时先预览，停手后再落盘）
let apSaveTimer = null;

function draftAppearance() {
  if (!apDraft) apDraft = normalizeAppearance(state.settings.appearance);
  return apDraft;
}

// 背景是「图片」还是「纯色」：预设按钮决定，未点过则按有没有图片推断。
// 图片模式下才显示图片相关的 4 项设置，避免两组设置混在一起互相干扰。
let apImageIntent = null;
// 整体配色的明暗选择（null = 按当前背景亮度推断）
let apPaletteScheme = null;

function imageModeOn(ap) {
  if (apImageIntent !== null) return apImageIntent;
  return !!(ap.bg_use_local && readLocalBg()) || !!ap.bg_image;
}

function hex6(value) {
  let v = String(value || '').replace('#', '');
  if (v.length === 3) v = v.split('').map((c) => c + c).join('');
  if (v.length === 8) v = v.slice(0, 6);
  return /^[0-9a-fA-F]{6}$/.test(v) ? '#' + v : '#000000';
}

function apSection(title, hint) {
  return '<div class="ap-section"><span>' + esc(title) + '</span>' +
    (hint ? '<em>' + esc(hint) + '</em>' : '') + '</div>';
}

function apColorRow(key, label, desc) {
  const value = hex6(draftAppearance()[key]);
  return '<div class="field"><div class="field-info"><strong>' + esc(label) + '</strong>' +
    (desc ? '<span>' + desc + '</span>' : '') + '</div>' +
    '<div class="field-control">' +
    '<input type="color" class="color-input" data-ap-color="' + key + '" value="' + value + '" />' +
    '<span class="mono ap-hex" data-ap-hex="' + key + '">' + esc(value) + '</span>' +
    '</div></div>';
}

// 文字色单独一行：支持「自动」（跟随明暗方案），避免浅底浅字
function apTextRow() {
  const ap = draftAppearance();
  const auto = !ap.text;
  const scheme = document.documentElement.dataset.scheme === 'light' ? 'light' : 'dark';
  const preview = auto ? (scheme === 'light' ? '#1a1b21' : '#e7e3ee') : hex6(ap.text);
  return '<div class="field"><div class="field-info"><strong>文字色</strong>' +
    '<span>「自动」跟随明暗方案取色；手动指定后由你负责对比度</span></div>' +
    '<div class="field-control">' +
    '<input type="color" class="color-input" data-ap-color="text" value="' + preview + '" />' +
    '<span class="mono ap-hex" data-ap-hex="text">' + (auto ? '自动' : esc(ap.text)) + '</span>' +
    '<button class="chip-btn" data-ap-auto="text">自动</button>' +
    '</div></div>';
}

function apRangeRow(key, label, desc, min, max, scale, unit) {
  const raw = Number(draftAppearance()[key]);
  const shown = Math.round((Number.isFinite(raw) ? raw : 0) * scale);
  return '<div class="field"><div class="field-info"><strong>' + esc(label) + '</strong>' +
    (desc ? '<span>' + desc + '</span>' : '') + '</div>' +
    '<div class="field-control">' +
    '<input type="range" class="range" data-ap-range="' + key + '" data-ap-scale="' + scale + '" min="' + min +
    '" max="' + max + '" step="1" value="' + shown + '" style="width:150px" />' +
    '<span class="tag" data-ap-val="' + key + '">' + shown + esc(unit) + '</span>' +
    '</div></div>';
}

// 动态壁纸倍速：GIF 靠重排帧间隔，视频靠 playbackRate，两端都是实时生效
function bgSpeedRow() {
  const speed = clampBgSpeed(draftAppearance().bg_speed);
  return '<div class="field"><div class="field-info"><strong>播放速度</strong>' +
    '<span>只对动态壁纸生效：0.25× 慢放 … 4× 快放，拖动即时生效不用等保存</span></div>' +
    '<div class="field-control">' +
    '<input type="range" class="range" data-ap-range="bg_speed" data-ap-scale="1000" min="' +
    Math.round(BG_SPEED_MIN * 1000) + '" max="' + Math.round(BG_SPEED_MAX * 1000) +
    '" step="25" value="' + Math.round(speed * 1000) + '" style="width:150px" />' +
    '<span class="tag" data-ap-val="bg_speed">' + speed.toFixed(2) + '×</span>' +
    '<button class="chip-btn" data-bg-speed="1">复位 1×</button>' +
    '</div></div>';
}

function rainbowSpeedRow() {
  const current = Number(draftAppearance().rainbow_speed) || DEFAULT_APPEARANCE.rainbow_speed;
  return '<div class="field" style="margin-top:12px">' +
    '<div class="field-info"><strong>炫彩速度</strong>' +
    '<span>炫彩皮肤绕色环一周的时间，标准 ≈ 8 秒</span></div>' +
    '<div class="field-control"><span class="seg" data-rainbow-speed>' +
    RAINBOW_SPEED_OPTIONS.map((option) => '<button data-speed="' + option.value + '"' +
      (current === option.value ? ' class="active"' : '') + '>' + option.label + '</button>').join('') +
    '</span></div></div>';
}

function paletteRow() {
  const ap = draftAppearance();
  const scheme = apPaletteScheme || (document.documentElement.dataset.scheme === 'light' ? 'light' : 'dark');
  const hasImage = !!appearanceImage(ap);
  return '<div class="ap-palette">' +
    '<div class="field">' +
    '<div class="field-info"><strong>整体配色</strong>' +
    '<span>选一个主色 + 明暗，一键把背景 / 侧边栏 / 顶栏 / 卡片 / 播放栏 / 强调色整套铺好，之后还能逐项微调</span></div>' +
    '<div class="field-control">' +
    '<input type="color" class="color-input" id="ap-palette-seed" value="' + hex6(ap.accent) + '" title="主色" />' +
    '<span class="seg" data-palette-scheme>' +
    '<button data-scheme="dark"' + (scheme === 'dark' ? ' class="active"' : '') + '>深色</button>' +
    '<button data-scheme="light"' + (scheme === 'light' ? ' class="active"' : '') + '>浅色</button>' +
    '</span>' +
    '<button class="btn small primary" id="ap-palette-apply">一键应用</button>' +
    '</div></div>' +
    '<div class="ap-palette-foot">' +
    '<span class="ap-palette-note">' +
    (hasImage
      ? '不知道选什么色？直接取背景图的主色，明暗也按这张图自动判断'
      : '设置背景图后，可以直接从图里取主色') +
    '</span>' +
    '<button class="btn small ghost" id="ap-palette-from-bg"' + (hasImage ? '' : ' disabled') + '>' +
    icon('eye', 14) + '从背景取色</button>' +
    '</div></div>';
}

function skinFileRow() {
  return [
    fieldRow('保存当前外观到皮肤栏',
      '把现在这套自定义外观存成一张皮肤卡（只保存在本机），之后在主题栏一键切回',
      '<div class="inline-input"><input type="text" id="skin-save-name" placeholder="例如：深海夜色" />' +
      '<button class="btn small primary" id="skin-save-apply">保存并应用</button></div>'),
    fieldRow('署名',
      '导出 .rsk 皮肤包 / .rdm 音频包时写上作者名，导入方能看到，并参与签名校验（防止清单被人手改）',
      '<input type="text" id="skin-author" placeholder="你的昵称（可留空）" value="' + esc(getAuthor()) + '" />'),
    fieldRow('皮肤文件',
      '导出时可填密码：填了就是整包加密（AES-256-GCM + PBKDF2），别人必须输入密码才能导入；留空则谁都能用',
      '<button class="btn small ghost" id="ap-export">' + icon('download', 14) + '导出 .rsk</button>' +
      '<button class="btn small ghost" id="ap-import">' + icon('upload', 14) + '导入</button>' +
      // 不写 accept：安卓把「.rsk」这种自定义扩展当成未知类型，WebView 只把 application/zip
      // 交给系统文件选择器，下载目录里的 .rsk 直接被过滤掉（用户看到的就是「点了导入没反应」）。
      // 也不用 hidden（display:none）：部分 ROM 的 WebView 对不可见的 file input 不弹选择器，
      // 这里改成「渲染出来但挪到屏幕外」。文件类型交给 parseSkinFile 按 zip 魔数校验。
      '<input type="file" id="ap-import-file" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />'),
    fieldRow('自动备份',
      '<span id="skin-backup-note">正在读取备份目录…</span>',
      '<button class="btn small ghost" id="skin-backup-now">立即备份</button>' +
      '<button class="btn small ghost" id="skin-backup-restore">恢复最近</button>' +
      '<button class="btn small ghost" id="skin-backup-open">打开目录</button>')
  ].join('');
}

function navLayoutRows() {
  const more = new Set(Array.isArray(state.settings.nav_more) ? state.settings.nav_more : []);
  return '<div class="nav-layout">' + NAV_ITEMS.map((route) => {
    const meta = ROUTE_META[route] || {title: route, icon: 'music'};
    const inMore = more.has(route);
    return '<div class="nav-layout-row">' +
      '<span class="nav-layout-name">' + icon(meta.icon || 'music', 17) + '<span>' + esc(meta.title) + '</span></span>' +
      '<span class="seg" data-nav-seg="' + route + '">' +
      '<button data-nav-target="main" class="' + (inMore ? '' : 'active') + '">侧边栏</button>' +
      '<button data-nav-target="more" class="' + (inMore ? 'active' : '') + '">更多</button>' +
      '</span></div>';
  }).join('') + '</div>';
}

function appearanceEditor() {
  const ap = draftAppearance();
  const imageMode = imageModeOn(ap);
  const hasLocal = !!readLocalBg();
  const mediaKind = imageMode ? backgroundKind(appearanceImage(ap), ap.bg_media) : 'none';
  const dynamic = mediaKind === 'gif' || mediaKind === 'video';
  const imageState = ap.bg_use_local && hasLocal
    ? '本机图片（仅当前浏览器）'
    : (!ap.bg_image ? '未设置'
      : (mediaKind === 'video' ? '视频（已保存到曲库 skins/wallpapers）'
        : (mediaKind === 'gif' ? 'GIF 动图（已保存到曲库 skins/wallpapers）' : '图片地址')));
  // 背景视频放不出来时（4K / HEVC 解不了、被系统拦了自动播放）appearance.js 会把结论写到
  // <html data-bgvideo>，这里顺手带一句人话提示，别让用户对着一片底色猜
  const videoFlag = document.documentElement.dataset.bgvideo || '';
  const videoIssue = mediaKind === 'video' && (videoFlag === 'error' || videoFlag === 'stalled');
  return '<div class="ap-editor">' +
    fieldRow('启用自定义外观', '关闭后回到所选主题的默认配色；开启后下面所有改动实时预览',
      '<label class="switch"><input type="checkbox" id="set-ap-enabled"' + (ap.enabled ? ' checked' : '') + ' /><span></span></label>') +
    paletteRow() +
    '<div class="ap-presets">' + APPEARANCE_PRESETS.map((preset) =>
      '<button class="chip-btn" data-ap-preset="' + preset.id + '">' + esc(preset.name) + '</button>').join('') + '</div>' +
    '<div class="ap-presets-foot"><button class="chip-btn" id="ap-reset">恢复默认</button></div>' +

    apSection('背景', imageMode
      ? '各区块用半透明颜色遮罩压在壁纸上，动静都行：静态图 / GIF / MP4 视频'
      : '纯色背景：各区块用不透明纯色，不用壁纸') +
    apColorRow('bg_color', '背景色', imageMode ? '壁纸没加载出来时的兜底底色' : '整页铺底的颜色') +
    (imageMode
      ? ('<div class="field"><div class="field-info"><strong>壁纸</strong>' +
        // 拆成两个文本节点：多语言是按节点替换的，「当前：xxx」与后半句各自能对上词条
        '<span><span>当前：' + esc(imageState) + '</span>' +
        '<span> · 静态图存本机浏览器（URL 可跨设备同步）；GIF / MP4 体积大，上传后存到曲库目录，换图会自动清掉旧文件</span></span></div>' +
        '<div class="field-control"><button class="btn small ghost" id="ap-bg-upload">上传</button>' +
        '<button class="btn small ghost" id="ap-bg-clear">清除</button>' +
        '<input type="file" id="ap-bg-file" accept="image/*,video/mp4,video/webm,.gif" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" /></div></div>' +
        (videoIssue
          ? '<p class="note" style="margin:8px 0 0"><strong>提示：</strong>' +
            '这台设备没能播放当前视频壁纸（4K / HEVC 编码最常见），背景只会显示底色。' +
            '换成 1080p 的 H.264 MP4 一般就好了。</p>'
          : '') +
        (dynamic ? bgSpeedRow() : '') +
        '<div class="field"><div class="field-info"><strong>壁纸地址</strong><span>填 http(s) 地址；' +
        '后缀是 .mp4 / .webm 按视频播，.gif 按动图播，留空则用本机上传的壁纸</span></div>' +
        '<div class="field-control wide"><input type="text" id="ap-bg-url" placeholder="https://…" value="' + esc(ap.bg_image) + '" /></div></div>' +
        '<div class="field"><div class="field-info"><strong>铺放方式</strong><span>cover 裁剪铺满 · contain 完整显示 · fill 拉伸 · center 原尺寸居中</span></div>' +
        '<div class="field-control"><select id="ap-bg-fit" style="width:130px">' +
        ['cover', 'contain', 'fill', 'center'].map((fit) =>
          '<option value="' + fit + '"' + (ap.bg_fit === fit ? ' selected' : '') + '>' + fit + '</option>').join('') +
        '</select></div></div>' +
        apRangeRow('bg_blur', '壁纸模糊', '虚化程度，越大越不容易干扰阅读（动态壁纸也吃这个）', 0, 40, 1, 'px') +
        apRangeRow('bg_dim', '壁纸压暗', '在壁纸上面盖一层黑，保证文字对比度', 0, 90, 100, '%'))
      : ('<div class="field"><div class="field-info"><strong>壁纸</strong>' +
        '<span>当前是纯色模式，壁纸相关设置已收起</span></div>' +
        '<div class="field-control"><button class="btn small ghost" data-bg-mode="photo">改用图片</button></div></div>')) +

    apSection('颜色', '选一个强调色，主色 / 次色 / 第三色会按色环自动派生') +
    apColorRow('accent', '强调色', '按钮、选中态、进度条的主色（炫彩皮肤下由光谱决定，此项不生效）') +
    apTextRow() +
    apColorRow('sidebar_color', '侧边栏') +
    apRangeRow('sidebar_alpha', '侧边栏不透明度', '有背景图时会再自动降低一档', 10, 100, 100, '%') +
    apColorRow('topbar_color', '顶栏') +
    apRangeRow('topbar_alpha', '顶栏不透明度', '', 10, 100, 100, '%') +
    apColorRow('card_color', '内容卡片', '曲目卡、设置卡、专辑/歌手头图等信息块') +
    apRangeRow('card_alpha', '卡片不透明度', '', 10, 100, 100, '%') +
    apColorRow('bar_color', '播放栏') +
    apRangeRow('bar_alpha', '播放栏不透明度', '', 10, 100, 100, '%') +

    apSection('形状') +
    apRangeRow('card_radius', '卡片圆角', '', 0, 40, 1, 'px') +
    apRangeRow('bar_radius', '播放栏圆角', '', 0, 48, 1, 'px') +
    apRangeRow('sidebar_radius', '侧边栏圆角', '配合背景图使用，非 0 时侧边栏变成悬浮面板', 0, 40, 1, 'px') +
    apRangeRow('btn_radius', '控件圆角', '按钮 / 导航项 / 输入框的圆角，999 = 药丸形', 0, 999, 1, 'px') +
    apRangeRow('panel_blur', '面板模糊', '遮罩背后的磨砂强度（仅背景图开启时）', 0, 40, 1, 'px') +
    '</div>';
}

// ---------------------------------------------------------------- 皮肤栏操作
// 当前外观 → 一条可存进皮肤栏的记录（含压缩壁纸与缩略图）
async function currentSkinRecord(name, author) {
  const ap = draftAppearance();
  const localImage = ap.bg_use_local ? readLocalBg() : '';
  const imageDataUrl = localImage || (/^data:/.test(ap.bg_image) ? ap.bg_image : '');
  const appearance = Object.assign({}, ap, {
    bg_image: imageDataUrl ? '' : ap.bg_image,
    bg_use_local: !!imageDataUrl
  });
  const wallpaper = imageDataUrl
    ? await shrinkDataUrl(imageDataUrl, 1600, 0.82).catch(() => imageDataUrl)
    : '';
  // 动态壁纸不打包进 .rsk（几十 MB 会把皮肤包撑爆），但缩略图截当前画面，
  // 皮肤卡不至于只剩一块纯色；应用皮肤时仍按 appearance.bg_image 的地址找回视频
  const liveThumb = imageDataUrl ? '' : await backgroundSnapshot(ap).catch(() => '');
  const thumb = imageDataUrl
    ? await makeThumb(imageDataUrl)
    : (liveThumb ? await makeThumb(liveThumb).catch(() => '') : '');
  return {
    name,
    author: String(author || '').trim(),
    theme: state.settings.theme,
    color_scheme: state.settings.color_scheme,
    appearance,
    wallpaper,
    thumb,
    imageDataUrl
  };
}

// ---------------------------------------------------------------- 动态壁纸进出 .rsk
//
// 以前 .rsk 只把动态壁纸的地址写进 skin.json：换台设备（或曲库里那份 mp4 被清理、被 8 份
// 上限淘汰），导入后就是一个加载失败的 <video>，内核画个灰白播放图标了事。
// 现在导出时把文件本身打进包，导入时再上传回本机曲库，皮肤才算真正能带走。
const RSK_MEDIA_MAX_BYTES = 64 * 1024 * 1024;   // 再大就别塞进皮肤包了
// 手机 WebView 的内存撑不住「任意大文件」：超过这个尺寸基本可以断定选错了文件
const RSK_FILE_MAX_BYTES = 128 * 1024 * 1024;

// 读本地文件：老一点的 WebView 没有 File.arrayBuffer()，退回 FileReader
function readFileBytes(file) {
  if (file && typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result || new ArrayBuffer(0)));
    reader.onerror = () => reject(new Error((reader.error && reader.error.message) || '读取文件失败'));
    reader.readAsArrayBuffer(file);
  });
}

async function packDynamicWallpaper(appearance) {
  const ap = normalizeAppearance(appearance);
  const url = appearanceImage(ap);
  const kind = backgroundKind(url, ap.bg_media);
  if (kind !== 'video' && kind !== 'gif') return null;
  if (!url) return null;
  // 本机 data 地址（老版本存进 localStorage 的动图）没有可打包的文件
  if (/^data:/i.test(url)) return {error: '壁纸存在本机 data 地址里，没有可打包的文件'};
  try {
    const response = await fetch(url, {cache: 'force-cache'});
    if (!response.ok) return {error: '取壁纸失败（HTTP ' + response.status + '）'};
    const blob = await response.blob();
    if (!blob.size) return {error: '壁纸文件是空的'};
    if (blob.size > RSK_MEDIA_MAX_BYTES) return {error: '壁纸超过 64 MB'};
    const mime = blob.type || (kind === 'video' ? 'video/mp4' : 'image/gif');
    return {bytes: new Uint8Array(await blob.arrayBuffer()), mime};
  } catch (error) {
    // 跨域 / 地址失效：退回只记地址的老行为，但要让调用方知道，别再默默丢文件
    return {error: '取壁纸失败：' + String((error && error.message) || error)};
  }
}

// 导出完成后的提示：成功就报清里面有什么，没打进去就说清为什么
function toastSkinExported(media, password) {
  if (media && media.bytes) {
    const kind = /^video\//i.test(media.mime) ? '视频' : 'GIF';
    toast('已导出皮肤包（含' + kind + '壁纸 ' + fmtBytes(media.bytes.length) + (password ? '，已加密' : '') + '）', 'ok');
    return;
  }
  if (media && media.error) {
    toast('皮肤包已导出，但动态壁纸没打进去：' + media.error + '。换设备导入后需要重新选一次壁纸', 'error');
    return;
  }
  toast(password ? '已导出加密皮肤包（导入时需要密码）' : '已导出皮肤包', 'ok');
}

function skinWallpaperName(mime) {
  if (/webm/i.test(mime)) return 'skin-wallpaper.webm';
  if (/gif/i.test(mime)) return 'skin-wallpaper.gif';
  return 'skin-wallpaper.mp4';
}

// 导入时把包里的视频 / GIF 交给服务端落盘（localStorage 装不下几十 MB）
async function uploadSkinWallpaper(bytes, mime) {
  const filename = skinWallpaperName(String(mime || ''));
  const result = await api('POST', '/music/wallpaper?filename=' + encodeURIComponent(filename), bytes);
  if (!result || result.code !== 0) {
    toast(errText(result), 'error');
    return null;
  }
  const data = result.data || {};
  if (!data.url) return null;
  return {url: String(data.url), kind: data.kind || (/gif/i.test(String(mime || '')) ? 'gif' : 'video')};
}

// 旧皮肤包只记了地址：先确认这份文件在本机还在，不在就别往 <video> 里喂 404
async function wallpaperUrlAlive(url) {
  const text = String(url || '');
  if (!text || /^data:/i.test(text)) return false;
  try {
    const response = await fetch(text, {method: 'HEAD', cache: 'no-store'});
    return response.ok;
  } catch (error) {
    return false;
  }
}

// 把当前外观存进皮肤栏（可选顺便应用）。返回皮肤 id 或 null。
async function saveCurrentAsSkin(name, host) {
  const clean = String(name || '').trim();
  if (!clean) {
    toast('给这套皮肤起个名字', 'error');
    return null;
  }
  const record = await currentSkinRecord(clean, getAuthor());
  const saved = saveSkin(record);
  if (!saved.ok) {
    toast('保存失败：' + saved.error, 'error');
    return null;
  }
  setCurrentSkinId(saved.id);
  backupGallerySkins().catch(() => {});
  if (host) renderAppearance(host);
  return saved.id;
}

function formatBackupTime(seconds) {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

async function refreshBackupNote(host) {
  const note = $('#skin-backup-note', host);
  if (!note) return;
  const list = await listBackups();
  if (!list.ok) {
    note.textContent = '备份目录不可用：' + (list.error || '未知原因');
    return;
  }
  const latest = list.items[0];
  if (!latest) {
    note.innerHTML = '还没有备份。开启自定义外观后改动任意一项，会自动存一份 .rsk。' +
      (list.dir ? '<br>目录：' + esc(list.dir) : '');
    return;
  }
  const skinCount = list.items.filter((item) => /^皮肤-/i.test(String(item.name))).length;
  const rows = list.items.slice(0, 6).map((item) => {
    const name = String(item.name).replace(/\.rsk$/i, '');
    return '<button type="button" class="chip-btn" data-restore-backup="' + esc(item.name) + '" ' +
      'title="' + esc(formatBackupTime(item.at)) + '">' + icon('refresh', 12) + esc(name) + '</button>';
  }).join(' ');
  note.innerHTML = '共 ' + list.items.length + ' 份' + (skinCount ? '（分皮肤 ' + skinCount + ' 套）' : '') +
    '，最近：' + esc(String(latest.name).replace(/\.rsk$/i, '')) +
    '（' + esc(formatBackupTime(latest.at)) + '）<br>目录：' + esc(list.dir) +
    (rows ? '<div class="row wrap" style="gap:6px;margin-top:8px">' + rows + '</div>' : '');
  note.querySelectorAll('[data-restore-backup]').forEach((button) => {
    button.addEventListener('click', async () => {
      const name = button.dataset.restoreBackup;
      button.disabled = true;
      try {
        const bytes = await readBackup(name);
        const parsed = await parseSkinFile(bytes);
        const applied = await applyParsedSkin(parsed, {saveName: name.replace(/\.rsk$/i, '')});
        toast('已从备份恢复：' + applied.name, 'ok');
        renderAppearance(host);
      } catch (error) {
        toast(String((error && error.message) || error), 'error');
        button.disabled = false;
      }
    });
  });
}

// 导出弹窗：名称 / 署名 / 密码（留空不加密）
function skinExportDialog({name = '我的皮肤', author = ''} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      closeModal();
    };
    openModal({
      title: '导出皮肤包（.rsk）',
      body:
        '<div class="col" style="gap:12px">' +
        '<label class="col" style="gap:5px"><span class="note">皮肤名称</span>' +
        '<input type="text" id="rsk-name" value="' + esc(name) + '" /></label>' +
        '<label class="col" style="gap:5px"><span class="note">署名（作者）</span>' +
        '<input type="text" id="rsk-author" value="' + esc(author) + '" placeholder="可留空" /></label>' +
        '<label class="col" style="gap:5px"><span class="note">密码（留空 = 不加密）</span>' +
        '<input type="password" id="rsk-password" placeholder="填了密码，别人导入时必须输入同一个" /></label>' +
        '<p class="note" style="margin:0;line-height:1.7">加密用 AES-256-GCM（PBKDF2 派生密钥）。' +
        '署名与签名会写进包里，导入方能看到作者；外观被手改过会提示「签名对不上」。</p>' +
        '</div>',
      footer: '<button class="btn ghost" data-cancel>取消</button>' +
        '<button class="btn primary" data-ok>' + icon('download', 16) + '导出</button>',
      onMount: (box) => {
        const nameInput = $('#rsk-name', box);
        if (nameInput) {
          nameInput.focus();
          nameInput.select();
        }
        $('[data-ok]', box).addEventListener('click', () => {
          const inputName = String(($('#rsk-name', box) || {}).value || '').trim();
          finish({
            name: inputName || '未命名皮肤',
            author: String(($('#rsk-author', box) || {}).value || '').trim(),
            password: String(($('#rsk-password', box) || {}).value || '')
          });
        });
        $('[data-cancel]', box).addEventListener('click', () => finish(null));
      },
      onClose: () => finish(null)
    });
  });
}

// 导出当前外观（不写入皮肤栏）
async function exportCurrentSkin(host) {
  const record = await currentSkinRecord('我的皮肤', getAuthor());
  const opts = await skinExportDialog({name: '我的皮肤', author: record.author});
  if (!opts) return;
  setAuthor(opts.author);
  try {
    const media = await packDynamicWallpaper(record.appearance);
    const bytes = await buildSkinFile({
      name: opts.name,
      author: opts.author,
      theme: record.theme,
      colorScheme: record.color_scheme,
      appearance: record.appearance,
      imageDataUrl: record.imageDataUrl,
      coverDataUrl: record.thumb,
      mediaBytes: media ? media.bytes : null,
      mediaMime: media ? media.mime : '',
      password: opts.password
    });
    await downloadBytes(bytes, safeFileName(opts.name) + '.rsk');
    toastSkinExported(media, opts.password);
  } catch (error) {
    toast(String((error && error.message) || error), 'error');
  }
}

// 导出皮肤栏里的某一条
async function exportStoredSkin(id) {
  const skin = getSkin(id);
  if (!skin) return;
  const opts = await skinExportDialog({name: skin.name, author: skin.author || getAuthor()});
  if (!opts) return;
  setAuthor(opts.author);
  try {
    const payload = skinFilePayload(skin);
    const media = await packDynamicWallpaper(payload.appearance);
    const bytes = await buildSkinFile(Object.assign(payload, {
      name: opts.name,
      author: opts.author,
      password: opts.password,
      // 皮肤栏里存的缩略图就是现成的封面；视频皮肤没有静态壁纸，全靠它
      coverDataUrl: skin.thumb || payload.imageDataUrl,
      mediaBytes: media ? media.bytes : null,
      mediaMime: media ? media.mime : ''
    }));
    await downloadBytes(bytes, safeFileName(opts.name) + '.rsk');
    toastSkinExported(media, opts.password);
  } catch (error) {
    toast(String((error && error.message) || error), 'error');
  }
}

// 修改皮肤：改名 / 改署名 / 改备注，可选「用当前外观覆盖」
function skinEditDialog(skin) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      closeModal();
    };
    openModal({
      title: '修改皮肤',
      body:
        '<div class="col" style="gap:12px">' +
        '<label class="col" style="gap:5px"><span class="note">名称</span>' +
        '<input type="text" id="skin-edit-name" value="' + esc(skin.name) + '" /></label>' +
        '<label class="col" style="gap:5px"><span class="note">署名（作者）</span>' +
        '<input type="text" id="skin-edit-author" value="' + esc(skin.author || '') + '" placeholder="可留空" /></label>' +
        '<label class="col" style="gap:5px"><span class="note">备注</span>' +
        '<input type="text" id="skin-edit-note" value="' + esc(skin.note || '') + '" placeholder="例如：夜里看着舒服" /></label>' +
        '<label class="col" style="gap:6px;flex-direction:row;align-items:center">' +
        '<input type="checkbox" id="skin-edit-overwrite" />' +
        '<span class="note" style="margin:0">用当前外观覆盖这套皮肤的配色与壁纸</span></label>' +
        '<p class="note" style="margin:0;line-height:1.7">只改名字时勾选框留空即可；' +
        '覆盖会拿现在的自定义外观（含壁纸）替换这条皮肤，原内容不再保留。</p>' +
        '</div>',
      footer: '<button class="btn ghost" data-cancel>取消</button>' +
        '<button class="btn primary" data-ok>保存修改</button>',
      onMount: (box) => {
        const nameInput = $('#skin-edit-name', box);
        if (nameInput) {
          nameInput.focus();
          nameInput.select();
        }
        $('[data-ok]', box).addEventListener('click', () => finish({
          name: String(($('#skin-edit-name', box) || {}).value || '').trim(),
          author: String(($('#skin-edit-author', box) || {}).value || '').trim(),
          note: String(($('#skin-edit-note', box) || {}).value || '').trim(),
          overwrite: !!($('#skin-edit-overwrite', box) || {}).checked
        }));
        $('[data-cancel]', box).addEventListener('click', () => finish(null));
      },
      onClose: () => finish(null)
    });
  });
}

async function editSkin(id, host) {
  const skin = getSkin(id);
  if (!skin) return;
  const result = await skinEditDialog(skin);
  if (!result) return;
  const meta = updateSkinMeta(id, {name: result.name, author: result.author, note: result.note});
  if (!meta.ok) {
    toast(meta.error, 'error');
    return;
  }
  if (result.overwrite) {
    const record = await currentSkinRecord(result.name, result.author);
    const content = updateSkinContent(id, {
      theme: record.theme,
      color_scheme: record.color_scheme,
      appearance: record.appearance,
      wallpaper: record.wallpaper,
      thumb: record.thumb
    });
    if (!content.ok) {
      toast(content.error, 'error');
      return;
    }
  }
  toast('已更新皮肤：' + result.name, 'ok');
  backupGallerySkins().catch(() => {});
  renderAppearance(host);
}

async function deleteSkin(id, host) {
  const skin = getSkin(id);
  if (!skin) return;
  const ok = await confirmDialog({
    title: '删除皮肤',
    message: '从皮肤栏删除「' + skin.name + '」？本机保存的配色与壁纸会一起清掉。' +
      '已经导出成 .rsk 的文件不受影响。',
    okLabel: '删除',
    danger: true
  });
  if (!ok) return;
  removeSkin(id);
  toast('已删除皮肤：' + skin.name, 'ok');
  renderAppearance(host);
}

// 把解析好的 .rsk（或备份）应用到界面并收进皮肤栏
async function applyParsedSkin(parsed, {saveName = ''} = {}) {
  const meta = parsed.meta || {};
  const next = normalizeAppearance(meta.appearance);
  const hasMedia = !!(parsed.mediaBytes && parsed.mediaBytes.length);
  let mediaApplied = false;
  // 包里自带视频 / GIF：先上传到本机曲库，再按地址用（几十 MB 塞不进 localStorage）
  if (hasMedia) {
    const uploaded = await uploadSkinWallpaper(parsed.mediaBytes, parsed.mediaMime);
    if (uploaded) {
      next.bg_image = uploaded.url;
      next.bg_use_local = false;
      next.bg_media = uploaded.kind;
      mediaApplied = true;
    }
  }
  if (!mediaApplied && parsed.imageDataUrl) {
    if (writeLocalBg(parsed.imageDataUrl)) {
      next.bg_use_local = true;
      next.bg_image = '';
      // 包里存的是一张静态截图，别沿用原来的 bg_media=video/gif，否则会拿 jpg 去喂 <video>
      next.bg_media = 'image';
    } else {
      toast('壁纸太大，存不进本机缓存（其余设置已应用）', 'error');
    }
  }
  // 旧皮肤包只记地址：本机没有那份文件就别放，免得背景变成一张「放不出来」的占位图
  if (!mediaApplied && !parsed.imageDataUrl && !next.bg_use_local) {
    const kind = backgroundKind(next.bg_image, next.bg_media);
    if (kind === 'video' || kind === 'gif') {
      const alive = await wallpaperUrlAlive(next.bg_image);
      if (!alive) {
        next.bg_image = '';
        next.bg_media = '';
        toast('这套皮肤引用的动态壁纸不在这台设备上（旧版皮肤包只记地址），壁纸已跳过', 'error');
      }
    }
  }
  next.enabled = !!(next.enabled || next.bg_use_local || next.bg_image);
  apDraft = next;
  apImageIntent = !!(next.bg_use_local || next.bg_image);
  const name = saveName || meta.name || '导入的皮肤';
  const bundledImage = !mediaApplied && parsed.imageDataUrl;
  const wallpaper = bundledImage
    ? await shrinkDataUrl(parsed.imageDataUrl, 1600, 0.82).catch(() => parsed.imageDataUrl)
    : '';
  // 封面：新皮肤包里有导出方截好的 cover.jpg；老包（只有 mp4 的那种）就地从刚上传到本机的
  // 视频里抓一帧，否则皮肤卡在每一端都只剩一块纯色渐变。
  let cover = parsed.coverDataUrl || '';
  if (!cover && mediaApplied) cover = await mediaPoster(next.bg_image, next.bg_media);
  if (!cover && bundledImage) cover = parsed.imageDataUrl;
  const thumb = cover ? await makeThumb(cover, 320, 0.8).catch(() => '') : '';
  const saved = saveSkin({
    name,
    author: meta.author || parsed.author || '',
    note: meta.note || '',
    theme: meta.theme || 'custom',
    color_scheme: meta.color_scheme || state.settings.color_scheme,
    appearance: Object.assign({}, next),
    wallpaper,
    thumb,
    encrypted: !!parsed.encrypted
  });
  setCurrentSkinId(saved.ok ? saved.id : '');
  await saveSettings({
    appearance: Object.assign({}, next),
    theme: meta.theme || 'custom',
    color_scheme: meta.color_scheme || state.settings.color_scheme
  });
  backupGallerySkins().catch(() => {});
  return {saved, name, meta};
}

// 应用皮肤库里的某一条：写回设置 + 把壁纸塞回本机缓存
async function applySkinById(id, host) {
  const skin = getSkin(id);
  if (!skin) return;
  const next = normalizeAppearance(skin.appearance);
  // 纯主题皮肤（没壁纸、包里也没开外观）只切主题，不强行打开自定义外观
  next.enabled = !!(next.enabled || skin.wallpaper);
  if (skin.wallpaper) {
    if (writeLocalBg(skin.wallpaper)) {
      next.bg_use_local = true;
      next.bg_image = '';
      // 皮肤包里存的是静态截图（动态壁纸也只留一张），别沿用原来的 bg_media=video/gif，
      // 否则会拿一张 jpg 去喂 <video>，壁纸直接空白
      next.bg_media = 'image';
    } else {
      toast('皮肤壁纸太大，存不进本机缓存（其余设置已应用）', 'error');
    }
  }
  apDraft = next;
  apImageIntent = !!(next.bg_use_local || next.bg_image);
  setCurrentSkinId(skin.id);
  await saveSettings({
    appearance: Object.assign({}, next),
    theme: skin.theme || 'custom',
    color_scheme: skin.color_scheme || state.settings.color_scheme
  });
  toast('已应用皮肤：' + skin.name, 'ok');
  renderAppearance(host);
}

// 皮肤栏里「没有封面」的老条目：视频皮肤在导入时还不会截封面，卡片就只剩一块渐变。
// 这里按皮肤自己的壁纸地址抓一帧补上（静态图直接缩一张），每张皮肤每次会话只试一次。
const thumbBackfillTried = new Set();
let thumbBackfillBusy = false;

async function backfillSkinThumbs(host) {
  if (thumbBackfillBusy) return;
  const pending = listSkins().filter((skin) => !skin.thumb && !thumbBackfillTried.has(skin.id));
  if (!pending.length) return;
  thumbBackfillBusy = true;
  let changed = false;
  try {
    for (const skin of pending) {
      thumbBackfillTried.add(skin.id);
      const ap = normalizeAppearance(skin.appearance);
      // 用皮肤自己存的那份壁纸：bg_use_local 读的是「当前」缓存，对别的皮肤不成立
      const source = skin.wallpaper || (ap.bg_use_local ? '' : ap.bg_image);
      if (!source) continue;
      const poster = await mediaPoster(source, skin.wallpaper ? 'image' : ap.bg_media);
      if (!poster) continue;
      const thumb = await makeThumb(poster, 320, 0.8).catch(() => '');
      if (!thumb) continue;
      if (updateSkinContent(skin.id, {thumb}).ok) changed = true;
    }
  } finally {
    thumbBackfillBusy = false;
  }
  if (changed) renderAppearance(host);
}


// ---------------------------------------------------------------- v0.21 主题 / 导航重构
const UI_SYSTEMS = [
  { id: 'md3', name: 'Material 3', tag: 'Expressive', desc: '圆润 tonal 表面 · 10 档形状 · 弹性可切换',
    swatch: 'linear-gradient(135deg,#9a7bff,#4a3fd6)' },
  { id: 'miuix', name: 'Miuix', tag: 'HyperOS', desc: '连续圆角 · 磨砂玻璃 · 蓝色主色',
    swatch: 'linear-gradient(135deg,#3482FF,#1670e8)' },
  { id: 'fluent', name: 'Fluent 2', tag: 'Windows 11', desc: '圆角柔和 · 明亮蓝调 · Segoe 字体',
    swatch: 'linear-gradient(135deg,#0f6cbd,#0a4f8f)' },
];

function withThemeTransition(mutator) {
  if (state.settings.theme_transition !== false && typeof document.startViewTransition === 'function') {
    try {
      const vt = document.startViewTransition(async () => { await mutator(); });
      return vt.finished.catch(() => {});
    } catch (error) { /* 退回直接切换 */ }
  }
  return mutator();
}

function coreNavRowsHtml(hiddenSet) {
  return CORE_NAV_ITEMS.map((item) => {
    const meta = ROUTE_META[item.route] || { title: item.id, icon: 'music' };
    const fixed = item.fixed || !item.hideable;
    const hidden = item.hideable && hiddenSet.has(item.id);
    const sub = item.route === 'home' ? '默认首页' : (item.group === 'secondary' ? '更多功能' : '');
    return '<div class="nav-vis-row' + (fixed ? ' fixed' : '') + '">' +
      '<span class="nav-vis-ico">' + icon(meta.icon || 'music', 18) + '</span>' +
      '<span class="nav-vis-text"><strong>' + esc(meta.title) + '</strong>' +
        (sub ? '<span>' + esc(sub) + '</span>' : '') + '</span>' +
      (fixed
        ? '<span class="nav-vis-fixed">' + icon('check', 14) + '固定显示</span>'
        : '<label class="switch" title="' + (hidden ? '显示' : '隐藏') + '"><input type="checkbox" data-nav-toggle="' +
          esc(item.id) + '"' + (hidden ? '' : ' checked') + ' /><span></span></label>') +
    '</div>';
  }).join('');
}

async function hydrateNavHiddenRows(host) {
  if (!host) return;
  const holder = $('#nav-plugin-rows', host);
  if (!holder) return;
  let plugins = [];
  try {
    const res = await api('GET', '/music/plugins');
    if (res.code === 0 && res.data && Array.isArray(res.data.plugins)) plugins = res.data.plugins;
  } catch (error) { /* 插件列表失败不影响核心列表 */ }
  const hidden = new Set((Array.isArray(state.settings.nav_hidden) ? state.settings.nav_hidden : []).filter((id) => id !== 'settings'));
  const model = buildNavModel({ plugins, hidden: Array.from(hidden), mode: 'desktop' });
  const entries = model.all.filter((entry) => entry.kind === 'plugin');
  holder.innerHTML = entries.length
    ? '<div class="nav-vis-subhead">' + icon('plugin', 15) + ' 插件按钮（由插件 sidebar 元数据决定，未启用或 sidebar.enabled=false 的不显示）</div>' +
      entries.map((entry) => {
        const hiddenNow = hidden.has(entry.id);
        return '<div class="nav-vis-row plugin">' +
          '<span class="nav-vis-ico">' + pluginIconMarkup(entry.icon, 18) + '</span>' +
          '<span class="nav-vis-text"><strong>' + esc(entry.title) + '</strong><span>插件入口 · ' + esc(entry.pluginKey) + '</span></span>' +
          '<label class="switch" title="' + (hiddenNow ? '显示' : '隐藏') + '"><input type="checkbox" data-nav-toggle="' +
            esc(entry.id) + '"' + (hiddenNow ? '' : ' checked') + ' /><span></span></label>' +
        '</div>';
      }).join('')
    : '<div class="nav-vis-empty">当前没有声明 sidebar 的已启用插件；插件入口只按 sidebar 元数据出现，不在宿主写死。</div>';
  hydratePluginIcons(holder);
}

function collectHiddenFromHost(host) {
  const out = [];
  $$('[data-nav-toggle]', host).forEach((input) => {
    if (input.disabled || input.closest('.fixed')) return;
    const id = input.dataset.navToggle;
    if (!id || id === 'settings') return;
    if (!input.checked) out.push(id);
  });
  return out;
}

function bindNavVisibility(host, rerender) {
  const onToggle = async (event) => {
    const input = event.target.closest('[data-nav-toggle]');
    if (!input) return;
    const hidden = collectHiddenFromHost(host);
    await saveSettings({ nav_hidden: hidden });
    renderNav();
    if (refreshNavPlugins) { /* 已由 renderNav 刷新 */ }
    // 同步其它行的状态提示
    $$('[data-nav-toggle]', host).forEach((el) => {
      const label = el.closest('label');
      if (label) label.title = el.checked ? '隐藏' : '显示';
    });
  };
  host.addEventListener('change', onToggle);
  const showAll = $('#nav-show-all', host);
  if (showAll) showAll.addEventListener('click', async () => {
    await saveSettings({ nav_hidden: [] });
    renderNav();
    rerender();
  });
  const reset = $('#nav-reset', host);
  if (reset) reset.addEventListener('click', async () => {
    await saveSettings({ nav_hidden: [], nav_more: [] });
    renderNav();
    rerender();
  });
}

function uiSystemCard() {
  const current = ['md3', 'miuix', 'fluent'].includes(state.settings.ui_system) ? state.settings.ui_system : 'md3';
  const motion = state.settings.motion_character === 'expressive' ? 'expressive'
    : state.settings.motion_character === 'reduced' ? 'reduced' : 'smooth';
  return card('组件主题', '三套完整组件主题：切换后组件颜色、圆角、字体、材质与动效风格一起变化（含过渡动画）。',
    '<div class="ui-system-grid">' + UI_SYSTEMS.map((sys) =>
      '<button class="ui-system-card' + (sys.id === current ? ' active' : '') + '" type="button" data-ui-system="' + sys.id + '">' +
        '<span class="ui-system-swatch" style="background:' + sys.swatch + '"></span>' +
        '<span class="ui-system-copy"><strong>' + esc(sys.name) + '<em>' + esc(sys.tag) + '</em></strong>' +
        '<span>' + esc(sys.desc) + '</span></span>' +
      '</button>').join('') + '</div>' +
    fieldRow('动效性格', '平滑（默认，少回弹、形状优先）/ 主题原生（保留 Expressive 弹性）/ 减少动态',
      '<select id="set-motion" style="width:170px">' +
        '<option value="smooth"' + (motion === 'smooth' ? ' selected' : '') + '>平滑（推荐）</option>' +
        '<option value="expressive"' + (motion === 'expressive' ? ' selected' : '') + '>主题原生弹性</option>' +
        '<option value="reduced"' + (motion === 'reduced' ? ' selected' : '') + '>减少动态</option>' +
      '</select>') +
    fieldRow('主题切换过渡', '切换主题 / 明暗时播放快照过渡（关闭则 150ms 淡化）',
      '<label class="switch"><input type="checkbox" id="set-theme-transition"' +
        (state.settings.theme_transition !== false ? ' checked' : '') + ' /><span></span></label>') +
    fieldRow('主页布局', '规整：类似安卓桌面的规整网格；表现力：波浪圆圈封面、斜胶囊按钮等 Material 图形',
      '<select id="set-home-layout" style="width:170px">' +
        '<option value="grid"' + (state.settings.home_layout !== 'expressive' ? ' selected' : '') + '>规整网格</option>' +
        '<option value="expressive"' + (state.settings.home_layout === 'expressive' ? ' selected' : '') + '>表现力图形</option>' +
      '</select>'));
}

function navVisibilityCard(host) {
  const hidden = new Set((Array.isArray(state.settings.nav_hidden) ? state.settings.nav_hidden : []).filter((id) => id !== 'settings'));
  return card('侧边栏按钮', '可以整体折叠成图标栏；除「设置」固定显示外，每个导航按钮都能隐藏——隐藏后仍可在「更多 → 全部功能」里进入。',
    fieldRow('折叠为图标栏', '只留图标；悬停或展开查看名称，展开 / 收起带 Miuix 式形变动效',
      '<label class="switch"><input type="checkbox" id="set-rail"' + (state.settings.sidebar_collapsed ? ' checked' : '') + ' /><span></span></label>') +
    '<div class="nav-vis-head">导航按钮</div>' +
    '<div class="nav-vis-list" id="nav-vis-list">' + coreNavRowsHtml(hidden) + '<div id="nav-plugin-rows"></div></div>' +
    '<div class="nav-vis-actions">' +
      '<button class="btn small" id="nav-show-all" type="button">全部显示</button>' +
      '<button class="btn small ghost" id="nav-reset" type="button">恢复默认</button>' +
    '</div>');
}

function renderAppearance(host) {
  apDraft = normalizeAppearance(state.settings.appearance);
  apPaletteScheme = null;
  // 外观设置只在「自定义主题」或外观已启用时展开
  const appearanceOpen = state.settings.theme === 'custom' || !!apDraft.enabled;
  const apOn = draftAppearance().enabled;
  const schemeNote = apOn
    ? '自定义外观已开启：明暗基调由「背景色」的亮度自动决定（深底配浅字、浅底配深字），此项暂时失效，关闭自定义外观后恢复。'
    : '深色更适合夜间听歌';
  host.innerHTML =
    uiSystemCard() +
    card('主题', '切换应用配色，立即生效并保存到服务器设置。「炫彩」会按光谱循环变色，「自定义」配合下面的外观编辑使用。' +
      '皮肤卡点一下即切换，右上角垃圾桶删除；改名 / 导出 / 应用在下面的「皮肤与分享」里管理。',
      themeSwatches() + skinGallery() + (state.settings.theme === 'rainbow' ? rainbowSpeedRow() : '')) +
    card('明暗模式', '',
      fieldRow('配色方案', schemeNote + (apOn ? ' 自定义外观开启期间此开关禁用。' : ''),
        '<div class="dnt-slot" id="set-scheme-toggle"></div>')) +
    navVisibilityCard(host) +
    card('自定义外观', appearanceOpen
      ? '逐个部分调整颜色、透明度与圆角；壁纸支持静态图 / GIF / MP4，控件会自动变成颜色遮罩。<br>严格组件主题下建议只用主题自带颜色；自定义外观属于「自由皮肤」，开启后会覆盖组件主题的部分配色。'
      : '想自己调颜色、圆角和壁纸（含 GIF / 视频），就点开自定义外观。',
      appearanceOpen
        ? appearanceEditor()
        : '<div class="ap-collapsed"><span>当前用主题自带配色，自定义外观没有启用。</span>' +
          '<button class="btn small primary" id="ap-open">开始自定义</button></div>') +
    card('皮肤与分享', '我的皮肤里可以应用 / 修改 / 导出任意一套；删除在主题栏的卡片上。' +
      '.rsk 是一个 zip：内含 skin.json（配色 + 署名 + 签名）与壁纸，填了密码就整包加密，别人必须输入密码才能导入；' +
      '动态壁纸（GIF / MP4）会把文件本身一起打包（≤ ' + Math.round(RSK_MEDIA_MAX_BYTES / 1024 / 1024) + ' MB），换台设备导入后直接能用；' +
      '包里还会附一张封面，皮肤卡在没装这份壁纸的设备上也能显示预览。' +
      '导出/导入都会存进上方主题栏（最多 ' + MAX_SKINS + ' 个）。' +
      '改动自定义外观还会自动在曲库目录下留一份 .rsk 备份，改崩了用「恢复最近」找回。',
      skinManager() + skinFileRow()) +
    card('播放栏', '底部悬浮播放栏的基础样式（自定义外观开启时以「形状」里的播放栏圆角为准）。',
      fieldRow('圆角大小', '拖动调整播放栏圆角半径（0–48px），实时预览',
        '<input type="range" id="set-radius" class="range" min="0" max="48" step="1" value="' + (Number(state.settings.player_radius) || 0) + '" style="width:180px" />' +
        '<span class="tag" id="set-radius-value">' + (Number(state.settings.player_radius) || 0) + 'px</span>') +
      fieldRow('紧凑模式', '降低播放栏高度，隐藏进度条',
        '<label class="switch"><input type="checkbox" id="set-compact"' + (state.settings.compact_player ? ' checked' : '') + ' /><span></span></label>')) +
    card('底部 Dock（磨砂玻璃）', '竖屏底部的悬浮导航栏用 MIUIX / HyperOS 的控制中心玻璃质感：' +
      '背后内容被强扩散磨砂，叠一层极淡的奶白薄雾与细颗粒；颜色跟随主题 / 皮肤，圆角跟随「播放栏圆角」。',
      fieldRow('磨砂强度', '0 = 近乎一块实心玻璃，数值越大越模糊（0–48px），推荐 24–32',
        '<input type="range" id="set-dock-blur" class="range" min="0" max="48" step="1" style="width:180px" value="' +
        Math.round(Number(state.settings.dock_blur) || 0) + '" />' +
        '<span class="tag" id="set-dock-blur-value">' + Math.round(Number(state.settings.dock_blur) || 0) + 'px</span>'));

  $$('[data-theme-id]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.themeId;
      const ap = draftAppearance();
      const patch = {theme: id};
      // 换了主题就不再是「当前皮肤」，否则皮肤卡片会一直带着高亮
      setCurrentSkinId('');
      if (id === 'custom') {
        // 选「自定义」= 进入自定义皮肤模式，否则点它没有任何变化
        if (!ap.enabled) patch.appearance = Object.assign({}, ap, {enabled: true});
      } else if (ap.enabled) {
        // 选其它主题（含炫彩）= 让主题整体接管配色。
        // 不关掉外观的话，强调色会被外观里的「强调色」覆盖，切换主题看起来毫无反应（这就是之前的 bug）。
        // 外观的配置全部保留，想叠加（比如自定义背景 + 炫彩强调色）可以再手动打开开关。
        patch.appearance = Object.assign({}, ap, {enabled: false});
        toast('已暂停「自定义外观」，让主题配色生效（配置已保留）', 'ok');
      }
      await withThemeTransition(async () => {
        await saveSettings(patch);
        renderNav();
        renderAppearance(host);
      });
      if (document.documentElement.dataset.theme === 'rainbow' || state.settings.theme === 'rainbow') renderAppearance(host);
    });
  });
  $$('[data-ui-system]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const next = button.dataset.uiSystem;
      if (!['md3', 'miuix', 'fluent'].includes(next) || next === (state.settings.ui_system || 'md3')) return;
      await withThemeTransition(async () => {
        await saveSettings({ ui_system: next });
        renderNav();
        renderAppearance(host);
      });
      const label = UI_SYSTEMS.find((entry) => entry.id === next);
      if (label) toast('已切换到「' + label.name + '」组件主题', 'ok');
    });
  });
  const motionSelect = $('#set-motion', host);
  if (motionSelect) motionSelect.addEventListener('change', async (event) => {
    await saveSettings({ motion_character: event.target.value });
    toast('动效性格：' + (event.target.value === 'smooth' ? '平滑' : event.target.value === 'expressive' ? '主题原生弹性' : '减少动态'), 'ok');
  });
  const themeTransitionSwitch = $('#set-theme-transition', host);
  if (themeTransitionSwitch) themeTransitionSwitch.addEventListener('change', async (event) => {
    await saveSettings({ theme_transition: event.target.checked });
  });
  const homeLayoutSelect = $('#set-home-layout', host);
  if (homeLayoutSelect) homeLayoutSelect.addEventListener('change', async (event) => {
    await saveSettings({ home_layout: event.target.value === 'expressive' ? 'expressive' : 'grid' });
    toast(event.target.value === 'expressive' ? '主页已切换为表现力布局' : '主页已切换为规整网格布局', 'ok');
  });
  hydrateNavHiddenRows(host);
  bindNavVisibility(host, () => renderAppearance(host));
  $$('[data-skin]', host).forEach((card) => {
    card.addEventListener('click', (event) => {
      // 卡片上的删除按钮自己有 handler，别让点它顺带触发「应用」
      if (event.target.closest('[data-skin-del]')) return;
      applySkinById(card.dataset.skin, host);
    });
  });
  $$('[data-skin-apply]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      applySkinById(button.dataset.skinApply, host);
    });
  });
  $$('[data-skin-edit]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      editSkin(button.dataset.skinEdit, host);
    });
  });
  $$('[data-skin-export]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      exportStoredSkin(button.dataset.skinExport);
    });
  });
  $$('[data-skin-del]', host).forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      await deleteSkin(button.dataset.skinDel, host);
    });
  });
  $$('[data-rainbow-speed] button', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const value = Number(button.dataset.speed);
      $$('[data-rainbow-speed] button', host).forEach((entry) => {
        entry.classList.toggle('active', entry === button);
      });
      apDraft.rainbow_speed = value;
      // 只改速度：不碰 enabled，也不触发 min 交互的自动启用
      await saveSettings({appearance: Object.assign({}, apDraft)});
    });
  });
  const schemeSlot = $('#set-scheme-toggle', host);
  if (schemeSlot) {
    mountDayNightToggle(schemeSlot, {
      dark: state.settings.color_scheme !== 'light',
      disabled: apOn,
      onChange: async (nextDark) => {
        if (apOn) return;
        // 不立刻重画设置页：saveSettings 会即时改 dataset.scheme / 触发 View Transition 过渡，
        // 保留开关本体才能让它把太阳 / 月亮 / 云朵的 0.7–1s 变形动画播完。
        await withThemeTransition(async () => {
          await saveSettings({color_scheme: nextDark ? 'dark' : 'light'});
        });
        toast(nextDark ? '已切换到深色模式' : '已切换到浅色模式', 'ok');
      },
    });
  }

  // ---- 侧边栏
  const railSwitch = $('#set-rail', host);
  if (railSwitch) railSwitch.addEventListener('change', async (event) => {
    await saveSettings({sidebar_collapsed: event.target.checked});
  });
  $$('[data-nav-seg]', host).forEach((seg) => {
    $$('button', seg).forEach((button) => button.addEventListener('click', async () => {
      const route = seg.dataset.navSeg;
      const target = button.dataset.navTarget;
      const list = new Set(Array.isArray(state.settings.nav_more) ? state.settings.nav_more : []);
      if (target === 'more') list.add(route); else list.delete(route);
      if (list.size > NAV_ITEMS.length - 1) {
        toast('至少要在侧边栏留一个入口', 'error');
        return;
      }
      $$('button', seg).forEach((entry) => entry.classList.toggle('active', entry.dataset.navTarget === target));
      await saveSettings({nav_more: Array.from(list)});
    }));
  });

  // ---- 自定义外观
  // ---- 整体配色：主色 + 明暗 → 一键铺满
  const paletteSeed = $('#ap-palette-seed', host);
  $$('[data-palette-scheme] button', host).forEach((button) => {
    button.addEventListener('click', () => {
      apPaletteScheme = button.dataset.scheme;
      $$('[data-palette-scheme] button', host).forEach((entry) => {
        entry.classList.toggle('active', entry === button);
      });
    });
  });
  const paletteApply = $('#ap-palette-apply', host);
  if (paletteApply) paletteApply.addEventListener('click', async () => {
    const seed = paletteSeed ? paletteSeed.value : draftAppearance().accent;
    const scheme = apPaletteScheme || (document.documentElement.dataset.scheme === 'light' ? 'light' : 'dark');
    setCurrentSkinId('');
    apDraft = Object.assign({}, draftAppearance(), derivePalette(seed, scheme), {enabled: true, text: ''});
    await saveSettings({
      appearance: Object.assign({}, apDraft),
      theme: state.settings.theme === 'rainbow' ? 'rainbow' : 'custom'
    });
    toast('已套用整套' + (scheme === 'light' ? '浅色' : '深色') + '配色', 'ok');
    renderAppearance(host);
  });

  // ---- 从背景取色：读当前背景图的主色 → 填进主色并直接铺满整套（明暗按图判断）
  const paletteFromBg = $('#ap-palette-from-bg', host);
  if (paletteFromBg) paletteFromBg.addEventListener('click', async () => {
    const ap = draftAppearance();
    const hasBg = !!appearanceImage(ap);
    if (!hasBg) {
      toast('还没有壁纸：先在上面「壁纸」里上传一张，或填一个图片地址', 'error');
      return;
    }
    const label = paletteFromBg.innerHTML;
    paletteFromBg.disabled = true;
    paletteFromBg.textContent = '取色中…';
    try {
      // 动态壁纸（GIF / 视频）先截当前一帧，再喂给取色算法
      const src = await backgroundSnapshot(ap);
      if (!src) throw new Error('取不到壁纸画面，换成静态图试试');
      const picked = await pickColorFromImage(src, {dim: Number(ap.bg_dim) || 0});
      apPaletteScheme = picked.scheme;
      if (paletteSeed) paletteSeed.value = picked.color;
      setCurrentSkinId('');
      apDraft = Object.assign({}, draftAppearance(), derivePalette(picked.color, picked.scheme), {enabled: true, text: ''});
      await saveSettings({
        appearance: Object.assign({}, apDraft),
        theme: state.settings.theme === 'rainbow' ? 'rainbow' : 'custom'
      });
      toast('已从背景取色 ' + picked.color + '，并按' + (picked.scheme === 'light' ? '浅色' : '深色') + '铺好整套配色', 'ok');
      renderAppearance(host);
    } catch (error) {
      paletteFromBg.disabled = false;
      paletteFromBg.innerHTML = label;
      toast(errText(error), 'error');
    }
  });

  // ---- 皮肤：保存到皮肤栏 / 署名 / 导出 / 导入 / 自动备份
  const saveName = $('#skin-save-name', host);
  const saveApply = $('#skin-save-apply', host);
  if (saveApply) saveApply.addEventListener('click', async () => {
    const name = String((saveName || {}).value || '').trim() ||
      (await promptDialog({title: '保存到皮肤栏', label: '皮肤名称', value: '我的皮肤', placeholder: '例如：深海夜色'}));
    if (!name) return;
    const id = await saveCurrentAsSkin(name, host);
    if (!id) return;
    if (saveName) saveName.value = '';
    toast('已保存到皮肤栏：' + name + '，可在上方主题栏一键切回', 'ok');
    queueAutoBackup(state.settings, 400);
  });

  const authorInput = $('#skin-author', host);
  if (authorInput) authorInput.addEventListener('change', () => {
    setAuthor(authorInput.value);
    toast(authorInput.value.trim() ? '署名已保存：' + authorInput.value.trim() : '署名已清空', 'ok');
  });

  const exportBtn = $('#ap-export', host);
  if (exportBtn) exportBtn.addEventListener('click', () => exportCurrentSkin(host));

  const importBtn = $('#ap-import', host);
  const importFile = $('#ap-import-file', host);
  if (importBtn && importFile) {
    importBtn.addEventListener('click', () => openFilePicker(importFile));
    importFile.addEventListener('change', async () => {
      const file = importFile.files && importFile.files[0];
      if (!file) return;
      try {
        // 手机上读几十 MB + 上传要一两秒，先给个反馈，别让人以为点了没反应
        toast('正在导入皮肤包…');
        // 注意：安卓上某些 provider 不报 size（file.size = 0），不能拿它判断空文件；
        // 只有读出来的字节数才是准的
        if (file.size > RSK_FILE_MAX_BYTES) {
          throw new Error('文件超过 ' + Math.round(RSK_FILE_MAX_BYTES / 1024 / 1024) + ' MB，不像是皮肤包');
        }
        const bytes = await readFileBytes(file);
        if (!bytes.length) throw new Error('这个文件是空的（云盘占位文件？先下载到本机再导入）');
        let parsed = await parseSkinFile(bytes);
        if (parsed.needPassword) {
          let password = '';
          for (let attempt = 0; attempt < 3; attempt++) {
            password = await promptDialog({
              title: '这个皮肤包已加密',
              label: '作者：' + (parsed.author || '未署名') + '　输入密码解锁',
              value: '',
              placeholder: '导出时设置的密码',
              okLabel: '解锁'
            });
            if (password === null) return;
            try {
              parsed = await parseSkinFile(bytes, {password});
              break;
            } catch (error) {
              toast(String((error && error.message) || error), 'error');
              parsed = await parseSkinFile(bytes);
            }
          }
          if (!parsed || parsed.needPassword) {
            toast('没有解锁皮肤包（密码不对或已取消），未导入', 'error');
            return;
          }
        }
        const applied = await applyParsedSkin(parsed);
        const pieces = ['已导入并加入皮肤栏：' + applied.name];
        if (parsed.author) pieces.push('署名：' + parsed.author);
        if (parsed.encrypted) pieces.push('已解密');
        if (parsed.signatureOk === false) pieces.push('签名对不上（内容可能被改过）');
        toast(pieces.join(' · '), parsed.signatureOk === false ? 'error' : 'ok');
        renderAppearance(host);
      } catch (error) {
        toast(String((error && error.message) || error), 'error');
      } finally {
        importFile.value = '';
      }
    });
  }

  const backupNowBtn = $('#skin-backup-now', host);
  if (backupNowBtn) backupNowBtn.addEventListener('click', async () => {
    backupNowBtn.disabled = true;
    const result = await backupNow(state.settings, {force: true});
    backupNowBtn.disabled = false;
    if (result.ok) {
      toast('已备份到 ' + (result.dir || '曲库 skins 目录') + (result.name ? '（' + result.name + '）' : ''), 'ok');
      refreshBackupNote(host);
    } else {
      toast(result.error || '备份失败', 'error');
    }
  });

  const restoreBtn = $('#skin-backup-restore', host);
  if (restoreBtn) restoreBtn.addEventListener('click', async () => {
    const list = await listBackups();
    if (!list.ok) { toast(list.error || '读不到备份列表', 'error'); return; }
    if (!list.items.length) { toast('还没有备份可供恢复'); return; }
    // 「恢复最近」只认当前外观的历史备份：皮肤栏的 皮肤-*.rsk 也会出现在同一目录，
    // 直接取最新一条可能恢复成某套旧皮肤，而不是刚才改坏的那一版。
    const latest = list.items.find((item) => /^自动备份-/i.test(String(item.name))) || list.items[0];
    const label = String(latest.name).replace(/\.rsk$/i, '');
    try {
      const bytes = await readBackup(latest.name);
      const parsed = await parseSkinFile(bytes);
      const applied = await applyParsedSkin(parsed, {saveName: label});
      toast('已从备份恢复：' + applied.name, 'ok');
      renderAppearance(host);
    } catch (error) {
      toast(String((error && error.message) || error), 'error');
    }
  });

  const openBackups = $('#skin-backup-open', host);
  if (openBackups) openBackups.addEventListener('click', () => { openBackupFolder(); });

  refreshBackupNote(host);

  const openBtn = $('#ap-open', host);
  if (openBtn) openBtn.addEventListener('click', async () => {
    apDraft = Object.assign({}, draftAppearance(), {enabled: true});
    await saveSettings({theme: 'custom', appearance: Object.assign({}, apDraft)});
    renderAppearance(host);
  });
  const enable = $('#set-ap-enabled', host);
  if (enable) enable.addEventListener('change', async (event) => {
    const enabled = event.target.checked;
    const patch = {appearance: Object.assign({}, draftAppearance(), {enabled})};
    if (enabled && state.settings.theme !== 'rainbow') patch.theme = 'custom';
    await saveSettings(patch);
    renderAppearance(host);
  });
  $$('[data-ap-preset]', host).forEach((button) => button.addEventListener('click', async () => {
    const preset = APPEARANCE_PRESETS.find((entry) => entry.id === button.dataset.apPreset);
    if (!preset) return;
    const previous = String(draftAppearance().bg_image || '');
    apDraft = Object.assign({}, draftAppearance(), preset.patch, {enabled: true});
    setCurrentSkinId('');
    if (preset.id === 'photo') {
      apImageIntent = true;
      // 之前上传过本机图：直接复用，不用再传一次
      if (readLocalBg()) {
        apDraft.bg_use_local = true;
        apDraft.bg_image = '';
      }
    } else {
      apImageIntent = false;
    }
    await saveSettings({
      appearance: Object.assign({}, apDraft),
      theme: state.settings.theme === 'rainbow' ? 'rainbow' : 'custom'
    });
    // 切到纯色 = 不再用壁纸，动态壁纸的服务端文件顺手清掉（静态图仍在 localStorage，不动）
    if (preset.id === 'solid' && previous) deleteWallpaperUrl(previous);
    if (preset.id === 'photo' && !readLocalBg() && !apDraft.bg_image) {
      toast('已切到图片模式，上传一张背景图就能看到遮罩效果', 'ok');
    }
    renderAppearance(host);
  }));
  const reset = $('#ap-reset', host);
  if (reset) reset.addEventListener('click', async () => {
    const previous = String(apDraft.bg_image || '');
    apDraft = Object.assign({}, DEFAULT_APPEARANCE, {enabled: draftAppearance().enabled});
    writeLocalBg('');
    apImageIntent = false;
    setCurrentSkinId('');
    await saveSettings({appearance: Object.assign({}, apDraft)});
    if (previous) deleteWallpaperUrl(previous);
    renderAppearance(host);
  });

  $$('[data-ap-color]', host).forEach((input) => input.addEventListener('input', () => {
    setAppearanceField(input.dataset.apColor, input.value, host);
  }));
  $$('[data-ap-auto]', host).forEach((button) => button.addEventListener('click', () => {
    setAppearanceField(button.dataset.apAuto, '', host);
    const hexEl = $('[data-ap-hex="' + button.dataset.apAuto + '"]', host);
    if (hexEl) hexEl.textContent = '自动';
  }));
  $$('[data-ap-range]', host).forEach((input) => input.addEventListener('input', () => {
    const scale = Number(input.dataset.apScale) || 1;
    setAppearanceField(input.dataset.apRange, Number(input.value) / scale, host);
  }));

  const upload = $('#ap-bg-upload', host);
  const fileInput = $('#ap-bg-file', host);
  if (upload && fileInput) {
    upload.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const picked = fileInput.files && fileInput.files[0];
      if (!picked) return;
      const dynamicKind = dynamicKindOfFile(picked);
      upload.disabled = true;
      try {
        const previous = String(apDraft.bg_image || '');
        if (dynamicKind) {
          // GIF / 视频：交给服务端落盘，避免把几百 MB 塞进 localStorage
          const uploaded = await uploadWallpaperFile(picked, dynamicKind);
          if (!uploaded.ok) {
            toast(uploaded.error || '上传失败', 'error');
            return;
          }
          apDraft.bg_image = uploaded.url;
          apDraft.bg_use_local = false;
          apDraft.bg_media = uploaded.kind;
          apDraft.enabled = true;
          apImageIntent = true;
          await saveSettings({
            appearance: Object.assign({}, apDraft),
            theme: state.settings.theme === 'rainbow' ? 'rainbow' : 'custom'
          });
          if (previous && previous !== uploaded.url) deleteWallpaperUrl(previous);
          toast((uploaded.kind === 'video' ? '视频壁纸' : 'GIF 壁纸') + '已应用（' +
            fmtBytes(uploaded.bytes) + '）', 'ok');
          renderAppearance(host);
          return;
        }
        const dataUrl = await shrinkImage(picked, 2400, 0.86);
        if (!writeLocalBg(dataUrl)) {
          toast('图片压缩后仍超出本机存储配额，换一张更小的图试试', 'error');
          return;
        }
        apDraft.bg_use_local = true;
        apDraft.bg_image = '';
        apDraft.bg_media = 'image';
        apDraft.enabled = true;
        await saveSettings({
          appearance: Object.assign({}, apDraft),
          theme: state.settings.theme === 'rainbow' ? 'rainbow' : 'custom'
        });
        if (previous) deleteWallpaperUrl(previous);   // 原来那张动态壁纸的服务端文件顺手清掉
        toast('背景图已应用（保存在本机浏览器）', 'ok');
        renderAppearance(host);
      } catch (error) {
        toast(String((error && error.message) || error), 'error');
      } finally {
        upload.disabled = false;
      }
    });
  }
  const clearBg = $('#ap-bg-clear', host);
  if (clearBg) clearBg.addEventListener('click', async () => {
    const previous = String(apDraft.bg_image || '');
    writeLocalBg('');
    apImageIntent = false;
    apDraft.bg_use_local = false;
    apDraft.bg_image = '';
    apDraft.bg_media = '';
    await saveSettings({appearance: Object.assign({}, apDraft)});
    if (previous) deleteWallpaperUrl(previous);
    renderAppearance(host);
  });
  const bgUrl = $('#ap-bg-url', host);
  if (bgUrl) bgUrl.addEventListener('change', async () => {
    const previous = String(apDraft.bg_image || '');
    apDraft.bg_image = bgUrl.value.trim();
    apDraft.bg_media = '';   // 让类型按地址后缀重新推断
    if (apDraft.bg_image) {
      apDraft.bg_use_local = false;
      apDraft.enabled = true;
    }
    await saveSettings({appearance: Object.assign({}, apDraft)});
    if (previous && previous !== apDraft.bg_image) deleteWallpaperUrl(previous);
    renderAppearance(host);
  });
  $$('[data-bg-speed]', host).forEach((button) => button.addEventListener('click', () => {
    const value = clampBgSpeed(Number(button.dataset.bgSpeed));
    const input = $('[data-ap-range="bg_speed"]', host);
    if (input) input.value = String(Math.round(value * 1000));
    setAppearanceField('bg_speed', value, host);
  }));
  $$('[data-bg-mode]', host).forEach((button) => button.addEventListener('click', () => {
    apImageIntent = button.dataset.bgMode === 'photo';
    renderAppearance(host);
  }));
  const bgFit = $('#ap-bg-fit', host);
  if (bgFit) bgFit.addEventListener('change', async () => {
    apDraft.bg_fit = bgFit.value;
    await saveSettings({appearance: Object.assign({}, apDraft)});
  });

  // ---- 播放栏
  const radius = $('#set-radius', host);
  const radiusValue = $('#set-radius-value', host);
  radius.addEventListener('input', () => {
    const value = Number(radius.value);
    document.documentElement.style.setProperty('--player-radius', value + 'px');
    if (radiusValue) radiusValue.textContent = value + 'px';
    radius.style.setProperty('--fill', (value / 48 * 100) + '%');
  });
  radius.addEventListener('change', () => saveSettings({player_radius: Number(radius.value)}));
  radius.style.setProperty('--fill', (Number(radius.value) / 48 * 100) + '%');

  // ---- 底部 dock 磨砂强度（竖屏 Liquid Glass）
  const dockBlur = $('#set-dock-blur', host);
  const dockBlurValue = $('#set-dock-blur-value', host);
  if (dockBlur) {
    dockBlur.addEventListener('input', () => {
      const value = Number(dockBlur.value);
      document.documentElement.style.setProperty('--dock-blur', value + 'px');
      if (dockBlurValue) dockBlurValue.textContent = value + 'px';
      dockBlur.style.setProperty('--fill', (value / 48 * 100) + '%');
    });
    dockBlur.addEventListener('change', () => saveSettings({dock_blur: Number(dockBlur.value)}));
    dockBlur.style.setProperty('--fill', (Number(dockBlur.value) / 48 * 100) + '%');
  }
  $('#set-compact', host).addEventListener('change', async (event) => {
    await saveSettings({compact_player: event.target.checked});
  });

  // 老皮肤（没有封面）在后台补一张，补完会在下一轮渲染里出现
  backfillSkinThumbs(host);
}

// 单个外观字段变化：先即时预览，停手 400ms 后再落盘（避免拖动滑块把服务器打满）
function setAppearanceField(key, value, host) {
  const ap = draftAppearance();
  ap[key] = value;
  if (!ap.enabled) {
    ap.enabled = true;
    const enableSwitch = $('#set-ap-enabled', host);
    if (enableSwitch) enableSwitch.checked = true;
    if (state.settings.theme !== 'rainbow') state.settings.theme = 'custom';
  }
  applyAppearance(state.settings, ap);
  // 倍速类字段：立刻作用到正在播放的图层，不用等 400ms 的落盘
  if (key === 'bg_speed') setBackgroundSpeed(Number(value));
  const hexEl = $('[data-ap-hex="' + key + '"]', host);
  if (hexEl) hexEl.textContent = value ? String(value) : '自动';
  const input = $('[data-ap-range="' + key + '"]', host);
  const valEl = $('[data-ap-val="' + key + '"]', host);
  if (input && valEl) {
    const scale = Number(input.dataset.apScale) || 1;
    if (key === 'bg_speed') {
      valEl.textContent = clampBgSpeed(value).toFixed(2) + '×';
    } else {
      valEl.textContent = Math.round(Number(value) * scale) + (key.indexOf('alpha') >= 0 || key === 'bg_dim' ? '%' : 'px');
    }
  }
  clearTimeout(apSaveTimer);
  apSaveTimer = setTimeout(() => {
    const patch = {appearance: Object.assign({}, ap)};
    if (ap.enabled && state.settings.theme !== 'rainbow') patch.theme = 'custom';
    saveSettings(patch);
  }, 400);
}

// ---------------------------------------------------------------- 语言
// 语言包是 .rlan（JSON）：{ 中文原文: 译文 }。这里只做选择 / 导入 / 导出 / 删除，
// 真正的翻译由 web/i18n.js 的 DOM 翻译层负责，切换后立即全界面生效。
let langBusy = false;

// 语言包增删后重画整页（只重画面板会把标签栏的当前页弄丢）
function refreshLanguagePage(host) {
  const root = (host && host.closest && host.closest('#view-root')) || document.getElementById('view-root');
  if (root) renderSettingsView(root);
  else if (host) renderLanguage(host);
}

async function renderLanguage(host) {
  host.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  let items = [];
  try {
    items = await listLanguages();
  } catch (error) {
    items = [];
  }
  const current = currentLanguage();
  const stats = languageStats();

  const rows = items.map((item) => {
    const active = item.id === current;
    const meta = [];
    if (item.native_name && item.native_name !== item.name) meta.push(item.native_name);
    meta.push(item.builtin ? '内置' : '已导入');
    if (item.count) meta.push(item.count + ' 条词条');
    if (item.author) meta.push(item.author);
    if (item.inherit) meta.push('继承 ' + item.inherit);
    return '<div class="lang-row' + (active ? ' active' : '') + '" data-lang="' + esc(item.id) + '">' +
      '<button class="lang-pick" data-lang-pick="' + esc(item.id) + '" title="切换到这个语言">' +
      '<span class="lang-tick">' + icon(active ? 'check' : 'globe', 17) + '</span>' +
      '<span class="lang-text"><strong>' + esc(item.name || item.id) + '</strong>' +
      '<span>' + esc(meta.join(' · ')) + '</span></span>' +
      '</button>' +
      '<span class="lang-actions">' +
      '<button class="icon-btn sm" data-lang-export="' + esc(item.id) + '" title="导出为 .rlan">' +
      icon('download', 15) + '</button>' +
      (item.builtin ? '' :
        '<button class="icon-btn sm" data-lang-delete="' + esc(item.id) + '" title="删除这个语言包">' +
        icon('trash', 15) + '</button>') +
      '</span></div>';
  }).join('');

  host.innerHTML =
    card('界面语言', '切换后立即生效，并保存到服务器设置（换设备也是这个语言）。',
      '<div class="lang-list">' + (rows || '<p class="note">没有可用的语言包。</p>') + '</div>' +
      '<p class="note" style="margin:10px 0 0">当前：<strong>' + esc(stats.name || current) + '</strong>' +
      (current === 'zh-CN' ? '（界面原始文案）' : '（已翻译 ' + stats.exact + ' 条词条、' + stats.patterns + ' 条模板' +
        (stats.rules ? '、' + stats.rules + ' 条替换规则' : '') + '）') +
      '。没有对应译文的句子会保留中文。</p>') +

    card('语言包', '导入 .rlan 后会出现在上面的列表里，可以跨设备共用；导出当前包可用于修订或分享。',
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<button class="btn primary" id="lang-import">' + icon('upload', 16) + '导入语言包（.rlan）</button>' +
      '<button class="btn ghost" id="lang-export">' + icon('download', 16) + '导出当前语言包</button>' +
      '<input type="file" id="lang-file" accept=".rlan,application/json" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />' +
      '</div>' +
      '<p class="note" style="margin:12px 0 0">.rlan 就是一个 JSON 文件：<code>{ "format": "rlan", "id": "xx-XX", ' +
      '"name": "语言名", "strings": { "中文原文": "译文" } }</code>。</p>' +
      '<p class="note" style="margin:6px 0 0">可选字段：<code>inherit</code> 继承另一个语言包（只写差异）、' +
      '<code>patterns</code> 处理「共 12 首」这类带数字的句子、<code>rules</code> + ' +
      '<code>rules_fallback</code> 用替换规则整句改造，<code>meow</code> 把「喵」固定在逗号前或句末（萌猫语就是这么做的）。</p>' +
      '<p class="note" style="margin:6px 0 0">导入的包保存在曲库目录的 <code>langs/</code> 下；内置包与它同名时以导入的为准。</p>');

  const pick = async (id) => {
    if (langBusy || id === currentLanguage()) return;
    langBusy = true;
    try {
      await setLanguage(id);
      state.settings.language = id;
      toast('已切换到 ' + (languageStats().name || id), 'ok');
      // 不用在这里重画：切换会触发 app.js 里的整页重渲染（语言列表跟着刷新）
    } catch (error) {
      toast('切换语言失败：' + (error && error.message ? error.message : String(error)), 'error');
    } finally {
      langBusy = false;
    }
  };

  $$('[data-lang-pick]', host).forEach((button) => {
    button.addEventListener('click', () => pick(button.dataset.langPick));
  });

  $$('[data-lang-export]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        const text = await exportLanguage(button.dataset.langExport);
        await saveText(button.dataset.langExport + '.rlan', text, 'application/json');
        toast('已导出 .rlan', 'ok');
      } catch (error) {
        toast('导出失败：' + (error && error.message ? error.message : String(error)), 'error');
      }
    });
  });

  $$('[data-lang-delete]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.langDelete;
      const ok = await confirmDialog({
        title: '删除语言包',
        message: '删除「' + id + '」？导入的文件会从曲库目录里移除。',
        okLabel: '删除',
        danger: true
      });
      if (!ok) return;
      try {
        await removeLanguage(id);
        toast('已删除语言包', 'ok');
        refreshLanguagePage(host);
      } catch (error) {
        toast('删除失败：' + (error && error.message ? error.message : String(error)), 'error');
      }
    });
  });

  const importButton = $('#lang-import', host);
  const fileInput = $('#lang-file', host);
  if (importButton && fileInput) {
    importButton.addEventListener('click', () => openFilePicker(fileInput));
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      try {
        const pack = await importLanguageFile(file);
        toast('已导入语言包：' + (pack.name || pack.id), 'ok');
        refreshLanguagePage(host);
      } catch (error) {
        toast('导入失败：' + (error && error.message ? error.message : String(error)), 'error');
      }
    });
  }

  const exportButton = $('#lang-export', host);
  if (exportButton) {
    exportButton.addEventListener('click', async () => {
      try {
        const id = currentLanguage();
        const text = await exportLanguage(id);
        await saveText(id + '.rlan', text, 'application/json');
        toast('已导出 ' + id + '.rlan', 'ok');
      } catch (error) {
        toast('导出失败：' + (error && error.message ? error.message : String(error)), 'error');
      }
    });
  }
}

// ---------------------------------------------------------------- 播放
async function renderPlayback(host) {
  const qualityResult = await api('GET', '/music/quality');
  const sources = (qualityResult.code === 0 && qualityResult.data && qualityResult.data.sources) || [];
  const levelOptions = [];
  const seen = new Set();
  for (const source of sources) {
    for (const level of (source.levels || [])) {
      const id = level.quality_id || level.id || level.level;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      levelOptions.push({id, label: qualityLabel(level), detail: qualityDetail(level), platform: source.platform});
    }
  }
  host.innerHTML =
    card('音质偏好', '播放时默认选择的音质（在当前曲目/音源支持时生效）。',
      fieldRow('默认音质', '自动表示由音源返回其最高可用音质',
        '<select id="set-quality" style="width:220px"><option value="auto"' +
        (state.settings.preferred_quality === 'auto' ? ' selected' : '') + '>自动（最高可用）</option>' +
        levelOptions.map((option) => '<option value="' + esc(option.id) + '"' +
          (state.settings.preferred_quality === option.id ? ' selected' : '') + '>' +
          esc(option.platform + ' · ' + option.label + (option.detail ? ' · ' + option.detail : '')) + '</option>').join('') +
        '</select>')) +
    card('播放行为', '',
      fieldRow('自动播放下一首', '当前曲目结束后自动继续',
        '<label class="switch"><input type="checkbox" id="set-autoplay"' + (state.settings.autoplay_next !== false ? ' checked' : '') + ' /><span></span></label>') +
      fieldRow('默认音量', '启动时的播放音量',
        '<input type="range" id="set-volume" class="range" min="0" max="100" step="1" style="width:160px" value="' + Math.round((Number(state.settings.volume) || 0.8) * 100) + '" />' +
        '<span class="tag" id="set-volume-value">' + Math.round((Number(state.settings.volume) || 0.8) * 100) + '%</span>')) +
    card('淡入淡出', '切换曲目与暂停 / 恢复时平滑过渡音量，避免突兀的爆音或静音截断。',
      fieldRow('启用淡入淡出', '关闭则即时切换，不做任何音量过渡',
        '<label class="switch"><input type="checkbox" id="set-fade"' + (state.settings.fade_enabled ? ' checked' : '') + ' /><span></span></label>') +
      fieldRow('过渡时长', '每次淡出 / 淡入各占用的时长（0.2–3 秒）',
        '<input type="range" id="set-fade-dur" class="range" min="0.2" max="3" step="0.1" style="width:160px" value="' + (Number(state.settings.fade_duration) || 0.8) + '" />' +
        '<span class="tag" id="set-fade-dur-value">' + (Number(state.settings.fade_duration) || 0.8).toFixed(1) + 's</span>')) +
    card('专辑无缝播放', '播放专辑 / 歌单时提前解析并缓冲下一首，在上一首结尾前接力，曲目之间不再停顿。' +
        '代价是提前下载下一首（多一份流量）；启用后曲间不再做淡出淡入。',
      fieldRow('启用无缝播放', '关闭后每首之间会重新解析地址，可能出现短暂停顿',
        '<label class="switch"><input type="checkbox" id="set-gapless"' + (state.settings.gapless_enabled !== false ? ' checked' : '') + ' /><span></span></label>') +
      fieldRow('衔接提前量', '网络越慢越需要提前；过大时两首会轻微重叠（0.1–1 秒）',
        '<input type="range" id="set-gapless-lead" class="range" min="0.1" max="1" step="0.05" style="width:160px" value="' + (Number(state.settings.gapless_lead) || 0.3) + '" />' +
        '<span class="tag" id="set-gapless-lead-value">' + (Number(state.settings.gapless_lead) || 0.3).toFixed(2) + 's</span>')) +
    card('外链听歌记录', '播放网易云 / 哔哩哔哩曲目时，自动把收听记录上报到对应平台账号（需先在插件里登录）。' +
        '开启后可在网易云的「最近播放 / 听歌排行」与哔哩哔哩的「历史记录」里看到；关闭后只保存在本机听歌统计。',
      fieldRow('自动上传听歌记录', '播放开始时写入最近播放，结束或切歌时结算收听时长',
        '<label class="switch"><input type="checkbox" id="set-play-report"' + (state.settings.play_record_upload !== false ? ' checked' : '') + ' /><span></span></label>')) +
    card('搜索与折叠', '',
      fieldRow('折叠同一首歌', '跨音源折叠 group_key 相同的曲目',
        '<label class="switch"><input type="checkbox" id="set-fold"' + (state.settings.fold_results !== false ? ' checked' : '') + ' /><span></span></label>') +
      fieldRow('隐藏不可用音源', '搜索时隐藏 available=false 的源',
        '<label class="switch"><input type="checkbox" id="set-hide"' + (state.settings.hide_unavailable ? ' checked' : '') + ' /><span></span></label>')) +
    card('键盘快捷键', '',
      '<div class="note"><strong>Space</strong> 播放/暂停　<strong>Esc</strong> 关闭播放页/菜单　' +
      '<strong>Alt+←/→</strong> 上一首/下一首　<strong>Shift+←/→</strong> 后退/前进 5 秒</div>');

  $('#set-quality', host).addEventListener('change', (event) => saveSettings({preferred_quality: event.target.value}));
  $('#set-autoplay', host).addEventListener('change', (event) => saveSettings({autoplay_next: event.target.checked}));
  $('#set-fade', host).addEventListener('change', (event) => saveSettings({fade_enabled: event.target.checked}));
  const fadeDur = $('#set-fade-dur', host);
  const fadeDurValue = $('#set-fade-dur-value', host);
  fadeDur.addEventListener('input', () => {
    const value = Number(fadeDur.value);
    if (fadeDurValue) fadeDurValue.textContent = value.toFixed(1) + 's';
    fadeDur.style.setProperty('--fill', ((value - 0.2) / 2.8 * 100) + '%');
  });
  fadeDur.addEventListener('change', () => saveSettings({fade_duration: Number(fadeDur.value)}));
  fadeDur.style.setProperty('--fill', ((Number(fadeDur.value) - 0.2) / 2.8 * 100) + '%');
  $('#set-gapless', host).addEventListener('change', (event) => saveSettings({gapless_enabled: event.target.checked}));
  const playReport = $('#set-play-report', host);
  if (playReport) {
    playReport.addEventListener('change', async (event) => {
      const value = event.target.checked;
      const result = await saveSettings({play_record_upload: value});
      if (result && result.code === 0) {
        toast(value ? '已开启：外链听歌记录自动上传到平台' : '已关闭：外链听歌记录不再上传到平台', 'ok');
      } else {
        playReport.checked = !value;
        toast('保存外链听歌记录设置失败', 'error');
      }
    });
  }
  const lead = $('#set-gapless-lead', host);
  const leadValue = $('#set-gapless-lead-value', host);
  if (lead) {
    lead.addEventListener('input', () => {
      const value = Number(lead.value);
      if (leadValue) leadValue.textContent = value.toFixed(2) + 's';
      lead.style.setProperty('--fill', ((value - 0.1) / 0.9 * 100) + '%');
    });
    lead.addEventListener('change', () => saveSettings({gapless_lead: Number(lead.value)}));
    lead.style.setProperty('--fill', ((Number(lead.value) - 0.1) / 0.9 * 100) + '%');
  }
  const volume = $('#set-volume', host);
  const volumeValue = $('#set-volume-value', host);
  volume.addEventListener('input', () => {
    const value = Number(volume.value);
    if (volumeValue) volumeValue.textContent = value + '%';
    volume.style.setProperty('--fill', value + '%');
    if (player.audio) { player.audio.volume = value / 100; player.volume = value / 100; }
  });
  volume.addEventListener('change', () => saveSettings({volume: Number(volume.value) / 100}));
  volume.style.setProperty('--fill', volume.value + '%');
  $('#set-fold', host).addEventListener('change', (event) => saveSettings({fold_results: event.target.checked}));
  $('#set-hide', host).addEventListener('change', (event) => saveSettings({hide_unavailable: event.target.checked}));
}

// ---------------------------------------------------------------- 音源
async function renderSources(host) {
  const [qualityResult, pluginsResult] = await Promise.all([
    api('GET', '/music/quality'),
    api('GET', '/music/plugins')
  ]);
  // 推荐类插件也会挂在 /music/quality 的 sources 里（levels 为空），它不是音源，过滤掉
  const sources = ((qualityResult.code === 0 && qualityResult.data && qualityResult.data.sources) || [])
    .filter((source) => Array.isArray(source.levels) && source.levels.length);
  const pluginList = (pluginsResult.code === 0 && pluginsResult.data && pluginsResult.data.plugins) || [];
  const priority = (pluginsResult.code === 0 && pluginsResult.data && pluginsResult.data.source_priority) || [];
  const platforms = [];
  for (const source of sources) if (source.platform && !platforms.includes(source.platform)) platforms.push(source.platform);
  for (const plugin of pluginList) {
    for (const platform of (plugin.platforms || [])) if (!platforms.includes(platform)) platforms.push(platform);
  }
  const mvSources = pluginList.filter((plugin) => (plugin.capabilities || []).some((cap) =>
    cap === 'search_mv' || cap === 'get_mv'));
  const mvPlatform = [];
  for (const plugin of mvSources) for (const platform of (plugin.platforms || [])) if (!mvPlatform.includes(platform)) mvPlatform.push(platform);
  const currentMv = String(state.settings.mv_source || '');

  host.innerHTML =
    card('视频源（MV）', '在「搜索」页把类型选成 MV 时，默认使用哪个视频源搜索与解析。',
      fieldRow('默认视频源', '留空则自动选择第一个支持 search_mv / get_mv 的插件',
        '<select id="set-mv-source" style="width:220px"><option value="">自动选择</option>' +
        mvPlatform.map((platform) => '<option value="' + esc(platform) + '"' +
          (currentMv === platform ? ' selected' : '') + '>' + esc(platform) + '</option>').join('') +
        (mvPlatform.length === 0 ? '<option value="" disabled>（当前没有支持 MV 的插件）</option>' : '') +
        (currentMv && !mvPlatform.includes(currentMv)
          ? '<option value="' + esc(currentMv) + '" disabled selected>' + esc(currentMv) + '（不可用，请更换）</option>' : '') +
        '</select>')) +
    card('音源优先级', '服务端在搜索与折叠时按此顺序优先选择音源（读取自服务器配置）。',
      priority.length
        ? '<div class="row wrap" style="gap:8px">' + priority.map((id, index) =>
          '<span class="tag accent">' + (index + 1) + '. ' + esc(id) + '</span>').join('') + '</div>'
        : '<div class="note">服务器没有设置音源优先级。</div>') +
    card('音源与音质', '所有已声明平台的音质清单（由插件声明，宿主不编造）。',
      sources.length ? sources.map((source) =>
        '<div class="field"><div class="field-info"><strong>' + esc(source.platform || '') +
        '</strong><span>插件：' + esc(source.plugin_id || '') + '</span></div>' +
        '<div class="plugin-meta" style="flex:none">' +
        sortQualities(source.levels || []).map((level) => '<span class="q-badge q-' + esc(level.level || 'unknown') + '">' +
          esc(qualityLabel(level)) + '</span>').join('') + '</div></div>').join('')
        : '<div class="note">还没有已启用的音源插件。</div>') +
    card('操作', '',
      '<div class="row" style="gap:10px">' +
      '<button class="btn" id="set-refresh-sources">' + icon('refresh', 16) + '刷新音源信息</button>' +
      '<button class="btn ghost" id="set-goto-plugins">' + icon('plugin', 16) + '管理插件</button></div>');

  $('#set-mv-source', host).addEventListener('change', (event) => saveSettings({mv_source: event.target.value}));
  $('#set-refresh-sources', host).addEventListener('click', () => renderSources(host));
  $('#set-goto-plugins', host).addEventListener('click', () => {
    const root = $('#view-root');
    if (root) switchTab(root, 'plugins');
  });
}

// ---------------------------------------------------------------- 插件
// 权限中文名（与宿主 plugin.cpp 的权限目录一致；接口也会回 catalog，这里只用于列表提示）
const PERMISSION_LABELS = {
  network: '访问网络', account: '账号凭据', library_read: '读取曲库', library_write: '写入曲库',
  userdata: '读取用户数据', filesystem: '读写用户文件', download: '调用下载', upload: '选择并上传文件',
  audio_dsp: '接入音频链', ui: '界面入口', notify: '消息提示', open_url: '打开网页', update: '插件更新',
  shell: '执行本地命令', player: '控制播放器'
};

async function renderPlugins(host) {
  const [result, depsResult] = await Promise.all([
    api('GET', '/music/plugins'),
    api('GET', '/music/dependencies').catch(() => null),
  ]);
  const plugins = (result.code === 0 && result.data && result.data.plugins) || [];
  const waiting = plugins.filter((plugin) => (plugin.pending_permissions || []).length);
  const deps = depsResult && depsResult.code === 0 && depsResult.data ? depsResult.data : null;
  const dependencyCard = (() => {
    if (!deps || !deps.required) return '';
    const dep = (deps.dependencies || [])[0] || {};
    const inst = dep.install || {};
    const names = (deps.required_by || []).map((item) => item.name || item.id).filter(Boolean).join('、');
    if (dep.ready || dep.state === 'ok') {
      const where = dep.source === 'managed' ? '应用内置（数据目录）' : '系统已安装';
      return card('运行依赖', 'Python 插件（音源 / 格式转换）启动所需的运行时。',
        '<div class="dep-settings-row">' +
          '<span class="dep-settings-ico ok">' + icon('check', 18) + '</span>' +
          '<div class="dep-settings-text"><strong>Python ' + esc(dep.version || '') + ' 已就绪</strong>' +
            '<span>' + esc(where) + (dep.path ? ' · ' + esc(dep.path) : '') + '</span></div>' +
        '</div>');
    }
    const installing = dep.state === 'installing' || inst.running;
    const failed = dep.state === 'failed';
    const label = installing ? '查看进度' : (failed ? '查看 / 重试' : '安装依赖');
    return card('运行依赖缺失', '插件所需的 Python 3 运行时尚未安装，相关插件已暂停启动（' + esc(names) + '）。',
      '<div class="dep-settings-row">' +
        '<span class="dep-settings-ico ' + (failed ? 'danger' : 'warn') + '">' + icon('warning', 18) + '</span>' +
        '<div class="dep-settings-text"><strong>' + (failed ? '上次安装失败' : (installing ? '正在下载安装…' : '未检测到 Python 3')) + '</strong>' +
          '<span>' + esc(failed ? (inst.error || '请重试或手动安装') : (installing ? (inst.message || '正在下载…') : '自动下载约 10.6 MB，解压到应用数据目录')) + '</span></div>' +
        '<button class="btn ' + (failed || !installing ? 'primary ' : '') + 'small" data-dep-open type="button">' +
          icon('download', 16) + esc(label) + '</button>' +
      '</div>');
  })();

  const rows = plugins.map((plugin) => {
    const kind = pluginCategory(plugin);
    const caps = (plugin.capabilities || []).join(' · ');
    const pending = (plugin.pending_permissions || []).length;
    const meta = [caps || '未声明 op',
      plugin.version ? 'v' + plugin.version : '',
      plugin.developer || ''].filter(Boolean).join('　');
    return '<div class="plugin-row" role="button" tabindex="0" data-plugin-open="' + esc(plugin.id) + '">' +
      pluginAvatarHtml(plugin, kind) +
      '<span class="plugin-body">' +
        '<span class="plugin-title">' + esc(plugin.name || plugin.id) +
          '<span class="md-chip">' + esc(kind.label) + '</span>' +
          (plugin.has_implementation ? '<span class="md-chip primary">内置</span>' : '') +
          (plugin.crashed ? '<span class="md-chip danger">已崩溃</span>' : '') +
          (pending ? '<span class="md-chip warn">待授权 ' + pending + '</span>' : '') +
        '</span>' +
        '<span class="plugin-sub">' + esc(meta) + '</span>' +
      '</span>' +
      '<span class="plugin-trail">' +
        '<label class="switch" title="启用 / 停用">' +
          '<input type="checkbox" data-plugin-toggle="' + esc(plugin.id) + '"' +
            (plugin.enabled ? ' checked' : '') + ' /><span></span></label>' +
        icon('chevronRight', 20) +
      '</span></div>';
  }).join('');

  // 待授权提醒：插件用受限服务前必须由用户同意（pluginapi.md 11.2）
  const pendingCard = waiting.length
    ? '<div class="assist-card">' + icon('warning', 22) +
      '<div><strong>' + waiting.length + ' 个插件等待授权</strong>' +
      '<p>插件调用受限服务（读取曲库、控制播放器、写文件等）前需要你同意；' +
      '进入插件即可选择允许一次、始终允许或拒绝。</p>' +
      '<button class="btn small primary" data-pending-open="' + esc(waiting[0].id) + '">去授权</button></div></div>'
    : '';

  host.innerHTML =
    dependencyCard +
    pendingCard +
    card('已安装插件', '点任意一项进入插件设置：启用状态、权限授权、账号登录与行为参数。',
      plugins.length
        ? '<div class="plugin-list">' + rows + '</div>'
        : '<p class="note" style="margin:0">还没有加载任何插件。可以导入 .rdp 插件包，或在下方手动注册一个声明式插件。</p>') +
    card('导入插件（.rdp）', '插件包是 ZIP 容器：包根包含 plugindefine.json 与 main.&lt;ext&gt;，可带密码加密。',
      '<div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">' +
        '<button class="btn" id="plugin-rdp-pick">' + icon('upload', 16) + '选择 .rdp 文件</button>' +
        '<span class="note" id="plugin-rdp-name">未选择文件</span>' +
        '<input type="file" id="plugin-rdp-file" accept=".rdp,application/zip,application/octet-stream"' +
          ' style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />' +
      '</div>' +
      '<div class="row" style="gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px">' +
        '<input type="password" id="plugin-rdp-pass" placeholder="密钥（加密包才需要）" style="max-width:220px" />' +
        '<button class="btn primary" id="plugin-rdp-import">' + icon('plus', 16) + '导入</button>' +
      '</div>' +
      '<div class="note" id="plugin-rdp-note" style="margin-top:8px">导入会解包到 &lt;root&gt;/plugins/&lt;pakagename&gt;/；' +
        '同版本重装会被拒绝，升级保留设置与数据目录。</div>') +
    '<details class="md-details">' +
      '<summary>' + icon('plus', 16) + '<span>高级：手动注册声明式插件</span></summary>' +
      '<div class="md-details-body">' +
        '<p class="note">粘贴 plugin.json 内容（type=source 或 function）。声明式插件会保存到 &lt;root&gt;/plugins/&lt;id&gt;/；' +
        'function 插件需要一并导入 ui.panel 指向的 HTML，否则面板打不开。</p>' +
        '<textarea id="plugin-json" style="min-height:170px" placeholder=\'' +
        esc(JSON.stringify({id: 'my.source', name: '我的音源', type: 'source', platforms: ['my'], version: '1.0.0',
          capabilities: ['search', 'get_song', 'get_url', 'get_lyric'],
          quality_levels: [{id: 'lossless', level: 'lossless', codec: 'flac'}],
          permissions: ['network']}, null, 2)) + '\'></textarea>' +
        '<div class="row" style="gap:10px;margin-top:10px;flex-wrap:wrap;align-items:center">' +
          '<button class="btn primary" id="plugin-add">' + icon('plus', 16) + '注册插件</button>' +
          '<button class="btn ghost" id="plugin-template">填入模板</button>' +
          '<button class="btn ghost" id="plugin-panel-pick">选择面板 HTML</button>' +
          '<span class="note" id="plugin-panel-name">未选择面板文件</span>' +
          '<input type="file" id="plugin-panel-file" accept=".html,.htm,text/html"' +
            ' style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />' +
        '</div>' +
      '</div></details>' +
    card('插件标准提示', '',
      '<div class="note">播放源插件声明 platforms / capabilities / quality_levels；功能插件声明 ui.panel / ui.settings / ui.menu。' +
      '宿主会校验 api_version 与权限（network、filesystem、audio_dsp 等）。</div>');

  // 图标加载失败（未提供 icon / 旧插件）时隐藏 img，退回内置矢量图标
  $$('[data-plugin-icon]', host).forEach((img) => {
    img.addEventListener('error', () => { img.style.display = 'none'; });
    img.addEventListener('load', () => { img.classList.add('loaded'); });
    if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
  });

  // 行点击进详情页；开关自己处理，别让「启用/停用」顺带跳页
  $$('[data-plugin-open]', host).forEach((row) => {
    const open = () => openPluginDetail(row.dataset.pluginOpen);
    row.addEventListener('click', (event) => {
      if (event.target.closest('.switch')) return;
      open();
    });
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
    });
  });
  $$('[data-pending-open]', host).forEach((button) => {
    button.addEventListener('click', () => openPluginDetail(button.dataset.pendingOpen));
  });
  $$('[data-dep-open]', host).forEach((button) => {
    button.addEventListener('click', () => openDependencyDialog());
  });
  $$('[data-plugin-toggle]', host).forEach((input) => {
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('change', async () => {
      const id = input.dataset.pluginToggle;
      const response = await api('POST', '/music/plugins/' + encodeURIComponent(id) + '/enabled', {enabled: input.checked});
      if (response.code === 0) {
        toast(input.checked ? '插件已启用' : '插件已禁用', 'ok');
        refreshNavPlugins();
      } else {
        input.checked = !input.checked;
        toast(errText(response), 'error');
      }
    });
  });

  // ---- 导入 .rdp
  const rdpFile = $('#plugin-rdp-file', host);
  const rdpPick = $('#plugin-rdp-pick', host);
  if (rdpPick && rdpFile) {
    rdpPick.addEventListener('click', () => openFilePicker(rdpFile));
    rdpFile.addEventListener('change', () => {
      const name = $('#plugin-rdp-name', host);
      const file = rdpFile.files && rdpFile.files[0];
      if (name) name.textContent = file
        ? '已选择 ' + file.name + '（' + Math.round(file.size / 1024) + ' KB）'
        : '未选择文件';
    });
  }
  const rdpImport = async () => {
    const file = rdpFile && rdpFile.files && rdpFile.files[0];
    if (!file) { toast('先选择 .rdp 插件包', 'error'); return; }
    const note = $('#plugin-rdp-note', host);
    const password = ($('#plugin-rdp-pass', host) || {}).value || '';
    if (note) note.textContent = '正在导入 ' + file.name + '…';
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const query = '?filename=' + encodeURIComponent(file.name) +
        (password ? '&password=' + encodeURIComponent(password) : '');
      const response = await api('POST', '/music/plugins/import' + query, bytes);
      if (response.code === 0) {
        const data = response.data || {};
        toast('已导入 ' + (data.name || data.pakagename || file.name) + ' ' + (data.version || ''), 'ok');
        renderPlugins(host);
        return;
      }
      if (response.code === 1043) {
        if (note) note.textContent = response.message || '插件包已加密，请输入密钥后重试';
        toast('需要密钥：' + (response.message || ''), 'error');
        return;
      }
      if (note) note.textContent = response.message || '导入失败';
      toast(errText(response), 'error');
    } catch (error) {
      if (note) note.textContent = '导入失败：' + (error && error.message ? error.message : error);
      toast('导入失败：' + (error && error.message ? error.message : error), 'error');
    }
  };
  const rdpButton = $('#plugin-rdp-import', host);
  if (rdpButton) rdpButton.addEventListener('click', rdpImport);

  // ---- 手动注册（折叠区）
  const panelFile = $('#plugin-panel-file', host);
  const panelPick = $('#plugin-panel-pick', host);
  if (panelPick && panelFile) {
    panelPick.addEventListener('click', () => openFilePicker(panelFile));
    panelFile.addEventListener('change', () => {
      const name = $('#plugin-panel-name', host);
      const file = panelFile.files && panelFile.files[0];
      if (name) name.textContent = file ? '已选择 ' + file.name : '未选择面板文件';
    });
  }
  const templateButton = $('#plugin-template', host);
  if (templateButton) templateButton.addEventListener('click', () => {
    $('#plugin-json', host).value = JSON.stringify({
      id: 'my.source', name: '我的音源', type: 'source', version: '1.0.0', api_version: '1',
      platforms: ['my'], capabilities: ['search', 'get_song', 'get_url', 'get_qualities', 'get_lyric'],
      quality_levels: [{id: 'high', level: 'high', codec: 'mp3', bitrate: 320000},
                       {id: 'lossless', level: 'lossless', codec: 'flac', bitrate: 1411200}],
      permissions: ['network'], limits: {max_concurrency: 4, qps: 5}
    }, null, 2);
  });
  const addButton = $('#plugin-add', host);
  if (addButton) addButton.addEventListener('click', async () => {
    const text = String($('#plugin-json', host).value || '').trim();
    if (!text) { toast('请先粘贴插件清单 JSON'); return; }
    let parsed;
    try { parsed = JSON.parse(text); } catch (error) { toast('JSON 解析失败：' + error.message, 'error'); return; }
    // function 插件：把选中的面板 HTML 一并提交，落为 ui.panel 指向的文件
    if (panelFile && panelFile.files && panelFile.files.length) {
      try {
        parsed.panel_html = await panelFile.files[0].text();
      } catch (error) {
        toast('读取面板文件失败：' + error.message, 'error');
        return;
      }
    }
    const response = await api('POST', '/music/plugins', parsed);
    if (response.code === 0) { toast('插件已注册', 'ok'); renderPlugins(host); }
    else toast(errText(response), 'error');
  });
}

// ---------------------------------------------------------------- 调音（EQ / DSP）
// 内置 EQ 预置（与 EQ_BANDS 的 10 个频点顺序一致：31/62/125/250/500/1k/2k/4k/8k/16k）
const EQ_PRESETS = {
  '平直':      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '流行':      [-1.5, -1, 0, 1.5, 2, 2, 1, 0, -1, -1.5],
  '摇滚':      [4, 3, 2, 1, -1, -1, 1, 2, 3, 4],
  '古典':      [4, 3, 1.5, 0, 0, 0, 0, 1.5, 2.5, 3.5],
  '人声突出':  [-2, -1, 0, 2.5, 4, 4, 3, 1, 0, -1.5],
  '低音增强':  [6, 5, 4, 2, 0, 0, -0.5, -1, -1.5, -2],
  '高音增强':  [-2, -1.5, -1, 0, 0, 0.5, 2, 3, 4, 5],
  '现场':      [3, 2, 1, 0, -1, 0, 1, 2, 3.5, 4.5]
};

// 在 canvas 上绘制 EQ 实时频响曲线（对数频率横轴，±24dB 纵轴）
function drawEqCurve(canvas) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 600, cssH = canvas.clientHeight || 170;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  const padL = 10, padR = 10, padT = 12, padB = 20;
  const w = cssW - padL - padR, h = cssH - padT - padB;
  const range = 24;
  const fmin = 20, fmax = 20000;
  const logmin = Math.log10(fmin), logmax = Math.log10(fmax);
  const xOf = (f) => padL + (Math.log10(f) - logmin) / (logmax - logmin) * w;
  const yOf = (db) => padT + (range - db) / (2 * range) * h;
  ctx.strokeStyle = 'rgba(130,130,140,0.20)'; ctx.lineWidth = 1;
  [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].forEach((f) => {
    const x = xOf(f); ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + h); ctx.stroke();
  });
  ctx.strokeStyle = 'rgba(130,130,140,0.45)'; ctx.beginPath(); ctx.moveTo(padL, yOf(0)); ctx.lineTo(padL + w, yOf(0)); ctx.stroke();
  const N = 256;
  const freqs = window.radmusicEQ ? window.radmusicEQ.logFreqs(N) : null;
  let dbArr = [];
  if (window.radmusicEQ && freqs) dbArr = window.radmusicEQ.responseDb(freqs);
  else for (let i = 0; i < N; i++) dbArr.push(0);
  const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '').trim() || '#4a90e2';
  ctx.strokeStyle = accent; ctx.lineWidth = 2.5; ctx.beginPath();
  for (let i = 0; i < N; i++) {
    const f = freqs ? freqs[i] : Math.pow(10, logmin + (logmax - logmin) * i / (N - 1));
    const x = xOf(f); const y = Math.max(padT, Math.min(padT + h, yOf(dbArr[i])));
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.lineTo(xOf(fmax), padT + h); ctx.lineTo(xOf(fmin), padT + h); ctx.closePath();
  ctx.fillStyle = accent; ctx.globalAlpha = 0.12; ctx.fill(); ctx.globalAlpha = 1;
}

async function renderAudio(host) {
  // 服务端是单线程的，播放 / 代理音频时这些接口可能排队很久。给每个请求一个上限，
  // 超时就用本机缓存的 EQ 状态渲染（app.js 里已把上次的 EQ 存进 localStorage）——
  // 调音页永远能打开、滑块永远能拖，不会再因为「一直加载」看起来像没有这个功能。
  const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({code: 1011, message: '超时'}), ms))
  ]);
  const [eqResult, presetsResult, dspResult] = await Promise.all([
    withTimeout(api('GET', '/music/eq'), 2500),
    withTimeout(api('GET', '/music/eq/presets'), 2500),
    withTimeout(api('GET', '/music/dsp/nodes'), 2500)
  ]);
  const serverEq = (eqResult.code === 0 && eqResult.data) || null;
  const serverPresets = (presetsResult.code === 0 && presetsResult.data && presetsResult.data.presets) || [];
  const nodes = (dspResult.code === 0 && dspResult.data && dspResult.data.nodes) || [];
  // 加载到 Web Audio 引擎（单一数据源），并恢复滑块/曲线
  if (window.radmusicEQ && serverEq) window.radmusicEQ.applyState(serverEq);
  const eng = (window.radmusicEQ && window.radmusicEQ.getState()) ||
              (serverEq || {enabled: false, preamp_db: 0, bands: defaultBands(), engine: 'builtin'});
  const bands = (eng.bands && eng.bands.length) ? eng.bands : defaultBands();
  const bandHtml = bands.map((band, index) =>
    '<div class="eq-band"><span class="gain" id="eq-gain-' + index + '">' + (band.gain || 0) + 'dB</span>' +
    '<input type="range" class="range" data-eq-band="' + index + '" min="-24" max="24" step="1" value="' + (band.gain || 0) + '" />' +
    '<span class="freq">' + formatFreq(band.freq) + '</span></div>').join('');

  const presetOptions = Object.keys(EQ_PRESETS).map((name) =>
    '<option value="' + esc(name) + '">' + esc(name) + '</option>').join('') +
    (serverPresets.length ? '<option disabled>— 服务器预置 —</option>' + serverPresets.map((name) =>
      '<option value="srv:' + esc(name) + '">' + esc(name) + '</option>').join('') : '');

  host.innerHTML =
    card('均衡器（EQ）', '基于浏览器 Web Audio 实时均衡，直接作用于播放链路。拖动滑块即时生效，下方曲线为实时频响。',
      fieldRow('启用 EQ', '关闭时声音原样通过（平直）',
        '<label class="switch"><input type="checkbox" id="eq-enabled"' + (eng.enabled ? ' checked' : '') + ' /><span></span></label>') +
      fieldRow('预置', '一键套用常用曲线，也可手动微调',
        '<select id="eq-preset" style="width:200px"><option value="">自定义</option>' + presetOptions + '</select>') +
      fieldRow('前级增益', '单位 dB，范围 -24 ~ 24',
        '<input type="range" id="eq-preamp" class="range" min="-24" max="24" step="1" style="width:160px" value="' + (Number(eng.preamp_db) || 0) + '" />' +
        '<span class="tag" id="eq-preamp-value">' + (Number(eng.preamp_db) || 0) + 'dB</span>') +
      '<div class="divider"></div>' +
      '<canvas id="eq-curve" style="width:100%;height:170px;display:block;margin:6px 0 10px"></canvas>' +
      '<div class="eq-layout">' + bandHtml + '</div>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn primary" id="eq-flat">' + icon('refresh', 16) + '恢复平直</button>' +
      '<button class="btn" id="eq-reset">' + icon('close', 16) + '关闭 EQ</button>' +
      '<span class="note" id="eq-status">引擎：Web Audio' + (window.radmusicEQ && window.radmusicEQ.isReady() ? '' : '（首次播放时初始化）') + '</span></div>') +
    card('音效插件（DSP 节点）', '声明了 audio_dsp 权限的功能插件会作为音效节点出现；点击可打开其面板或切换旁路。',
      nodes.length ? nodes.map((node) =>
        '<div class="field"><div class="field-info"><strong>' + esc(node.name || node.plugin_id) + '</strong>' +
        '<span>插件：' + esc(node.plugin_id) + '</span></div>' +
        '<div class="field-control"><button class="btn small" data-dsp-open="' + esc(node.plugin_id) + '">打开面板</button>' +
        '<button class="btn small ghost" data-dsp-node="' + esc(node.plugin_id) + '">旁路</button></div></div>').join('')
        : '<div class="note">没有可用的音效插件。可安装 equalizer 等声明 audio_dsp 的功能插件。</div>');

  const getState = () => (window.radmusicEQ ? window.radmusicEQ.getState() : null);
  const redraw = () => drawEqCurve($('#eq-curve', host));
  const syncUI = () => {
    const s = getState(); if (!s) return;
    const en = $('#eq-enabled', host); if (en) en.checked = s.enabled;
    const pa = $('#eq-preamp', host); if (pa) pa.value = String(Number(s.preamp_db) || 0);
    const pav = $('#eq-preamp-value', host); if (pav) pav.textContent = (Number(s.preamp_db) || 0) + 'dB';
    if (pa) pa.style.setProperty('--fill', ((Number(s.preamp_db) + 24) / 48 * 100) + '%');
    (s.bands || []).forEach((b, i) => {
      const inp = $('[data-eq-band="' + i + '"]', host); if (!inp) return;
      inp.value = String(Number(b.gain) || 0);
      const lbl = $('#eq-gain-' + i, host); if (lbl) lbl.textContent = (Number(b.gain) || 0) + 'dB';
      inp.style.setProperty('--fill', ((Number(b.gain) + 24) / 48 * 100) + '%');
    });
    // 跨源且不带 CORS 的音源无法接入 Web Audio，此时已自动改用原生播放（EQ 不生效）
    const st = $('#eq-status', host);
    if (st) {
      const ready = window.radmusicEQ && window.radmusicEQ.isReady();
      const capable = !window.radmusicEQ || !window.radmusicEQ.mediaEqCapable || window.radmusicEQ.mediaEqCapable();
      st.textContent = '引擎：Web Audio' + (ready ? '' : '（首次播放时初始化）') +
        (!ready && !capable ? ' · 当前音源不支持实时 EQ（跨源限制），已改用原生播放' : '');
    }
    redraw();
  };

  $$('[data-eq-band]', host).forEach((input) => {
    input.addEventListener('input', () => {
      const i = Number(input.dataset.eqBand);
      if (window.radmusicEQ) window.radmusicEQ.setBand(i, Number(input.value));
      const lbl = $('#eq-gain-' + i, host); if (lbl) lbl.textContent = input.value + 'dB';
      input.style.setProperty('--fill', ((Number(input.value) + 24) / 48 * 100) + '%');
      const ps = $('#eq-preset', host); if (ps) ps.value = '';
      redraw();
    });
  });
  const preamp = $('#eq-preamp', host);
  const preampValue = $('#eq-preamp-value', host);
  preamp.addEventListener('input', () => {
    if (window.radmusicEQ) window.radmusicEQ.setPreamp(Number(preamp.value));
    if (preampValue) preampValue.textContent = preamp.value + 'dB';
    preamp.style.setProperty('--fill', ((Number(preamp.value) + 24) / 48 * 100) + '%');
    redraw();
  });
  const enEl = $('#eq-enabled', host);
  enEl.addEventListener('change', () => { if (window.radmusicEQ) window.radmusicEQ.setEnabled(enEl.checked); syncUI(); });
  $('#eq-flat', host).addEventListener('click', () => {
    const s = getState(); if (!s) return;
    s.bands = s.bands.map((b) => ({type: b.type, freq: b.freq, q: b.q, gain: 0}));
    s.preamp_db = 0; s.preset = '';
    if (window.radmusicEQ) window.radmusicEQ.applyState(s);
    syncUI();
  });
  $('#eq-reset', host).addEventListener('click', () => {
    if (window.radmusicEQ) window.radmusicEQ.setEnabled(false);
    syncUI();
  });
  const presetSel = $('#eq-preset', host);
  presetSel.addEventListener('change', () => {
    const v = presetSel.value;
    if (!v) return;
    if (v.indexOf('srv:') === 0) { toast('服务器预置暂未启用，请使用内置预置', 'info'); presetSel.value = ''; return; }
    const gains = EQ_PRESETS[v];
    if (!gains) return;
    const s = getState(); if (!s) return;
    s.enabled = true;
    s.bands = s.bands.map((b, i) => ({type: b.type, freq: b.freq, q: b.q, gain: gains[i] || 0}));
    s.preamp_db = 0; s.preset = '';
    if (window.radmusicEQ) window.radmusicEQ.applyState(s);
    syncUI();
  });
  $$('[data-dsp-node]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const response = await api('POST', '/music/dsp/bypass', {node: button.dataset.dspNode, bypassed: true});
      toast(response.code === 0 ? '已切换旁路' : errText(response), response.code === 0 ? 'ok' : 'error');
    });
  });
  $$('[data-dsp-open]', host).forEach((button) => {
    button.addEventListener('click', () => openPluginPanel(button.dataset.dspOpen));
  });
  // 插件面板或本页改动了 EQ → 同步曲线 / 滑块
  window.addEventListener('radmusic-eq', syncUI);
  host._eqSync = syncUI;
  syncUI();   // 渲染即同步一次：状态文案（含「当前音源不支持实时 EQ」）要立刻反映
  requestAnimationFrame(() => { redraw(); });
  window.addEventListener('resize', redraw);
}

// 打开某插件的面板（由宿主 /music/plugins/{id}/panel 提供，iframe 同源可访问宿主 API）
function openPluginPanel(pluginId, title) {
  const url = '/music/plugins/' + encodeURIComponent(pluginId) + '/panel';
  openModal({
    title: title || ('插件面板 · ' + pluginId),
    wide: true,
    body: '<iframe src="' + url + '" style="width:100%;height:min(70vh,620px);border:0;border-radius:12px;background:var(--surface)"></iframe>'
  });
}

// 插件自己起的页面（登录 / 设置，由插件进程直接提供，如 http://127.0.0.1:8848/login）。
//
// 以前是 window.open(..., '_blank')：桌面壳里那是交给系统浏览器开一个新窗口，关掉 Rad Music
// 之后它还挂在浏览器里，而背后的插件进程已经跟着退出了 —— 只剩一张死页面。
// 改成应用内弹窗（iframe）：关弹窗、关程序都会一起消失。iframe 是跨源加载，插件的脚本
// 仍然访问它自己的 origin，不受影响；页面若明确拒绝被嵌入（X-Frame-Options），
// 弹窗下方留了「在浏览器打开」的退路。
function openPluginPage(endpoint, loginPage) {
  if (!endpoint) {
    toast('插件未声明 endpoint', 'warn');
    return;
  }
  const url = endpoint + (loginPage || '/settings');
  openModal({
    title: '插件页面',
    wide: true,
    body: '<iframe id="plugin-page-frame" src="' + esc(url) + '" ' +
      'style="width:100%;height:min(68vh,600px);border:0;border-radius:12px;background:var(--surface)"></iframe>' +
      '<p class="note" style="margin-top:10px">这个页面由插件进程直接提供（' + esc(endpoint) + '）。' +
      '登录完成后关掉本窗口即可，退出程序时也会一起关闭。</p>',
    footer: '<button class="btn ghost" id="plugin-page-browser">在浏览器中打开</button>' +
      '<button class="btn primary" data-modal-close>完成</button>',
    onMount: (box) => {
      const button = $('#plugin-page-browser', box);
      if (button) button.addEventListener('click', () => window.open(url, '_blank', 'noopener'));
    },
    // 关弹窗时把 iframe 卸掉：别让已退出的插件进程还挂着一条连接
    onClose: () => {
      const frame = $('#plugin-page-frame');
      if (frame) frame.src = 'about:blank';
    }
  });
}

function defaultBands() {
  return [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((freq) => ({type: 'peak', freq, gain: 0, q: 1}));
}

function formatFreq(freq) {
  const value = Number(freq) || 0;
  return value >= 1000 ? (value / 1000) + 'k' : String(value);
}

// ---------------------------------------------------------------- 缓存
async function renderCache(host) {
  const result = await api('GET', '/music/cache');
  const data = (result.code === 0 && result.data) || {};
  const layers = data.layer_list || [];
  const limit = Number(data.limit_bytes) || 0;
  const usage = Number(data.usage_bytes) || 0;
  host.innerHTML =
    card('缓存概览', '分层缓存：meta / audio / lyric / cover / tmp，可清理可重建。',
      '<div class="layer-bar">' +
        '<div class="layer-row"><span class="name">总计</span><span class="bar"><i style="width:' +
          (limit > 0 ? Math.min(100, usage * 100 / limit) : 0) + '%"></i></span>' +
          '<span class="num">' + fmtBytes(usage) + ' / ' + fmtBytes(limit) + '</span></div>' +
        layers.map((layer) =>
          '<div class="layer-row"><span class="name">' + esc(layer.name) + '</span><span class="bar"><i style="width:' +
          (usage > 0 ? Math.min(100, (Number(layer.bytes) || 0) * 100 / usage) : 0) + '%"></i></span>' +
          '<span class="num">' + (layer.entries || 0) + ' 项 · ' + fmtBytes(layer.bytes) + '</span></div>').join('') +
      '</div>' +
      (data.broken_meta ? '<p class="note" style="margin-top:10px;color:var(--danger)">发现 ' + data.broken_meta + ' 个损坏的 meta 文件</p>' : '') +
      (data.pending_eviction ? '<p class="note">待清理条目：' + data.pending_eviction + '</p>' : '') +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn" id="cache-clear-all">' + icon('trash', 16) + '清理全部缓存</button>' +
      '<button class="btn ghost" id="cache-refresh">' + icon('refresh', 16) + '刷新</button></div>') +
    card('清理单层缓存', '',
      '<div class="row wrap" style="gap:8px">' + ['audio', 'stream', 'lyric', 'cover', 'tmp'].map((name) =>
        '<button class="chip-btn" data-cache-clear="' + name + '">清理 ' + name + '</button>').join('') + '</div>') +
    card('缓存配置', '容量以 MB 为单位（0 表示不限制）。',
      '<div class="field-grid">' +
        '<label>meta (MB)<input type="number" id="cache-limit-meta" min="0" value="' + toMb(data.limit_bytes) + '" /></label>' +
        '<label>audio (MB)<input type="number" id="cache-limit-audio" min="0" value="512" /></label>' +
        '<label>lyric (MB)<input type="number" id="cache-limit-lyric" min="0" value="64" /></label>' +
        '<label>cover (MB)<input type="number" id="cache-limit-cover" min="0" value="128" /></label>' +
        '<label>预加载<select id="cache-preload"><option value="0">关闭</option><option value="1" selected>开启</option></select></label>' +
      '</div>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn primary" id="cache-save">' + icon('check', 16) + '保存配置</button></div>') +
    card('重建缓存条目', '按 song_key + quality_key 重建 base.json。',
      '<div class="field-grid">' +
        '<label>song_key<input type="text" id="cache-song-key" placeholder="song_key" /></label>' +
        '<label>quality_key<input type="text" id="cache-quality-key" placeholder="例如 local.lossless-flac-1411" /></label>' +
      '</div><div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn" id="cache-rebuild">' + icon('refresh', 16) + '重建</button></div>');

  const clear = async (type) => {
    const response = await api('POST', '/music/cache/clear', {type});
    if (response.code === 0) {
      toast('已清理：' + (type === 'all' ? '全部缓存' : type) + '（' + ((response.data && response.data.cleared) || 0) + ' 项）', 'ok');
      renderCache(host);
    } else toast(errText(response), 'error');
  };
  $('#cache-clear-all', host).addEventListener('click', async () => {
    // 曲库元数据（base.json）已经从 cache/meta 搬到 library/meta：清缓存不再碰它，
    // 在线曲目也就不会因为清一次缓存从曲库里永久消失。
    if (!(await confirmDialog({title: '清理全部缓存', message: '会删除音频 / 流 / 歌词 / 封面缓存，曲库条目与元数据不受影响。', okLabel: '清理', danger: true}))) return;
    clear('all');
  });
  $$('[data-cache-clear]', host).forEach((button) =>
    button.addEventListener('click', () => clear(button.dataset.cacheClear)));
  $('#cache-refresh', host).addEventListener('click', () => renderCache(host));
  $('#cache-save', host).addEventListener('click', async () => {
    const body = {
      limit_meta: Number($('#cache-limit-meta', host).value || 0) * 1024 * 1024,
      limit_audio: Number($('#cache-limit-audio', host).value || 0) * 1024 * 1024,
      limit_lyric: Number($('#cache-limit-lyric', host).value || 0) * 1024 * 1024,
      limit_cover: Number($('#cache-limit-cover', host).value || 0) * 1024 * 1024,
      preload: $('#cache-preload', host).value === '1'
    };
    const response = await api('POST', '/music/cache/config', body);
    toast(response.code === 0 ? '缓存配置已保存' : errText(response), response.code === 0 ? 'ok' : 'error');
    if (response.code === 0) renderCache(host);
  });
  $('#cache-rebuild', host).addEventListener('click', async () => {
    const songKey = String($('#cache-song-key', host).value || '').trim();
    const qualityKey = String($('#cache-quality-key', host).value || '').trim();
    if (!songKey || !qualityKey) { toast('请填写 song_key 与 quality_key'); return; }
    const response = await api('POST', '/music/cache/rebuild', {song_key: songKey, quality_key: qualityKey});
    toast(response.code === 0 ? '重建成功' : errText(response), response.code === 0 ? 'ok' : 'error');
  });
}

function toMb(bytes) {
  return Math.round((Number(bytes) || 0) / 1024 / 1024);
}

// ---------------------------------------------------------------- 日志
async function renderLogs(host) {
  const lines = 200;
  const level = state.viewState && state.viewState.logLevel ? state.viewState.logLevel : '';
  const category = state.viewState && state.viewState.logCategory ? state.viewState.logCategory : '';
  const query = '/music/logs?lines=' + lines + (level ? '&level=' + encodeURIComponent(level) : '') +
    (category ? '&category=' + encodeURIComponent(category) : '');
  const result = await api('GET', query);
  const data = (result.code === 0 && result.data) || {};
  const records = data.records || [];
  host.innerHTML =
    card('日志级别', '调整服务端日志输出级别（即时生效）。',
      fieldRow('当前级别', 'trace / debug / info / warn / error / off',
        '<select id="log-level" style="width:140px">' +
        ['trace', 'debug', 'info', 'warn', 'error', 'off'].map((name) =>
          '<option value="' + name + '"' + (data.level === name ? ' selected' : '') + '>' + name + '</option>').join('') +
        '</select>')) +
    card('最近日志', '最多返回 500 条。',
      '<div class="row" style="gap:10px;margin-bottom:10px">' +
        '<select id="log-filter-level" style="width:130px"><option value="">全部级别</option>' +
        ['trace', 'debug', 'info', 'warn', 'error'].map((name) =>
          '<option value="' + name + '"' + (level === name ? ' selected' : '') + '>' + name + '</option>').join('') + '</select>' +
        '<input type="text" id="log-filter-category" placeholder="分类，例如 api" value="' + esc(category) + '" style="width:170px" />' +
        '<button class="btn" id="log-refresh">' + icon('refresh', 16) + '刷新</button>' +
      '</div>' +
      (records.length ? '<div class="log-list">' + records.slice().reverse().map((record) =>
        '<div class="log-row"><span class="t">' + esc((record.time || '').split(' ').pop() || '') + '</span>' +
        '<span class="lvl ' + esc(String(record.level || '').toLowerCase()) + '">' + esc(record.level || '') + '</span>' +
        '<span class="cat">' + esc(record.category || '') + '</span>' +
        '<span class="msg">' + esc(record.message || '') + '</span></div>').join('') + '</div>'
        : '<div class="note">没有日志记录。</div>'));

  $('#log-level', host).addEventListener('change', async (event) => {
    const response = await api('POST', '/music/logs/level', {level: event.target.value});
    toast(response.code === 0 ? '日志级别已更新' : errText(response), response.code === 0 ? 'ok' : 'error');
  });
  $('#log-refresh', host).addEventListener('click', () => {
    state.viewState = state.viewState || {};
    state.viewState.logLevel = $('#log-filter-level', host).value;
    state.viewState.logCategory = $('#log-filter-category', host).value;
    renderLogs(host);
  });
}

// ---------------------------------------------------------------- 数据
// 分类由后端 /music/data 下发，勾选后按 targets 清除（二次确认 + 输入确认短语）
// ---------------------------------------------------------------- 数据：备份与迁移
const BACKUP_PART_LABELS = {library: '曲库信息', playlists: '歌单与专辑', cookies: 'Cookie', settings: '设置', skins: '皮肤与壁纸'};

function backupPartRow(id, name, desc, checked) {
  return '<label class="data-row"><input type="checkbox" data-backup-part="' + esc(id) + '"' +
    (checked ? ' checked' : '') + ' />' +
    '<span class="data-info"><strong>' + esc(name) + '</strong><em>' + esc(desc) + '</em></span>' +
    '</label>';
}

// 安卓壳里的 Cookie 不经过服务端（Java 插件自己存），导出时必须由壳读出来一起提交；
// 桌面端返回空数组，服务端会自己扫插件目录里的 cookie.txt。
function androidCookiePayload() {
  const bridge = typeof window !== 'undefined' ? window.RadMusicNative : null;
  if (!bridge || typeof bridge.readCookies !== 'function') return [];
  try {
    const parsed = JSON.parse(bridge.readCookies() || '{}');
    return Object.keys(parsed).filter((key) => parsed[key]).map((key) => ({
      platform: key, plugin: key, cookie: String(parsed[key])
    }));
  } catch (error) {
    return [];
  }
}

async function renderData(host) {
  stopMigratePoll();
  const [result, locResult] = await Promise.all([
    api('GET', '/music/data'),
    api('GET', '/music/data/location')
  ]);
  if (result.code !== 0) {
    host.innerHTML = card('数据管理', '', '<div class="note">读取数据概览失败：' + esc(errText(result)) + '</div>');
    return;
  }
  const data = result.data || {};
  const groups = data.groups || [];
  const total = Number(data.usage_bytes) || 0;
  const loc = (locResult.code === 0 && locResult.data) || {};
  const migration = loc.migration || {};

  const migrateCard = card('存储位置 / 迁移数据',
    '更改数据（曲目 + 缓存 + 设置）的存放目录。整个数据目录会一起复制到新位置，随后应用自动重启切换；旧数据会保留，确认无误后可自行删除回收空间。',
    '<dl class="kv">' +
      '<dt>当前目录</dt><dd class="mono" style="word-break:break-all">' + esc(data.root || '') + '</dd>' +
      '<dt>配置保存于</dt><dd class="mono" style="word-break:break-all">' + esc(loc.config_path || '') + '</dd>' +
    '</dl>' +
    '<div class="row" style="gap:8px;margin-top:12px">' +
      '<input type="text" id="migrate-target" placeholder="新的数据目录（绝对路径）" style="flex:1;min-width:0" />' +
      '<button class="btn primary" id="migrate-start">迁移并切换</button>' +
    '</div>' +
    '<div id="migrate-status" class="note" style="margin-top:10px"></div>');

  host.innerHTML = migrateCard +
    card('数据概览', '曲目、缓存与配置都保存在服务端数据目录中，清除后无法恢复。',
      '<dl class="kv">' +
        '<dt>数据目录</dt><dd class="mono" style="word-break:break-all">' + esc(data.root || '') + '</dd>' +
        '<dt>总占用</dt><dd>' + fmtBytes(total) + ' · ' + (Number(data.total_files) || 0) + ' 个文件</dd>' +
        '<dt>曲库条目</dt><dd>' + (Number(data.tracks_count) || 0) + ' 首</dd>' +
      '</dl>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn ghost" id="data-refresh">' + icon('refresh', 16) + '重新统计</button></div>') +
    card('备份与迁移', '把用户数据打包成一个 .rdmbak，换设备 / 重装后合并回来。导入只做合并，不会删掉现有数据。',
      '<div class="data-list">' +
        backupPartRow('library', '曲库信息', '曲目元数据 + 封面（不含音频文件；要迁移音频请用歌单页的「导出音频包 .rdm」）', true) +
        backupPartRow('playlists', '歌单与专辑', '自建歌单、收藏专辑及其曲目', true) +
        backupPartRow('cookies', 'Cookie 登录态', '各音源登录凭据，等同于账号密码，请妥善保管', false) +
        backupPartRow('settings', '应用设置', '主题 / 外观 / 语言 / 播放偏好 / 插件开关', false) +
        backupPartRow('skins', '皮肤与壁纸', '皮肤栏里的全部皮肤（含视频壁纸）与当前外观，导出前会自动落盘', true) +
      '</div>' +
      '<div class="row wrap" style="gap:10px;margin-top:12px">' +
        '<button class="btn primary" id="backup-export">' + icon('download', 16) + '导出备份</button>' +
        '<button class="btn" id="backup-import-pick">' + icon('upload', 16) + '导入备份…</button>' +
        '<input type="file" id="backup-file" accept=".rdmbak,.zip,application/zip" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />' +
      '</div>' +
      '<div id="backup-status" class="note" style="margin-top:10px"></div>') +
    card('选择要清除的数据', '取消勾选即可只清部分内容，例如只清日志而保留曲库。',
      '<div class="row wrap" style="gap:8px;margin-bottom:10px">' +
        '<button class="chip-btn" id="data-select-all">全选</button>' +
        '<button class="chip-btn" id="data-select-none">全不选</button></div>' +
      '<div class="data-list">' + groups.map((group) =>
        '<label class="data-row"><input type="checkbox" data-data-target="' + esc(group.id) + '" checked />' +
        '<span class="data-info"><strong>' + esc(group.name) + '</strong><em>' + esc(group.description) + '</em></span>' +
        '<span class="data-size">' + (Number(group.files) ? Number(group.files) + ' 项 · ' + fmtBytes(group.bytes) : '空') + '</span>' +
        '</label>').join('') + '</div>') +
    card('危险操作', '<strong class="danger-text">删除后无法恢复</strong>，请确认曲目文件不需要保留。',
      '<p class="note" style="margin-bottom:12px">已选 <strong id="data-selected-count">0</strong> 类 · 约 ' +
      '<strong id="data-selected-size">0 B</strong></p>' +
      '<div class="row wrap" style="gap:10px">' +
      '<button class="btn danger" id="data-purge">' + icon('trash', 16) + '清除所选数据</button>' +
      '<button class="btn ghost" id="data-purge-all">清除全部数据</button></div>');

  const boxes = () => $$('[data-data-target]', host);
  const picked = () => groups.filter((group) => {
    const box = boxes().find((entry) => entry.dataset.dataTarget === group.id);
    return box && box.checked;
  });
  const updateSummary = () => {
    const selected = picked();
    const bytes = selected.reduce((sum, group) => sum + (Number(group.bytes) || 0), 0);
    $('#data-selected-count', host).textContent = String(selected.length);
    $('#data-selected-size', host).textContent = fmtBytes(bytes);
    $('#data-purge', host).disabled = selected.length === 0;
  };

  const runPurge = async (targets, labels) => {
    if (!targets.length) { toast('请至少选择一类数据', 'error'); return; }
    const phrase = '确认清除';
    const typed = await promptDialog({
      title: '清除数据（1/2）',
      label: '将永久删除：' + labels.join('、') + '。此操作无法恢复，请输入「' + phrase + '」继续。',
      placeholder: phrase,
      okLabel: '继续'
    });
    if (typed === null) return;
    if (String(typed).trim() !== phrase) { toast('确认短语不匹配，已取消', 'error'); return; }
    const confirmed = await confirmDialog({
      title: '清除数据（2/2）',
      message: '最后确认：' + labels.join('、') + ' 将被永久删除，且无法恢复。',
      okLabel: '确认清除',
      danger: true
    });
    if (!confirmed) return;

    const response = await api('POST', '/music/data/purge', {targets, confirm: 'PURGE'});
    if (response.code !== 0) { toast(errText(response), 'error'); return; }
    const removed = Number(response.data && response.data.removed_files) || 0;
    const bytes = Number(response.data && response.data.removed_bytes) || 0;
    const failed = Number(response.data && response.data.failed) || 0;
    toast('已清除 ' + removed + ' 个文件（' + fmtBytes(bytes) + '）' +
      (failed ? '，' + failed + ' 项被占用未能删除' : ''), failed ? 'error' : 'ok');

    // 播放器与内存中的列表都指向已删除的文件，统一复位
    player.queue = [];
    player.index = -1;
    player.current = null;
    player.base = null;
    player.serverLoaded = false;
    player.variants = [];
    player.lyric = [];
    player.lyricActive = -1;
    stopPlayback();
    if (targets.includes('settings')) await loadSettings();
    await loadLibrary(true);
    if (activeTab === 'data') await renderData(host);
  };

  boxes().forEach((box) => box.addEventListener('change', updateSummary));
  $('#data-select-all', host).addEventListener('click', () => {
    boxes().forEach((box) => { box.checked = true; });
    updateSummary();
  });
  $('#data-select-none', host).addEventListener('click', () => {
    boxes().forEach((box) => { box.checked = false; });
    updateSummary();
  });
  $('#data-refresh', host).addEventListener('click', () => renderData(host));
  $('#data-purge', host).addEventListener('click', () => {
    const selected = picked();
    runPurge(selected.map((group) => group.id), selected.map((group) => group.name));
  });
  $('#data-purge-all', host).addEventListener('click', () => {
    runPurge(groups.map((group) => group.id), ['全部数据（' + groups.length + ' 类）']);
  });

  // ---- 存储位置 / 迁移数据 ----
  if (migration.state && migration.state !== 'idle') renderMigrate(host, migration);
  if (migration.state === 'running') startMigratePoll(host);
  $('#migrate-start', host).addEventListener('click', async () => {
    const target = ($('#migrate-target', host).value || '').trim();
    if (!target) { toast('请输入新的数据目录', 'error'); return; }
    const ok = await confirmDialog({
      title: '迁移数据并切换位置',
      message: '将把整个数据目录（曲目 + 缓存 + 设置，共约 ' + fmtBytes(total) + '）复制到「' + target +
        '」，完成后应用会自动重启切换到新位置；旧数据会保留。迁移期间请勿操作。',
      okLabel: '开始迁移',
      danger: true
    });
    if (!ok) return;
    const response = await api('POST', '/music/data/migrate', {new_root: target, confirm: 'MIGRATE'});
    if (response.code !== 0) { toast(errText(response), 'error'); return; }
    toast('迁移已开始', 'ok');
    renderMigrate(host, response.data || {});
    startMigratePoll(host);
  });

  // ---- 备份与迁移 ----
  const backupBoxes = () => $$('[data-backup-part]', host);
  const backupStatus = (text, isError) => {
    const el = $('#backup-status', host);
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? 'var(--danger)' : '';
  };
  const backupSummary = (info) => {
    const parts = (info.parts || []).map((id) => BACKUP_PART_LABELS[id] || id).join('、') || '（未标注）';
    return parts + '；曲目 ' + (Number(info.tracks) || 0) + ' 首 · 歌单 ' + (Number(info.playlists) || 0) +
      ' 个 · 专辑 ' + (Number(info.albums) || 0) + ' 张 · Cookie ' + (Number(info.cookies) || 0) +
      ' 条 · 皮肤 ' + (Number(info.skins) || 0) + ' 套';
  };

  $('#backup-export', host).addEventListener('click', async () => {
    const parts = backupBoxes().filter((box) => box.checked).map((box) => box.dataset.backupPart);
    if (!parts.length) { toast('请至少勾选一个要导出的类别', 'error'); return; }
    const button = $('#backup-export', host);
    button.disabled = true;
    backupStatus('正在打包，请稍候…');
    try {
      const body = {parts};
      if (parts.includes('cookies')) {
        const cookies = androidCookiePayload();
        if (cookies.length) body.cookies = cookies;
      }
      // 皮肤本体在 localStorage 里（服务端看不到）：勾了皮肤就先把每套皮肤
      // 落成 .rsk（含视频壁纸），服务端的 skins 类别才有东西可打包。
      if (parts.includes('skins')) {
        backupStatus('正在整理皮肤（含动态壁纸，可能需要一点时间）…');
        const flushed = await flushSkinsForBackup(state.settings);
        if (flushed.errors.length) {
          backupStatus('部分皮肤没能落盘：' + flushed.errors.slice(0, 2).join('；') + '，继续打包其余内容…', true);
        }
      }
      const response = await api('POST', '/music/backup/export', body);
      if (response.code !== 0) {
        backupStatus('导出失败：' + errText(response), true);
        toast(errText(response), 'error');
        return;
      }
      const info = response.data || {};
      downloadExportFile(info.name);
      backupStatus('已导出 ' + info.name + '（' + fmtBytes(info.bytes) + '）：' + backupSummary(info));
      toast('备份已导出', 'ok');
    } catch (error) {
      backupStatus('导出失败：' + String(error && error.message || error), true);
    } finally {
      button.disabled = false;
    }
  });

  const backupFile = $('#backup-file', host);
  $('#backup-import-pick', host).addEventListener('click', () => openFilePicker(backupFile));
  backupFile.addEventListener('change', async () => {
    const file = backupFile.files && backupFile.files[0];
    backupFile.value = '';
    if (!file) return;
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      backupStatus('读取文件失败：' + String(error && error.message || error), true);
      return;
    }
    const query = '?filename=' + encodeURIComponent(file.name);
    backupStatus('正在检查备份…');
    const preview = await api('POST', '/music/backup/import' + query + '&dry_run=1', bytes);
    if (preview.code !== 0) {
      backupStatus('不是有效的备份文件：' + errText(preview), true);
      toast('备份文件无法识别', 'error');
      return;
    }
    const info = preview.data || {};
    backupStatus('备份内容：' + backupSummary(info));
    const ok = await confirmDialog({
      title: '导入备份',
      message: '这个备份包含：' + backupSummary(info) +
        '。导入会把内容合并到当前数据（曲目按 sha 去重、同名歌单跳过、封面只补缺失），不会删除现有数据。继续导入？',
      okLabel: '开始导入'
    });
    if (!ok) { backupStatus('已取消导入'); return; }

    backupStatus('正在导入…');
    const result = await api('POST', '/music/backup/import' + query, bytes);
    if (result.code !== 0) {
      backupStatus('导入失败：' + errText(result), true);
      toast(errText(result), 'error');
      return;
    }
    const done = result.data || {};
    const messages = Array.isArray(done.messages) ? done.messages : [];
    backupStatus('导入完成：曲目 +' + (Number(done.tracks) || 0) +
      (Number(done.tracks_skipped) ? '（跳过 ' + done.tracks_skipped + '）' : '') +
      ' · 歌单 +' + (Number(done.playlists) || 0) +
      (Number(done.playlists_skipped) ? '（跳过 ' + done.playlists_skipped + '）' : '') +
      ' · 专辑 +' + (Number(done.albums) || 0) + ' · 封面 +' + (Number(done.covers) || 0) +
      ' · Cookie ' + (Number(done.cookies) || 0) + ' 条 · 皮肤 ' + (Number(done.skins) || 0) + ' 套' +
      (messages.length ? '；' + messages.slice(0, 2).join('；') : ''));
    // 安卓壳的 Java 插件把 Cookie 缓存在内存里，导入后让它们重读一次文件
    if (Number(done.cookies) > 0 && window.RadMusicNative &&
        typeof window.RadMusicNative.reloadCookies === 'function') {
      try { window.RadMusicNative.reloadCookies(); } catch (error) { /* 忽略 */ }
    }
    toast('备份已导入', 'ok');
    await loadLibrary(true);
    if (done.settings) await loadSettings();
  });

  updateSummary();
}

const MIGRATE_STATE_TEXT = {idle: '空闲', running: '进行中', done: '完成', failed: '失败', canceled: '已取消'};
function renderMigrate(host, m) {
  const box = $('#migrate-status', host);
  if (!box) return;
  const s = m.state || 'idle';
  if (s === 'idle') { box.innerHTML = ''; return; }
  const done = Number(m.bytes_done) || 0;
  const all = Number(m.bytes_total) || 0;
  const pct = all ? Math.floor((done / all) * 100) : 0;
  let html = '<div>状态：' + esc(MIGRATE_STATE_TEXT[s] || s) + ' · 已复制 ' + (Number(m.files_done) || 0) +
    ' / ' + (Number(m.files_total) || 0) + ' 个文件 · ' + fmtBytes(done) + ' / ' + fmtBytes(all);
  if (m.current) html += ' · 当前：' + esc(m.current);
  if (Number(m.failed)) html += ' · 跳过 ' + m.failed + ' 个（被占用等）';
  html += '</div>' +
    '<div style="height:6px;background:rgba(128,128,128,.25);border-radius:3px;margin-top:6px;overflow:hidden">' +
    '<div style="height:100%;width:' + pct + '%;background:var(--accent,#4c8dff);transition:width .2s"></div></div>';
  box.innerHTML = html;
}
function startMigratePoll(host) {
  stopMigratePoll();
  let fails = 0;
  const tick = async () => {
    const r = await api('GET', '/music/data/migrate');
    if (r.code !== 0) {
      // 迁移完成后服务会用新数据根重启，期间连接可能瞬断；短时间内重试，服务回来即视为完成
      if (++fails >= 20) {
        stopMigratePoll();
        toast('服务已重启但无法确认迁移状态，请手动刷新页面查看', 'error');
      }
      return;
    }
    fails = 0;
    const m = r.data || {};
    renderMigrate(host, m);
    if (m.state === 'failed') {
      stopMigratePoll();
      toast('迁移失败：' + (m.error || '未知错误') + '（已保留原数据，未切换）', 'error');
    } else if (m.state === 'canceled') {
      stopMigratePoll();
      toast('迁移已取消', 'error');
    } else if (m.state === 'done' || m.state === 'idle') {
      // done = 旧实例收尾；idle = 服务已用新数据根重启（全新迁移器）——都表示迁移完成、已切换
      stopMigratePoll();
      const box = $('#migrate-status', host);
      if (box) box.innerHTML = '<div>✅ 迁移完成，已切换到新数据目录。若页面数据未刷新，请稍等几秒后刷新。</div>';
      toast('迁移完成，已切换到新数据目录', 'ok');
    }
  };
  tick();
  migrateTimer = setInterval(tick, 800);
}
function stopMigratePoll() {
  if (migrateTimer) { clearInterval(migrateTimer); migrateTimer = null; }
}

// ---------------------------------------------------------------- 版本（版本信息 / 频道 / 更新）
// 后端流程：POST /music/update/check 拉取 GitHub Releases（一次拿最近 30 条）；
// POST /music/update/download 分片下载；POST /music/update/apply 解压覆盖并重启。
// 检查与下载都是异步的，界面轮询 /music/update 拿进度、发布列表与各频道头部版本。
let updatePoll = null;
let updateHost = null;
let updateInfo = null;
let updateAutoChecked = false;   // 同一会话只自动检查一次，避免反复消耗 GitHub 限流额度
let versionListOpen = false;     // 「发布说明」是否展开（重绘列表时保持状态）

// 频道元信息：id 与后端一致，文案说明各自定位
const UPDATE_CHANNELS = [
  {id: 'release', name: '正式稳定版', desc: '第一档：只检测正式稳定版（release）发布，最稳妥，推荐日常使用。'},
  {id: 'dev', name: '开发版', desc: '第二档：同时检测正式版与开发版（dev）发布，在两者中取最新版本。'},
  {id: 'canary', name: '金丝雀版', desc: '第三档：正式版、开发版、金丝雀（canary）三个频道都检查，最新但可能不稳定。'}
];

// 下载源：两个源发布同一套安装包，GitHub 最新但国内可能连不上，Gitee 直连快但可能滞后
const UPDATE_SOURCES = [
  {id: 'github', name: 'GitHub', desc: '官方发布，更新最及时'},
  {id: 'gitee', name: 'Gitee', desc: '国内镜像，直连更快'}
];

function sourceLabel(id, data) {
  const list = (data && data.sources) || UPDATE_SOURCES;
  const found = list.find((item) => item.id === id);
  if (found) return found.label || found.name || id;
  const local = UPDATE_SOURCES.find((item) => item.id === id);
  return local ? local.name : (id || 'GitHub');
}

function channelLabel(id) {
  const found = UPDATE_CHANNELS.find((item) => item.id === id);
  return found ? found.name : (id || '未知');
}

function stopUpdatePoll() {
  if (updatePoll) {
    clearTimeout(updatePoll);
    updatePoll = null;
  }
}

function fmtReleaseDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// 当前版本卡：版本号 + 频道徽标 + 状态 + 操作按钮 + 下载进度
function versionHeroCard() {
  return '<div class="set-card"><h4>当前版本</h4>' +
    '<p class="hint">版本信息来自 GitHub / Gitee 的 Releases（可在下方「下载源」切换）。下载后可一键覆盖程序并重启服务，' +
      '曲库、下载记录与设置都不受影响；在「下载与安装」里还能开启下载完成后自动安装（倒计时内可取消）。</p>' +
    '<div class="version-hero">' +
      '<div class="version-hero-main">' +
        '<span class="version-number" id="version-current">v—</span>' +
        '<span class="version-badge" id="version-build-channel">构建频道</span>' +
      '</div>' +
      '<div class="version-hero-sub" id="version-sub">尚未检查更新</div>' +
    '</div>' +
    '<dl class="kv" style="margin-top:12px">' +
      '<dt>选中频道</dt><dd id="version-channel">—</dd>' +
      '<dt id="update-latest-label">该频道最新</dt><dd id="update-latest">—</dd>' +
      '<dt>下载源</dt><dd id="version-source">—</dd>' +
      '<dt>更新状态</dt><dd id="update-state">尚未检查</dd>' +
      '<dt>发布时间</dt><dd id="version-published">—</dd>' +
      '<dt>检查时间</dt><dd id="version-checked">—</dd>' +
      '<dt>平台</dt><dd id="version-platform">—</dd>' +
    '</dl>' +
    '<div id="update-progress" style="display:none;align-items:center;gap:10px;margin-top:12px">' +
      '<div style="flex:1 1 auto;height:6px;border-radius:999px;' +
        'background:var(--md-surface-container-highest);overflow:hidden">' +
        '<i id="update-bar" style="display:block;height:100%;width:0%;background:var(--md-primary);' +
        'transition:width .2s"></i>' +
      '</div>' +
      '<span id="update-percent" class="note mono" style="flex:none;min-width:52px;text-align:right">0%</span>' +
    '</div>' +
    '<div class="row" style="gap:10px;margin-top:12px;flex-wrap:wrap">' +
      '<button class="btn" id="update-check">' + icon('refresh', 16) + '检查更新</button>' +
      '<button class="btn primary" id="update-download" style="display:none">' + icon('download', 16) +
        '<span id="update-download-label">下载更新</span></button>' +
      '<button class="btn" id="update-apply" style="display:none">' + icon('check', 16) +
        '<span id="update-apply-label">立即更新并重启</span></button>' +
      '<button class="btn ghost" id="update-clear-select" style="display:none">' + icon('close', 16) +
        '取消指定版本</button>' +
      '<button class="btn ghost" id="update-cancel-auto" style="display:none">' + icon('close', 16) + '取消自动安装</button>' +
      '<button class="btn ghost" id="update-page" style="display:none">' + icon('link', 16) +
        '<span id="update-page-label">在 GitHub 查看</span></button>' +
    '</div>' +
    '<pre class="note mono" id="update-notes" style="display:none;white-space:pre-wrap;max-height:180px;' +
      'overflow:auto;margin-top:10px;font-size:11.5px"></pre>' +
    // 上次安装没走完（替换脚本被杀 / 断电 / 被安全软件拦）时的那句人话
    '<p class="update-pending" id="update-pending" style="display:none"></p>' +
    '</div>';
}

// 频道选择：三张卡片，点一下切频道并重新检查
function channelCard() {
  return '<div class="set-card"><h4>更新订阅偏好</h4>' +
    '<p class="hint">按档位选择订阅范围：正式稳定版只检测正式版；开发版同时检测正式版与 dev 包；' +
      '金丝雀版三个频道都检查。每个档位会从订阅范围内的全部发布里取版本号最新的一条，' +
      '切换档位会重新检查（选到更低版本属于正常降级）。</p>' +
    '<div class="version-channels">' +
      UPDATE_CHANNELS.map((channel) =>
        '<button class="version-channel" data-channel="' + channel.id + '">' +
          '<span class="vc-head"><strong>' + esc(channel.name) + '</strong>' +
          '<span class="tag mono">' + channel.id + '</span></span>' +
          '<span class="vc-desc">' + esc(channel.desc) + '</span>' +
          '<span class="vc-meta" data-channel-meta="' + channel.id + '">尚未检查</span>' +
        '</button>').join('') +
    '</div></div>';
}

// 下载源选择：GitHub 官方 / Gitee 镜像（切换后重新检查）
function sourceCard() {
  return '<div class="set-card"><h4>下载源</h4>' +
    '<p class="hint">发布信息与安装包都从所选的源获取。GitHub 更新最及时，国内访问不稳时可切到 Gitee 镜像；' +
      '切换后会重新检查一次，两个源的版本列表不混用。仓库地址在页面最下方「仓库配置」里改。</p>' +
    '<p class="note" id="source-hint" style="display:none;color:var(--md-error);margin:0 0 10px"></p>' +
    '<div class="version-sources">' +
      UPDATE_SOURCES.map((source) =>
        '<button class="version-source" data-source="' + source.id + '">' +
          '<span class="vc-head"><strong>' + esc(source.name) + '</strong>' +
          '<span class="tag mono">' + source.id + '</span></span>' +
          '<span class="vc-desc">' + esc(source.desc) + '</span>' +
          '<span class="vc-meta" data-source-meta="' + source.id + '">—</span>' +
        '</button>').join('') +
    '</div></div>';
}

// 仓库配置（默认折叠）：GitHub 与 Gitee 的仓库地址都能改，改完自动重新检查
function repoConfigCard() {
  const repo = (state.settings && state.settings.update_repo) || '';
  const giteeRepo = (state.settings && state.settings.update_gitee_repo) || '';
  return '<div class="set-card"><h4>仓库配置</h4>' +
    '<p class="hint">默认跟随官方仓库。只有换成自建镜像 / 别人的 fork 时才需要改，两项都填 <code>owner/name</code>，' +
      '保存后会用新仓库重新检查一次。</p>' +
    '<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '<button class="btn" id="repo-config-toggle">' + icon('edit', 16) +
        '<span id="repo-config-toggle-label">修改仓库配置</span></button>' +
      '<span class="note" id="repo-config-summary">—</span>' +
    '</div>' +
    '<div id="repo-config-body" class="repo-config" style="display:none">' +
      fieldRow('GitHub 仓库', 'owner/name，例如 zbl201054/rad-music',
        '<input type="text" id="update-repo" placeholder="owner/name" value="' + esc(repo) + '" />') +
      fieldRow('Gitee 镜像仓库', 'owner/name；该仓库需已发布同名命名的 Release 安装包',
        '<input type="text" id="update-gitee-repo" placeholder="owner/name" value="' + esc(giteeRepo) + '" />') +
      '<div class="row" style="gap:10px;margin-top:6px;flex-wrap:wrap">' +
        '<button class="btn primary" id="repo-config-save">' + icon('check', 16) + '保存并重新检查</button>' +
        '<button class="btn ghost" id="repo-config-reset">恢复默认</button>' +
      '</div>' +
    '</div></div>';
}

// 版本信息：当前频道的发布记录，每条都能「安装此版本」（可回退到旧版本）
function releaseListCard() {
  return '<div class="set-card"><h4>版本信息</h4>' +
    '<p class="hint">当前下载源的发布记录（当前频道最近若干条）。点右侧按钮可把任意版本设为安装目标——' +
      '低于当前版本的会被标注为「回退」，用于出问题时退回旧版。</p>' +
    '<div class="version-list" id="version-list"><div class="empty"><strong>尚未检查</strong></div></div>' +
    '</div>';
}

// 自动检测更新：开关 + 推送提醒说明
function autoCheckCard() {
  return '<div class="set-card"><h4>自动检测更新</h4>' +
    '<p class="hint">开启后，应用启动时与后台会按上方「更新订阅偏好」定时检查新版本；' +
      '发现可更新版本时会在页面右上角自动推送提醒条与提示，可直接点「查看更新」进入本页。' +
      '关闭后只在手动点击「检查更新」时检测。</p>' +
    fieldRow('自动检测并推送新版本', '关闭后不自动检查、不推送提醒；仍可随时手动检查',
      '<label class="switch"><input type="checkbox" id="update-auto-check"' +
        (state.settings.update_auto_check !== false ? ' checked' : '') + ' /><span></span></label>') +
    '</div>';
}

// 下载设置：下载源 + 线程数 + 自动安装 + 目录信息
function updateSettingsCard() {
  return '<div class="set-card"><h4>下载与安装</h4>' +
    fieldRow('下载源', 'GitHub 官方发布（最新）或 Gitee 镜像（国内直连更快，发布可能略滞后）；切换后立即重新检查',
      '<select id="update-source" style="width:132px">' +
        UPDATE_SOURCES.map((source) =>
          '<option value="' + source.id + '">' + esc(source.name) + '</option>').join('') +
      '</select>') +
    fieldRow('下载线程数', '按 Range 分段并发下载安装包；下载源不支持分段时改回 1',
      '<select id="update-threads" style="width:96px">' +
        [1, 2, 4, 8, 16].map((n) => '<option value="' + n + '">' + n + '</option>').join('') +
      '</select>') +
    fieldRow('自动安装更新（下载后）', '开启后更新包下载完成的 10 秒后自动覆盖程序并重启；倒计时内可取消。关闭后只下载不自动安装，可随时手动「立即更新并重启」',
      '<label class="switch"><input type="checkbox" id="update-auto-apply"' +
        (state.settings.update_auto_apply !== false ? ' checked' : '') + ' /><span></span></label>') +
    '<dl class="kv">' +
      '<dt>安装目录</dt><dd id="version-install-dir">—</dd>' +
      '<dt>更新包目录</dt><dd id="version-updates-dir">—</dd>' +
    '</dl></div>';
}

function updateStateText(data) {
  const state = (data && data.state) || 'idle';
  if (state === 'checking') return '正在检查…';
  if (state === 'up_to_date') {
    if (!data.has_release) return '该频道暂无发布版本';
    if (data.behind) return '该频道最新版本低于当前构建';
    return '已是最新版本';
  }
  if (state === 'available') {
    if (!data.has_update) return '检查完成';
    if (data.manual) {
      if (data.same_version) return '已指定重装 v' + (data.latest || '');
      if (data.downgrade) return '已指定回退到 v' + (data.latest || '') + '（低于当前构建）';
      return '已指定安装 v' + (data.latest || '');
    }
    if (data.behind) return '该频道最新版本 v' + (data.latest || '') + ' 低于当前构建';
    return '发现新版本 v' + (data.latest || '');
  }
  if (state === 'downloading') {
    const segments = (data.download && data.download.segments) || 1;
    const word = data.package === 'installer' ? '安装包' : '更新包';
    return data.parallel && segments > 1 ? '正在下载' + word + '…（' + segments + ' 段并发）' : '正在下载' + word + '…（单线程）';
  }
  if (state === 'downloaded') {
    // 自动安装倒计时进行中：显示剩余秒数（后端到点会自行 apply 并重启）
    if (data.auto_apply_in) return '下载完成，' + data.auto_apply_in + ' 秒后自动安装并重启…';
    return '下载完成，可以安装' + (data.downgrade ? '（降级）' : '');
  }
  if (state === 'applying') return data.package === 'installer' ? '正在安装更新并重启…' : '正在应用更新并重启…';
  if (state === 'failed') return '更新失败';
  return '尚未检查';
}

function releaseItemHtml(item, currentVersion) {
  const isCurrent = item.is_current || (item.version && item.version === currentVersion);
  const notes = releaseNotesSummary(item.notes);
  const relation = item.relation || (isCurrent ? 'same' : '');
  const meta = [
    fmtReleaseDate(item.published_at),
    item.asset_size ? '本平台包 ' + fmtBytes(item.asset_size) : (item.has_asset === false ? '无本平台包' : '安装包大小未知')
  ].join(' · ');
  const tag = item.tag || item.version || '';
  const hasAsset = item.has_asset !== false && !!tag;
  const selected = !!item.selected;
  let actionLabel = '安装此版本';
  if (selected) actionLabel = '已选定';
  else if (relation === 'same') actionLabel = '重装此版本';
  else if (relation === 'older') actionLabel = '回退到此版本';
  const action = '<button class="btn small version-install' + (selected ? ' primary' : '') +
    (relation === 'older' ? ' rollback' : '') + '" data-tag="' + esc(tag) + '"' +
    (hasAsset ? '' : ' disabled title="该版本没有当前平台的安装包"') + '>' +
    (selected ? icon('check', 14) : '') + actionLabel + '</button>';
  return '<div class="version-item' + (isCurrent ? ' current' : '') +
      (relation === 'older' ? ' older' : '') + (selected ? ' selected' : '') + '">' +
    '<div class="version-item-head">' +
      '<span class="version-item-tag mono">' + esc(tag || '—') + '</span>' +
      '<span class="version-badge small">' + esc(channelLabel(item.channel)) + '</span>' +
      (isCurrent ? '<span class="version-item-flag">当前版本</span>' : '') +
      (relation === 'older' ? '<span class="version-item-flag older">回退</span>' : '') +
      '<span class="version-item-date">' + esc(meta) + '</span>' +
      '<span class="version-item-actions">' + action +
        (item.page_url ? '<a class="version-item-link" href="' + esc(item.page_url) +
          '" target="_blank" rel="noopener">发布页</a>' : '') +
      '</span>' +
    '</div>' +
    (notes ? '<details class="version-notes"' + (versionListOpen ? ' open' : '') + '>' +
      '<summary>发布说明</summary><pre class="mono">' + esc(notes) + '</pre></details>' : '') +
    '</div>';
}

function paintVersionList(data) {
  const host = updateHost;
  if (!host) return;
  const list = $('#version-list', host);
  if (!list) return;
  const releases = (data && data.releases) || [];
  if (!releases.length) {
    const source = sourceLabel((data && data.source) || 'github', data);
    list.innerHTML = '<div class="empty"><strong>' +
      (data && data.state === 'checking' ? '正在从 ' + esc(source) + ' 拉取…' :
        '该频道还没有发布记录' + (data && data.error ? '（' + esc(data.error) + '）' : '')) +
      '</strong></div>';
    return;
  }
  list.innerHTML = releases.map((item) => releaseItemHtml(item, data.current)).join('');
  list.querySelectorAll('.version-notes').forEach((node) => {
    node.addEventListener('toggle', () => { versionListOpen = node.open; });
  });
  list.querySelectorAll('.version-install').forEach((node) => {
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      selectReleaseVersion(host, node.dataset.tag);
    });
  });
}

function paintChannels(data) {
  const host = updateHost;
  if (!host) return;
  const channels = (data && data.channels) || [];
  $$('[data-channel]', host).forEach((button) => {
    const id = button.dataset.channel;
    const info = channels.find((entry) => entry.id === id) || {};
    const selected = (data && data.channel) === id;
    button.classList.toggle('active', selected);
    button.classList.toggle('unavailable', info.available === false);
    const meta = $('[data-channel-meta="' + id + '"]', button);
    if (meta) {
      if (info.available === false) {
        meta.textContent = '暂无发布';
      } else if (info.tag) {
        meta.textContent = info.tag + (info.is_current ? '（当前）' : '') +
          (info.published_at ? ' · ' + fmtReleaseDate(info.published_at).slice(0, 10) : '');
      } else {
        meta.textContent = '尚未检查';
      }
    }
  });
}

// 后端是否支持切换下载源（status.sources 是新版才有的字段）。
// 不判断就会出现「点了 Gitee 仍显示 GitHub」——旧服务端只是忽略了 source 参数。
function serverSupportsSource(data) {
  return !!(data && Array.isArray(data.sources) && data.sources.length);
}

function paintSources(data) {
  const host = updateHost;
  if (!host) return;
  const supported = serverSupportsSource(data);
  const list = (data && data.sources) || [];
  $$('[data-source]', host).forEach((button) => {
    const id = button.dataset.source;
    const info = list.find((entry) => entry.id === id) || {};
    const selected = (data && data.source) === id;
    button.classList.toggle('active', selected);
    button.classList.toggle('unavailable', !supported);
    const meta = $('[data-source-meta="' + id + '"]', button);
    if (meta) {
      if (!supported) {
        meta.textContent = '服务端版本过旧，暂不支持切换';
      } else {
        meta.textContent = selected
          ? '当前使用' + (info.repo ? ' · ' + info.repo : '')
          : (info.repo || '点击切换');
      }
    }
  });
  // 卡片顶部提示：只在服务端不支持时出现，避免让人以为点了没反应
  const hint = $('#source-hint', host);
  if (hint) {
    hint.style.display = supported ? 'none' : '';
    hint.textContent = supported
      ? ''
      : '⚠ 当前运行的服务端还是旧版本（不认识 update_source），下载源切换不会生效。' +
        '把程序更新到 v0.13.1 及以上后重启服务，这里才能切换。';
  }
}

function paintUpdate(data) {
  const host = updateHost;
  if (!host || !data) return;
  updateInfo = data;
  const setText = (id, text) => {
    const el = $('#' + id, host);
    if (el) el.textContent = text;
  };
  const current = data.current || '未知';
  const buildChannel = data.build_channel || 'release';
  setText('version-current', 'v' + current);
  setText('version-build-channel', channelLabel(buildChannel));
  setText('version-channel', channelLabel(data.channel) + '（' + (data.channel || 'release') + '）');
  setText('update-latest', data.latest ? 'v' + data.latest : '—');
  setText('update-latest-label', data.manual ? '已选版本' : '该频道最新');
  setText('version-source', serverSupportsSource(data)
    ? sourceLabel(data.source || 'github', data) + (data.source_repo ? '（' + data.source_repo + '）' : '')
    : '服务端版本过旧，不支持切换');
  setText('update-page-label', '在 ' + sourceLabel(data.source || 'github', data) + ' 查看');
  setText('update-state', updateStateText(data));
  setText('version-published', data.published_at ? fmtReleaseDate(data.published_at) : '—');
  setText('version-checked', data.checked_at ? fmtReleaseDate(data.checked_at) : '尚未检查');
  setText('version-platform', (data.platform || '未知') + (data.asset && data.asset.name ? ' · ' + data.asset.name : ''));
  setText('version-install-dir', data.install_dir || '—');
  setText('version-updates-dir', data.updates_dir || '—');
  // 仓库配置卡片的一句话摘要（输入框本身不跟着轮询刷新，免得冲掉正在输入的值）
  setText('repo-config-summary', 'GitHub ' + (data.repo || '—') +
    ' · Gitee ' + (data.gitee_repo || '—'));

  // 上次安装没走完：把后端给的说明亮出来（提示可能只是「几秒后自动继续」，也可能是「放弃了，请重装」）
  const pending = $('#update-pending', host);
  if (pending) {
    if (data.pending_apply && data.apply_hint) {
      pending.textContent = data.apply_hint;
      pending.style.display = '';
    } else {
      pending.style.display = 'none';
    }
  }

  const state = data.state || 'idle';
  const sub = $('#version-sub', host);
  if (sub) {
    const bits = [];
    const source = sourceLabel(data.source || 'github', data);
    if (state === 'checking') {
      bits.push('正在从 ' + source + ' 拉取发布信息…');
    } else if (data.manual && data.has_release) {
      bits.push('已指定安装 v' + (data.latest || '') + '（手动选择' + (data.downgrade ? '，低于当前构建即为回退' : '') + '）');
    } else if (data.has_release && data.behind) {
      bits.push('该频道最新 v' + (data.latest || '') + ' 低于当前构建' +
        (data.has_update ? '，安装即为降级' : '，不提示更新'));
    } else if (data.has_release && data.has_update) {
      bits.push('可更新到 v' + (data.latest || '') + '（' + channelLabel(data.channel) + '）');
      // 桌面端是安装包更新：说清楚这次会整体安装（含外壳），避免用户以为只是换几个文件
      if (data.package === 'installer') bits.push('安装包更新，外壳与服务端一起换，装完自动重启');
      else if (data.installer_blocked) bits.push('上次安装包被安全软件拦了，这次改用免安装包覆盖');
    } else if (data.has_release) {
      bits.push('当前已是' + channelLabel(data.channel) + '频道的 ' + (data.latest ? 'v' + data.latest : '最新版本'));
    } else {
      bits.push('该频道暂无发布版本，可换个频道或下载源看看');
    }
    if (data.notes) {
      const firstLine = releaseNotesSummary(data.notes).split('\n').find((line) => line.trim());
      if (firstLine) bits.push(firstLine.slice(0, 80));
    }
    sub.textContent = bits.filter(Boolean).join(' · ');
  }

  const received = (data.download && data.download.received) || 0;
  const total = (data.download && data.download.total) || 0;
  const percent = total > 0 ? Math.min(100, Math.round(received * 100 / total))
    : (state === 'downloaded' ? 100 : 0);
  const wrap = $('#update-progress', host);
  if (wrap) {
    const showProgress = state === 'downloading' || (received > 0 && (state === 'downloaded' || state === 'failed'));
    wrap.style.display = showProgress ? 'flex' : 'none';
  }
  const bar = $('#update-bar', host);
  if (bar) bar.style.width = percent + '%';
  setText('update-percent', total > 0 ? percent + '%' : fmtBytes(received));

  const check = $('#update-check', host);
  const download = $('#update-download', host);
  const apply = $('#update-apply', host);
  const cancelAuto = $('#update-cancel-auto', host);
  const page = $('#update-page', host);
  const threadsSelect = $('#update-threads', host);
  const sourceSelect = $('#update-source', host);
  const clearSelect = $('#update-clear-select', host);
  const busyState = state === 'checking' || state === 'downloading' || state === 'applying';
  if (check) check.disabled = busyState;
  if (download) download.style.display = data.has_update && data.can_download ? '' : 'none';
  // 桌面端走安装包（整体安装，连外壳一起换），不再是「解压覆盖」那套，文案跟着说清楚
  const pkgWord = data.package === 'installer' ? '安装包' : '更新包';
  setText('update-download-label',
    data.downgrade ? '下载' + pkgWord + '（降级）' : (data.same_version ? '重新下载' + pkgWord : '下载' + pkgWord));
  if (apply) {
    apply.style.display = data.can_apply ? '' : 'none';
    setText('update-apply-label', data.package === 'installer' ? '安装并重启' : '立即更新并重启');
  }
  if (cancelAuto) cancelAuto.style.display = data.auto_apply_in ? '' : 'none';
  if (page) page.style.display = data.page_url ? '' : 'none';
  // 只有「用户指定版本」时才有得取消；取消后回到跟随频道头部
  if (clearSelect) clearSelect.style.display = data.manual && !busyState ? '' : 'none';
  if (sourceSelect) {
    sourceSelect.disabled = busyState || !serverSupportsSource(data);
    const source = data.source || 'github';
    if (document.activeElement !== sourceSelect && sourceSelect.value !== source) {
      sourceSelect.value = source;
    }
  }
  if (threadsSelect) {
    // 下载中不允许改（当前分段已按当时的线程数切开）
    threadsSelect.disabled = state === 'downloading' || state === 'applying';
    if (document.activeElement !== threadsSelect && data.threads) {
      threadsSelect.value = String(data.threads);
    }
  }

  // 这里只放「告警」；完整发布说明在下方「版本信息」列表里按需展开，避免同一段文字出现两遍
  const notes = $('#update-notes', host);
  if (notes) {
    notes.style.display = data.error ? '' : 'none';
    notes.textContent = data.error ? '⚠ ' + data.error : '';
  }

  paintChannels(data);
  paintSources(data);
  paintVersionList(data);
}

async function fetchUpdate() {
  const response = await api('GET', '/music/update');
  return response && response.code === 0 ? response.data : null;
}

function scheduleUpdatePoll(delay) {
  stopUpdatePoll();
  updatePoll = setTimeout(async () => {
    updatePoll = null;
    let data = null;
    try {
      data = await fetchUpdate();
    } catch (error) {
      data = null;   // 重启期间连接会断开
    }
    if (data) {
      paintUpdate(data);
    } else if (updateInfo && updateInfo.auto_apply_in) {
      // 自动安装倒计时结束、服务已退出：连接断开即视为重启开始
      if (typeof stopPlayback === 'function') stopPlayback();
      waitForUpdateRestart(updateHost);
      return;
    }
    if (data && (data.state === 'checking' || data.state === 'downloading' ||
        (data.state === 'downloaded' && data.auto_apply_in))) {
      // 倒计时进行中也要继续轮询，界面才能跟着倒数
      scheduleUpdatePoll(600);
    } else if (data && data.state === 'applying') {
      // 自动安装已启动：服务即将重启，停掉轮询等它回来
      if (typeof stopPlayback === 'function') stopPlayback();
      waitForUpdateRestart(updateHost);
    }
  }, delay);
}

// 应用更新后服务会重启：等 /music/status 重新可用再刷新状态
function waitForUpdateRestart(host) {
  const stateEl = $('#update-state', host);
  const deadline = Date.now() + 60000;
  const tick = async () => {
    try {
      const response = await fetch(location.origin + '/music/status', {cache: 'no-store'});
      if (response.ok) {
        const text = await response.text();
        if (text && text.length) {
          if (stateEl) stateEl.textContent = '更新完成，服务已重启';
          const data = await fetchUpdate();
          if (data) paintUpdate(data);
          return;
        }
      }
    } catch (error) { /* 重启期间连接会断开，继续等 */ }
    if (Date.now() > deadline) {
      if (stateEl) stateEl.textContent = '服务未在 60 秒内恢复，请检查日志或手动启动';
      return;
    }
    setTimeout(tick, 800);
  };
  setTimeout(tick, 1200);
}

// 检查更新：channel / source 变了就一并提交，后端会把它写回 settings.json；
// allowDowngrade 只在用户主动切频道时为 true（否则切到版本号更低的频道会被当成「降级」提示）
async function triggerCheck(host, channel, allowDowngrade, source) {
  const check = $('#update-check', host);
  if (check) check.disabled = true;
  const payload = {};
  if (channel) payload.channel = channel;
  if (source) payload.source = source;
  if (allowDowngrade) payload.allow_downgrade = true;
  const response = await api('POST', '/music/update/check', payload);
  if (response.code !== 0) {
    if (check) check.disabled = false;
    toast(response.message || '检查更新失败', 'error');
    return false;
  }
  paintUpdate(response.data);
  scheduleUpdatePoll(400);
  return true;
}

// 把发布列表里的某个版本设为安装目标（可低于当前版本 = 回退）。
// tag 为空 = 取消指定，回到跟随频道头部。
async function selectReleaseVersion(host, tag) {
  const info = updateInfo || {};
  if (info.state === 'downloading' || info.state === 'applying') {
    toast('更新任务正在执行，完成后再切换版本', 'error');
    return;
  }
  const target = String(tag || '');
  const current = info.current || '';
  if (target) {
    let relation = 'newer';
    if (current) {
      // 与后端同一套比较：优先用列表里给出的 relation，缺失时按字符串兜底
      const item = (info.releases || []).find((entry) => (entry.tag || entry.version) === target);
      relation = (item && item.relation) || 'newer';
    }
    if (relation === 'older') {
      const ok = await confirmDialog({
        title: '回退到 ' + target,
        message: '将把程序回退到 ' + target + '（低于当前版本 v' + current + '）。' +
          '曲库、下载记录与设置不会被改动，但新版本里新增的功能会消失。确认回退吗？',
        okLabel: '回退到此版本',
        danger: true
      });
      if (!ok) return;
    } else if (relation === 'same') {
      const ok = await confirmDialog({
        title: '重装 ' + target,
        message: '将以同一版本重新覆盖程序文件并重启服务，用于修复文件损坏。确认继续吗？',
        okLabel: '重装',
        danger: false
      });
      if (!ok) return;
    }
  }
  const response = await api('POST', '/music/update/select', {tag: target});
  if (response.code !== 0) {
    toast(response.message || '选择版本失败', 'error');
    return;
  }
  paintUpdate(response.data);
  const latest = response.data && response.data.latest ? ' v' + response.data.latest : '';
  toast(target ? '已选定安装版本' + latest + '，点「下载更新」开始' : '已取消指定版本，回到频道最新版', 'ok');
  if (target) {
    // 选完把视线拉回当前版本卡，下载按钮在那里
    const hero = $('.version-hero', host);
    if (hero && hero.scrollIntoView) hero.scrollIntoView({block: 'center', behavior: 'smooth'});
  }
}

// 切换下载源：落盘设置 → 带 source 重新检查 → 用返回的 status 确认服务端真的接受了。
// 旧服务端不认识 update_source，会「静默成功」但仍显示 GitHub，这里必须回读校验。
async function switchSource(host, source) {
  if (updateInfo && (updateInfo.state === 'downloading' || updateInfo.state === 'applying')) {
    toast('更新任务正在执行，完成后再切换下载源', 'error');
    return;
  }
  // updateInfo 还没拿到时先放行（末尾会用 status.source 复核），只有明确拿到旧格式状态才拦
  if (updateInfo && !serverSupportsSource(updateInfo)) {
    toast('当前服务端版本过旧，不支持切换下载源；请更新程序到 v0.13.1 及以上并重启服务', 'error');
    return;
  }
  const saved = await saveSettings({update_source: source});
  if (!saved || saved.code !== 0) {
    toast('保存下载源设置失败', 'error');
    return;
  }
  await triggerCheck(host, '', false, source);
  if (updateInfo && updateInfo.source === source) {
    toast('已切换到 ' + sourceLabel(source, updateInfo) + ' 下载源，正在检查…', 'ok');
  } else {
    toast('切换未生效：服务端可能仍是旧版本，请更新程序后重试', 'error');
  }
}

function bindVersionPage(host) {
  updateHost = host;
  const check = $('#update-check', host);
  const download = $('#update-download', host);
  const apply = $('#update-apply', host);
  const page = $('#update-page', host);
  if (!check) return;

  check.addEventListener('click', () => triggerCheck(host));

  // 自动检测更新开关：落盘并立即启停全局后台检测
  const autoCheck = $('#update-auto-check', host);
  if (autoCheck) {
    autoCheck.addEventListener('change', async () => {
      const value = autoCheck.checked;
      const result = await saveSettings({update_auto_check: value});
      if (result && result.code === 0) {
        toast(value ? '已开启自动检测更新，发现新版本会自动推送提醒' : '已关闭自动检测更新', 'ok');
        setUpdateWatchEnabled(value, {force: value});
        if (value) requestUpdateCheck(true);
      } else {
        autoCheck.checked = !value;
        toast('保存自动检测更新设置失败', 'error');
      }
    });
  }

  // 订阅档位切换：先落盘设置，再按新档位检查（避免刷新页面后回到旧档位）
  $$('[data-channel]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const channel = button.dataset.channel;
      if (updateInfo && updateInfo.channel === channel) {
        triggerCheck(host);
        return;
      }
      if (updateInfo && (updateInfo.state === 'downloading' || updateInfo.state === 'applying')) {
        toast('更新任务正在执行，完成后再切换频道', 'error');
        return;
      }
      const saved = await saveSettings({update_channel: channel});
      if (!saved || saved.code !== 0) {
        toast('保存频道设置失败', 'error');
        return;
      }
      paintChannels(updateInfo ? Object.assign({}, updateInfo, {channel}) : {channel, channels: []});
      toast('已切换到「' + channelLabel(channel) + '」订阅，正在检查…', 'ok');
      await triggerCheck(host, channel, true);
    });
  });

  if (download) {
    download.addEventListener('click', async () => {
      download.disabled = true;
      const response = await api('POST', '/music/update/download', {});
      download.disabled = false;
      if (response.code !== 0) {
        toast(response.message || '下载更新失败', 'error');
        return;
      }
      paintUpdate(response.data);
      scheduleUpdatePoll(400);
    });
  }

  if (apply) {
    apply.addEventListener('click', async () => {
      const target = updateInfo && updateInfo.latest ? ' v' + updateInfo.latest : '';
      const source = updateInfo ? sourceLabel(updateInfo.source || 'github', updateInfo) : '';
      const rollback = !!(updateInfo && updateInfo.downgrade);
      const ok = await confirmDialog({
        title: (rollback ? '回退到' : '安装更新') + target,
        message: '将解压来自 ' + source + ' 的更新包、覆盖程序文件并重启服务。' +
          '曲库、下载记录与设置不会被改动。' + (rollback ? '本次为版本回退（低于当前版本）。' : '') +
          '确认继续吗？',
        okLabel: rollback ? '回退并重启' : '更新并重启',
        danger: true
      });
      if (!ok) return;
      apply.disabled = true;
      const response = await api('POST', '/music/update/apply', {confirm: 'UPDATE'});
      if (response.code !== 0) {
        apply.disabled = false;
        toast(response.message || '应用更新失败', 'error');
        return;
      }
      paintUpdate(response.data);
      toast('更新已开始，服务正在重启…', 'ok');
      if (typeof stopPlayback === 'function') stopPlayback();
      waitForUpdateRestart(host);
    });
  }

  // 取消自动安装倒计时：包仍留着，之后随时可以手动「立即更新并重启」
  const cancelAuto = $('#update-cancel-auto', host);
  if (cancelAuto) {
    cancelAuto.addEventListener('click', async () => {
      cancelAuto.disabled = true;
      const response = await api('POST', '/music/update/cancel_auto_apply', {});
      cancelAuto.disabled = false;
      if (response.code === 0) {
        toast('已取消自动安装；更新包已就绪，可随时手动「立即更新并重启」', 'ok');
        paintUpdate(response.data);
      } else {
        toast(response.message || '取消自动安装失败', 'error');
      }
    });
  }

  if (page) {
    page.addEventListener('click', () => {
      const url = (updateInfo && updateInfo.page_url) || page.dataset.pageUrl;
      if (url) window.open(url, '_blank', 'noopener');
    });
  }

  // 取消指定版本：回到「跟随频道头部」
  const clearSelect = $('#update-clear-select', host);
  if (clearSelect) {
    clearSelect.addEventListener('click', async () => {
      clearSelect.disabled = true;
      await selectReleaseVersion(host, '');
      clearSelect.disabled = false;
    });
  }

  // 下载源卡片：点一下切源并重新检查（两个源的发布列表不混用）
  $$('[data-source]', host).forEach((button) => {
    button.addEventListener('click', () => {
      const source = button.dataset.source;
      if (updateInfo && updateInfo.source === source) {
        triggerCheck(host);
        return;
      }
      switchSource(host, source);
    });
  });

  // 下载源下拉（保存到 settings.json 的 update_source，与卡片等价）
  const sourceSelect = $('#update-source', host);
  if (sourceSelect) {
    sourceSelect.value = (state.settings && state.settings.update_source) || (updateInfo && updateInfo.source) || 'github';
    sourceSelect.addEventListener('change', () => switchSource(host, sourceSelect.value));
  }

  // 仓库配置：默认折叠，点「修改仓库配置」才展开（避免平时误改仓库地址）
  const repoBody = $('#repo-config-body', host);
  const repoToggle = $('#repo-config-toggle', host);
  const repoInput = $('#update-repo', host);
  const giteeInput = $('#update-gitee-repo', host);
  if (repoBody && repoToggle) {
    repoToggle.addEventListener('click', () => {
      const open = repoBody.style.display !== 'none';
      repoBody.style.display = open ? 'none' : '';
      const label = $('#repo-config-toggle-label', host);
      if (label) label.textContent = open ? '修改仓库配置' : '收起仓库配置';
      if (!open) {
        // 设置里还没存过仓库时（老 settings.json）用当前生效值兜底，避免输入框一片空白
        const info = updateInfo || {};
        if (repoInput && !repoInput.value) repoInput.value = info.repo || '';
        if (giteeInput && !giteeInput.value) giteeInput.value = info.gitee_repo || '';
      }
    });
  }
  if (repoInput && giteeInput) {
    const saveRepos = async () => {
      const gh = repoInput.value.trim();
      const ge = giteeInput.value.trim();
      if (!gh || !ge) {
        toast('两个仓库都要填，形如 owner/name', 'error');
        return;
      }
      if (gh.indexOf('/') < 0 || ge.indexOf('/') < 0) {
        toast('仓库地址要写成 owner/name（斜杠前是用户名）', 'error');
        return;
      }
      const saved = await saveSettings({update_repo: gh, update_gitee_repo: ge});
      if (!saved || saved.code !== 0) {
        toast('保存仓库配置失败，请检查格式', 'error');
        return;
      }
      toast('仓库已更新，正在用新仓库重新检查…', 'ok');
      await triggerCheck(host);
    };
    const saveBtn = $('#repo-config-save', host);
    if (saveBtn) saveBtn.addEventListener('click', saveRepos);
    [repoInput, giteeInput].forEach((input) => {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); saveRepos(); }
      });
    });
    // 恢复默认：用后端给的构建期默认仓库（宏值），不是前端硬编码
    const resetBtn = $('#repo-config-reset', host);
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        const info = updateInfo || {};
        const gh = info.repo_default;
        const ge = info.gitee_repo_default;
        if (!gh || !ge) {
          toast('还没拿到默认仓库信息，请先刷新状态', 'error');
          return;
        }
        const saved = await saveSettings({update_repo: gh, update_gitee_repo: ge});
        if (!saved || saved.code !== 0) {
          toast('恢复默认失败', 'error');
          return;
        }
        repoInput.value = gh;
        giteeInput.value = ge;
        toast('已恢复默认仓库，正在重新检查…', 'ok');
        await triggerCheck(host);
      });
    }
  }

  // 下载线程数（保存到 settings.json 的 update_threads，后端每次下载时读取）
  const threadsSelect = $('#update-threads', host);
  if (threadsSelect) {
    threadsSelect.value = String((state.settings && state.settings.update_threads) || 4);
    threadsSelect.addEventListener('change', async () => {
      const value = Number(threadsSelect.value) || 4;
      const result = await saveSettings({update_threads: value});
      if (result && result.code === 0) {
        toast('下载线程数已设为 ' + value, 'ok');
        const data = await fetchUpdate();
        if (data) paintUpdate(data);
      } else {
        toast('保存下载线程数失败', 'error');
      }
    });
  }

  // 下载后自动安装（保存到 settings.json 的 update_auto_apply，后端下载完成时读取）
  const autoApply = $('#update-auto-apply', host);
  if (autoApply) {
    autoApply.addEventListener('change', async () => {
      const value = autoApply.checked;
      const result = await saveSettings({update_auto_apply: value});
      if (result && result.code === 0) {
        toast(value ? '已开启：下载完成后自动安装并重启' : '已关闭：下载完成后不再自动安装', 'ok');
        if (!value) {
          // 设置同步有延迟，先直接把倒计时掐掉，避免关掉开关后仍被重启
          await api('POST', '/music/update/cancel_auto_apply', {});
        }
        const data = await fetchUpdate();
        if (data) paintUpdate(data);
      } else {
        autoApply.checked = !value;
        toast('保存自动安装设置失败', 'error');
      }
    });
  }

  fetchUpdate().then((data) => {
    if (!data) return;
    paintUpdate(data);
    if (data.state === 'checking' || data.state === 'downloading' ||
        (data.state === 'downloaded' && data.auto_apply_in)) {
      scheduleUpdatePoll(400);
      return;
    }
    if (data.state === 'applying') {
      // 刷新页面时更新可能已在安装中：直接进入等待重启
      if (typeof stopPlayback === 'function') stopPlayback();
      waitForUpdateRestart(host);
      return;
    }
    if (data.state === 'idle' && !updateAutoChecked) {
      updateAutoChecked = true;
      triggerCheck(host);
    }
  });
}

// ---------------------------------------------------------------- 安卓 / 其它宿主
// 服务端在 Android 上编译时没有 UpdateService（进程换不掉自己的安装包），/music/update
// 会回 mode=external：检查、下载、安装都交给壳程序（Java + 系统下载器 + 系统安装器）做，
// 结果通过 window.RadMusicUpdate.* 回到这里。没有壳的宿主（比如手机浏览器）是 mode=manual。
const UPDATE_MODE_EXTERNAL = 'external';
const UPDATE_MODE_MANUAL = 'manual';
let androidUpdateInfo = null;

function androidBridge() {
  const bridge = typeof window !== 'undefined' ? window.RadMusicNative : null;
  return bridge && typeof bridge.updateCheck === 'function' ? bridge : null;
}

// 页面没挂载时（切换走了标签页）也要能安全吞掉回调
function ensureUpdateBridge() {
  if (typeof window === 'undefined') return;
  window.RadMusicUpdate = {
    onCheckResult(json) { androidUpdateChecked(json); },
    onProgress(percent, text) { androidUpdateProgress(percent, text); },
    onDownloadDone(json) { androidUpdateDownloaded(json); }
  };
}

function setAndroidText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function androidProgress(percent) {
  const wrap = document.getElementById('android-update-progress');
  if (wrap) wrap.style.display = 'flex';
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const bar = document.getElementById('android-update-bar');
  if (bar) bar.style.width = clamped + '%';
  setAndroidText('android-update-percent', Math.round(clamped) + '%');
}

// 安卓（以及不支持应用内更新的宿主）的版本页：当前版本 + 检查 + 下载 + 安装
function androidVersionPage(data) {
  const manual = (data.mode || '') === UPDATE_MODE_MANUAL;
  const current = data.current || '未知';
  const hint = manual
    ? '这个客户端不负责更新：安装包请到发布页手动下载安装。'
    : '更新包（APK）交给系统安装器安装：先下载，再按系统提示覆盖安装。曲库、下载记录与设置都不受影响。';
  return '<div class="set-card"><h4>当前版本</h4>' +
    '<p class="hint">' + hint + '</p>' +
    '<div class="version-hero">' +
      '<div class="version-hero-main">' +
        '<span class="version-number" id="android-update-current">v' + esc(current) + '</span>' +
        '<span class="version-badge">' + esc(channelLabel(data.build_channel || 'release')) + '</span>' +
      '</div>' +
      '<div class="version-hero-sub" id="android-update-sub">尚未检查更新</div>' +
    '</div>' +
    '<dl class="kv" style="margin-top:12px">' +
      '<dt>选中频道</dt><dd id="android-update-channel">' + esc(channelLabel(data.channel || 'release')) + '</dd>' +
      '<dt>最新版本</dt><dd id="android-update-latest">—</dd>' +
      '<dt>下载源</dt><dd id="android-update-source">' + esc(sourceLabel(data.source || 'github', data)) + '</dd>' +
      '<dt>更新状态</dt><dd id="android-update-state">尚未检查</dd>' +
      '<dt>安装包</dt><dd id="android-update-asset">—</dd>' +
    '</dl>' +
    '<div id="android-update-progress" style="display:none;align-items:center;gap:10px;margin-top:12px">' +
      '<div style="flex:1 1 auto;height:6px;border-radius:999px;' +
        'background:var(--md-surface-container-highest);overflow:hidden">' +
        '<i id="android-update-bar" style="display:block;height:100%;width:0%;background:var(--md-primary);' +
        'transition:width .2s"></i>' +
      '</div>' +
      '<span id="android-update-percent" class="note mono" style="flex:none;min-width:52px;text-align:right">0%</span>' +
    '</div>' +
    '<div class="row" style="gap:10px;margin-top:12px;flex-wrap:wrap">' +
      (manual ? '' :
        '<button class="btn" id="android-update-check">' + icon('refresh', 16) + '检查新版本</button>' +
        '<button class="btn primary" id="android-update-install" style="display:none">' + icon('download', 16) +
          '<span id="android-update-install-label">下载并安装</span></button>' +
        '<button class="btn" id="android-update-open" style="display:none">' + icon('check', 16) +
          '<span id="android-update-open-label">继续安装</span></button>') +
      '<button class="btn ghost" id="android-update-page">' + icon('link', 16) +
        '<span id="android-update-page-label">在 GitHub 查看</span></button>' +
    '</div>' +
    '<p class="note" id="android-update-notes" style="display:none;white-space:pre-wrap;max-height:180px;' +
      'overflow:auto;margin-top:10px;font-size:11.5px"></p>' +
    '<p class="note" id="android-update-hint" style="display:none;color:var(--md-error);margin-top:8px"></p>' +
    '</div>' +
    androidChannelCard(data) +
    androidSourceCard(data);
}

// 安卓壳里也要能切频道/下载源：壳只负责下载与调系统安装器，
// 「盯哪个频道、从哪个源查」仍然由服务端的设置决定，所以这里改完要写回设置。
function androidChannelCard(data) {
  const selected = data.channel || 'release';
  return '<div class="set-card"><h4>更新频道</h4>' +
    '<p class="hint">只从所选频道的发布里找安卓安装包。开发版/金丝雀可能比当前构建更旧，' +
      '这属于正常回退，安装后曲库与设置不受影响。</p>' +
    '<div class="version-channels" id="android-update-channels">' +
      UPDATE_CHANNELS.map((channel) => {
        const on = channel.id === selected;
        return '<button class="version-channel' + (on ? ' active' : '') +
          '" data-android-channel="' + channel.id + '">' +
          '<span class="vc-head"><strong>' + esc(channel.name) + '</strong>' +
          '<span class="tag mono">' + channel.id + '</span></span>' +
          '<span class="vc-desc">' + esc(channel.desc) + '</span>' +
          '<span class="vc-meta">' + (on ? '当前选择' : '点击切换') + '</span>' +
        '</button>';
      }).join('') +
    '</div></div>';
}

function androidSourceCard(data) {
  const selected = data.source || 'github';
  return '<div class="set-card"><h4>下载源</h4>' +
    '<p class="hint">检查更新和下载安装包都走所选的源。GitHub 更新更及时，' +
      '国内连不上 GitHub API 时切到 Gitee 镜像。</p>' +
    '<div class="version-sources" id="android-update-sources">' +
      UPDATE_SOURCES.map((source) => {
        const on = source.id === selected;
        return '<button class="version-source' + (on ? ' active' : '') +
          '" data-android-source="' + source.id + '">' +
          '<span class="vc-head"><strong>' + esc(source.name) + '</strong>' +
          '<span class="tag mono">' + source.id + '</span></span>' +
          '<span class="vc-desc">' + esc(source.desc) + '</span>' +
        '</button>';
      }).join('') +
    '</div></div>';
}

// channel 存在设置里，切换频道后回到本页会用新值重新检查
function androidReleaseUrl(repo) {
  return 'https://github.com/' + (repo || 'zbl201054/rad-music') + '/releases';
}

// 切频道/换源之后，上一次「发现新版本」的结论就作废了，先把结果区清干净
function resetAndroidUpdateResult() {
  androidUpdateInfo = null;
  const install = document.getElementById('android-update-install');
  const open = document.getElementById('android-update-open');
  const notes = document.getElementById('android-update-notes');
  const hint = document.getElementById('android-update-hint');
  if (install) {
    install.disabled = false;
    install.style.display = 'none';
    setAndroidText('android-update-install-label', '下载并安装');
  }
  if (open) open.style.display = 'none';
  if (notes) { notes.style.display = 'none'; notes.textContent = ''; }
  if (hint) hint.style.display = 'none';
  setAndroidText('android-update-latest', '—');
  setAndroidText('android-update-asset', '—');
  setAndroidText('android-update-sub', '尚未检查更新');
  setAndroidText('android-update-state', '尚未检查');
}

function bindAndroidVersionPage(host, data) {
  ensureUpdateBridge();
  const bridge = androidBridge();
  const repo = (state.settings && state.settings.update_repo) || data.repo || '';
  const gitee = (state.settings && state.settings.update_gitee_repo) || data.gitee_repo || '';
  let channel = (state.settings && state.settings.update_channel) || data.channel || 'release';
  let source = (state.settings && state.settings.update_source) || data.source || 'github';

  const check = $('#android-update-check', host);
  const install = $('#android-update-install', host);
  const open = $('#android-update-open', host);
  const page = $('#android-update-page', host);
  if (page) {
    page.addEventListener('click', () => window.open(androidReleaseUrl(repo), '_blank'));
  }
  if (check) {
    check.addEventListener('click', () => {
      if (!bridge) {
        toast('当前客户端不支持应用内检查更新，请到发布页手动下载', 'error');
        return;
      }
      check.disabled = true;
      setAndroidText('android-update-state', '正在检查…');
      setAndroidText('android-update-sub', '正在获取发布信息…');
      bridge.updateCheck(repo, gitee, channel, source);
    });
  }
  if (install) {
    install.addEventListener('click', () => {
      if (!bridge || !androidUpdateInfo || !androidUpdateInfo.url) return;
      install.disabled = true;
      setAndroidText('android-update-state', '正在下载…');
      setAndroidText('android-update-install-label', '下载中…');
      androidProgress(0);
      bridge.updateInstall(androidUpdateInfo.url, androidUpdateInfo.asset_name || '',
        androidUpdateInfo.latest || '');
    });
  }
  if (open) {
    open.addEventListener('click', () => {
      if (bridge) bridge.updateInstallNow();
    });
  }

  const channelHost = document.getElementById('android-update-channels');
  if (channelHost) {
    channelHost.querySelectorAll('[data-android-channel]').forEach((button) => {
      button.addEventListener('click', async () => {
        const next = button.dataset.androidChannel;
        if (!next || next === channel) return;
        channel = next;
        channelHost.querySelectorAll('[data-android-channel]').forEach((item) => {
          const on = item.dataset.androidChannel === next;
          item.classList.toggle('active', on);
          const meta = item.querySelector('.vc-meta');
          if (meta) meta.textContent = on ? '当前选择' : '点击切换';
        });
        setAndroidText('android-update-channel', channelLabel(channel));
        resetAndroidUpdateResult();
        try {
          await saveSettings({update_channel: channel});
        } catch (error) {
          // 设置没存上也不影响这次检查，只是下次打开会回到旧频道
        }
        if (!bridge) return;
        setAndroidText('android-update-state', '正在检查…');
        setAndroidText('android-update-sub', '已切到' + channelLabel(channel) + '，正在获取发布信息…');
        bridge.updateCheck(repo, gitee, channel, source);
      });
    });
  }

  const sourceHost = document.getElementById('android-update-sources');
  if (sourceHost) {
    sourceHost.querySelectorAll('[data-android-source]').forEach((button) => {
      button.addEventListener('click', async () => {
        const next = button.dataset.androidSource;
        if (!next || next === source) return;
        source = next;
        sourceHost.querySelectorAll('[data-android-source]').forEach((item) => {
          item.classList.toggle('active', item.dataset.androidSource === next);
        });
        setAndroidText('android-update-source', sourceLabel(source, data));
        resetAndroidUpdateResult();
        try {
          await saveSettings({update_source: source});
        } catch (error) {
          // 同上：保存失败不阻断本次检查
        }
        if (!bridge) return;
        setAndroidText('android-update-state', '正在检查…');
        setAndroidText('android-update-sub', '已切到 ' + sourceLabel(source, data) + '，正在获取发布信息…');
        bridge.updateCheck(repo, gitee, channel, source);
      });
    });
  }
}

function androidUpdateChecked(json) {
  let info = null;
  try { info = typeof json === 'string' ? JSON.parse(json) : json; } catch (error) { info = null; }
  const check = document.getElementById('android-update-check');
  if (check) check.disabled = false;
  const hint = document.getElementById('android-update-hint');
  if (!info || !info.ok) {
    const message = (info && info.error) || '检查更新失败';
    setAndroidText('android-update-state', '检查失败');
    setAndroidText('android-update-sub', message);
    if (hint) { hint.style.display = ''; hint.textContent = message; }
    return;
  }
  androidUpdateInfo = info;
  if (hint) hint.style.display = 'none';
  setAndroidText('android-update-latest', info.latest ? 'v' + info.latest : '—');
  setAndroidText('android-update-source', sourceLabel(info.source || 'github', info));
  setAndroidText('android-update-asset',
    info.asset_name ? info.asset_name + (info.size ? ' · ' + fmtBytes(info.size) : '') : '无本平台安装包');
  const install = document.getElementById('android-update-install');
  const open = document.getElementById('android-update-open');
  const notes = document.getElementById('android-update-notes');
  const pageLabel = document.getElementById('android-update-page-label');
  if (pageLabel) pageLabel.textContent = '在 ' + sourceLabel(info.source || 'github', info) + ' 查看';
  if (notes) {
    const summary = releaseNotesSummary(info.notes, 1200);
    notes.style.display = summary ? '' : 'none';
    notes.textContent = summary;
  }
  if (info.has_update) {
    setAndroidText('android-update-sub', '可更新到 v' + (info.latest || '') +
      '（' + channelLabel(info.channel || 'release') + '）');
    if (info.url) {
      setAndroidText('android-update-state', '发现新版本 v' + (info.latest || ''));
      if (install) { install.style.display = ''; install.disabled = false; }
    } else {
      setAndroidText('android-update-state', '该版本没有安卓安装包');
      if (install) install.style.display = 'none';
      if (open) open.style.display = 'none';
    }
  } else {
    setAndroidText('android-update-state', '已是最新版本');
    setAndroidText('android-update-sub', '当前已是最新：v' + (info.latest || info.current || ''));
    if (install) install.style.display = 'none';
  }
}

function androidUpdateProgress(percent, text) {
  androidProgress(percent);
  if (text) setAndroidText('android-update-state', text);
}

function androidUpdateDownloaded(json) {
  let result = null;
  try { result = typeof json === 'string' ? JSON.parse(json) : json; } catch (error) { result = null; }
  const install = document.getElementById('android-update-install');
  const open = document.getElementById('android-update-open');
  const hint = document.getElementById('android-update-hint');
  if (install) { install.disabled = false; install.style.display = 'none'; }
  if (result && result.ok) {
    androidProgress(100);
    setAndroidText('android-update-state', '下载完成');
    setAndroidText('android-update-sub', '正在打开系统安装器，按提示安装后应用会重启到新版本。');
    if (hint) hint.style.display = 'none';
    if (open) open.style.display = '';
    const bridge = androidBridge();
    // 安装权限（安装未知应用）由壳程序弹窗引导，这里不重复判断
    if (bridge && typeof bridge.updateInstallNow === 'function') bridge.updateInstallNow();
    return;
  }
  const message = (result && result.error) || '下载失败';
  setAndroidText('android-update-state', '下载失败');
  setAndroidText('android-update-sub', message);
  if (hint) { hint.style.display = ''; hint.textContent = message; }
  if (install) install.style.display = '';
}

// ---------------------------------------------------------------- 版本页
async function renderVersion(host) {
  const data = await fetchUpdate().catch(() => null);
  const mode = (data && data.mode) || 'self';
  if (mode === UPDATE_MODE_EXTERNAL || mode === UPDATE_MODE_MANUAL) {
    // 安卓壳 / 其它宿主：没有服务端更新服务，改用壳程序的下载与系统安装器
    host.innerHTML = androidVersionPage(data || {});
    bindAndroidVersionPage(host, data || {});
    return;
  }
  host.innerHTML = versionHeroCard() + sourceCard() + channelCard() + autoCheckCard() + releaseListCard() +
    updateSettingsCard() + repoConfigCard();
  bindVersionPage(host);
}

// 关于页用的精简版本卡：只报版本号与状态，详细内容引到「版本」页
function versionSummaryCard(data) {
  const info = data || {};
  const current = info.current || '未知';
  const channel = info.build_channel || 'release';
  const state = updateStateText(info);
  const latest = info.latest ? 'v' + info.latest : '—';
  // 安卓壳 / 其它宿主没有服务端更新服务，状态文案要说明「谁负责更新」
  const mode = info.mode || 'self';
  const stateText = mode === UPDATE_MODE_EXTERNAL ? '由应用自己检查并调用系统安装器'
    : mode === UPDATE_MODE_MANUAL ? '当前宿主不支持应用内更新，请到发布页手动下载'
      : (info.state && info.state !== 'idle' ? state : '尚未检查');
  return card('版本', '当前运行版本与更新状态；频道切换与发布历史在「版本」页。',
    '<dl class="kv">' +
      '<dt>当前版本</dt><dd>v' + esc(current) + '（' + esc(channelLabel(channel)) + '）</dd>' +
      '<dt>选中频道</dt><dd>' + esc(channelLabel(info.channel || 'release')) + '</dd>' +
      '<dt>该频道最新</dt><dd>' + esc(latest) + '</dd>' +
      '<dt>更新状态</dt><dd>' + esc(stateText) + '</dd>' +
    '</dl>' +
    '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn primary" id="about-version">' + icon('sparkles', 16) + '打开版本页</button>' +
    '</div>');
}

// ---------------------------------------------------------------- 关于 / API

// 项目介绍卡：定位、技术栈、版本与仓库入口（关于页的门面，别只留一堆 kv）
function projectIntroCard(info) {
  const version = (info && info.current) || state.version || '—';
  return card('关于项目', '本地文件 + 在线音源，一套界面统一播放。',
    '<p class="note" style="line-height:1.75">Rad Music 是一个「自带后端」的自托管音乐库：' +
    '服务端用 C++17 写成、零第三方依赖（不含 ffmpeg 这类外部工具），前端是原生 JS 无框架页面，' +
    '音源以独立进程插件的形式接入。桌面安装包、网页版与安卓 APK 共用同一套界面、同一份曲库目录格式，' +
    '曲库可以整目录拷走、备份和迁移。</p>' +
    '<dl class="kv">' +
      '<dt>当前版本</dt><dd>v' + esc(version) + '</dd>' +
      '<dt>技术栈</dt><dd>C++17 零依赖服务端 · 原生 JS（无框架）· Python / Java 音源插件 · ffmpeg 转码</dd>' +
      '<dt>能力</dt><dd>多音源搜索与折叠 · 歌单 / 专辑 / MV · 无损与 Hi-Res · 动态壁纸与皮肤 · 均衡器 · 备份迁移</dd>' +
      '<dt>许可</dt><dd>开源，具体条款见仓库 LICENSE</dd>' +
    '</dl>' +
    '<div class="row" style="gap:10px;margin-top:12px;flex-wrap:wrap">' +
      '<button class="btn primary" data-about-link="https://radmusic.pages.dev/">' +
        icon('globe', 16) + '项目官网</button>' +
      '<button class="btn" data-about-link="https://github.com/zbl201054/rad-music">' +
        icon('link', 16) + 'GitHub 仓库</button>' +
      '<button class="btn" data-about-link="https://gitee.com/bolin2010/rad-music">' + icon('link', 16) + 'Gitee 镜像</button>' +
      '<button class="btn ghost" data-about-link="https://github.com/zbl201054/rad-music/releases">' + icon('download', 16) + '发布页</button>' +
    '</div>');
}

// 开发者卡：作者、博客与反馈入口
function developerCard() {
  return card('开发者', '项目由个人维护，欢迎反馈与共建。',
    '<div class="row" style="gap:12px;margin-bottom:8px">' +
      '<div class="pl-art" style="width:46px;height:46px;border-radius:14px;display:flex;align-items:center;justify-content:center;' +
        'background:var(--accent);color:var(--accent-contrast);font-weight:700;font-size:18px">B</div>' +
      '<div class="col" style="gap:2px;min-width:0">' +
        '<strong style="font-size:14px">Bolin</strong>' +
        '<span class="note">独立开发者 · Rad Music 作者</span>' +
      '</div>' +
    '</div>' +
    '<p class="note" style="line-height:1.75">服务端、Web 界面、桌面壳与安卓端都由我维护，' +
    '插件的协议和实现也在这里持续迭代。用着有问题、想要新功能，直接开 Issue 或到博客留言即可。</p>' +
    '<div class="row" style="gap:10px;margin-top:12px;flex-wrap:wrap">' +
      '<button class="btn" data-about-link="https://zengbolin.wordpress.com">' + icon('globe', 16) + '博客</button>' +
      '<button class="btn ghost" data-about-link="https://github.com/zbl201054">' + icon('link', 16) + 'GitHub 主页</button>' +
      '<button class="btn ghost" data-about-link="https://github.com/zbl201054/rad-music/issues">' + icon('warning', 16) + '反馈问题</button>' +
    '</div>' +
    '<p class="note" style="margin-top:10px">官网：radmusic.pages.dev　·　博客：zengbolin.wordpress.com　·　仓库：github.com/zbl201054/rad-music　·　镜像：gitee.com/bolin2010/rad-music</p>');
}

async function renderAbout(host, root) {
  const [pluginsResult, qualityResult, cacheResult, updateResult] = await Promise.all([
    api('GET', '/music/plugins'),
    api('GET', '/music/quality'),
    api('GET', '/music/cache'),
    fetchUpdate()
  ]);
  const pluginCount = (pluginsResult.code === 0 && pluginsResult.data && pluginsResult.data.plugins || []).length;
  const sourceCount = (qualityResult.code === 0 && qualityResult.data && qualityResult.data.sources || []).length;
  const cacheSize = (cacheResult.code === 0 && cacheResult.data && cacheResult.data.usage_bytes) || 0;
  host.innerHTML =
    versionSummaryCard(updateResult) +
    projectIntroCard(updateResult) +
    developerCard() +
    card('Rad Music', '纯前端 + C++17 零依赖服务端的音乐库应用。',
      '<dl class="kv">' +
        '<dt>连接地址</dt><dd>' + esc(location.origin) + '</dd>' +
        '<dt>连接状态</dt><dd id="about-conn">' + (state.conn === 'ok' ? '已连接' : '未知') + '</dd>' +
        '<dt>插件数量</dt><dd>' + pluginCount + '</dd>' +
        '<dt>音源数量</dt><dd>' + sourceCount + '</dd>' +
        '<dt>缓存占用</dt><dd>' + fmtBytes(cacheSize) + '</dd>' +
        '<dt>曲库数量</dt><dd>' + state.library.length + ' 首</dd>' +
      '</dl>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn" id="about-ping">' + icon('refresh', 16) + '重新检测连接</button>' +
      '<button class="btn ghost" id="about-reload-lib">' + icon('library', 16) + '刷新曲库</button></div>') +
    card('服务控制', '重启宿主进程：会断开当前连接，浏览器会重连到新进程。',
      '<p class="note">如果新进程能正常监听，新页面加载完成后会自动重新建立连接。</p>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn" id="about-restart">' + icon('refresh', 16) + '重启宿主服务</button>' +
      '<span id="about-restart-state" class="note"></span></div>' +
      '<div class="divider"></div>' +
      '<p class="note">关闭宿主进程：radmusic_server 会完全退出且<strong>不会自动拉起</strong>，浏览器随即掉线。再次使用需手动启动（守护进程 / 服务 / 命令行）。</p>' +
      '<div class="row" style="gap:10px;margin-top:12px">' +
      '<button class="btn danger" id="about-shutdown">' + icon('stop', 16) + '关闭服务</button>' +
      '<span id="about-shutdown-state" class="note"></span></div>') +
    card('API 工具', '直接调用 API 做诊断。',
      '<div class="field-grid">' +
        '<label>verify sha<input type="text" id="tool-sha" placeholder="64 位 sha" /></label>' +
        '<label>password<input type="text" id="tool-password" placeholder="可选" /></label>' +
      '</div>' +
      '<div class="row" style="gap:10px;margin-top:10px"><button class="btn" id="tool-verify">校验曲目</button></div>' +
      '<div class="divider"></div>' +
      '<div class="field-grid">' +
        '<label>source<input type="text" id="tool-source" placeholder="例如 demo" /></label>' +
        '<label>op<input type="text" id="tool-op" placeholder="例如 get_lyric" /></label>' +
      '</div>' +
      '<label class="col" style="gap:6px;margin-top:10px"><span class="note">params（JSON 对象，可空）</span>' +
      '<textarea id="tool-params" style="min-height:80px" placeholder=\'{"id":"track-1"}\'></textarea></label>' +
      '<div class="row" style="gap:10px;margin-top:10px"><button class="btn" id="tool-request">发送 request</button></div>' +
      '<pre class="note mono" id="tool-output" style="white-space:pre-wrap;font-size:11.5px;margin-top:10px"></pre>') +
    card('接口覆盖情况', '前端已接入的 API（详细字段见 api/Readme.md）。',
      '<div class="note" style="line-height:1.9">' +
      ['load', 'start / pause / resume / stop / seek', 'status', 'info', 'verify', 'search', 'request', 'lyric',
        'quality', 'quality/{platform}/{id}', 'cache 全族', 'download 全族', 'import / scan / status / report',
        'library', 'eq / presets', 'dsp / bypass', 'playlist 全族', 'album 全族', 'mv 全族 + search',
        'logs / level', 'settings（新增）', 'plugins（新增）', 'data / purge（新增）', 'restart / shutdown（新增）'].map((item) =>
        '<span class="tag" style="margin:0 6px 6px 0">' + esc(item) + '</span>').join('') +
      '</div>');

  const versionButton = $('#about-version', host);
  if (versionButton) versionButton.addEventListener('click', () => switchTab(root, 'version'));

  // 项目 / 开发者卡里的外链：统一交给系统浏览器（桌面壳里 iframe 内跳转会被 WebView 吞掉）
  $$('[data-about-link]', host).forEach((button) => {
    button.addEventListener('click', () => {
      const url = button.dataset.aboutLink;
      if (url) window.open(url, '_blank', 'noopener');
    });
  });

  $('#about-ping', host).addEventListener('click', async () => {
    const status = await refreshConnection();
    const conn = $('#about-conn', host);
    if (conn) conn.textContent = status === 'ok' ? '已连接' : '连接失败';
    toast(status === 'ok' ? '服务器在线' : '无法连接服务器', status === 'ok' ? 'ok' : 'error');
  });
  $('#about-reload-lib', host).addEventListener('click', async () => {
    await loadLibrary(true);
    toast('曲库已刷新（' + state.library.length + ' 首）', 'ok');
  });
  $('#tool-verify', host).addEventListener('click', async () => {
    const sha = String($('#tool-sha', host).value || '').trim();
    if (!sha) { toast('请输入 sha'); return; }
    const response = await api('POST', '/music/verify', {sha, password: String($('#tool-password', host).value || '')});
    $('#tool-output', host).textContent = JSON.stringify(response, null, 2);
  });
  $('#tool-request', host).addEventListener('click', async () => {
    const source = String($('#tool-source', host).value || '').trim();
    const op = String($('#tool-op', host).value || '').trim();
    if (!source || !op) { toast('请填写 source 与 op'); return; }
    let params = {};
    const text = String($('#tool-params', host).value || '').trim();
    if (text) {
      try { params = JSON.parse(text); } catch (error) { toast('params 不是合法 JSON', 'error'); return; }
    }
    const response = await api('POST', '/music/request', {source, op, params});
    $('#tool-output', host).textContent = JSON.stringify(response, null, 2);
  });
  // 重启宿主（POST /music/restart）
  const restartButton = $('#about-restart', host);
  if (restartButton) {
    restartButton.addEventListener('click', async () => {
      if (!(await confirmDialog({
        title: '重启宿主服务',
        message: '会让当前 radmusic_server 退出并重新拉起。浏览器与播放队列会短暂中断，确认继续吗？',
        okLabel: '重启',
        danger: true
      }))) return;
      restartButton.disabled = true;
      const state = $('#about-restart-state', host);
      if (state) state.textContent = '正在重启…';
      try {
        const response = await fetch(location.origin + '/music/restart', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({confirm: 'RESTART'})
        });
        const json = await response.json().catch(() => ({code: -1, message: '响应不是 JSON'}));
        if (json.code === 0) {
          if (state) state.textContent = '已发起重启，正在等待新进程…';
          // 给宿主管道时间：800ms 之后开始 ping 状态，掉线时持续重试直到恢复
          const deadline = Date.now() + 15000;
          const tryStatus = async () => {
            try {
              const resp = await fetch(location.origin + '/music/status', {cache: 'no-store'});
              if (resp.ok) {
                const text = await resp.text();
                if (text && text.length) {
                  if (state) state.textContent = '新进程已就绪，连接已恢复';
                  restartButton.disabled = false;
                  if (typeof refreshConnection === 'function') refreshConnection();
                  return true;
                }
              }
            } catch (e) { /* keep polling */ }
            if (Date.now() > deadline) {
              if (state) state.textContent = '新进程未在 15 秒内就绪，请检查服务端日志';
              restartButton.disabled = false;
              return true;
            }
            return false;
          };
          const tick = async () => {
            if (await tryStatus()) return;
            setTimeout(tick, 500);
          };
          setTimeout(tick, 800);
        } else {
          if (state) state.textContent = '重启失败：' + (json.message || ('错误 ' + json.code));
          restartButton.disabled = false;
          toast('重启失败：' + (json.message || ''), 'error');
        }
      } catch (error) {
        if (state) state.textContent = '重启请求失败：' + (error && error.message ? error.message : String(error));
        restartButton.disabled = false;
      }
    });
  }
  // 关闭宿主（POST /music/shutdown）：进程退出且不重连，网络错误可能是关闭成功的表现
  const shutdownButton = $('#about-shutdown', host);
  if (shutdownButton) {
    shutdownButton.addEventListener('click', async () => {
      if (!(await confirmDialog({
        title: '关闭服务',
        message: '会让 radmusic_server 完全退出且不会自动拉起，浏览器随即掉线。确认继续吗？',
        okLabel: '关闭',
        danger: true
      }))) return;
      shutdownButton.disabled = true;
      const state = $('#about-shutdown-state', host);
      if (state) state.textContent = '正在关闭…';
      try {
        const response = await fetch(location.origin + '/music/shutdown', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({confirm: 'SHUTDOWN'})
        });
        const json = await response.json().catch(() => ({code: -1, message: '响应不是 JSON'}));
        if (json.code === 0) {
          if (state) state.textContent = '已发起关闭，服务已退出';
          toast('服务已关闭', 'ok');
        } else {
          if (state) state.textContent = '关闭失败：' + (json.message || ('错误 ' + json.code));
          shutdownButton.disabled = false;
          toast('关闭失败：' + (json.message || ''), 'error');
        }
      } catch (error) {
        // 进程可能在响应送达前就退出了，连接断开也算关闭成功
        if (state) state.textContent = '连接已断开（服务可能已关闭）';
        toast('连接已断开（服务可能已关闭）', 'ok');
      }
    });
  }
  // 版本与更新卡片（放在页面最上方，事件绑定必须最后做）
  bindUpdateCard(host);
}

// ---------------------------------------------------------------- 插件详情（独立页面）
// 路由：#settings/plugins/<pluginId>。进入页面时若还有未表态的权限，自动弹 MD3 授权对话框
// （02-Components/dialogs.md：28dp 圆角、24dp 内边距、按钮间距 8dp）。
const PERMISSION_ICONS = {
  network: 'globe', account: 'info', library_read: 'library', library_write: 'library',
  userdata: 'list', filesystem: 'folder', download: 'download', upload: 'upload',
  audio_dsp: 'equalizer', ui: 'sliders', notify: 'warning', open_url: 'link',
  update: 'refresh', shell: 'settings', player: 'play'
};
// 本次会话里已经弹过授权框的插件：用户手动关掉后不再反复打扰（改了权限自然也不会再弹）
const permissionPrompted = new Set();

function pluginAvatarHtml(plugin, kind, extraClass) {
  const src = '/music/plugins/' + encodeURIComponent(plugin.id) + '/icon?t=' + encodeURIComponent(plugin.version || '');
  return '<span class="plugin-avatar' + (extraClass ? ' ' + extraClass : '') + '">' +
    icon((kind && kind.icon) || 'plugin', kind && kind.big ? 24 : 20) +
    '<img src="' + src + '" alt="" data-plugin-icon loading="lazy" />' +
    '</span>';
}

function openPluginDetail(pluginId) {
  const target = '#settings/plugins/' + encodeURIComponent(pluginId);
  if (location.hash === target) return;
  location.hash = target;
}

// 权限授权对话框：一次给这个插件的全部待授权项表态（始终允许 / 仅本次运行 / 拒绝）
function openPermissionPrompt(pluginId, name, pending, onDone) {
  const rows = pending.map((item) =>
    '<div class="perm-prompt-row">' +
      '<span class="perm-icon">' + icon(PERMISSION_ICONS[item.permission] || 'info', 18) + '</span>' +
      '<div><strong>' + esc(item.label || PERMISSION_LABELS[item.permission] || item.permission) + '</strong>' +
      '<span>' + esc(item.permission) + (item.risk ? ' · 风险 ' + esc(item.risk) : '') + '</span></div>' +
    '</div>').join('');
  openModal({
    title: '授予插件权限',
    body: '<div class="perm-prompt">' +
      '<div class="perm-prompt-head">' + icon('warning', 24) +
        '<div><strong>「' + esc(name) + '」请求使用以下能力</strong>' +
        '<p>授权后插件才能调用对应服务；也可以只允许本次运行，或拒绝（被拒绝的请求会返回 1053）。</p></div></div>' +
      rows +
      '<p class="perm-prompt-foot-note">授权随时可以在本页「权限授权」里修改。</p></div>',
    footer: '<button class="btn ghost" data-perm-mode="denied">拒绝</button>' +
            '<button class="btn" data-perm-mode="session">仅本次运行</button>' +
            '<button class="btn primary" data-perm-mode="always">始终允许</button>',
    onMount: (box, close) => {
      $$('[data-perm-mode]', box).forEach((button) => {
        button.addEventListener('click', async () => {
          const mode = button.dataset.permMode;
          $$('[data-perm-mode]', box).forEach((entry) => { entry.disabled = true; });
          let failed = '';
          for (const item of pending) {
            const resp = await api('POST', '/music/plugins/' + encodeURIComponent(pluginId) + '/permissions',
              {permission: item.permission, mode});
            if (resp.code !== 0 && !failed) failed = errText(resp);
          }
          close();
          if (failed) {
            toast(failed, 'error');
          } else {
            toast(mode === 'always' ? '已始终允许' : mode === 'session' ? '已允许本次运行' : '已拒绝', 'ok');
          }
          if (onDone) onDone();
        });
      });
    }
  });
}

// ---------------------------------------------------------------- 局域网
// 局域网开放（服务端）：独立端口 / 设备 / 账号访问范围 / 登录与插件访问记录 / 运行日志；
// 客户端侧：连接其它客户端（登录 / 注册 / 访客）→ 浏览并下载对方曲库、调用对方开放的插件。
let lanPollTimer = null;
const lanView = {
  selectedHostId: '',
  recordsType: 'login',
  authMode: 'login',
  library: null,      // {hostId, q, data}
  plugins: null,      // {hostId, items}
  invoke: null        // {ok, text}
};

function stopLanPoll() {
  if (lanPollTimer) {
    clearInterval(lanPollTimer);
    lanPollTimer = null;
  }
}

function lanErr(resp) {
  if (!resp) return '未知错误';
  if (resp.message) return String(resp.message);
  return errText(resp);
}

function lanTime(seconds) {
  if (!seconds) return '—';
  try { return new Date(Number(seconds) * 1000).toLocaleString(); } catch (error) { return String(seconds); }
}

function lanTimeMs(ms) {
  if (!ms) return '—';
  try { return new Date(Number(ms)).toLocaleString(); } catch (error) { return String(ms); }
}

const LAN_SCOPE_FIELDS = [
  ['library_query', '曲目元数据查询', '允许浏览曲库列表、查看曲目详情'],
  ['library_download', '曲目文件下载', '允许下载音频文件到调用方本机（支持断点续传）'],
  ['library_lyric', '歌词读取', '允许读取 LRC 歌词'],
  ['library_cover', '封面读取', '允许读取本地封面图片'],
  ['plugin_use', '插件调用', '允许调用主机开放的插件（受下方插件范围限制）']
];

function lanScopeEditorHtml(targetId, scope, plugins) {
  const s = scope || {};
  const mode = s.plugin_mode === 'all' || s.plugin_mode === 'selected' ? s.plugin_mode : 'none';
  const ids = Array.isArray(s.plugin_ids) ? s.plugin_ids : [];
  const pluginBoxes = plugins.length
    ? plugins.map((p) =>
      '<label class="lan-check"><input type="checkbox" data-scope-plugin="' + esc(p.id) + '"' +
      (ids.includes(p.id) ? ' checked' : '') + ' />' + esc(p.name || p.id) +
      ' <span class="note">' + esc(p.id) + '</span></label>').join('')
    : '<span class="note">当前宿主没有已安装的插件</span>';
  return '<div class="lan-scope" data-lan-scope="' + esc(targetId) + '">' +
    '<div class="lan-scope-checks">' + LAN_SCOPE_FIELDS.map(([key, label, desc]) =>
      '<label class="lan-check" title="' + esc(desc) + '"><input type="checkbox" data-scope-key="' + key + '"' +
      (s[key] ? ' checked' : '') + ' /><span>' + esc(label) + '</span></label>').join('') + '</div>' +
    '<div class="lan-scope-plugins"><span class="note">可调用的插件</span>' +
      '<select data-scope-mode style="width:auto;flex:0 0 auto">' +
        '<option value="none"' + (mode === 'none' ? ' selected' : '') + '>不使用插件</option>' +
        '<option value="all"' + (mode === 'all' ? ' selected' : '') + '>全部已开放插件</option>' +
        '<option value="selected"' + (mode === 'selected' ? ' selected' : '') + '>仅指定插件</option>' +
      '</select><span class="lan-plugin-ids">' + pluginBoxes + '</span></div>' +
  '</div>';
}

function lanReadScope(container) {
  const scope = {};
  container.querySelectorAll('[data-scope-key]').forEach((input) => {
    scope[input.dataset.scopeKey] = !!input.checked;
  });
  const modeEl = container.querySelector('[data-scope-mode]');
  scope.plugin_mode = modeEl ? modeEl.value : 'none';
  scope.plugin_ids = [];
  container.querySelectorAll('[data-scope-plugin]').forEach((input) => {
    if (input.checked) scope.plugin_ids.push(input.dataset.scopePlugin);
  });
  if (!scope.plugin_use) scope.plugin_mode = 'none';
  return scope;
}

function lanScopeSummary(scope) {
  const s = scope || {};
  const chip = (on, text) => '<span class="md-chip' + (on ? ' primary' : '') + '">' + esc(text) + (on ? ' ✓' : ' ✗') + '</span>';
  const mode = s.plugin_mode === 'all' ? '全部插件'
    : s.plugin_mode === 'selected' ? '指定插件 ' + (Array.isArray(s.plugin_ids) ? s.plugin_ids.length : 0) + ' 个'
    : '插件关闭';
  return chip(!!s.library_query, '元数据') + chip(!!s.library_download, '下载') +
    chip(!!s.library_lyric, '歌词') + chip(!!s.library_cover, '封面') +
    (s.plugin_use && s.plugin_mode !== 'none'
      ? '<span class="md-chip primary">插件 ✓ ' + esc(mode) + '</span>'
      : '<span class="md-chip">插件 ✗</span>');
}

function lanDeviceRowHtml(d) {
  const chips = '<span class="md-chip' + (d.online ? ' primary' : '') + '">' + (d.online ? '在线' : '离线') + '</span>' +
    '<span class="md-chip">' + (d.guest ? '访客' : esc(d.display_name || d.account || d.account_name || '账号')) + '</span>' +
    (d.kicked ? '<span class="md-chip">已被断开</span>' : '');
  const parts = [
    'IP ' + (d.ip || '—'),
    '最近活跃 ' + lanTime(d.last_seen),
    '请求 ' + Number(d.requests || 0) + ' 次'
  ];
  if (Number(d.downloads || 0) > 0) parts.push('下载 ' + Number(d.downloads) + ' 次（' + fmtBytes(d.bytes_sent) + '）');
  if (d.disconnect_reason) parts.push(d.disconnect_reason);
  return '<div class="field lan-device"><div class="field-info"><strong><span class="lan-dot' +
    (d.online ? ' online' : '') + '"></span>' + esc(d.name || d.id) + ' ' + chips + '</strong>' +
    '<span>' + esc(d.id) + ' · ' + esc(parts.join(' · ')) + '</span></div>' +
    (d.online ? '<div class="field-control"><button class="btn ghost small danger" data-lan-kick="' +
      esc(d.id) + '">断开</button></div>' : '') + '</div>';
}

function lanDevicesHtml(devices) {
  if (!devices || !devices.length) {
    return '<p class="note" style="margin:0">暂无设备连接。其它客户端在「局域网」页连接到本机后会显示在这里。</p>';
  }
  return devices.map(lanDeviceRowHtml).join('');
}

function lanAccountBlockHtml(item, isGuest, plugins) {
  const id = isGuest ? 'guest' : item.id;
  const title = isGuest ? '访客账号（guest）' : (item.display_name || item.username);
  const sub = isGuest
    ? '未注册的调用方可用访客身份直接访问；默认仅开放元数据查询'
    : '@' + item.username + (item.enabled ? '' : ' · 已停用') + ' · 当前会话 ' + Number(item.sessions || 0) + ' 个' +
      (item.last_login_at ? ' · 最近登录 ' + lanTime(item.last_login_at) : '');
  return '<div class="lan-account" data-lan-account="' + esc(id) + '">' +
    '<div class="acc-subhead"><strong>' + esc(title) + '</strong><span>' + esc(sub) + '</span>' +
      '<div class="row" style="gap:6px;margin-left:auto">' +
        (isGuest ? '' : '<label class="lan-inline-check"><input type="checkbox" data-lan-account-enabled' +
          (item.enabled ? ' checked' : '') + ' />启用</label>') +
        '<button class="btn ghost small" data-lan-save-scope="' + esc(id) + '">保存范围</button>' +
        (isGuest ? '' : '<button class="btn ghost small" data-lan-reset-pass="' + esc(id) + '">重置密码</button>' +
          '<button class="btn ghost small danger" data-lan-delete-account="' + esc(id) + '">删除</button>') +
      '</div></div>' +
    lanScopeEditorHtml(id, item.scope || {}, plugins) + '</div>';
}

function lanRecordRowHtml(rec) {
  const when = lanTimeMs(rec.ts);
  let title = '';
  const extra = [];
  if (rec.type === 'plugin') {
    title = (rec.plugin_id || '') + (rec.op ? ' · ' + rec.op : '');
    if (rec.plugin_name) extra.push(rec.plugin_name);
    if (rec.duration_ms != null) extra.push(Number(rec.duration_ms) + ' ms');
  } else if (rec.type === 'download') {
    title = rec.title || rec.sha || '';
    if (rec.sha) extra.push('sha ' + String(rec.sha).slice(0, 12) + '…');
    if (rec.bytes) extra.push(fmtBytes(rec.bytes));
  } else if (rec.type === 'login') {
    const actionLabel = { register: '注册', login: '登录', guest: '访客登录', logout: '退出登录' }[rec.action] || rec.action || '';
    title = (rec.guest ? '访客' : (rec.account_name || rec.account || '')) + ' · ' + actionLabel;
  } else if (rec.type === 'device') {
    const actionLabel = { connect: '设备连接', disconnect: '设备断开', reconnect: '设备重新连接' }[rec.action] || rec.action || '';
    title = (rec.device_name || rec.device_id || '') + ' · ' + actionLabel;
  } else {
    title = rec.action || rec.type || '';
  }
  const who = [];
  if (rec.type !== 'device' && rec.device_name) who.push(rec.device_name);
  if (rec.ip) who.push(rec.ip);
  if (rec.type === 'plugin' || rec.type === 'download') {
    if (rec.account_name) who.push(rec.account_name);
    else if (rec.account) who.push(rec.account);
  }
  const badge = rec.type === 'device'
    ? '<span class="md-chip">' + esc(rec.action || 'device') + '</span>'
    : '<span class="md-chip' + (rec.ok ? ' primary' : '') + '"' + (rec.ok ? '' : ' style="color:var(--md-error)"') + '>' +
      (rec.ok ? '成功' : '失败') + '</span>';
  return '<div class="lan-record"><div class="lan-record-head">' + badge + '<strong>' + esc(title) + '</strong>' +
    '<span class="lan-time">' + esc(when) + '</span></div>' +
    '<div class="lan-record-sub">' + esc(who.concat(extra).join(' · ')) +
    (rec.message ? ' · ' + esc(rec.message) : '') + '</div></div>';
}

function lanRecordsHtml(items) {
  if (!items || !items.length) return '<p class="note" style="margin:0">暂无记录。</p>';
  return items.map(lanRecordRowHtml).join('');
}

function lanLogsHtml(records) {
  if (!records || !records.length) return '<p class="note" style="margin:0">暂无运行日志。</p>';
  return '<div class="log-list" style="max-height:260px">' + records.slice().reverse().map((record) =>
    '<div class="log-row"><span class="t">' + esc(String(record.time || '').split(' ').pop() || '') + '</span>' +
    '<span class="lvl ' + esc(String(record.level || '').toLowerCase()) + '">' + esc(record.level || '') + '</span>' +
    '<span class="cat">' + esc(record.category || '') + '</span>' +
    '<span class="msg">' + esc(record.message || '') + '</span></div>').join('') + '</div>';
}

function lanJobsHtml(jobs) {
  if (!jobs || !jobs.length) return '<p class="note" style="margin:6px 0 0">暂无远程下载任务。</p>';
  const labels = {queued: '排队中', downloading: '下载中', importing: '导入曲库中', done: '已完成', failed: '失败'};
  return jobs.map((job) => {
    const percent = Math.max(0, Math.min(100, Number(job.percent || 0)));
    const pctText = job.total > 0 ? percent.toFixed(0) + '%' : (job.state === 'done' ? '100%' : '—');
    return '<div class="lan-job' + (job.state === 'failed' ? ' failed' : '') + '">' +
      '<div class="lan-job-head"><strong>' + esc(job.title || job.sha) + '</strong>' +
      '<span class="md-chip' + (job.state === 'done' ? ' primary' : '') + '"' +
      (job.state === 'failed' ? ' style="color:var(--md-error)"' : '') + '>' + esc(labels[job.state] || job.state) + '</span>' +
      '<span class="note" style="margin-left:auto">' + esc(job.host_name || '') + ' · ' + esc(pctText) + '</span>' +
      '<button class="btn ghost small" data-lan-job-remove="' + esc(job.id) + '">移除</button></div>' +
      (job.state === 'failed'
        ? '<div class="lan-job-error">' + esc(job.error || '下载失败') + '</div>'
        : '<div class="lan-job-bar"><i style="width:' + percent + '%"></i></div>') +
      '</div>';
  }).join('');
}

function lanHostSummaryHtml(h, selected) {
  const status = h.online
    ? '<span class="md-chip primary">在线</span>'
    : '<span class="md-chip" style="color:var(--md-error)">离线</span>';
  const account = h.authenticated
    ? '<span class="md-chip">' + (h.guest ? '访客' : esc(h.display_name || h.username || '已登录')) + '</span>'
    : '<span class="md-chip">未登录</span>';
  const auto = h.auto_discovered ? '<span class="md-chip">自动发现</span>' : '';
  return '<div class="field lan-host' + (selected ? ' selected' : '') + '" data-lan-host-row="' + esc(h.id) + '">' +
    '<div class="field-info"><strong>' + esc(h.name || h.address) + ' ' + status + ' ' + account + ' ' + auto +
      (h.remote_name ? ' <span class="note">· ' + esc(h.remote_name) + '</span>' : '') + '</strong>' +
      '<span>' + esc(h.address || (h.host + ':' + h.port)) +
      (h.last_error ? ' · ' + esc(h.last_error) : '') + '</span></div>' +
    '<div class="field-control lan-host-actions">' +
      '<button class="btn ghost small' + (selected ? ' primary' : '') + '" data-lan-host-select="' + esc(h.id) + '">' +
        (selected ? '已选择' : '查看') + '</button>' +
      '<button class="btn ghost small" data-lan-host-connect="' + esc(h.id) + '">检测连接</button>' +
      '<button class="btn ghost small" data-lan-host-status="' + esc(h.id) + '">刷新状态</button>' +
      (h.authenticated ? '<button class="btn ghost small" data-lan-host-logout="' + esc(h.id) + '">退出登录</button>' : '') +
      '<button class="btn ghost small danger" data-lan-host-remove="' + esc(h.id) + '">删除</button>' +
    '</div></div>';
}

function lanTrackRowHtml(item) {
  const meta = [];
  if (item.author) meta.push(item.author);
  if (item.album) meta.push(item.album);
  if (item.quality_id) meta.push(item.quality_id);
  if (item.duration) meta.push(fmtTime(Number(item.duration) * 1000));
  if (item.has_file) meta.push(item.size ? fmtBytes(item.size) : '有文件');
  const action = item.downloadable
    ? '<button class="btn small primary" data-lan-download="' + esc(item.sha) + '">' + icon('download', 14) + '下载到本机</button>'
    : '<span class="note">' + (item.has_file ? '未开放下载' : '无本地文件') + '</span>';
  return '<div class="field lan-track"><div class="field-info"><strong>' + esc(item.name || item.sha) + '</strong>' +
    '<span>' + esc(meta.join(' · ')) + '</span></div><div class="field-control">' + action + '</div></div>';
}

function lanClientLibraryHtml() {
  const lib = lanView.library;
  if (!lib) return '<p class="note" style="margin:8px 0 0">点击「搜索」加载对方曲库（留空关键词会列出全部曲目）。</p>';
  const items = Array.isArray(lib.data && lib.data.items) ? lib.data.items : [];
  if (!items.length) return '<p class="note" style="margin:8px 0 0">没有找到曲目。</p>';
  return '<p class="note" style="margin:8px 0 4px">共 ' + Number(lib.data.total || items.length) + ' 首，当前显示 ' + items.length + ' 首</p>' +
    items.map(lanTrackRowHtml).join('');
}

function lanClientPluginHtml(host) {
  const pluginState = lanView.plugins && lanView.plugins.hostId === host.id ? lanView.plugins : null;
  const items = pluginState && Array.isArray(pluginState.items) ? pluginState.items : [];
  let body = '';
  if (!pluginState) {
    body = '<p class="note" style="margin:6px 0 0">该账号有插件权限时，可获取对方开放的插件并调用其能力（如搜索、取播放地址）。</p>';
  } else if (!items.length) {
    body = '<p class="note" style="margin:6px 0 0">对方没有向当前账号开放任何插件。</p>';
  } else {
    body = '<div class="lan-invoke-row"><select id="lan-plugin-select" style="width:auto;flex:0 0 auto">' +
      items.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + '（' + esc(p.id) + '）</option>').join('') +
      '</select><input id="lan-plugin-op" type="text" placeholder="操作 op，如 search" value="' +
      esc((items[0].ops && items[0].ops[0]) || '') + '" />' +
      '<button class="btn small primary" id="lan-plugin-invoke">调用</button></div>' +
      '<textarea id="lan-plugin-params" class="lan-params" rows="2" placeholder=\'参数 JSON，例如 {"keyword":"夜曲"}\'>{}</textarea>';
  }
  let result = '';
  if (lanView.invoke) {
    result = '<pre class="lan-invoke-result' + (lanView.invoke.ok ? '' : ' failed') + '">' +
      esc(lanView.invoke.text) + '</pre>';
  }
  return body + result;
}

function lanClientAuthHtml(host) {
  const mode = lanView.authMode || 'login';
  const isGuest = mode === 'guest';
  const isRegister = mode === 'register';
  return '<div class="lan-login">' +
    '<div class="row" style="gap:10px;flex-wrap:wrap">' +
      '<span class="seg" data-lan-auth-mode>' +
        '<button data-mode="login"' + (mode === 'login' ? ' class="active"' : '') + '>账号登录</button>' +
        '<button data-mode="register"' + (mode === 'register' ? ' class="active"' : '') + '>注册账号</button>' +
        '<button data-mode="guest"' + (mode === 'guest' ? ' class="active"' : '') + '>访客访问</button>' +
      '</span>' +
      '<span class="note">' + (isGuest
        ? '以访客身份访问：无需注册，权限由对方主机配置的访客范围决定'
        : (isRegister ? '在对方主机上注册一个新的局域网账号（注册成功即自动登录）'
          : '使用对方主机上的局域网账号登录')) + '</span>' +
    '</div>' +
    (isGuest ? '' :
      '<div class="lan-login-fields">' +
        '<input id="lan-auth-username" class="acc-input" type="text" placeholder="用户名" autocomplete="off" />' +
        (isRegister ? '<input id="lan-auth-display" class="acc-input" type="text" placeholder="显示名称（可选）" />' : '') +
        '<input id="lan-auth-password" class="acc-input" type="password" placeholder="密码（至少 6 位）" />' +
      '</div>') +
    '<div class="row" style="gap:10px;margin-top:10px">' +
      '<button class="btn primary" id="lan-auth-submit">' + (isGuest ? '以访客身份访问' : (isRegister ? '注册并登录' : '登录')) + '</button>' +
    '</div>' +
    '<div class="note" id="lan-auth-msg" style="margin-top:8px;color:var(--md-error)" hidden></div>' +
  '</div>';
}

function lanClientPanelHtml(host) {
  if (!host) {
    return '<p class="note" style="margin:10px 0 0">请先在上方添加其它客户端设备，再点击「查看」连接它的曲库与插件。</p>';
  }
  const head = '<div class="lan-client-head"><div><strong>' + esc(host.name || host.address) + '</strong>' +
    '<span class="note"> · ' + esc(host.address) + (host.remote_name ? ' · ' + esc(host.remote_name) : '') + '</span></div>' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' + lanScopeSummary(host.scope) + '</div></div>';
  if (!host.authenticated) {
    return head + lanClientAuthHtml(host);
  }
  const lib = lanView.library && lanView.library.hostId === host.id ? lanView.library : null;
  return head +
    '<div class="row" style="gap:10px;margin-top:10px;flex-wrap:wrap">' +
      '<input id="lan-lib-q" class="acc-input" type="text" placeholder="搜索对方曲库曲名 / 歌手 / 专辑（留空列出全部）" value="' +
        esc(lib ? lib.q : '') + '" style="flex:1 1 220px" />' +
      '<button class="btn" id="lan-lib-search">' + icon('search', 16) + '搜索</button>' +
    '</div>' +
    '<div id="lan-lib-results" class="lan-lib-results">' + lanClientLibraryHtml() + '</div>' +
    '<div class="acc-subhead" style="margin-top:14px"><strong>调用对方开放的插件</strong>' +
      '<span>仅能调用对方已开放、且当前账号有权限的插件操作</span>' +
      '<button class="btn small" id="lan-plugin-load" style="margin-left:auto">' + icon('refresh', 14) + '获取插件列表</button></div>' +
    '<div id="lan-plugin-box">' + lanClientPluginHtml(host) + '</div>';
}

function bindLanKickButtons(hostEl, rootEl) {
  $$('[data-lan-kick]', hostEl).forEach((btn) => {
    if (btn.dataset.lanKickBound) return;
    btn.dataset.lanKickBound = '1';
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lanKick;
      const ok = await confirmDialog({title: '断开设备', message: '断开后该设备需要重新登录；正在进行的下载会立即失效。', okLabel: '断开', danger: true});
      if (!ok) return;
      const resp = await api('POST', '/music/lan/devices/' + encodeURIComponent(id) + '/disconnect', {});
      toast(resp.code === 0 ? '设备已断开' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      renderLan(hostEl, rootEl);
    });
  });
}

async function renderLan(host, root) {
  stopLanPoll();
  host.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  const seq = pluginDetailSeq;
  const recordsType = lanView.recordsType || 'login';
  const [overviewResp, hostsResp, recordsResp, logsResp, jobsResp] = await Promise.all([
    api('GET', '/music/lan'),
    api('GET', '/music/lan/client/hosts'),
    api('GET', '/music/lan/records?type=' + encodeURIComponent(recordsType) + '&limit=100'),
    api('GET', '/music/logs?lines=100'),
    api('GET', '/music/lan/client/downloads')
  ]);
  if (seq !== pluginDetailSeq) return;
  if (overviewResp.code !== 0) {
    host.innerHTML = '<div class="set-card"><h4>打不开局域网设置</h4>' +
      '<p class="hint">' + esc(lanErr(overviewResp)) + '</p>' +
      '<div class="row" style="margin-top:8px"><button class="btn" id="lan-retry">重试</button></div></div>';
    const retry = $('#lan-retry', host);
    if (retry) retry.addEventListener('click', () => renderLan(host, root));
    return;
  }
  const data = overviewResp.data || {};
  const config = data.config || {};
  const runtime = data.runtime || {};
  const stats = data.stats || {};
  const plugins = Array.isArray(data.plugins) ? data.plugins : [];
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  const guest = data.guest || {};
  const hosts = hostsResp.code === 0 && hostsResp.data && Array.isArray(hostsResp.data.hosts) ? hostsResp.data.hosts : [];
  const records = recordsResp.code === 0 && recordsResp.data && Array.isArray(recordsResp.data.items) ? recordsResp.data.items : [];
  const logs = logsResp.code === 0 && logsResp.data && Array.isArray(logsResp.data.records) ? logsResp.data.records : [];
  const jobs = jobsResp.code === 0 && jobsResp.data && Array.isArray(jobsResp.data.items) ? jobsResp.data.items : [];
  const hostDeviceName = (hostsResp.code === 0 && hostsResp.data && hostsResp.data.device_name) || 'Rad Music 客户端';

  if (!lanView.selectedHostId || !hosts.some((item) => item.id === lanView.selectedHostId)) {
    lanView.selectedHostId = hosts.length ? hosts[0].id : '';
    lanView.library = null;
    lanView.plugins = null;
    lanView.invoke = null;
  }
  const selectedHost = hosts.find((item) => item.id === lanView.selectedHostId) || null;

  const openSet = new Set(Array.isArray(config.open_plugins) ? config.open_plugins : []);
  const pluginPicker = plugins.length
    ? plugins.map((p) =>
      '<label class="lan-check"><input type="checkbox" data-lan-open-plugin value="' + esc(p.id) + '"' +
      (openSet.has(p.id) ? ' checked' : '') + ' /><span>' + esc(p.name || p.id) +
      ' <span class="note">' + esc(p.id) + (p.enabled ? '' : '（已禁用）') + '</span></span></label>').join('')
    : '<span class="note">未发现已安装插件</span>';

  const running = !!runtime.running;
  const statusChip = running
    ? '<span class="md-chip primary">运行中 · 端口 ' + esc(String(runtime.bound_port || config.port)) + '</span>'
    : (config.enabled ? '<span class="md-chip" style="color:var(--md-error)">监听失败</span>'
      : '<span class="md-chip">未开启</span>');
  const urlList = Array.isArray(runtime.urls) && runtime.urls.length
    ? runtime.urls.map((u) => '<code class="lan-url">' + esc(u) + '</code>').join('')
    : '<span class="note">开启后这里会显示可供局域网访问的地址</span>';
  const listenError = runtime.listen_error
    ? '<div class="lan-error" id="lan-config-error">' + esc(runtime.listen_error) + '</div>' : '';

  const serverCard = card('局域网开放（本机作为主机）',
    '在独立端口上开放局域网接口：其它客户端可注册 / 登录本机局域网账号或使用访客账号，' +
    '按账号访问范围查询曲库元数据、下载曲目文件并调用主机开放的插件。',
    '<div class="field"><div class="field-info"><strong>运行状态 ' + statusChip + '</strong>' +
      '<span>' + (running ? '局域网地址' : '当前配置端口 ' + esc(String(config.port || ''))) + '</span>' +
      '<div class="lan-urls">' + urlList + '</div></div></div>' +
    listenError +
    '<div class="field"><div class="field-info"><strong>启用局域网开放</strong>' +
      '<span>关闭后立即停止监听独立端口，已登录的远程设备无法继续访问</span></div>' +
      '<div class="field-control"><label class="switch"><input type="checkbox" id="lan-enabled"' +
      (config.enabled ? ' checked' : '') + ' /><span></span></label></div></div>' +
    '<div class="field"><div class="field-info"><strong>监听端口</strong>' +
      '<span>独立于本机主服务（8765）的访问端口，可自定义 1-65535；修改后立即重新监听，失败会保留原端口</span></div>' +
      '<div class="field-control"><input class="acc-input" id="lan-port" type="number" min="1" max="65535" step="1" style="width:120px" value="' +
        esc(String(config.port || 8766)) + '" /></div></div>' +
    '<div class="field"><div class="field-info"><strong>监听地址</strong>' +
      '<span>默认 0.0.0.0 表示允许局域网内其它设备访问；填 127.0.0.1 则只允许本机访问</span></div>' +
      '<div class="field-control"><input class="acc-input" id="lan-host" type="text" style="width:140px" value="' +
        esc(config.host || '0.0.0.0') + '" /></div></div>' +
    '<div class="field"><div class="field-info"><strong>主机名称</strong>' +
      '<span>展示给远程客户端的设备名称（留空显示为「Rad Music 主机」）</span></div>' +
      '<div class="field-control"><input class="acc-input" id="lan-name" type="text" style="width:180px" placeholder="Rad Music 主机" value="' +
        esc(config.server_name || '') + '" /></div></div>' +
    '<div class="field"><div class="field-info"><strong>允许自助注册</strong>' +
      '<span>允许远程调用方自行注册局域网账号；关闭后只能由主机管理员在下方创建账号</span></div>' +
      '<div class="field-control"><label class="switch"><input type="checkbox" id="lan-allow-register"' +
      (config.allow_register ? ' checked' : '') + ' /><span></span></label></div></div>' +
    '<div class="field"><div class="field-info"><strong>允许访客访问</strong>' +
      '<span>允许未注册的调用方用访客账号访问（访客权限在下方「访客账号」单独配置）</span></div>' +
      '<div class="field-control"><label class="switch"><input type="checkbox" id="lan-guest-enabled"' +
      (config.guest_enabled ? ' checked' : '') + ' /><span></span></label></div></div>' +
    '<div class="field" style="align-items:flex-start"><div class="field-info"><strong>开放到局域网的插件</strong>' +
      '<span>只有勾选的插件才允许远程调用；每个账号还需在访问范围里单独授权，且登录 / 凭据类敏感操作始终禁止</span>' +
      '<div class="lan-checks">' + pluginPicker + '</div></div></div>' +
    '<div class="row" style="margin-top:10px;gap:10px;flex-wrap:wrap">' +
      '<button class="btn primary" id="lan-save-config">' + icon('check', 16) + '保存并应用</button>' +
      '<span class="note">修改端口 / 地址 / 开关后点此生效</span></div>');

  const devicesCard = card('当前连接设备',
    '最近 ' + LanServiceWindowHint() + '内有请求的远程设备视为在线；心跳超时、主动退出或被主机断开都会记录为设备断连。',
    '<div class="row" style="margin-bottom:6px;gap:10px;flex-wrap:wrap">' +
      '<span class="md-chip primary">在线 ' + Number(stats.online_devices || 0) + '</span>' +
      '<span class="md-chip">共 ' + Number(stats.devices_total || 0) + ' 台</span>' +
      '<span class="md-chip">会话 ' + Number(stats.sessions || 0) + '</span>' +
      '<button class="btn ghost small" id="lan-refresh-devices" style="margin-left:auto">' + icon('refresh', 14) + '刷新</button>' +
    '</div><div id="lan-devices-body">' + lanDevicesHtml(data.devices) + '</div>');

  const accountsCard = card('局域网账号与访问范围',
    '针对每个账号（含访客）配置可访问的资源：曲目元数据查询、曲目文件下载、歌词、封面，以及可调用的插件（不使用 / 全部已开放插件 / 仅指定插件）。' +
    '密码使用 PBKDF2 加盐摘要存储，不落明文。',
    lanAccountBlockHtml(guest, true, plugins) +
    accounts.map((item) => lanAccountBlockHtml(item, false, plugins)).join('') +
    '<form id="lan-account-create" class="lan-create" autocomplete="off">' +
      '<div class="acc-subhead"><strong>新增局域网账号</strong><span>调用方可在其它客户端用这个账号登录本机</span></div>' +
      '<div class="acc-create-grid">' +
        '<input class="acc-input" id="lan-new-username" type="text" placeholder="用户名（2-32 个字符）" />' +
        '<input class="acc-input" id="lan-new-display" type="text" placeholder="显示名称（可选）" />' +
        '<input class="acc-input" id="lan-new-password" type="password" placeholder="初始密码（至少 6 位）" />' +
        '<button class="btn primary" type="submit">新增账号</button>' +
      '</div>' +
      '<p class="note" style="margin:8px 0 0">新账号默认开放元数据查询 / 歌词 / 封面，关闭文件下载与插件调用；创建后可在上方逐项调整。</p>' +
    '</form>');

  const recordTabs = [
    ['login', '账号登录记录'], ['plugin', '插件访问记录'], ['download', '下载记录'], ['device', '设备事件']
  ];
  const recordsCard = card('访问记录', '记录保存在宿主数据目录，最多保留最近 600 条；失败访问（密码错误、权限不足、下载失败等）同样会记录。',
    '<div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:8px">' +
      '<span class="seg" data-lan-records-seg>' + recordTabs.map(([id, label]) =>
        '<button data-records-type="' + id + '"' + (recordsType === id ? ' class="active"' : '') + '>' + label + '</button>').join('') +
      '</span>' +
      '<button class="btn ghost small" id="lan-refresh-records" style="margin-left:auto">' + icon('refresh', 14) + '刷新</button>' +
    '</div><div id="lan-records-body" class="lan-records">' + lanRecordsHtml(records) + '</div>');

  const logsCard = card('服务端运行日志', '最近 100 条宿主运行日志（含局域网相关事件）；更多日志可在「日志」页查看。',
    '<div class="row" style="margin-bottom:8px"><button class="btn ghost small" id="lan-refresh-logs">' +
      icon('refresh', 14) + '刷新</button></div><div id="lan-logs-body">' + lanLogsHtml(logs) + '</div>');

  const hostEmptyHtml = '<p class="note" style="margin:0">还没有发现远程设备。同一局域网内开启「局域网开放」的客户端会自动出现在这里（识别后自动以访客身份连接）；也可以手动填写地址添加。</p>';
  const hostsHtml = hosts.length
    ? hosts.map((h) => lanHostSummaryHtml(h, selectedHost && h.id === selectedHost.id)).join('')
    : hostEmptyHtml;

  const clientCard = card('连接到其他客户端（调用对方的曲库与插件）',
    '本机作为调用方，连接同一局域网内开启了「局域网开放」的其它客户端：在对方主机上登录账号或注册新账号，也可直接使用访客账号；' +
    '可访问的内容取决于对方给该账号配置的访问范围。',
    '<div class="field"><div class="field-info"><strong>本机设备标识</strong>' +
      '<span>登录远程主机时会展示给对方（当前：' + esc(hostDeviceName) + '）</span></div>' +
      '<div class="field-control"><input class="acc-input" id="lan-device-name" type="text" style="width:170px" value="' +
        esc(hostDeviceName) + '" /><button class="btn small" id="lan-save-device-name">保存</button></div></div>' +
    '<div class="lan-add-host">' +
      '<input class="acc-input" id="lan-host-address" type="text" placeholder="对方地址，如 192.168.1.10:8766" style="flex:1 1 220px" />' +
      '<input class="acc-input" id="lan-host-name" type="text" placeholder="备注名称（可选）" style="flex:0 1 160px" />' +
      '<button class="btn primary" id="lan-add-host">' + icon('plus', 16) + '添加设备</button>' +
      '<button class="btn" id="lan-discover-host" title="在局域网内广播搜索开启了局域网开放的主机（也会自动发现）">' +
        icon('search', 16) + '搜索局域网主机</button>' +
    '</div>' +
    '<div id="lan-client-hosts-list">' + hostsHtml + '</div>' +
    '<div class="lan-client-panel" id="lan-client-panel">' + lanClientPanelHtml(selectedHost) + '</div>' +
    '<div class="acc-subhead" style="margin-top:16px"><strong>远程下载任务</strong>' +
      '<span>下载完成后自动导入本机曲库；对方离线、权限不足或文件缺失会在这里显示失败原因</span>' +
      '<button class="btn ghost small" id="lan-refresh-jobs" style="margin-left:auto">' + icon('refresh', 14) + '刷新</button></div>' +
    '<div id="lan-jobs-body">' + lanJobsHtml(jobs) + '</div>');

  host.innerHTML = serverCard + devicesCard + accountsCard + clientCard + recordsCard + logsCard;

  // ---- 服务端配置保存
  const saveConfigBtn = $('#lan-save-config', host);
  if (saveConfigBtn) {
    saveConfigBtn.addEventListener('click', async () => {
      const openPlugins = $$('[data-lan-open-plugin]:checked', host).map((input) => input.value);
      const payload = {
        enabled: $('#lan-enabled', host).checked,
        port: Number($('#lan-port', host).value || 0),
        host: String($('#lan-host', host).value || '0.0.0.0').trim(),
        server_name: String($('#lan-name', host).value || '').trim(),
        allow_register: $('#lan-allow-register', host).checked,
        guest_enabled: $('#lan-guest-enabled', host).checked,
        open_plugins: openPlugins
      };
      saveConfigBtn.disabled = true;
      const resp = await api('POST', '/music/lan/config', payload);
      saveConfigBtn.disabled = false;
      if (resp.code !== 0) {
        toast(lanErr(resp), 'error');
      } else {
        const rt = (resp.data && resp.data.runtime) || {};
        toast(rt.running ? '已保存，正在监听端口 ' + rt.bound_port : '设置已保存', 'ok');
      }
      renderLan(host, root);
    });
  }

  // ---- 设备刷新 / 断开
  const refreshDevices = async () => {
    const resp = await api('GET', '/music/lan/devices');
    const body = $('#lan-devices-body', host);
    if (body && resp.code === 0) body.innerHTML = lanDevicesHtml((resp.data && resp.data.items) || []);
    bindLanKickButtons(host, root);
  };
  bindLanKickButtons(host, root);
  const refreshDevicesBtn = $('#lan-refresh-devices', host);
  if (refreshDevicesBtn) refreshDevicesBtn.addEventListener('click', refreshDevices);

  // ---- 账号范围 / 启用 / 改密 / 删除 / 新增
  $$('[data-lan-save-scope]', host).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lanSaveScope;
      const block = host.querySelector('[data-lan-account="' + id + '"]');
      const scopeEl = block && block.querySelector('[data-lan-scope]');
      if (!scopeEl) return;
      const scope = lanReadScope(scopeEl);
      const resp = await api('POST', '/music/lan/accounts/' + encodeURIComponent(id), {scope});
      toast(resp.code === 0 ? '访问范围已保存' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      if (resp.code === 0) renderLan(host, root);
    });
  });
  $$('[data-lan-account-enabled]', host).forEach((input) => {
    input.addEventListener('change', async () => {
      const block = input.closest('[data-lan-account]');
      const id = block && block.dataset.lanAccount;
      if (!id) return;
      const resp = await api('POST', '/music/lan/accounts/' + encodeURIComponent(id), {enabled: !!input.checked});
      toast(resp.code === 0 ? (input.checked ? '账号已启用' : '账号已停用') : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      renderLan(host, root);
    });
  });
  $$('[data-lan-reset-pass]', host).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lanResetPass;
      const password = await promptDialog({title: '重置局域网账号密码', label: '新密码（至少 6 位）', value: '', placeholder: '输入新密码'});
      if (!password) return;
      const resp = await api('POST', '/music/lan/accounts/' + encodeURIComponent(id), {password: String(password)});
      toast(resp.code === 0 ? '密码已重置' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      renderLan(host, root);
    });
  });
  $$('[data-lan-delete-account]', host).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lanDeleteAccount;
      const ok = await confirmDialog({title: '删除局域网账号', message: '删除后该账号的登录会话立即失效，远程客户端需要重新注册或使用其它账号。', okLabel: '删除', danger: true});
      if (!ok) return;
      const resp = await api('DELETE', '/music/lan/accounts/' + encodeURIComponent(id));
      toast(resp.code === 0 ? '账号已删除' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      renderLan(host, root);
    });
  });
  const createForm = $('#lan-account-create', host);
  if (createForm) {
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const username = String($('#lan-new-username', host).value || '').trim();
      const password = String($('#lan-new-password', host).value || '');
      const display_name = String($('#lan-new-display', host).value || '').trim();
      if (!username || password.length < 6) {
        toast('请填写用户名和至少 6 位的密码', 'warn');
        return;
      }
      const resp = await api('POST', '/music/lan/accounts', {
        username, password, display_name,
        scope: {library_query: true, library_download: false, library_lyric: true, library_cover: true, plugin_use: false, plugin_mode: 'none', plugin_ids: []}
      });
      toast(resp.code === 0 ? '局域网账号已创建' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
      if (resp.code === 0) renderLan(host, root);
    });
  }

  // ---- 记录 / 日志刷新
  $$('[data-records-type]', host).forEach((btn) => {
    btn.addEventListener('click', async () => {
      lanView.recordsType = btn.dataset.recordsType;
      $$('[data-records-type]', host).forEach((b) => b.classList.toggle('active', b === btn));
      const body = $('#lan-records-body', host);
      if (body) body.innerHTML = '<p class="note" style="margin:0">加载中…</p>';
      const resp = await api('GET', '/music/lan/records?type=' + encodeURIComponent(lanView.recordsType) + '&limit=100');
      if (body) body.innerHTML = resp.code === 0 ? lanRecordsHtml((resp.data && resp.data.items) || []) : '<p class="note" style="margin:0">' + esc(lanErr(resp)) + '</p>';
    });
  });
  const refreshRecords = $('#lan-refresh-records', host);
  if (refreshRecords) {
    refreshRecords.addEventListener('click', async () => {
      const body = $('#lan-records-body', host);
      const resp = await api('GET', '/music/lan/records?type=' + encodeURIComponent(lanView.recordsType) + '&limit=100');
      if (body) body.innerHTML = resp.code === 0 ? lanRecordsHtml((resp.data && resp.data.items) || []) : '<p class="note" style="margin:0">' + esc(lanErr(resp)) + '</p>';
    });
  }
  const refreshLogs = $('#lan-refresh-logs', host);
  if (refreshLogs) {
    refreshLogs.addEventListener('click', async () => {
      const body = $('#lan-logs-body', host);
      const resp = await api('GET', '/music/logs?lines=100');
      if (body) body.innerHTML = resp.code === 0 ? lanLogsHtml((resp.data && resp.data.records) || []) : '<p class="note" style="margin:0">' + esc(lanErr(resp)) + '</p>';
    });
  }

  // ---- 客户端：设备名 / 添加 / 操作
  const saveDeviceName = $('#lan-save-device-name', host);
  if (saveDeviceName) {
    saveDeviceName.addEventListener('click', async () => {
      const name = String($('#lan-device-name', host).value || '').trim();
      const resp = await api('POST', '/music/lan/client/device-name', {name});
      toast(resp.code === 0 ? '本机设备名称已保存' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
    });
  }
  const addHostBtn = $('#lan-add-host', host);
  if (addHostBtn) {
    addHostBtn.addEventListener('click', async () => {
      const rawAddress = String($('#lan-host-address', host).value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const name = String($('#lan-host-name', host).value || '').trim();
      if (!rawAddress) {
        toast('请填写对方设备的局域网地址', 'warn');
        return;
      }
      let host = rawAddress;
      let port = 8766;
      const colon = rawAddress.lastIndexOf(':');
      if (colon > 0 && rawAddress.indexOf(':') === colon) {
        host = rawAddress.slice(0, colon);
        port = Number(rawAddress.slice(colon + 1));
      }
      if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
        toast('地址格式应为 IP:端口，例如 192.168.1.10:8766', 'warn');
        return;
      }
      addHostBtn.disabled = true;
      const resp = await api('POST', '/music/lan/client/hosts', {name, host, port});
      addHostBtn.disabled = false;
      if (resp.code !== 0) {
        toast(lanErr(resp), 'error');
        return;
      }
      const probe = resp.data && resp.data.probe ? resp.data.probe : {};
      const hostInfo = (resp.data && resp.data.host) || {};
      if (!lanView.selectedHostId) lanView.selectedHostId = hostInfo.id || '';
      toast(probe.online ? '设备已添加，连接正常' + (probe.info && probe.info.name ? '：' + probe.info.name : '')
        : '设备已添加，但暂时无法连接：' + (probe.message || '对方可能未开启局域网开放或不在同一网络'), probe.online ? 'ok' : 'warn');
      renderLan(host, root);
    });
  }
  const selectHost = (id) => {
    lanView.selectedHostId = id;
    lanView.library = null;
    lanView.plugins = null;
    lanView.invoke = null;
    lanView.authMode = 'login';
    renderLan(host, root);
  };
  // 主机列表会随 UDP 自动发现动态变化：用事件委托保证列表重绘后按钮仍可用
  const hostsListEl = $('#lan-client-hosts-list', host);
  if (hostsListEl) {
    hostsListEl.dataset.hostSig = lanHostsSignature(hosts);
    hostsListEl.dataset.selState = lanHostStateSig(selectedHost);
    hostsListEl.addEventListener('click', async (event) => {
      const btn = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!btn) return;
      if (btn.dataset.lanHostSelect) {
        selectHost(btn.dataset.lanHostSelect);
        return;
      }
      if (btn.dataset.lanHostRemove) {
        const id = btn.dataset.lanHostRemove;
        const ok = await confirmDialog({title: '删除远程设备', message: '会同时清除保存的登录令牌与该设备的下载任务；删除后该设备不会再次被自动发现（仍可手动添加）。', okLabel: '删除', danger: true});
        if (!ok) return;
        const resp = await api('DELETE', '/music/lan/client/hosts/' + encodeURIComponent(id));
        toast(resp.code === 0 ? '设备已删除' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
        renderLan(host, root);
        return;
      }
      if (btn.dataset.lanHostConnect) {
        const resp = await api('POST', '/music/lan/client/connect', {host_id: btn.dataset.lanHostConnect});
        toast(resp.code === 0 ? '连接正常' + (resp.data && resp.data.info && resp.data.info.name ? '：' + resp.data.info.name : '')
          : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
        renderLan(host, root);
        return;
      }
      if (btn.dataset.lanHostStatus) {
        const id = btn.dataset.lanHostStatus;
        const resp = await api('POST', '/music/lan/client/status', {host_id: id});
        if (resp.code === 0) {
          if (!resp.data.online) toast(lanErr({message: resp.data.message || '设备已断连'}), 'error');
          else if (!resp.data.authenticated && resp.data.message) toast(resp.data.message, 'warn');
          else if (resp.data.authenticated) toast('设备在线，登录状态有效', 'ok');
          else toast('设备在线，尚未登录', 'info');
          renderLan(host, root);
        } else {
          toast(lanErr(resp), 'error');
        }
        return;
      }
      if (btn.dataset.lanHostLogout) {
        const id = btn.dataset.lanHostLogout;
        const resp = await api('POST', '/music/lan/client/logout', {host_id: id});
        toast(resp.code === 0 ? '已退出该设备登录' : lanErr(resp), resp.code === 0 ? 'ok' : 'error');
        renderLan(host, root);
      }
    });
  }
  const discoverBtn = $('#lan-discover-host', host);
  if (discoverBtn) {
    discoverBtn.addEventListener('click', async () => {
      discoverBtn.disabled = true;
      const resp = await api('POST', '/music/lan/client/discover', {});
      toast(resp.code === 0 ? '正在搜索局域网主机，发现后会自动出现在列表里' : lanErr(resp),
        resp.code === 0 ? 'ok' : 'error');
      setTimeout(() => {
        if (document.body.contains(host)) {
          lanRefreshClientHosts(host, root);
          const again = $('#lan-discover-host', host);
          if (again) again.disabled = false;
        }
      }, 900);
    });
  }
  lanViewUpdateJobs(host, jobs);
  const refreshJobs = $('#lan-refresh-jobs', host);
  if (refreshJobs) {
    refreshJobs.addEventListener('click', async () => {
      const resp = await api('GET', '/music/lan/client/downloads');
      if (resp.code === 0) lanViewUpdateJobs(host, (resp.data && resp.data.items) || []);
    });
  }

  // ---- 客户端面板（登录 / 曲库 / 插件）
  $$('[data-lan-auth-mode] button', host).forEach((btn) => {
    btn.addEventListener('click', () => {
      lanView.authMode = btn.dataset.mode;
      const panel = $('#lan-client-panel', host);
      if (panel && selectedHost) {
        panel.innerHTML = lanClientPanelHtml(selectedHost);
        bindClientPanel(host, root, selectedHost);
      }
    });
  });

  const bindClientPanel = (hostEl, rootEl, targetHost) => {
    const panel = $('#lan-client-panel', hostEl);
    if (!panel || !targetHost) return;
    const authBtn = $('#lan-auth-submit', panel);
    if (authBtn) {
      authBtn.addEventListener('click', async () => {
        const mode = lanView.authMode || 'login';
        const payload = {host_id: targetHost.id, mode};
        if (mode !== 'guest') {
          payload.username = String(($('#lan-auth-username', panel) || {}).value || '').trim();
          payload.password = String(($('#lan-auth-password', panel) || {}).value || '');
          if (!payload.username || !payload.password) {
            const msg = $('#lan-auth-msg', panel);
            if (msg) { msg.hidden = false; msg.textContent = '请填写用户名和密码'; }
            return;
          }
          if (mode === 'register') payload.display_name = String(($('#lan-auth-display', panel) || {}).value || '').trim();
        }
        authBtn.disabled = true;
        const resp = await api('POST', '/music/lan/client/auth', payload);
        authBtn.disabled = false;
        if (resp.code !== 0) {
          const msg = $('#lan-auth-msg', panel);
          if (msg) { msg.hidden = false; msg.textContent = lanErr(resp); }
          toast(lanErr(resp), 'error');
          return;
        }
        lanView.library = null;
        lanView.plugins = null;
        lanView.invoke = null;
        toast(mode === 'guest' ? '已以访客身份访问该设备' : (mode === 'register' ? '注册并登录成功' : '登录成功'), 'ok');
        renderLan(hostEl, rootEl);
      });
    }
    const searchBtn = $('#lan-lib-search', panel);
    if (searchBtn) {
      const doSearch = async () => {
        const q = String(($('#lan-lib-q', panel) || {}).value || '').trim();
        searchBtn.disabled = true;
        const resp = await api('POST', '/music/lan/client/library', {host_id: targetHost.id, q, offset: 0, limit: 50});
        searchBtn.disabled = false;
        if (resp.code !== 0) {
          toast(lanErr(resp), 'error');
          if (resp.data && resp.data.login_required) { renderLan(hostEl, rootEl); return; }
          const results = $('#lan-lib-results', panel);
          if (results && resp.code !== 1061) results.innerHTML = '<p class="note" style="margin:8px 0 0;color:var(--md-error)">' + esc(lanErr(resp)) + '</p>';
          return;
        }
        lanView.library = {hostId: targetHost.id, q, data: resp.data || {}};
        const results = $('#lan-lib-results', panel);
        if (results) results.innerHTML = lanClientLibraryHtml();
        bindDownloadButtons(panel, hostEl, rootEl, targetHost);
      };
      searchBtn.addEventListener('click', doSearch);
      const qInput = $('#lan-lib-q', panel);
      if (qInput) qInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); doSearch(); } });
      bindDownloadButtons(panel, hostEl, rootEl, targetHost);
    }
    const pluginLoad = $('#lan-plugin-load', panel);
    if (pluginLoad) {
      pluginLoad.addEventListener('click', async () => {
        pluginLoad.disabled = true;
        const resp = await api('POST', '/music/lan/client/plugins', {host_id: targetHost.id});
        pluginLoad.disabled = false;
        if (resp.code !== 0) {
          toast(lanErr(resp), 'error');
          if (resp.data && resp.data.login_required) { renderLan(hostEl, rootEl); return; }
          const box = $('#lan-plugin-box', panel);
          if (box) box.innerHTML = '<p class="note" style="margin:6px 0 0;color:var(--md-error)">' + esc(lanErr(resp)) + '</p>';
          return;
        }
        lanView.plugins = {hostId: targetHost.id, items: (resp.data && resp.data.items) || []};
        lanView.invoke = null;
        const box = $('#lan-plugin-box', panel);
        if (box) {
          box.innerHTML = lanClientPluginHtml(targetHost);
          bindInvokeButton(panel, hostEl, rootEl, targetHost);
        }
      });
    }
    bindInvokeButton(panel, hostEl, rootEl, targetHost);
  };

  const bindDownloadButtons = (panel, hostEl, rootEl, targetHost) => {
    $$('[data-lan-download]', panel).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sha = btn.dataset.lanDownload;
        const items = (lanView.library && lanView.library.data && lanView.library.data.items) || [];
        const item = items.find((entry) => entry.sha === sha) || {};
        btn.disabled = true;
        const resp = await api('POST', '/music/lan/client/download', {
          host_id: targetHost.id, sha, title: item.name || item.title || '', filename: item.download_filename || ''
        });
        btn.disabled = false;
        if (resp.code !== 0) {
          toast(lanErr(resp), 'error');
          if (resp.data && resp.data.login_required) renderLan(hostEl, rootEl);
          return;
        }
        toast('已开始下载：' + (item.name || sha), 'ok');
        lanViewUpdateJobs(hostEl, (resp.data && resp.data.items) || []);
        startLanPoll(hostEl, rootEl);
      });
    });
  };

  const bindInvokeButton = (panel, hostEl, rootEl, targetHost) => {
    const invokeBtn = $('#lan-plugin-invoke', panel);
    if (!invokeBtn) return;
    invokeBtn.addEventListener('click', async () => {
      const pluginId = ($('#lan-plugin-select', panel) || {}).value || '';
      const op = String(($('#lan-plugin-op', panel) || {}).value || '').trim();
      let params = {};
      const rawParams = String(($('#lan-plugin-params', panel) || {}).value || '').trim();
      if (rawParams) {
        try {
          params = JSON.parse(rawParams);
          if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('参数必须是 JSON 对象');
        } catch (error) {
          toast('参数不是合法 JSON 对象：' + error.message, 'warn');
          return;
        }
      }
      if (!pluginId || !op) {
        toast('请选择插件并填写要调用的操作 op', 'warn');
        return;
      }
      invokeBtn.disabled = true;
      const resp = await api('POST', '/music/lan/client/invoke', {host_id: targetHost.id, plugin_id: pluginId, op, params});
      invokeBtn.disabled = false;
      if (resp.code !== 0) {
        lanView.invoke = {ok: false, text: '调用失败：' + lanErr(resp)};
        toast(lanErr(resp), 'error');
        if (resp.data && resp.data.login_required) { renderLan(hostEl, rootEl); return; }
      } else {
        lanView.invoke = {ok: true, text: '调用成功（' + Number((resp.data && resp.data.duration_ms) || 0) + ' ms）\n' +
          JSON.stringify((resp.data && resp.data.result) || {}, null, 2)};
      }
      const box = $('#lan-plugin-box', panel);
      if (box) {
        box.innerHTML = lanClientPluginHtml(targetHost);
        bindInvokeButton(panel, hostEl, rootEl, targetHost);
      }
    });
  };

  if (selectedHost) bindClientPanel(host, root, selectedHost);

  // ---- 自动刷新：设备列表 / 远程下载任务（只在局域网页可见时运行）
  startLanPoll(host, root);
}

function LanServiceWindowHint() {
  return '25 秒';
}

function lanViewUpdateJobs(hostEl, jobs) {
  const body = $('#lan-jobs-body', hostEl);
  if (!body) return;
  body.innerHTML = lanJobsHtml(jobs);
  $$('[data-lan-job-remove]', hostEl).forEach((btn) => {
    if (btn.dataset.lanJobBound) return;
    btn.dataset.lanJobBound = '1';
    btn.addEventListener('click', async () => {
      const resp = await api('DELETE', '/music/lan/client/downloads/' + encodeURIComponent(btn.dataset.lanJobRemove));
      if (resp.code === 0) lanViewUpdateJobs(hostEl, (resp.data && resp.data.items) || []);
      else toast(lanErr(resp), 'error');
    });
  });
}

function lanHostsSignature(hosts) {
  return JSON.stringify((hosts || []).map((h) => ({
    id: h.id, name: h.name, host: h.host, port: h.port, online: !!h.online,
    authenticated: !!h.authenticated, guest: !!h.guest, auto: !!h.auto_discovered,
    err: h.last_error || ''
  })));
}

function lanHostStateSig(host) {
  if (!host) return '';
  return [host.id, host.authenticated ? 1 : 0, host.online ? 1 : 0, host.guest ? 1 : 0,
    host.username || '', host.display_name || '', host.remote_name || '', host.auto_discovered ? 1 : 0].join('|');
}

// 轮询刷新客户端主机列表：UDP 自动发现 / 自动访客登录可能随时改变在线与登录状态
async function lanRefreshClientHosts(hostEl, rootEl) {
  const listEl = $('#lan-client-hosts-list', hostEl);
  if (!listEl) return;
  const resp = await api('GET', '/music/lan/client/hosts', null, {skipAuthEvent: true});
  if (resp.code !== 0 || !resp.data || !Array.isArray(resp.data.hosts)) return;
  const hosts = resp.data.hosts;
  if (!lanView.selectedHostId && hosts.length) {
    lanView.selectedHostId = hosts[0].id;
    renderLan(hostEl, rootEl);
    return;
  }
  const sig = lanHostsSignature(hosts);
  if (sig !== (listEl.dataset.hostSig || '')) {
    listEl.dataset.hostSig = sig;
    listEl.innerHTML = hosts.length
      ? hosts.map((h) => lanHostSummaryHtml(h, h.id === lanView.selectedHostId)).join('')
      : '<p class="note" style="margin:0">还没有发现远程设备。同一局域网内开启「局域网开放」的客户端会自动出现在这里（识别后自动以访客身份连接）；也可以手动填写地址添加。</p>';
  }
  const selected = hosts.find((h) => h.id === lanView.selectedHostId) || null;
  const stateSig = lanHostStateSig(selected);
  if (selected && stateSig !== (listEl.dataset.selState || '')) {
    // 选中主机的登录 / 在线状态变了（例如后台自动访客登录成功）：重绘面板
    renderLan(hostEl, rootEl);
  }
}

function startLanPoll(hostEl, rootEl) {
  stopLanPoll();
  lanPollTimer = setInterval(async () => {
    if (!document.body.contains(hostEl) || !$('#lan-devices-body', hostEl)) {
      stopLanPoll();
      return;
    }
    const [devicesResp, jobsResp] = await Promise.all([
      api('GET', '/music/lan/devices', null, {skipAuthEvent: true}),
      api('GET', '/music/lan/client/downloads', null, {skipAuthEvent: true})
    ]);
    lanRefreshClientHosts(hostEl, rootEl);
    if (devicesResp.code === 0) {
      const body = $('#lan-devices-body', hostEl);
      if (body) {
        body.innerHTML = lanDevicesHtml((devicesResp.data && devicesResp.data.items) || []);
        bindLanKickButtons(hostEl, rootEl);
      }
    }
    if (jobsResp.code === 0) lanViewUpdateJobs(hostEl, (jobsResp.data && jobsResp.data.items) || []);
  }, 3000);
}


// ---------------------------------------------------------------- 账号
// 账号设置项：本地账户管理（宿主统一管理）+ 插件账号（宿主托管、可存多个、访问权限）
// + 曲库归属与开放范围。所有接口都在 /music/accounts 系列（见 api.cpp h_accounts）。
function accountRoleLabel(role) {
  return role === 'owner' ? '所有者' : role === 'admin' ? '管理员' : '成员';
}

async function renderAccounts(host, root) {
  host.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  const seq = pluginDetailSeq;
  const [overviewResp, pluginsResp, sessionsResp] = await Promise.all([
    api('GET', '/music/accounts'),
    api('GET', '/music/accounts/plugins'),
    api('GET', '/music/accounts/sessions')
  ]);
  if (seq !== pluginDetailSeq) return;
  if (overviewResp.code !== 0) {
    host.innerHTML = '<div class="set-card"><h4>打不开账号设置</h4>' +
      '<p class="hint">' + esc(errText(overviewResp)) + '</p>' +
      '<div class="row" style="margin-top:8px"><button class="btn" id="acc-retry">重试</button>' +
      '<button class="btn ghost" id="acc-retry-login">重新登录</button></div></div>';
    const retry = $('#acc-retry', host);
    if (retry) retry.addEventListener('click', () => renderTab(root));
    const relogin = $('#acc-retry-login', host);
    if (relogin) relogin.addEventListener('click', () => { logoutLocalAccount(); });
    return;
  }
  const data = overviewResp.data || {};
  const current = data.current || {};
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  const isAdmin = !!data.is_admin;
  const library = data.library || {};
  const pdata = pluginsResp.code === 0 ? (pluginsResp.data || {}) : {};
  const pluginItems = Array.isArray(pdata.items) ? pdata.items : [];
  const plugins = Array.isArray(pdata.plugins) ? pdata.plugins : [];
  const others = accounts.filter((item) => item.id !== current.id);
  const libShared = new Set(Array.isArray(library.shared_with) ? library.shared_with : []);
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtEpoch = (epoch) => epoch ? new Date(epoch * 1000).toLocaleString() : '—';

  // ---- 当前会话（本机登录永不失效；管理员可给任意会话设定固定失效日期）
  const curSession = data.session || {};
  const curSessionLine = curSession.local !== undefined
    ? '<div class="field"><div class="field-info"><strong>当前会话</strong><span>' +
      (curSession.local ? '本机登录 · 默认永不失效' : '远程登录 · 30 天未活跃自动失效') +
      (curSession.expires_at > 0 ? ' · 管理员已设定失效日期 ' + fmtEpoch(curSession.expires_at) : '') +
      '</span></div></div>'
    : '';

  // ---- 当前账户
  const currentCard = card('当前账户', '本地账户保存在宿主数据目录；插件账号与曲库权限都归属于本地账户。',
    curSessionLine +
    '<div class="field"><div class="field-info"><strong>' + esc(current.display_name || current.username || '') +
      ' <span class="md-chip primary">' + accountRoleLabel(current.role) + '</span></strong>' +
      '<span>@' + esc(current.username || '') +
        (current.id === library.owner ? ' · 曲库所有者' : '') + '</span></div>' +
      '<div class="field-control"><button class="btn ghost" id="acc-logout">退出登录</button></div></div>' +
    '<div class="field"><div class="field-info"><strong>显示名称</strong><span>只影响界面中显示的昵称</span></div>' +
      '<div class="field-control"><input id="acc-display-input" class="acc-input" type="text" value="' +
        esc(current.display_name || '') + '" placeholder="显示名称" />' +
      '<button class="btn" id="acc-display-save">保存</button></div></div>' +
    '<form id="acc-pass-form" autocomplete="off">' +
      '<div class="field"><div class="field-info"><strong>修改密码</strong><span>至少 6 位；修改后下次登录使用新密码</span></div>' +
        '<div class="field-control acc-pass-fields">' +
          '<input id="acc-old-pass" class="acc-input" type="password" placeholder="原密码" autocomplete="current-password" />' +
          '<input id="acc-new-pass" class="acc-input" type="password" placeholder="新密码（≥6 位）" autocomplete="new-password" />' +
          '<input id="acc-new-pass2" class="acc-input" type="password" placeholder="确认新密码" autocomplete="new-password" />' +
          '<button class="btn" type="submit">修改密码</button>' +
        '</div></div>' +
    '</form>');

  // ---- 本地账户（宿主统一管理）
  const accountRows = accounts.map((item) => {
    const isSelf = item.id === current.id;
    const chips = '<span class="md-chip' + (item.is_admin ? ' primary' : '') + '">' + accountRoleLabel(item.role) + '</span>' +
      (isSelf ? '<span class="md-chip">当前</span>' : '') +
      (item.is_library_owner ? '<span class="md-chip">曲库所有者</span>' : '');
    let controls = '';
    if (isAdmin && !isSelf) {
      if (item.role !== 'owner') {
        controls += '<select class="acc-role-select" data-acc-role="' + esc(item.id) + '">' +
          '<option value="member"' + (item.role === 'member' ? ' selected' : '') + '>成员</option>' +
          '<option value="admin"' + (item.role === 'admin' ? ' selected' : '') + '>管理员</option></select>';
      }
      controls += '<button class="btn ghost small" data-acc-reset="' + esc(item.id) + '" data-acc-name="' +
        esc(item.username) + '">重置密码</button>';
      controls += '<button class="btn ghost small danger" data-acc-delete="' + esc(item.id) + '" data-acc-name="' +
        esc(item.username) + '">删除</button>';
    }
    return '<div class="field acc-row"><div class="field-info"><strong>' + esc(item.display_name || item.username) + ' ' + chips +
      '</strong><span>@' + esc(item.username) + ' · 插件账户 ' + Number(item.plugin_accounts || 0) + ' 个' +
      (item.created_at ? ' · 创建于 ' + esc(new Date(Number(item.created_at) * 1000).toLocaleDateString()) : '') + '</span></div>' +
      (controls ? '<div class="field-control acc-row-actions">' + controls + '</div>' : '') + '</div>';
  }).join('');
  const createForm = isAdmin ? (
    '<form id="acc-create-form" autocomplete="off">' +
      '<div class="acc-subhead"><strong>新增本地账户</strong><span>新账户可用自己的用户名和密码登录，管理自己的插件账号</span></div>' +
      '<div class="acc-create-grid">' +
        '<input id="acc-new-username" class="acc-input" type="text" placeholder="用户名（2-48 个字符）" />' +
        '<input id="acc-new-display" class="acc-input" type="text" placeholder="显示名称（可选）" />' +
        '<input id="acc-new-password" class="acc-input" type="password" placeholder="初始密码（≥6 位）" autocomplete="new-password" />' +
        '<select id="acc-new-role" class="acc-role-select"><option value="member">成员</option><option value="admin">管理员</option></select>' +
        '<button class="btn primary" type="submit">新增账户</button>' +
      '</div>' +
    '</form>' +
    '<div class="field"><div class="field-info"><strong>启动时要求登录</strong>' +
      '<span>默认开启：每次启动后必须输入本地账户密码才能进入；关闭后直接进入最近使用的账户</span></div>' +
      '<div class="field-control"><label class="switch"><input type="checkbox" id="acc-require-login"' +
        (data.require_login ? ' checked' : '') + ' /><span></span></label></div></div>'
  ) : '<p class="note" style="margin:10px 0 0">只有管理员可以新增、删除、重置密码或修改登录设置。</p>';
  const localCard = card('本地账户', '宿主统一管理全部本地账户；账号仅保存在本机，密码使用 PBKDF2 加盐摘要存储。',
    accountRows + createForm);

  // ---- 插件账号（宿主托管，可保存多个）
  const pluginBlocks = plugins.map((plugin) => {
    const items = pluginItems.filter((item) => item.plugin_id === plugin.id);
    const methods = plugin.login_methods || {};
    const statusChips = !plugin.enabled
      ? '<span class="md-chip danger">已禁用</span>'
      : (!plugin.ready ? '<span class="md-chip">插件未就绪</span>' : '<span class="md-chip">已就绪</span>');
    const itemRows = items.length ? items.map((item) => {
      const profile = item.profile || {};
      const nickname = profile.nickname || profile.uname || '';
      const uid = profile.user_id || profile.mid || '';
      const vip = profile.vip ? (profile.vip_label || '会员') : '';
      const chips = (item.is_active ? '<span class="md-chip primary">当前使用</span>' : '') +
        (item.shared ? '<span class="md-chip">来自 ' + esc(item.owner_display_name || item.owner_username) + ' 的共享</span>' : '') +
        (profile.logged_in === false ? '<span class="md-chip danger">登录已失效</span>' : '') +
        (vip ? '<span class="md-chip">' + esc(vip) + '</span>' : '');
      const actions =
        (!item.is_active ? '<button class="btn small" data-pa-action="activate" data-pa-id="' + esc(item.id) + '">设为当前</button>' : '') +
        '<button class="btn ghost small" data-pa-action="check" data-pa-id="' + esc(item.id) + '">刷新状态</button>' +
        (item.is_owner
          ? '<button class="btn ghost small" data-pa-action="rename" data-pa-id="' + esc(item.id) + '" data-pa-label="' +
              esc(item.label) + '">重命名</button>' +
            '<button class="btn ghost small" data-pa-action="access" data-pa-id="' + esc(item.id) + '">访问权限</button>' +
            '<button class="btn ghost small danger" data-pa-action="delete" data-pa-id="' + esc(item.id) + '" data-pa-label="' +
              esc(item.label) + '">删除</button>'
          : '');
      let accessPanel = '';
      if (item.is_owner) {
        const mode = (item.access && item.access.mode) || 'private';
        const sharedSet = new Set((item.access && item.access.shared_with) || []);
        const othersForAccess = accounts.filter((account) => account.id !== item.owner);
        accessPanel = '<div class="acc-access-panel" data-pa-access-panel="' + esc(item.id) + '" hidden>' +
          '<p class="hint" style="margin:0 0 8px">访问权：私有 = 只有自己可用；共享 = 允许勾选的其它本地账户在播放时使用这个插件账号。</p>' +
          '<div class="acc-access-mode">' +
            '<label><input type="radio" name="pa-mode-' + esc(item.id) + '" value="private"' + (mode !== 'shared' ? ' checked' : '') + ' /> 私有</label>' +
            '<label><input type="radio" name="pa-mode-' + esc(item.id) + '" value="shared"' + (mode === 'shared' ? ' checked' : '') + ' /> 共享</label>' +
          '</div>' +
          (othersForAccess.length
            ? '<div class="acc-share-list">' + othersForAccess.map((account) =>
                '<label class="acc-share-item"><input type="checkbox" data-pa-share-target="' + esc(account.id) + '"' +
                (sharedSet.has(account.id) ? ' checked' : '') + ' /><span>' +
                esc(account.display_name || account.username) + ' <em>@' + esc(account.username) + '</em></span></label>').join('') + '</div>'
            : '<p class="note" style="margin:0">还没有其它本地账户可供共享。</p>') +
          '<div class="row" style="margin-top:8px"><button class="btn primary small" data-pa-action="access-save" data-pa-id="' +
            esc(item.id) + '">保存访问权限</button></div>' +
        '</div>';
      }
      return '<div class="acc-plugin-row" data-pa-row="' + esc(item.id) + '">' +
        '<div class="acc-plugin-main"><div class="acc-plugin-info"><strong>' + esc(item.label || '未命名账号') + '</strong>' +
          '<span>' + (nickname ? esc(nickname) : '未获取到账号资料') + (uid ? ' · uid ' + esc(uid) : '') +
            (item.is_owner ? '' : ' · 所有者 ' + esc(item.owner_display_name || item.owner_username)) + '</span></div>' +
          '<div class="acc-plugin-chips">' + chips + '</div></div>' +
        '<div class="row acc-plugin-actions">' + actions + '</div>' + accessPanel + '</div>';
    }).join('') : '<p class="note" style="margin:6px 0 0">还没有保存的账号。' +
      ((methods.qr || methods.cookie) ? '支持保存同一插件的多个账号，可随时切换当前使用。' : '') + '</p>';

    let addForm = '';
    if (plugin.enabled && plugin.ready) {
      addForm = '<div class="acc-add-box" data-add-box="' + esc(plugin.id) + '">' +
        '<div class="acc-subhead"><strong>添加账号</strong><span>凭据会加密保存在宿主，不会写入插件目录</span></div>' +
        '<input class="acc-input acc-add-label" data-add-label type="text" placeholder="备注名称（可选，例如：主账号 / 小号）" />' +
        (methods.cookie
          ? '<textarea class="acc-textarea" data-add-cookie placeholder="粘贴 ' + esc(plugin.name) + ' 的 Cookie（如 ' +
              (plugin.platform === 'netease' ? 'MUSIC_U' : plugin.platform === 'bilibili' ? 'SESSDATA' : 'Cookie') +
              ' 或整段 Cookie）"></textarea>' +
            '<div class="row" style="gap:8px;flex-wrap:wrap"><button class="btn primary small" data-add-cookie-btn="' +
              esc(plugin.id) + '">使用 Cookie 登录并保存</button>' +
            (methods.qr ? '<button class="btn ghost small" data-add-qr-btn="' + esc(plugin.id) + '">扫码登录</button>' : '') +
            '</div>'
          : (methods.qr ? '<div class="row"><button class="btn primary small" data-add-qr-btn="' + esc(plugin.id) +
              '">扫码登录</button></div>' : '')) +
        (methods.qr
          ? '<div class="ps-qr acc-qr-box" data-qr-box hidden>' +
              '<div class="ps-qr-canvas"><canvas data-qr-canvas width="180" height="180"></canvas></div>' +
              '<div class="ps-qr-side"><strong>扫码登录</strong><div class="state" data-qr-state>正在获取二维码…</div></div>' +
            '</div>'
          : '') +
        '<div class="state" data-add-msg></div>' +
      '</div>';
    } else {
      addForm = '<p class="note" style="margin:8px 0 0">' +
        (!plugin.enabled ? '插件已禁用，启用后才能添加账号。' : '插件进程未就绪，启动后才能添加账号。') + '</p>';
    }
    return '<div class="acc-plugin-block" data-plugin-block="' + esc(plugin.id) + '">' +
      '<div class="acc-plugin-head"><strong>' + esc(plugin.name) + '</strong>' +
        '<span class="note">' + esc(plugin.platform) + (plugin.version ? ' · v' + esc(plugin.version) : '') + '</span>' +
        statusChips + '</div>' +
      '<div class="acc-plugin-list">' + itemRows + '</div>' + addForm + '</div>';
  }).join('');
  const pluginCard = card('插件账号', '整合全部插件的账号功能：账号统一存储在宿主并归属于当前本地账户，可保存多个；' +
    '所有者可以设置自己插件账户的访问权（私有 / 共享给指定本地账户）。',
    pluginBlocks || '<p class="note" style="margin:0">当前没有支持账号登录的插件。');

  // ---- 登录会话（管理员：查看 / 修改失效日期 / 下线）
  // 本机（127.0.0.1）发起的会话默认永不失效；远程会话 30 天未活跃自动失效。
  const sessions = sessionsResp.code === 0 && sessionsResp.data && Array.isArray(sessionsResp.data.items)
    ? sessionsResp.data.items : [];
  const expiryLabel = (item) => item.expires_at > 0
    ? '固定失效日期 ' + fmtEpoch(item.expires_at)
    : (item.local ? '本机登录 · 永不失效' : '30 天未活跃自动失效');
  const epochToLocalInput = (epoch) => {
    const d = new Date(epoch * 1000);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  };
  const sessionRows = sessions.map((item) => {
    const chips =
      '<span class="md-chip' + (item.local ? ' primary' : '') + '">' + (item.local ? '本机' : '远程') + '</span>' +
      (item.current ? '<span class="md-chip primary">当前会话</span>' : '') +
      (item.expires_at > 0 ? '<span class="md-chip">已设固定失效日期</span>' : '');
    const controls = isAdmin
      ? '<div class="row acc-session-actions">' +
          '<input type="datetime-local" class="acc-input acc-expiry-input" data-ss-expiry-input="' + esc(item.token_prefix) +
            '" value="' + epochToLocalInput(item.expires_at > 0 ? item.expires_at : Date.now() / 1000 + 86400) + '" />' +
          '<button class="btn ghost small" data-ss-action="set-expiry" data-ss-token="' + esc(item.token_prefix) + '">设定失效日期</button>' +
          (item.expires_at > 0 ? '<button class="btn ghost small" data-ss-action="default" data-ss-token="' + esc(item.token_prefix) + '">恢复默认</button>' : '') +
          '<button class="btn ghost small danger" data-ss-action="revoke" data-ss-token="' + esc(item.token_prefix) + '">下线</button>' +
        '</div>'
      : '';
    return '<div class="field acc-row"><div class="field-info"><strong>' +
      esc(item.account_name || item.account_username || '未知账户') + ' ' + chips +
      '</strong><span>' + esc(item.token_prefix) + '… · 登录于 ' + fmtEpoch(item.created_at) +
      ' · 最近活跃 ' + fmtEpoch(item.last_seen) + ' · ' + expiryLabel(item) + '</span></div>' + controls + '</div>';
  }).join('');
  const sessionCard = isAdmin ? card('登录会话', '本机发起的登录默认永不失效；远程设备 30 天未活跃自动失效。' +
    '可以给任意会话指定固定失效日期，或直接下线。',
    sessionRows || '<p class="note" style="margin:0">当前没有活跃的登录会话。</p>') : '';

  // ---- 曲库权限
  const accessChip = library.access_level === 'owner'
    ? '<span class="md-chip primary">所有者</span>'
    : (library.has_access ? '<span class="md-chip primary">已向当前账户开放</span>'
                          : '<span class="md-chip danger">未向当前账户开放</span>');
  const libraryBody =
    '<div class="field"><div class="field-info"><strong>曲库所有者</strong><span>' +
      esc(library.owner_display_name || library.owner_username || '—') +
      '（@' + esc(library.owner_username || '—') + '）</span></div>' +
      '<div class="field-control">' + accessChip + '</div></div>' +
    (library.can_manage
      ? (others.length
          ? '<p class="hint" style="margin:10px 0 6px">勾选允许访问本曲库的本地账户（未勾选 = 仅所有者可用）：</p>' +
            '<div class="acc-share-list">' + others.map((account) =>
              '<label class="acc-share-item"><input type="checkbox" data-lib-share="' + esc(account.id) + '"' +
              (libShared.has(account.id) ? ' checked' : '') + ' /><span>' +
              esc(account.display_name || account.username) + ' <em>@' + esc(account.username) + ' · ' +
              accountRoleLabel(account.role) + '</em></span></label>').join('') + '</div>' +
            '<div class="row" style="margin-top:10px"><button class="btn primary" id="acc-lib-save">保存曲库权限</button></div>'
          : '<p class="note" style="margin:10px 0 0">还没有其它本地账户；新增本地账户后即可在这里把曲库开放给它。</p>')
      : '<p class="hint" style="margin:10px 0 0">只有曲库所有者或管理员可以修改曲库开放范围。</p>');
  const libraryCard = card('曲库权限', '曲库存储带有账户属性：曲库归属于所有者，可在下面开放给其它本地账户。', libraryBody);

  host.innerHTML = currentCard + localCard + sessionCard + pluginCard + libraryCard;

  // ---- 事件绑定
  const reload = () => renderTab(root);
  const say = async (resp, okText) => {
    if (resp && resp.code === 0) { toast(okText, 'ok'); reload(); return true; }
    toast(errText(resp || {code: 1011, message: '请求失败'}), 'error');
    return false;
  };

  const logoutBtn = $('#acc-logout', host);
  if (logoutBtn) logoutBtn.addEventListener('click', async () => {
    if (!(await confirmDialog({title: '退出登录', message: '退出后需要重新输入密码才能进入，确定退出当前账户？',
      okLabel: '退出登录', danger: true}))) return;
    logoutLocalAccount();
  });

  const displaySave = $('#acc-display-save', host);
  if (displaySave) displaySave.addEventListener('click', async () => {
    const value = String($('#acc-display-input', host).value || '').trim();
    if (!value) { toast('显示名称不能为空', 'warn'); return; }
    displaySave.disabled = true;
    const resp = await api('POST', '/music/accounts/update', {id: current.id, display_name: value});
    displaySave.disabled = false;
    say(resp, '显示名称已保存');
  });

  const passForm = $('#acc-pass-form', host);
  if (passForm) passForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const oldPassword = String($('#acc-old-pass', host).value || '');
    const newPassword = String($('#acc-new-pass', host).value || '');
    const newPassword2 = String($('#acc-new-pass2', host).value || '');
    if (!oldPassword) { toast('请输入原密码', 'warn'); return; }
    if (newPassword.length < 6) { toast('新密码至少 6 位', 'warn'); return; }
    if (newPassword !== newPassword2) { toast('两次输入的新密码不一致', 'warn'); return; }
    const resp = await api('POST', '/music/accounts/password', {old_password: oldPassword, new_password: newPassword});
    if (resp.code === 0) {
      toast('密码已修改', 'ok');
      $('#acc-old-pass', host).value = '';
      $('#acc-new-pass', host).value = '';
      $('#acc-new-pass2', host).value = '';
    } else {
      toast(errText(resp), 'error');
    }
  });

  const createFormEl = $('#acc-create-form', host);
  if (createFormEl) createFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const username = String($('#acc-new-username', host).value || '').trim();
    const displayName = String($('#acc-new-display', host).value || '').trim();
    const password = String($('#acc-new-password', host).value || '');
    const role = $('#acc-new-role', host).value;
    if (username.length < 2) { toast('用户名至少 2 个字符', 'warn'); return; }
    if (password.length < 6) { toast('初始密码至少 6 位', 'warn'); return; }
    const resp = await api('POST', '/music/accounts/create', {
      username, display_name: displayName, password, role
    });
    say(resp, '已新增本地账户：' + username);
  });

  $$('[data-acc-role]', host).forEach((select) => {
    select.addEventListener('change', async () => {
      const resp = await api('POST', '/music/accounts/update', {id: select.dataset.accRole, role: select.value});
      if (resp.code === 0) { toast('角色已更新', 'ok'); reload(); }
      else { toast(errText(resp), 'error'); reload(); }
    });
  });

  $$('[data-acc-reset]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.accReset;
      const username = button.dataset.accName || id;
      const password = await promptDialog({
        title: '重置密码 · ' + username,
        label: '为该账户设置新密码（至少 6 位）',
        placeholder: '新密码'
      });
      if (password == null) return;
      if (String(password).length < 6) { toast('新密码至少 6 位', 'warn'); return; }
      const resp = await api('POST', '/music/accounts/reset-password', {id, new_password: String(password)});
      say(resp, '已重置 ' + username + ' 的密码');
    });
  });

  $$('[data-acc-delete]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.accDelete;
      const name = button.dataset.accName || id;
      if (!(await confirmDialog({
        title: '删除本地账户',
        message: '确定删除本地账户「' + name + '」？其名下的插件账户与共享记录会一并移除，不可恢复。',
        okLabel: '删除', danger: true
      }))) return;
      const resp = await api('DELETE', '/music/accounts/' + encodeURIComponent(id));
      say(resp, '已删除本地账户');
    });
  });

  const requireToggle = $('#acc-require-login', host);
  if (requireToggle) requireToggle.addEventListener('change', async () => {
    const resp = await api('POST', '/music/accounts/settings', {require_login: requireToggle.checked});
    if (resp.code === 0) toast(requireToggle.checked ? '已开启：启动时需要登录' : '已关闭：启动时不再要求登录', 'ok');
    else { requireToggle.checked = !requireToggle.checked; toast(errText(resp), 'error'); }
  });

  // ---- 登录会话操作（设定失效日期 / 恢复默认 / 下线）
  $$('[data-ss-action]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const action = button.dataset.ssAction;
      const token = button.dataset.ssToken || '';
      if (action === 'set-expiry') {
        const input = $('[data-ss-expiry-input="' + token + '"]', host);
        const value = input && input.value ? Math.floor(new Date(input.value).getTime() / 1000) : 0;
        if (!value) { toast('请先选择失效日期', 'warn'); return; }
        if (value * 1000 <= Date.now()) { toast('失效日期必须晚于当前时间', 'warn'); return; }
        const resp = await api('POST', '/music/accounts/sessions/set-expiry', {token_prefix: token, expires_at: value});
        say(resp, '会话失效日期已更新');
      } else if (action === 'default') {
        const resp = await api('POST', '/music/accounts/sessions/set-expiry', {token_prefix: token, expires_at: 0});
        say(resp, '已恢复默认失效策略');
      } else if (action === 'revoke') {
        if (!(await confirmDialog({title: '下线登录会话',
          message: '下线后该设备需要重新输入密码登录。确定下线该会话？',
          okLabel: '下线', danger: true}))) return;
        const resp = await api('POST', '/music/accounts/sessions/revoke', {token_prefix: token});
        say(resp, '会话已下线');
      }
    });
  });

  // ---- 插件账号操作
  const paAction = async (action, id, extra) => {
    if (action === 'activate') {
      const resp = await api('POST', '/music/accounts/plugins/' + encodeURIComponent(id) + '/activate', {});
      return say(resp, '已切换当前使用的插件账户');
    }
    if (action === 'check') {
      const resp = await api('POST', '/music/accounts/plugins/' + encodeURIComponent(id) + '/check', {});
      if (resp.code === 0) {
        const loginState = resp.data && resp.data.login ? resp.data.login : {};
        toast(loginState.logged_in ? '登录状态有效' : '登录状态已失效，请重新登录该账号', loginState.logged_in ? 'ok' : 'warn');
        reload();
        return true;
      }
      toast(errText(resp), 'error');
      return false;
    }
    if (action === 'rename') {
      const label = await promptDialog({title: '重命名插件账户', label: '备注名称', value: extra.label || '', placeholder: '例如：主账号'});
      if (label == null) return false;
      const resp = await api('POST', '/music/accounts/plugins/' + encodeURIComponent(id) + '/update',
        {label: String(label).trim()});
      return say(resp, '已重命名');
    }
    if (action === 'delete') {
      if (!(await confirmDialog({title: '删除插件账户',
        message: '确定删除插件账户「' + (extra.label || id) + '」？宿主机密数据库里的凭据会一并删除。',
        okLabel: '删除', danger: true}))) return false;
      const resp = await api('DELETE', '/music/accounts/plugins/' + encodeURIComponent(id));
      return say(resp, '已删除插件账户');
    }
    if (action === 'access-save') {
      const panel = $('[data-pa-access-panel="' + id + '"]', host);
      if (!panel) return false;
      const modeInput = panel.querySelector('input[type="radio"][name="pa-mode-' + id + '"]:checked');
      const mode = modeInput ? modeInput.value : 'private';
      const shared = $$('[data-pa-share-target]', panel).filter((input) => input.checked)
        .map((input) => input.dataset.paShareTarget);
      const resp = await api('POST', '/music/accounts/plugins/' + encodeURIComponent(id) + '/access',
        {mode, shared_with: shared});
      return say(resp, mode === 'shared' ? '访问权限已保存（共享给 ' + shared.length + ' 个账户）' : '访问权限已设为私有');
    }
    return false;
  };

  $$('[data-pa-action]', host).forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.paAction;
      const id = button.dataset.paId;
      if (action === 'access') {
        const panel = $('[data-pa-access-panel="' + id + '"]', host);
        if (panel) panel.hidden = !panel.hidden;
        return;
      }
      paAction(action, id, {label: button.dataset.paLabel || ''});
    });
  });

  // 添加账号：Cookie 登录
  $$('[data-add-cookie-btn]', host).forEach((button) => {
    button.addEventListener('click', async () => {
      const pluginId = button.dataset.addCookieBtn;
      const block = $('[data-plugin-block="' + pluginId + '"]', host);
      if (!block) return;
      const labelInput = $('[data-add-label]', block);
      const cookieInput = $('[data-add-cookie]', block);
      const msg = $('[data-add-msg]', block);
      const cookie = String(cookieInput ? cookieInput.value : '').trim();
      if (!cookie) { if (msg) { msg.textContent = '请先粘贴 Cookie'; msg.className = 'state warn'; } return; }
      button.disabled = true;
      if (msg) { msg.textContent = '正在验证并保存…'; msg.className = 'state'; }
      const resp = await api('POST', '/music/accounts/plugins/login-cookie', {
        plugin_id: pluginId,
        label: labelInput ? String(labelInput.value || '').trim() : '',
        cookie
      });
      button.disabled = false;
      if (resp.code === 0) {
        const acc = resp.data && resp.data.account ? resp.data.account : {};
        const name = (acc.profile && (acc.profile.nickname || acc.profile.uname)) || acc.label || '';
        toast('登录成功' + (name ? '：' + name : '') + '，账号已保存到当前本地账户', 'ok');
        reload();
      } else if (msg) {
        msg.textContent = errText(resp);
        msg.className = 'state err';
      }
    });
  });

  // 添加账号：扫码登录（多账号时每次扫码都会新增一个插件账户）
  let accQrTimer = null;
  const stopAccQr = () => {
    if (accQrTimer) { clearInterval(accQrTimer); accQrTimer = null; }
    if (pluginQrStop === stopAccQr) pluginQrStop = null;
  };
  pluginQrStop = stopAccQr;
  const startAccountQr = async (pluginId, block, button) => {
    stopAccQr();
    if (seq !== pluginDetailSeq) return;
    const box = $('[data-qr-box]', block);
    const canvas = $('[data-qr-canvas]', block);
    const stateEl = $('[data-qr-state]', block);
    const msg = $('[data-add-msg]', block);
    if (!box || !canvas) return;
    box.hidden = false;
    const setQr = (text, tone) => { if (stateEl) { stateEl.textContent = text || ''; stateEl.className = 'state' + (tone ? ' ' + tone : ''); } };
    setQr('正在获取二维码…');
    if (button) button.disabled = true;
    const labelInput = $('[data-add-label]', block);
    const label = labelInput ? String(labelInput.value || '').trim() : '';
    const resp = await api('POST', '/music/accounts/plugins/qr-start', {plugin_id: pluginId});
    if (button) button.disabled = false;
    if (seq !== pluginDetailSeq) return;
    if (resp.code !== 0) { setQr(errText(resp), 'err'); return; }
    const info = resp.data || {};
    const qrUrl = info.url || info.qr_url || '';
    if (!qrUrl) { setQr('插件没有返回二维码内容', 'err'); return; }
    try { drawQr(canvas, qrUrl, {size: 180}); }
    catch (error) { setQr('二维码绘制失败：' + (error && error.message ? error.message : error), 'err'); return; }
    setQr(info.hint || '请使用对应 App 扫码');
    if (msg) { msg.textContent = ''; msg.className = 'state'; }
    const key = info.key || '';
    let busy = false;
    let errors = 0;
    accQrTimer = setInterval(async () => {
      if (busy) return;
      if (!canvas.isConnected || seq !== pluginDetailSeq) { stopAccQr(); return; }
      busy = true;
      const poll = await api('POST', '/music/accounts/plugins/qr-check', {plugin_id: pluginId, key, label});
      busy = false;
      if (!canvas.isConnected || seq !== pluginDetailSeq) { stopAccQr(); return; }
      if (poll.code !== 0) {
        errors += 1;
        if (errors >= 3) { stopAccQr(); setQr(errText(poll), 'err'); }
        else setQr(errText(poll) + '（重试中…）', 'warn');
        return;
      }
      errors = 0;
      const st = poll.data || {};
      const status = st.status || st.state || '';
      if (status === 'success') {
        stopAccQr();
        const acc = st.account;
        const who = acc && acc.profile ? (acc.profile.nickname || acc.profile.uname || acc.label || '') : '';
        toast('登录成功' + (who ? '：' + who : '') + '，账号已保存到当前本地账户', 'ok');
        reload();
        return;
      }
      if (status === 'scanned') { setQr(st.hint || '已扫码，请在手机上确认登录', 'warn'); return; }
      if (status === 'expired') { stopAccQr(); setQr(st.hint || '二维码已过期，请重新点击扫码登录', 'warn'); return; }
      if (status === 'blocked') { stopAccQr(); setQr(st.hint || '风控拒绝了扫码登录，请改用 Cookie 登录', 'err'); return; }
      setQr(st.hint || '等待扫码…');
    }, 2500);
  };
  $$('[data-add-qr-btn]', host).forEach((button) => {
    button.addEventListener('click', () => {
      const pluginId = button.dataset.addQrBtn;
      const block = $('[data-plugin-block="' + pluginId + '"]', host);
      if (block) startAccountQr(pluginId, block, button);
    });
  });

  // 曲库权限保存
  const libSave = $('#acc-lib-save', host);
  if (libSave) libSave.addEventListener('click', async () => {
    const shared = $$('[data-lib-share]', host).filter((input) => input.checked)
      .map((input) => input.dataset.libShare);
    const resp = await api('POST', '/music/accounts/library', {shared_with: shared});
    say(resp, shared.length ? '曲库已开放给 ' + shared.length + ' 个本地账户' : '曲库已设为仅所有者可用');
  });
}

async function renderPluginDetail(host, pluginId, root) {
  host.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  const detailSeq = pluginDetailSeq;
  const [response, listResult] = await Promise.all([
    api('GET', '/music/plugins/' + encodeURIComponent(pluginId) + '/settings'),
    api('GET', '/music/plugins')
  ]);
  // 等接口的时候用户可能已经切走了：别把旧页面又画回来、更别启动第二条轮询
  if (detailSeq !== pluginDetailSeq) return;
  if (response.code !== 0) {
    host.innerHTML = '<div class="set-card"><h4>打不开插件设置</h4>' +
      '<p class="hint">' + esc(errText(response)) + '</p>' +
      '<div class="row" style="gap:10px;margin-top:8px">' +
        '<button class="btn" data-pd-back>返回插件列表</button>' +
        '<button class="btn ghost" data-pd-retry>重试</button></div></div>';
    const back = $('[data-pd-back]', host);
    if (back) back.addEventListener('click', goPluginList);
    const retry = $('[data-pd-retry]', host);
    if (retry) retry.addEventListener('click', () => renderTab(root));
    return;
  }

  const data = response.data || {};
  const entry = (((listResult.data || {}).plugins) || []).find((plugin) => plugin.id === pluginId) || {};
  const schema = (data.settings_schema && data.settings_schema.schema) || [];
  const endpoint = data.endpoint || (data.settings_schema && data.settings_schema.endpoint) || '';
  const values = data.values || {};
  const login = data.login || {};
  const platform = (data.platforms && data.platforms[0]) || pluginId;
  const canLogin = login.logged_in != null;  // 插件上报了登录态 → 支持登录
  const permissions = Array.isArray(data.permissions) ? data.permissions : [];
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities : [];
  const kind = pluginCategory({type: data.type, capabilities});

  // 移动端顶部条跟着换成插件名（桌面这个头是隐藏的，不影响侧栏布局）
  const head = $('.settings-mobile-head');
  if (head) {
    const eyebrow = $('.eyebrow', head);
    const title = $('strong', head);
    const desc = $('.sm-head-desc', head);
    if (eyebrow) eyebrow.textContent = '设置 · 插件';
    if (title) title.textContent = data.name || pluginId;
    if (desc) desc.textContent = [data.version ? 'v' + data.version : '', kind.label,
      (data.platforms || []).join(' / ')].filter(Boolean).join(' · ');
  }

  const rows = schema.map((field) => {
    const key = field.key;
    const value = values[key] != null ? values[key] : (field.default != null ? field.default : '');
    const min = field.min != null ? ' min="' + esc(field.min) + '"' : '';
    const max = field.max != null ? ' max="' + esc(field.max) + '"' : '';
    const step = field.type === 'int' || field.type === 'number' ? ' step="1"' : '';
    return '<div class="field">' +
      '<div class="field-info"><strong>' + esc(field.label || key) + '</strong>' +
      (field.hint ? '<span>' + esc(field.hint) + '</span>' : '') + '</div>' +
      '<div class="field-control">' +
        '<input id="ps-' + esc(key) + '" type="number"' + min + max + step + ' value="' + esc(value) + '" />' +
      '</div>' +
      '</div>';
  }).join('');

  const permissionRows = permissions.map((item) => {
    const mode = item.mode || 'ask';
    const granted = !!item.granted;
    const tone = granted ? ' granted' : (mode === 'denied' ? ' denied' : '');
    const modes = [
      ['ask', '未授权（用到了再问）'],
      ['always', '始终允许'],
      ['session', '仅本次运行'],
      ['denied', '拒绝']
    ];
    const state = granted
      ? (mode === 'session' ? '仅本次运行有效' : '已授权')
      : (mode === 'denied' ? '已拒绝：请求会返回 1053' : '未授权：插件调用时会被拦截');
    return '<div class="perm-row">' +
      '<span class="perm-icon' + tone + '">' + icon(PERMISSION_ICONS[item.permission] || 'info', 20) + '</span>' +
      '<span class="perm-text"><strong>' + esc(item.label || PERMISSION_LABELS[item.permission] || item.permission) +
        (item.risk ? '<span class="md-chip" style="margin-left:8px">风险 ' + esc(item.risk) + '</span>' : '') +
      '</strong><span>' + esc(state) + '</span></span>' +
      '<select data-permission-mode="' + esc(item.permission) + '">' +
        modes.map((pair) => '<option value="' + pair[0] + '"' +
          (pair[0] === mode ? ' selected' : '') + '>' + esc(pair[1]) + '</option>').join('') +
      '</select></div>';
  }).join('');

  const permissionBlock = permissions.length
    ? card('权限授权', '插件使用受限服务（读取曲库、控制播放器、写文件等）前必须先获得你的同意；' +
        '这里可以随时改：允许 / 仅本次运行 / 拒绝。拒绝后插件的对应请求会返回 1053。', permissionRows)
    : card('权限授权', '', '<p class="note" style="margin:0">该插件没有声明任何受限权限。</p>');

  const summary = data.account_summary || null;
  const activePluginAccount = summary && summary.active ? summary.active : null;
  const pluginAccountName = activePluginAccount && activePluginAccount.profile
    ? (activePluginAccount.profile.nickname || activePluginAccount.profile.uname || '') : '';
  const pluginAccountBlock = summary ? (
    '<div class="field"><div class="field-info"><strong>当前插件账户</strong><span>' +
      (activePluginAccount
        ? esc(activePluginAccount.label) + (pluginAccountName ? '（' + esc(pluginAccountName) + '）' : '') +
          (activePluginAccount.is_owner ? '' : ' · 来自 ' + esc(activePluginAccount.owner_display_name || activePluginAccount.owner_username) + ' 的共享')
        : '未选择插件账户（未登录）') +
      '</span></div><div class="field-control"><span class="md-chip">' + (summary.total || 0) + ' 个账号</span></div></div>' +
    '<p class="hint" style="margin:8px 0 10px">插件账号统一保存在宿主账户系统里：可在「账号」设置中新增多个账号、切换当前使用、刷新登录态或设置访问权。</p>' +
    '<button type="button" class="btn primary" data-pd-accounts>' + icon('user', 16) + '管理插件账号</button>'
  ) : '';

  const diagnostics =
    '<div class="field"><div class="field-info"><strong>插件版本</strong></div>' +
      '<div class="field-control"><span class="md-chip">v' + esc(data.version || '?') + '</span></div></div>' +
    '<div class="field"><div class="field-info"><strong>类型</strong></div>' +
      '<div class="field-control"><span class="md-chip">' + esc(kind.label) + '</span></div></div>' +
    (endpoint ? '<div class="field"><div class="field-info"><strong>Endpoint</strong></div>' +
      '<div class="field-control"><code style="font-size:12px">' + esc(endpoint) + '</code></div></div>' : '') +
    ((data.platforms || []).length
      ? '<div class="field"><div class="field-info"><strong>平台</strong></div>' +
        '<div class="field-control"><span class="md-chip">' + esc(data.platforms.join(' / ')) + '</span></div></div>'
      : '') +
    (capabilities.length
      ? '<div class="field"><div class="field-info"><strong>能力</strong><span>' + esc(capabilities.join(' · ')) + '</span></div></div>'
      : '');

  const removable = data.type !== 'function' && !data.has_implementation;

  const warningBlock = data.warning
    ? '<div class="assist-card" style="background:var(--md-surface-container-high);color:var(--md-on-surface)">' +
      icon('warning', 22) + '<div><strong>提示</strong><p>' + esc(data.warning) + '</p></div></div>'
    : '';

  host.innerHTML =
    '<div class="pd-head">' +
      '<button class="icon-btn pd-back" data-pd-back title="返回插件列表">' + icon('chevronLeft', 24) + '</button>' +
      pluginAvatarHtml({id: pluginId, version: data.version}, Object.assign({}, kind, {big: true}), 'lg') +
      '<div class="pd-title"><strong>' + esc(data.name || pluginId) + '</strong>' +
        '<span>' + esc([data.version ? 'v' + data.version : '', kind.label,
          (data.platforms || []).join(' / ')].filter(Boolean).join(' · ')) + '</span></div>' +
      (entry.ui && entry.ui.panel
        ? '<button class="icon-btn" data-pd-panel title="打开插件面板">' + icon('sliders', 20) + '</button>'
        : '') +
      '<label class="switch" title="启用 / 停用"><input type="checkbox" id="pd-enabled"' +
        (data.enabled !== false ? ' checked' : '') + ' /><span></span></label>' +
    '</div>' +
    '<div class="settings-panel-body">' +
      warningBlock +
      permissionBlock +
      (summary ? card('账号', '账号由宿主统一托管：插件不再把 Cookie 写入插件目录，登录 / 切换都在账号设置里完成。', pluginAccountBlock) : '') +
      (schema.length ? card('插件行为', '修改后保存到宿主 settings.json，下次启动插件时生效。',
        '<form id="plugin-settings-form" autocomplete="off">' + rows +
        '<div class="row" style="gap:8px;margin-top:14px;flex-wrap:wrap">' +
          '<button type="submit" class="btn primary">保存到宿主设置</button>' +
          (endpoint ? '<button type="button" class="btn ghost" id="ps-open-external">打开登录 / 设置页</button>' : '') +
        '</div></form>') : '') +
      card('版本与诊断', '', diagnostics +
        '<div class="row" style="gap:8px;margin-top:12px;flex-wrap:wrap">' +
          '<button class="btn ghost small" data-pd-manifest>' + icon('eye', 16) + '查看清单</button>' +
        '</div>') +
      (removable
        ? card('移除插件', '删除会移除插件清单与插件目录，设置与数据目录一并清理，不可撤销。',
            '<button class="btn danger" data-pd-delete>' + icon('trash', 16) + '删除插件</button>')
        : '') +
    '</div>';

  $$('[data-plugin-icon]', host).forEach((img) => {
    img.addEventListener('error', () => { img.style.display = 'none'; });
    img.addEventListener('load', () => { img.classList.add('loaded'); });
    if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
  });

  const back = $('[data-pd-back]', host);
  if (back) back.addEventListener('click', goPluginList);

  const enabled = $('#pd-enabled', host);
  if (enabled) enabled.addEventListener('change', async () => {
    const resp = await api('POST', '/music/plugins/' + encodeURIComponent(pluginId) + '/enabled', {enabled: enabled.checked});
    if (resp.code === 0) toast(enabled.checked ? '插件已启用' : '插件已禁用', 'ok');
    else { enabled.checked = !enabled.checked; toast(errText(resp), 'error'); }
  });

  const panelButton = $('[data-pd-panel]', host);
  if (panelButton) panelButton.addEventListener('click', () => {
    openPluginPanel(pluginId, '插件面板 · ' + pluginId);
  });

  const form = $('#plugin-settings-form', host);
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const next = {};
      for (const field of schema) {
        const input = $('#ps-' + field.key, host);
        if (!input) continue;
        let value = Number(input.value);
        if (Number.isNaN(value)) value = field.default != null ? field.default : 0;
        if (field.min != null && value < field.min) value = field.min;
        if (field.max != null && value > field.max) value = field.max;
        next[field.key] = value;
      }
      const resp = await api('POST', '/music/plugins/' + encodeURIComponent(pluginId) + '/settings', {values: next});
      if (resp.code === 0) toast('已保存到 settings.json，下次启动插件生效', 'ok');
      else toast(errText(resp), 'error');
    });
  }

  const permissionLabelMap = {};
  permissions.forEach((item) => { permissionLabelMap[item.permission] = item.label || item.permission; });
  $$('[data-permission-mode]', host).forEach((select) => {
    select.addEventListener('change', async () => {
      const permission = select.dataset.permissionMode;
      const mode = select.value;
      const resp = await api('POST', '/music/plugins/' + encodeURIComponent(pluginId) + '/permissions',
        {permission, mode});
      if (resp.code === 0) {
        const label = mode === 'always' ? '已始终允许' : mode === 'session' ? '已允许本次运行'
          : mode === 'denied' ? '已拒绝' : '已改为未授权';
        toast((permissionLabelMap[permission] || permission) + '：' + label, 'ok');
        renderTab(root);   // 状态文案（已授权 / 已拒绝）跟着刷新
      } else {
        toast(errText(resp), 'error');
        select.value = 'ask';
      }
    });
  });

  const external = $('#ps-open-external', host);
  if (external) external.addEventListener('click', () => {
    if (!endpoint) { toast('插件未声明 endpoint', 'warn'); return; }
    // 优先打开登录页（如 /login），否则打开 /settings
    openPluginPage(endpoint, data.login_page || '');
  });

  const manifestBtn = $('[data-pd-manifest]', host);
  if (manifestBtn) manifestBtn.addEventListener('click', async () => {
    const resp = await api('GET', '/music/plugins/' + encodeURIComponent(pluginId));
    if (resp.code !== 0) { toast(errText(resp), 'error'); return; }
    openModal({
      title: '插件清单 · ' + pluginId,
      wide: true,
      body: '<pre class="note mono" style="white-space:pre-wrap;font-size:12px">' +
        esc(JSON.stringify(resp.data, null, 2)) + '</pre>'
    });
  });

  const del = $('[data-pd-delete]', host);  if (del) del.addEventListener('click', async () => {
    if (!(await confirmDialog({title: '删除插件', message: '确定删除插件「' + pluginId + '」？清单与插件目录都会被移除。',
      okLabel: '删除', danger: true}))) return;
    const resp = await api('DELETE', '/music/plugins/' + encodeURIComponent(pluginId));
    if (resp.code === 0) { toast('插件已删除', 'ok'); goPluginList(); }
    else toast(errText(resp), 'error');
  });

  const accountsBtn = $('[data-pd-accounts]', host);
  if (accountsBtn) accountsBtn.addEventListener('click', () => switchTab(root, 'accounts'));

  // 进入页面自动提示授权（只对「还没表过态」的权限，一次会话最多提醒一次）
  const pending = permissions.filter((item) => item.requires_consent || item.mode === 'ask');
  if (pending.length && !permissionPrompted.has(pluginId)) {
    permissionPrompted.add(pluginId);
    openPermissionPrompt(pluginId, data.name || pluginId, pending, () => renderTab(root));
  }
}

// 导出 Cookie 的结果面板：只读文本 + 复制 + 保存为 .txt
function renderCookieExport(box, data, text) {
  if (!box) return;
  const names = Array.isArray(data.cookie_names) ? data.cookie_names.join('、') : '';
  const count = data.cookie_count != null ? data.cookie_count : '';
  const filename = safeFileName(data.filename || ((data.platform || 'cookie') + '-cookie.txt'));
  box.hidden = false;
  box.innerHTML =
    '<div class="ps-export-head"><strong>当前 Cookie（明文）</strong>' +
      '<span>' + esc(count) + ' 个字段 · ' + esc(data.cookie_source || '未知来源') +
      ' · ' + esc(data.exported_at || '') + '</span></div>' +
    (names ? '<div class="ps-export-names">' + esc(names) + '</div>' : '') +
    '<textarea id="ps-export-text" class="ps-cookie" readonly spellcheck="false" wrap="soft"></textarea>' +
    '<div class="row" style="gap:8px;margin-top:10px">' +
      '<button type="button" class="btn primary" id="ps-export-copy">复制</button>' +
      '<button type="button" class="btn ghost" id="ps-export-save">保存为 .txt</button>' +
      '<button type="button" class="btn ghost" id="ps-export-hide">收起</button>' +
    '</div>' +
    '<p class="hint">Cookie 等同于账号凭据：不要发给他人或贴到公开页面。' +
      '换设备时把它粘贴到上面输入框点「验证并登录」即可找回同一账号。</p>';
  const area = box.querySelector('#ps-export-text');
  area.value = text;
  box.querySelector('#ps-export-copy').addEventListener('click', async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (error) {
      area.focus();
      area.select();
      try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
    }
    toast(copied ? '已复制到剪贴板' : '复制失败，请手动选中后 Ctrl+C', copied ? 'ok' : 'warn');
  });
  box.querySelector('#ps-export-save').addEventListener('click', async () => {
    await downloadBytes(new TextEncoder().encode(text + '\n'), filename);
    toast('已保存 ' + filename, 'ok');
  });
  box.querySelector('#ps-export-hide').addEventListener('click', () => {
    box.hidden = true;
    box.innerHTML = '';
  });
}

