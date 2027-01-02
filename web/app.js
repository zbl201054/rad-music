// Rad Music - 应用外壳：状态 / 播放器 / 路由 / 通用 UI
import { API_BASE, api, esc, errText, fmtTime, fmtDuration, toast as apiToast,
  qualityLabel, qualityDetail, qualityBadge, sortQualities, qualityRank,
  lyricLinesFromData, coverUrl, coverProxyUrl, IS_ANDROID } from './api.js';
import { icon } from './icons.js';
import { VIEWS } from './views.js';
import { renderSettingsView, THEMES } from './settings.js';
import { DEFAULT_APPEARANCE, applyAppearance, normalizeAppearance, readSkinCache, writeSkinCache,
  startRainbow, stopRainbow } from './appearance.js';
import { queueAutoBackup } from './skinbackup.js';
import { initI18n, setLanguage, currentLanguage, onLanguageChange, translate as i18nText } from './i18n.js';
import { initMediaBridge } from './media.js';
import { buildNavModel, CORE_NAV_ITEMS, SETTINGS_NAV_ID } from './core/nav-model.js';
import { pluginIconMarkup, hydratePluginIcons } from './ui/plugin-icon.js';
import { noteTrackStart, notePlayStarted, noteListenDelta } from './core/play-stats.js';
import { initStatsSync } from './core/stats-sync.js';
import { noteReportStarted, noteReportProgress, finishPlayReport } from './core/play-report.js';
import { configureUpdateWatch, releaseNotesSummary } from './core/update-watch.js';
import { configureDependencyWatch, fetchDependencies, installDependency, cancelDependencyInstall,
  recheckDependencies } from './core/dependency-watch.js';
import { ensureAuthenticated, getAccountStatus } from './auth.js';

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const safeArray = (value) => (Array.isArray(value) ? value : []);

// 判断一次点击是否落在某个选择器内。
// 必须走 composedPath：按钮在自己的 click 里同步重画 innerHTML（播放/暂停图标）时，
// 事件冒泡到外层的瞬间 event.target 已经被摘出 DOM，closest() 会得到 null。
// composedPath 在事件派发时就固定了，不受重画影响。
export function eventHits(event, selector) {
  const path = (event && typeof event.composedPath === 'function') ? event.composedPath() : [event && event.target];
  return path.some((node) => node && typeof node.closest === 'function' && node.closest(selector));
}

export function el(tag, attrs = {}, html = '') {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  if (html) node.innerHTML = html;
  return node;
}

export const toast = apiToast;

// ---------------------------------------------------------------- 全局状态
export const state = {
  route: 'home',
  routeParams: {},
  conn: 'unknown',
  settings: {
    theme: 'violet', color_scheme: 'dark', player_radius: 24, dock_blur: 24, compact_player: false,
    preferred_quality: 'auto', volume: 0.8, autoplay_next: true, mv_source: '',
    hide_unavailable: false, fold_results: true, plugin_enabled: {},
    // 界面语言（.rlan 语言包 id）：zh-CN 是界面原始中文，其它值走 web/i18n.js 的翻译层
    language: 'zh-CN',
    fade_enabled: false, fade_duration: 0.8,
    // 专辑无缝播放：提前解析并缓冲下一首，在上一首结尾前接力
    gapless_enabled: true, gapless_lead: 0.3,
    update_threads: 4, update_channel: 'release', update_auto_check: true, update_auto_apply: true,
    play_record_upload: true,
    // 侧边栏：折叠为图标栏 + 「更多」分组里放哪些功能
    sidebar_collapsed: false, nav_more: [],
    // v0.21 三套组件主题 / 动效性格 / 主题切换过渡 / 每个导航按钮可隐藏（设置除外）
    ui_system: 'md3', motion_character: 'smooth', theme_transition: true, nav_hidden: [], home_layout: 'grid',
    // 自定义外观（颜色 / 形状 / 背景图），见 appearance.js
    appearance: Object.assign({}, DEFAULT_APPEARANCE)
  },
  library: [],
  libraryLoaded: false,
  search: {
    keyword: '', data: null, loading: false,
    all: [], statuses: [], page: 1, total: 0, tab: 'all',
    filters: null, filtersOpen: true, mv: null,
    // 搜索补海报：covers 是 platform|id → 本地封面路径的会话缓存，coverMiss 记取不到的键
    covers: {}, coverMiss: null, entries: []
  },
  playlists: [], albums: [], mvs: [], downloads: [], plugins: [],
  pluginsLoaded: false, mvPlatforms: [],
  cache: null, sources: [], platforms: [],
  viewState: {}, pluginOrigin: null,
  // 本地账户（/music/accounts/status）：当前登录账户与曲库访问状态
  account: null, libraryAccess: 'owner', libraryBlocked: false, libraryOwnerName: ''
};

// 播放页两种模式的偏好：cover = 壁纸 + 单句歌词；lyric = 歌词列表（记住上次选择）
const PP_MODE_KEY = 'radmusic.pp-mode';
const PP_MODE_HINT_KEY = 'radmusic.pp-mode-hint';
function readPlayerMode() {
  try {
    const value = localStorage.getItem(PP_MODE_KEY);
    if (value === 'cover' || value === 'lyric') return value;
  } catch (error) { /* 隐私模式禁用 storage 时忽略 */ }
  return 'cover';
}
function writePlayerMode(mode) {
  try { localStorage.setItem(PP_MODE_KEY, mode); } catch (error) { /* 忽略 */ }
}

export const player = {
  audio: null,
  queue: [],
  index: -1,
  current: null,
  variants: [],
  quality: 'auto',
  playing: false,
  loading: false,
  // 用户意图：是否「应该」在播放。切歌解析期间 playing 是 false（旧音频已停），
  // 但只要意图仍是播放，系统媒体面板就必须保持「播放中」—— 否则锁屏/通知会闪成暂停，
  // 安卓端还会因此释放唤醒锁，锁屏时后续解析与起播直接被挂起。
  wantPlaying: false,
  // 切歌解析途中用户按了暂停：解析完成后不要再自动播放
  pausedWhileLoading: false,
  position: 0,
  duration: 0,
  volume: 0.8,
  muted: false,
  // 默认列表循环：队列播完最后一首自动回到开头继续播（按需求设定）
  loop: 'all',
  shuffle: false,
  lyric: [],
  lyricActive: -1,
  pageOpen: false,
  pageTab: 'lyric',
  // 'cover'（壁纸）/ 'lyric'（歌词）
  pageMode: readPlayerMode(),
  // 竖屏队列抽屉是否展开
  queueOpen: false,
  base: null,
  serverLoaded: false,
  token: 0
};

// 给音频元素挂上播放器需要的全部监听。正式播放元素与「无缝播放」预取的元素都要挂，
// 否则接力上来的那一首不会有 timeupdate → 进度条和歌词不会走。
// ---------------------------------------------------------------- 后台音频诊断
// 后台爆音 / 卡顿的排查开关：只在「真的发生事」时打一行 console（安卓 logcat 里 tag 是
// chromium，过滤 `adb logcat -s chromium` 即可）。信息足够判定到底是缓冲饿死（buf→0）
// 还是出音链路本身在抖（buf 很足、仍报 waiting/stalled 或 context 被挂起）。
function audioBufferAhead(audio) {
  try {
    const ranges = audio.buffered;
    if (!ranges || !ranges.length) return 0;
    const t = audio.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t && t <= ranges.end(i)) return ranges.end(i) - t;
    }
    return 0;
  } catch (error) {
    return 0;
  }
}

function audioDiag(line) {
  try { console.log('[RadMusicAudio] ' + line); } catch (error) { /* 没有 console 就算了 */ }
}

function audioDiagSnapshot(tag) {
  const audio = player.audio;
  if (!audio) return;
  audioDiag(tag + ' t=' + (Number(audio.currentTime) || 0).toFixed(1) +
    ' buf=' + audioBufferAhead(audio).toFixed(1) +
    ' paused=' + (audio.paused ? 1 : 0) +
    ' rs=' + (Number(audio.readyState) || 0) +
    ' hidden=' + (isPageHidden() ? 1 : 0) +
    ' eq=' + (eqEngine.preamp ? 1 : 0) +
    ' ctx=' + (eqEngine.ctx ? eqEngine.ctx.state : 'none'));
}

let audioDiagTimer = null;
function startAudioDiag() {
  if (audioDiagTimer) return;
  // 只在后台跑，10 秒一行：前台刷屏没意义，后台才是出事的地方
  audioDiagTimer = setInterval(() => {
    const audio = player.audio;
    if (!audio || audio.paused) return;
    audioDiagSnapshot('alive');
  }, 10000);
}
function stopAudioDiag() {
  if (!audioDiagTimer) return;
  clearInterval(audioDiagTimer);
  audioDiagTimer = null;
}

function bindAudioListeners(audio) {
  // 无缝播放会同时存在两个元素（正在播放的 + 预取下一首的）。旧元素被暂停时不能改动全局
  // 播放状态，所以 play / pause 一律先确认事件来自「当前元素」。
  const isCurrent = (event) => !!event && event.currentTarget === player.audio;
  audio.addEventListener('timeupdate', onAudioProgress);
  audio.addEventListener('loadedmetadata', onAudioProgress);
  audio.addEventListener('durationchange', onAudioProgress);
  audio.addEventListener('play', (event) => {
    if (!isCurrent(event)) return;
    player.playing = true; player.wantPlaying = true; renderPlayer(); syncControl('resume');
    gaplessSync();
  });
  audio.addEventListener('pause', (event) => {
    if (!isCurrent(event)) return;
    // 切歌流程会主动暂停旧音频（playItem 开头），这时播放状态由 playItem 接管，
    // 不能在这里改成「暂停」—— 否则进度条 / 系统面板会在切歌途中闪一下暂停。
    if (player.loading) return;
    if (player.audio && player.audio.ended) return;
    flushListenPending();
    player.playing = false; player.wantPlaying = false; renderPlayer();
    gaplessSync();
  });
  audio.addEventListener('ended', onAudioEnded);
  audio.addEventListener('error', onAudioError);
  // 缓冲饿死 / 出音链路打嗝时立刻留痕（见 audioDiag 的说明）
  ['waiting', 'stalled', 'suspend'].forEach((name) => {
    audio.addEventListener(name, (event) => {
      if (!isCurrent(event)) return;
      audioDiagSnapshot(name);
    });
  });
}

function audioEl() {
  if (!player.audio) {
    const audio = new Audio();
    // 注意：crossOrigin 不在这里统一设置。各音源 CDN 对 CORS 的支持不一致
    // （网易 m10 带 Access-Control-Allow-Origin、m804 不带），统一设置会导致部分音源直接拉流失败。
    // 具体在 playItem 里按主机探测后再决定（见 prepareAudioElement / probeMediaCors）。
    // 安卓后台播放时 Chromium 对 metadata 预载只会按需取一小段，网络一抖就卡；
    // 桌面保持 metadata（省流量），安卓直接预载整首（本地/局域网源，代价很小）。
    audio.preload = IS_ANDROID ? 'auto' : 'metadata';
    audio.volume = player.volume;
    bindAudioListeners(audio);
    player.audio = audio;
  }
  return player.audio;
}

export function audioUrl(sha) {
  return API_BASE + '/music/audio/' + encodeURIComponent(sha);
}

// 封面 <img>：直连 + 同源代理兜底（见 api.js coverProxyUrl 与下面的全局 error 捕获）。
// 行内 onerror 只在两次都失败时把图移除，露出底下的音符占位。
function coverImgTag(pic) {
  if (!pic) return '';
  const proxy = coverProxyUrl(pic);
  return '<img src="' + esc(coverUrl(pic)) + '" alt="" referrerpolicy="no-referrer"' +
    (proxy ? ' data-cover-fallback="' + esc(proxy) + '"' : '') + ' onerror="this.remove()" />';
}

// CSS 背景图没有 onerror：预探测一次，直连失败就把背景换成同源代理
function setCoverBackground(el, pic) {
  if (!el) return;
  if (!pic) {
    el.style.removeProperty('background-image');
    el.dataset.coverKey = '';
    return;
  }
  const apply = (url) => { el.style.backgroundImage = 'url("' + String(url).replace(/"/g, '%22') + '")'; };
  const direct = coverUrl(pic);
  // 记下当前是「哪张图」：快速切歌时上一张的探测可能晚一步才失败，
  // 那时不能再把背景改回上一张的代理地址（这就是切快了背景图不同步的原因）。
  const key = String(pic);
  el.dataset.coverKey = key;
  apply(direct);
  const proxy = coverProxyUrl(pic);
  if (!proxy) return;
  const probe = new Image();
  probe.onerror = () => {
    if (el.dataset.coverKey !== key) return;
    apply(proxy);
  };
  probe.src = direct;
}

// ---------------------------------------------------------------- 均衡器（EQ）音效引擎
// 浏览器端 Web Audio 实时均衡。宿主独占 audio 元素的 MediaElementSource（每个元素只能创建一次），
// 因此 EQ 处理图由宿主创建并暴露为 window.radmusicEQ；均衡器插件面板（iframe）通过 window.parent.radmusicEQ 调用。
// 处理链：MediaElementSource → preamp(Gain) → 10×BiquadFilter(peaking/lowshelf/highshelf) → destination。
const EQ_BANDS = [
  {freq: 31,    type: 'lowshelf'},
  {freq: 62,    type: 'peaking'},
  {freq: 125,   type: 'peaking'},
  {freq: 250,   type: 'peaking'},
  {freq: 500,   type: 'peaking'},
  {freq: 1000,  type: 'peaking'},
  {freq: 2000,  type: 'peaking'},
  {freq: 4000,  type: 'peaking'},
  {freq: 8000,  type: 'peaking'},
  {freq: 16000, type: 'highshelf'}
];
const EQ_LIMITS = {gain: 24, freqMin: 20, freqMax: 20000, qMin: 0.1, qMax: 18, preamp: 24};

// BiquadFilterNode.type 只认规范里的 8 个枚举；服务器/EQ 状态用的是 peak / low_shelf / high_shelf 词汇。
// 直接赋非法字符串不会报错，而是被静默忽略（保留默认 lowpass，10 个低通级联把声音滤没），所以必须显式映射。
const EQ_WEB_AUDIO_TYPES = ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'];
const EQ_TYPE_ALIASES = {
  peak: 'peaking', low_shelf: 'lowshelf', high_shelf: 'highshelf',
  band_pass: 'bandpass', low_pass: 'lowpass', high_pass: 'highpass', band_stop: 'notch'
};
function eqFilterType(type, fallback) {
  const name = EQ_TYPE_ALIASES[type] || type;
  if (EQ_WEB_AUDIO_TYPES.indexOf(name) >= 0) return name;
  const fb = EQ_TYPE_ALIASES[fallback] || fallback;
  return EQ_WEB_AUDIO_TYPES.indexOf(fb) >= 0 ? fb : 'peaking';
}

const eqEngine = {
  ctx: null, source: null, preamp: null, bands: [], analyser: null, ready: false,
  // 当前被接管的那个 <audio>：无缝播放会换元素，图还在但要给新元素重新接一路输入
  sourceEl: null,
  enabled: false, savedBands: null, savedPreamp: 0
};

function eqClamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

// GainNode.gain 是线性倍数（1.0 = 0dB 直通，0 = 静音）；EQ 里的 preamp 单位是 dB，用前必须换算
function eqDbToGain(db) { return Math.pow(10, (Number(db) || 0) / 20); }

// 给（可能是新的）audio 元素接一路输入到已建好的处理链上。
// createMediaElementSource 每个元素只能调一次、且不可解绑 —— 无缝接力换了元素时，
// 只能断开旧源、给新元素建新源，处理链（preamp / 10 段滤波）继续复用。
function eqAttachSource(audio) {
  const ctx = eqEngine.ctx;
  if (!ctx || !eqEngine.preamp || !audio) return false;
  if (eqEngine.sourceEl === audio && eqEngine.ready) return true;
  if (eqEngine.source) {
    try { eqEngine.source.disconnect(); } catch (e) { /* 旧元素已停，断开失败也无妨 */ }
    eqEngine.source = null;
  }
  try {
    eqEngine.source = ctx.createMediaElementSource(audio);
    eqEngine.source.connect(eqEngine.preamp);
    eqEngine.sourceEl = audio;
    eqEngine.ready = true;
    return true;
  } catch (e) {
    eqEngine.source = null;
    eqEngine.sourceEl = null;
    eqEngine.ready = false;
    console.warn('[EQ] 接管音频元素失败，继续原生播放', e);
    return false;
  }
}

// 无缝接力后把 EQ 交接到新的播放元素上；新音源不支持跨域接入时主动卸下图（保持原声）
function eqHandoff(audio, corsSafe) {
  if (!eqEngine.ctx || !eqEngine.preamp || !audio) return;
  if (!corsSafe) {
    if (eqEngine.source) { try { eqEngine.source.disconnect(); } catch (e) { /* 忽略 */ } }
    eqEngine.source = null;
    eqEngine.sourceEl = null;
    eqEngine.ready = false;
    return;
  }
  if (eqEngine.ctx.state === 'suspended') eqEngine.ctx.resume().catch(() => {});
  eqAttachSource(audio);
}

// 真正接管 audio 元素：建 preamp + 10 段滤波，串到 destination。
// 前提必须是 ctx.state === 'running' —— createMediaElementSource 不可逆，
// 在 suspended 状态下接管会让元素的声音全部流进一个不发声的图（= 永久无声，进度照走）。
function eqBuildGraph() {
  if (!eqEngine.ctx) return false;
  if (!currentMediaCorsSafe) return false;   // 跨源未授权：接管即静音
  const ctx = eqEngine.ctx;
  if (ctx.state !== 'running') return false;
  const audio = player.audio || audioEl();
  if (!audio) return false;
  // 处理链已存在（换过播放元素）：只换输入源，不重建整条链，否则节点会越堆越多
  if (eqEngine.preamp) return eqAttachSource(audio);
  try {
    eqEngine.preamp = ctx.createGain();
    eqEngine.preamp.gain.value = 1;   // 线性直通；EQ 未启用时也必须保持 1，置 0 等于静音
    let node = eqEngine.preamp;
    eqEngine.bands = EQ_BANDS.map((def) => {
      const f = ctx.createBiquadFilter();
      f.type = eqFilterType(def.type);
      f.frequency.value = def.freq;
      f.Q.value = 1.0;
      f.gain.value = 0;
      node.connect(f);
      node = f;
      return f;
    });
    // 末级旁挂一个分析器（只测量，不接 destination），供 debug() 读实时输出电平：
    // 有信号 = 真的出声；读数为 0 而进度在走 = 被 CORS 污染或被静音
    eqEngine.analyser = ctx.createAnalyser();
    eqEngine.analyser.fftSize = 2048;
    node.connect(eqEngine.analyser);
    node.connect(ctx.destination);
    if (!eqAttachSource(audio)) return false;
    eqApplySaved();
    return true;
  } catch (e) {
    // 接管失败就保持原生播放（声音照常），不要让 EQ 把播放搞哑
    console.warn('[EQ] 音频图构建失败，继续原生播放', e);
    return false;
  }
}

function ensureEqEngine() {
  // EQ 没启用、图也没建过时，绝不接管 <audio>。
  // createMediaElementSource 一旦接管，声音必须绕一圈 AudioContext 才出声；页面切到后台
  // 被节流 / context 被系统挂起时，这一圈就是「卡顿 + 呲呲爆音」的来源。原生出声最稳，
  // 也不用为「直通」白付一个 AudioContext 的 CPU。
  if (!eqEngine.enabled && !eqEngine.preamp) return false;
  // ready 只代表「图建好了」；换了播放元素后要重新接线（gapless 接力）
  const current = player.audio || audioEl();
  if (eqEngine.ready && eqEngine.sourceEl === current) { eqResume(); return true; }
  // 当前音源不支持跨域接入：绝不接管，否则会把声音变成静音。保持原生播放。
  if (!currentMediaCorsSafe) return false;
  const audio = current;
  if (!audio) return false;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return false;
  if (!eqEngine.ctx) {
    try {
      eqEngine.ctx = new Ctx();
    } catch (e) {
      console.warn('[EQ] AudioContext 创建失败', e);
      return false;
    }
    // 浏览器策略常让新建的 context 处于 suspended；一旦被手势解除挂起就自动接管
    eqEngine.ctx.onstatechange = () => { if (eqEngine.ctx.state === 'running') eqBuildGraph(); };
  }
  if (eqEngine.ctx.state === 'suspended') eqEngine.ctx.resume().catch(() => {});
  return eqBuildGraph();
}

// 任何真实交互都尝试解锁：resume 是异步的，可能这一拍还没 running，下次交互再接管
['pointerdown', 'keydown', 'touchstart'].forEach((ev) => {
  window.addEventListener(ev, () => { try { ensureEqEngine(); } catch (e) {} }, {capture: true, passive: true});
});

function eqResume() {
  if (eqEngine.ctx && eqEngine.ctx.state === 'suspended') {
    eqEngine.ctx.resume().catch(() => {});
  }
}

// ---------------------------------------------------------------- 跨源媒体 × Web Audio 兼容层
// createMediaElementSource 会把元素输出接管进音频图；「跨源且未声明 CORS」的媒体接进来会被
// 污染成静音（进度照走、不报错、上下文 running，但输出恒为 0）。而各音源 CDN 的支持情况并不一致
// （实测网易 m10 带 Access-Control-Allow-Origin，m804 不带），所以按主机探测后再决定：
//   支持 CORS / 同源 → 设 crossOrigin + 接管音频图（EQ 可用）
//   不支持           → 不接管、保持原生播放（EQ 不可用，但一定有声）
const mediaCorsSupport = new Map();   // host → true/false
let currentMediaCorsSafe = false;     // 当前元素上的媒体能否安全接入 Web Audio

function mediaHost(url) {
  try { return new URL(url, location.href).host; } catch (e) { return ''; }
}

function isSameOriginUrl(url) {
  try { return new URL(url, location.href).origin === location.origin; } catch (e) { return true; }
}

// 本机回环地址（音源插件的媒体代理 /media 就跑在 127.0.0.1 的插件端口上，与页面不同源）
function isLoopbackUrl(url) {
  try {
    const host = new URL(url, location.href).hostname;
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  } catch (e) { return false; }
}

// 安卓壳（WebView）：window.RadMusicNative 由 MainActivity 注入，普通浏览器没有
function isAndroidShell() {
  try {
    return !!(window.RadMusicNative && typeof window.RadMusicNative.mediaUpdate === 'function');
  } catch (e) {
    return false;
  }
}

// 探测远端主机是否允许跨域取流（只取 2 字节，按主机缓存，整页生命周期内有效）
async function probeMediaCors(url) {
  const host = mediaHost(url);
  if (!host) return false;
  if (mediaCorsSupport.has(host)) return mediaCorsSupport.get(host);
  let ok = false;
  try {
    const response = await fetch(url, {mode: 'cors', headers: {Range: 'bytes=0-1'}, cache: 'no-store'});
    ok = response.ok || response.status === 206;
    try { if (response.body) response.body.cancel(); } catch (e) { /* 忽略 */ }
  } catch (e) {
    ok = false;
  }
  // 只在探测成功时缓存：单首歌的地址过期（410）不该把整个主机永久判成「不支持 CORS」
  if (ok) mediaCorsSupport.set(host, ok);
  return ok;
}

// 元素一旦被 Web Audio 接管就无法解绑：要回到原生播放只能换一个全新的 audio 元素
function swapAudioElement() {
  const old = player.audio;
  eqEngine.ready = false;
  eqEngine.source = null;
  eqEngine.sourceEl = null;
  eqEngine.preamp = null;
  eqEngine.bands = [];
  eqEngine.analyser = null;
  if (old) {
    try { old.pause(); } catch (e) { /* 忽略 */ }
    try { old.removeAttribute('src'); old.load(); } catch (e) { /* 忽略 */ }
  }
  player.audio = null;   // 下一次 audioEl() 新建并重新绑定全部监听
  return audioEl();
}

// 按「当前音源能否安全接入 Web Audio」准备好播放元素
function prepareAudioElement(corsSafe) {
  let audio = player.audio || audioEl();
  if (corsSafe) {
    if (audio.crossOrigin !== 'anonymous') audio.crossOrigin = 'anonymous';
    return audio;
  }
  if (eqEngine.ready) audio = swapAudioElement();   // 已被接管 → 换一个原生元素
  if (audio.crossOrigin) audio.crossOrigin = null;
  return audio;
}

function eqNormalizeBand(b, i) {
  const def = EQ_BANDS[i] || {freq: 1000, type: 'peaking'};
  return {
    type: eqFilterType(b && b.type, def.type),
    freq: Number(b && b.freq != null ? b.freq : (b && b.freq_db != null ? b.freq_db : def.freq)) || def.freq,
    gain: Number(b && b.gain != null ? b.gain : (b && b.gain_db != null ? b.gain_db : 0)) || 0,
    q: Number(b && b.q != null ? b.q : 1) || 1
  };
}

// EQ 本地缓存：服务器是单线程的，播放时普通接口可能排队很久；
// 调音页先用本机这份状态渲染，服务器回来再覆盖，页面不会一直停在「加载中」。
const EQ_CACHE_KEY = 'radmusic.eq';
function eqCacheRead() {
  try {
    const raw = localStorage.getItem(EQ_CACHE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch (error) {
    return null;
  }
}
function eqCacheWrite(state) {
  try {
    localStorage.setItem(EQ_CACHE_KEY, JSON.stringify({
      enabled: !!state.enabled,
      preamp_db: Number(state.preamp_db) || 0,
      bands: (state.bands || []).map((b) => ({
        type: b.type, freq: Number(b.freq) || 1000, gain: Number(b.gain) || 0, q: Number(b.q) || 1
      })),
      engine: state.engine || 'webaudio'
    }));
  } catch (error) { /* 配额满 / 隐私模式：忽略 */ }
}

// 仅加载“意图状态”（持久化用），不创建音频图，避免页面加载即创建 AudioContext
function eqLoadState(state) {
  if (!state) return;
  eqEngine.enabled = !!state.enabled;
  eqEngine.savedPreamp = Number(state.preamp_db) || 0;
  if (Array.isArray(state.bands) && state.bands.length) {
    eqEngine.savedBands = state.bands.map((b, i) => eqNormalizeBand(b, i));
  } else {
    eqEngine.savedBands = EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
  }
  eqCacheWrite(eqGetState());
}

function eqApplySaved() {
  if (!eqEngine.ready) return;
  // 启用：preamp dB → 线性增益；未启用（旁路）：1.0 直送（不能置 0，置 0 整条链静音）
  eqEngine.preamp.gain.value = eqEngine.enabled
    ? eqDbToGain(eqClamp(eqEngine.savedPreamp, -EQ_LIMITS.preamp, EQ_LIMITS.preamp))
    : 1;
  const bands = eqEngine.savedBands || EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
  eqEngine.bands.forEach((f, i) => {
    const b = bands[i] || {type: EQ_BANDS[i].type, freq: EQ_BANDS[i].freq, gain: 0, q: 1};
    f.type = eqFilterType(b.type, EQ_BANDS[i].type);
    f.frequency.value = eqClamp(b.freq, EQ_LIMITS.freqMin, EQ_LIMITS.freqMax);
    f.Q.value = eqClamp(b.q, EQ_LIMITS.qMin, EQ_LIMITS.qMax);
    f.gain.value = eqEngine.enabled ? eqClamp(b.gain, -EQ_LIMITS.gain, EQ_LIMITS.gain) : 0;
  });
}

function eqApplyState(state) {
  if (!state) return;
  eqLoadState(state);
  ensureEqEngine();
  eqApplySaved();
  eqResume();
  eqEmitChange();
}

function eqGetState() {
  const bands = (eqEngine.savedBands || EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}))).map((b) => ({
    type: b.type || 'peaking', freq: Number(b.freq) || 1000, gain: Number(b.gain) || 0, q: Number(b.q) || 1
  }));
  return {
    enabled: eqEngine.enabled,
    preset: '',
    preamp_db: Number(eqEngine.savedPreamp) || 0,
    bands,
    latency_ms: 0,
    engine: 'webaudio'
  };
}

async function eqPersist() {
  const state = eqGetState();
  eqCacheWrite(state);
  try { await api('POST', '/music/eq', state); } catch (e) { /* ignore */ }
}

function eqEmitChange() {
  eqPersist();
  try { window.dispatchEvent(new CustomEvent('radmusic-eq', {detail: eqGetState()})); } catch (e) {}
}

function eqLogFreqs(n, fmin, fmax) {
  fmin = fmin || 20; fmax = fmax || 20000;
  const a = Math.log10(fmin), b = Math.log10(fmax);
  const arr = new Float32Array(n);
  for (let i = 0; i < n; i++) arr[i] = Math.pow(10, a + (b - a) * i / (n - 1));
  return arr;
}

// 计算合并幅度响应（dB），freqs 必须为 Float32Array
function eqMagnitudeDb(freqs) {
  const N = freqs.length;
  const out = new Float32Array(N);
  if (!eqEngine.ready) return Array.from(out);
  const accum = new Float32Array(N).fill(1);
  for (const f of eqEngine.bands) {
    const m = new Float32Array(N), p = new Float32Array(N);
    f.getFrequencyResponse(freqs, m, p);
    for (let i = 0; i < N; i++) accum[i] *= m[i];
  }
  // preamp.gain 存的直接是线性倍数（eqApplySaved 里已做 dB→线性换算），曲线按实际链路取值
  const pre = eqEngine.preamp.gain.value;
  for (let i = 0; i < N; i++) out[i] = 20 * Math.log10(accum[i] * pre + 1e-9);
  return Array.from(out);
}

window.radmusicEQ = {
  bands: EQ_BANDS,
  limits: EQ_LIMITS,
  ensure: ensureEqEngine,
  resume: eqResume,
  applyState: eqApplyState,
  loadState: eqLoadState,
  getState: eqGetState,
  responseDb: eqMagnitudeDb,
  logFreqs: eqLogFreqs,
  setEnabled(e) { eqEngine.enabled = !!e; ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange(); },
  setBand(i, gainDb) {
    if (!eqEngine.savedBands) eqEngine.savedBands = EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
    if (eqEngine.savedBands[i]) eqEngine.savedBands[i].gain = eqClamp(Number(gainDb) || 0, -EQ_LIMITS.gain, EQ_LIMITS.gain);
    ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange();
  },
  setBandFreq(i, freq) {
    if (!eqEngine.savedBands) eqEngine.savedBands = EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
    if (eqEngine.savedBands[i]) eqEngine.savedBands[i].freq = eqClamp(Number(freq) || EQ_BANDS[i].freq, EQ_LIMITS.freqMin, EQ_LIMITS.freqMax);
    ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange();
  },
  setBandQ(i, q) {
    if (!eqEngine.savedBands) eqEngine.savedBands = EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
    if (eqEngine.savedBands[i]) eqEngine.savedBands[i].q = eqClamp(Number(q) || 1, EQ_LIMITS.qMin, EQ_LIMITS.qMax);
    ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange();
  },
  setPreamp(db) { eqEngine.savedPreamp = eqClamp(Number(db) || 0, -EQ_LIMITS.preamp, EQ_LIMITS.preamp); ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange(); },
  resetFlat() {
    eqEngine.savedBands = EQ_BANDS.map((d) => ({type: d.type, freq: d.freq, gain: 0, q: 1}));
    eqEngine.savedPreamp = 0; eqEngine.enabled = false;
    ensureEqEngine(); eqApplySaved(); eqResume(); eqEmitChange();
  },
  // 诊断：排查「没声 / EQ 不生效」时直接读这些值（ctx=AudioContext 状态，必须 running 才出声；
  // outputRms=0 且进度在走 → 媒体被 CORS 污染或音量/静音问题）
  debug() {
    const a = player.audio;
    let rms = null;
    if (eqEngine.analyser) {
      const buf = new Float32Array(eqEngine.analyser.fftSize);
      eqEngine.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      rms = Number(Math.sqrt(sum / buf.length).toFixed(4));
    }
    return {
      ctx: eqEngine.ctx ? eqEngine.ctx.state : null,
      graphReady: eqEngine.ready,
      preampGain: eqEngine.preamp ? eqEngine.preamp.gain.value : null,
      outputRms: rms,
      enabled: eqEngine.enabled,
      audio: a ? {
        paused: a.paused, volume: a.volume, muted: a.muted, crossOrigin: a.crossOrigin,
        currentTime: Number(a.currentTime.toFixed(2)), readyState: a.readyState,
        src: String(a.currentSrc || '').split('/').pop()
      } : null
    };
  },
  isReady() { return eqEngine.ready; },
  // 当前音源能否接入实时 EQ（跨源且不带 CORS 的音源不行，会改用原生播放）
  mediaEqCapable() { return currentMediaCorsSafe; }
};

// 启动时先恢复本机缓存的 EQ（同步、不创建音频图），服务器状态随后覆盖
const cachedEqState = eqCacheRead();
if (cachedEqState) eqLoadState(cachedEqState);
api('GET', '/music/eq').then((r) => { if (r && r.code === 0) eqLoadState(r.data); }).catch(() => {});

// ---------------------------------------------------------------- 音量淡入淡出
// 切换曲目 / 暂停 / 恢复时对音量做平滑过渡，避免突兀的爆音或静音截断。
// 用定时器而不是 requestAnimationFrame：页面切到后台后 rAF 会完全停摆，
// 淡入就会永远停在音量 0 —— 表现正是「后台切歌没声音，回到应用才出声」。
// 隐藏页面的定时器最多被节流到 1s 一次，对 0.8s 的淡入也就是一两拍，音量一定能到位。
let fadeTimer = null;
let fadeToken = 0;

// 取消正在进行的淡入淡出（用户手动调音量 / 切换设置时应立即接管）
export function cancelFade() {
  if (fadeTimer) {
    clearInterval(fadeTimer);
    fadeTimer = null;
  }
  fadeToken += 1;
}

// 当前应有的目标音量：静音时为 0，否则取用户设置的音量
function targetGain() {
  return player.muted ? 0 : Math.min(1, Math.max(0, player.volume));
}

function setAudioGain(gain) {
  if (player.audio) player.audio.volume = Math.min(1, Math.max(0, gain));
}

// 在 durationMs 内把音量从当前值平滑过渡到 toGain；未启用淡入淡出时立即生效。
// onDone 在过渡完成后回调（立即生效路径也会回调）。easeInOutSine 让两端更柔和。
function fadeGainTo(toGain, durationMs, onDone) {
  const audio = player.audio;
  cancelFade();
  if (!state.settings.fade_enabled || !durationMs || durationMs <= 0 || !audio) {
    if (audio) setAudioGain(toGain);
    if (onDone) onDone();
    return;
  }
  const fromGain = audio.volume;
  const start = performance.now();
  const token = fadeToken;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; }
    if (onDone) onDone();
  };
  const step = () => {
    if (token !== fadeToken) return; // 已被新的过渡或用户操作取消
    const t = Math.min(1, (performance.now() - start) / durationMs);
    const eased = (1 - Math.cos(t * Math.PI)) / 2;
    setAudioGain(fromGain + (toGain - fromGain) * eased);
    if (t >= 1) finish();
  };
  fadeTimer = setInterval(step, 16);
  step();
  // 后台定时器被极端节流时的兜底：到点直接把音量交给目标值（并让 onDone 只跑一次）。
  // 余量不能太大：后台暂停 / 播放的淡出淡入也走这里，兜底若晚 1.5 秒，
  // 系统媒体面板 / 小部件按下暂停后声音还会多响一截。
  setTimeout(() => {
    if (token !== fadeToken || finished) return;
    setAudioGain(toGain);
    fadeToken += 1;
    finish();
  }, durationMs + 180);
}

function fadeDurationMs() {
  return Math.round((Number(state.settings.fade_duration) || 0) * 1000);
}

// ---------------------------------------------------------------- 曲目统一结构
// 音源显示名：优先取插件清单里的平台中文名，退化用平台标识
export function platformLabel(platform) {
  if (!platform) return '';
  if (platform === 'local') return '本地';
  const meta = (state.platformMeta || {})[platform];
  if (meta && meta.name) return meta.name;
  const known = (state.platforms || []).find((entry) => entry && entry.platform === platform);
  return (known && known.name) || platform;
}

export function itemFromLocal(track) {
  return {
    key: 'local:' + track.sha,
    platform: 'local',
    itemId: track.sha,
    sha: track.sha,
    title: track.name || '(未知标题)',
    artist: track.author || '未知艺术家',
    album: track.album || '',
    duration: Number(track.duration) || 0,
    pic: track.pic || '',
    quality: track.quality || null,
    qualities: [track.quality].filter(Boolean),
    groupKey: track.group_key || '',
    songKey: track.song_key || '',
    sourceLabel: '本地'
  };
}

// 曲库条目 → 播放条目：按 platform 区分本地文件与在线曲目，在线曲目必须带 item_id
export function itemFromTrack(track) {
  if (!track) return null;
  const platform = track.platform || 'local';
  if (platform === 'local') return itemFromLocal(track);
  const itemId = String(track.item_id || track.sha || '');
  return {
    key: 'online:' + platform + ':' + itemId,
    platform,
    itemId,
    sha: track.sha || '',
    title: track.name || '(未知标题)',
    artist: track.author || '未知艺术家',
    album: track.album || '',
    duration: Number(track.duration) || 0,
    pic: track.pic || '',
    quality: track.quality || null,
    qualities: [track.quality].filter(Boolean),
    groupKey: track.group_key || '',
    songKey: track.song_key || '',
    artistId: track.artist_id || track.mid || '',
    sourceLabel: platformLabel(platform)
  };
}

export function itemFromResult(result, source, quality) {
  const base = source && source.base ? source.base : {};
  const chosen = quality || source.quality || null;
  const qList = sortQualities((source && source.qualities) || (source && source.quality ? [source.quality] : []));
  return {
    key: 'online:' + source.platform + ':' + source.id,
    platform: source.platform,
    itemId: String(source.id),
    sha: base.sha || '',
    title: base.name || result.title || '(未知标题)',
    artist: base.author || (result.artists || []).join(' / ') || '未知艺术家',
    album: result.album || '',
    duration: Number(result.duration || base.duration || 0) || 0,
    pic: base.pic || '',
    quality: chosen,
    qualities: qList,
    groupKey: result.group_key || '',
    songKey: '',
    artistId: base.artist_id || '',
    // 统一用平台显示名（未加载到元信息时 platformLabel 会退回 platform），
    // 否则搜索 / 歌单构造的条目会记成 "netease"，和曲库条目的「网易云音乐」分成两条音源统计
    sourceLabel: platformLabel(source.platform),
    hidden: !!(source && source.available === false)
  };
}

export function trackVariantKey(item) {
  return item.platform === 'local' ? 'local:' + item.sha : 'online:' + item.platform + ':' + item.itemId;
}

// ---------------------------------------------------------------- 通用 UI：弹窗 / 菜单
let modalCleanup = null;

export function openModal({title, body = '', footer = '', wide = false, onMount = null, onClose = null}) {
  closeContextMenu();
  const backdrop = $('#modal-backdrop');
  const box = $('#modal');
  if (!backdrop || !box) return;
  if (modalCleanup) modalCleanup();
  box.className = 'modal' + (wide ? ' wide' : '');
  box.innerHTML =
    '<div class="modal-head"><h3>' + esc(title) + '</h3><span class="spacer"></span>' +
    '<button class="icon-btn" data-modal-close title="关闭">' + icon('close', 20) + '</button></div>' +
    '<div class="modal-body">' + body + '</div>' +
    (footer ? '<div class="modal-foot">' + footer + '</div>' : '');
  backdrop.hidden = false;
  const close = () => closeModal();
  const onKey = (event) => { if (event.key === 'Escape') close(); };
  const onBackdrop = (event) => { if (event.target === backdrop) close(); };
  backdrop.addEventListener('click', onBackdrop);
  document.addEventListener('keydown', onKey);
  $$('[data-modal-close]', box).forEach((button) => button.addEventListener('click', close));
  modalCleanup = () => {
    backdrop.removeEventListener('click', onBackdrop);
    document.removeEventListener('keydown', onKey);
    if (onClose) onClose();
  };
  if (onMount) onMount(box, close);
  notifyBackAvailability();
  return {box, close};
}

export function closeModal() {
  const backdrop = $('#modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  if (modalCleanup) { const cleanup = modalCleanup; modalCleanup = null; cleanup(); }
  $$('.modal-body .lyric-line.active').forEach((node) => node.classList.remove('active'));
  notifyBackAvailability();
}

// 独立模态层栈：confirm / prompt 不再占用静态 #modal，嵌套确认不会把底层弹窗顶掉
const dialogLayers = [];

function openDialogLayer({title, body = '', footer = '', onMount = null, onClose = null}) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop modal-layer';
  backdrop.innerHTML =
    '<div class="modal" role="dialog" aria-modal="true">' +
      '<div class="modal-head"><h3>' + esc(title) + '</h3><span class="spacer"></span>' +
      '<button class="icon-btn" data-modal-close title="关闭" type="button">' + icon('close', 20) + '</button></div>' +
      '<div class="modal-body">' + body + '</div>' +
      (footer ? '<div class="modal-foot">' + footer + '</div>' : '') +
    '</div>';
  document.body.appendChild(backdrop);
  const box = backdrop.querySelector('.modal');
  let closed = false;
  const layer = {
    el: backdrop,
    box,
    close(reason = 'close') {
      if (closed) return;
      closed = true;
      const idx = dialogLayers.indexOf(layer);
      if (idx >= 0) dialogLayers.splice(idx, 1);
      backdrop.classList.add('closing');
      setTimeout(() => backdrop.remove(), 180);
      document.removeEventListener('keydown', onKeyDown, true);
      if (onClose) onClose(reason);
      notifyBackAvailability();
    },
  };
  const onKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    if (dialogLayers[dialogLayers.length - 1] !== layer) return;
    event.preventDefault();
    event.stopPropagation();
    layer.close('escape');
  };
  backdrop.addEventListener('click', (event) => { if (event.target === backdrop) layer.close('backdrop'); });
  backdrop.querySelectorAll('[data-modal-close]').forEach((button) => button.addEventListener('click', () => layer.close('close')));
  document.addEventListener('keydown', onKeyDown, true);
  dialogLayers.push(layer);
  if (onMount) onMount(box, layer);
  notifyBackAvailability();
  return layer;
}

export function confirmDialog({title, message, okLabel = '确定', cancelLabel = '取消', danger = false}) {
  return new Promise((resolve) => {
    let settled = false;
    let layer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      if (layer) layer.close('choice');
    };
    layer = openDialogLayer({
      title,
      body: '<p class="note" style="font-size:13.5px;line-height:1.7">' + esc(message || '') + '</p>',
      footer: '<button class="btn ghost" data-cancel type="button">' + esc(cancelLabel) + '</button>' +
              '<button class="btn ' + (danger ? 'danger' : 'primary') + '" data-ok type="button">' + esc(okLabel) + '</button>',
      onMount: (box) => {
        $('[data-ok]', box).addEventListener('click', () => finish(true));
        $('[data-cancel]', box).addEventListener('click', () => finish(false));
      },
      onClose: () => { if (!settled) { settled = true; resolve(false); } },
    });
  });
}

export function promptDialog({title, label, value = '', placeholder = '', multiline = false, okLabel = '保存'}) {
  return new Promise((resolve) => {
    let settled = false;
    let layer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
      if (layer) layer.close('choice');
    };
    const field = multiline
      ? '<textarea data-input placeholder="' + esc(placeholder) + '">' + esc(value) + '</textarea>'
      : '<input type="text" data-input value="' + esc(value) + '" placeholder="' + esc(placeholder) + '" />';
    layer = openDialogLayer({
      title,
      body: '<label class="col" style="gap:8px"><span class="note">' + esc(label || '') + '</span>' + field + '</label>',
      footer: '<button class="btn ghost" data-cancel type="button">取消</button><button class="btn primary" data-ok type="button">' + esc(okLabel) + '</button>',
      onMount: (box) => {
        const input = $('[data-input]', box);
        if (input) { input.focus(); input.select && input.select(); }
        $('[data-ok]', box).addEventListener('click', () => finish(input ? input.value : ''));
        $('[data-cancel]', box).addEventListener('click', () => finish(null));
        if (input && !multiline) input.addEventListener('keydown', (event) => { if (event.key === 'Enter') finish(input.value); });
      },
      onClose: () => { if (!settled) { settled = true; resolve(null); } },
    });
  });
}

// 菜单刚打开的时间戳：document 上的「点空白处关闭」监听会和触发按钮的 click 冒泡同帧执行，
// 不打个时间差的话，菜单会在弹出的同一帧被自己关掉（表现为「点了没反应」）。
let ctxMenuOpenedAt = 0;

export function contextMenu(x, y, items) {
  const menu = $('#ctx-menu');
  if (!menu) return;
  ctxMenuOpenedAt = Date.now();
  menu.innerHTML = (items || []).map((item, index) => {
    if (item.divider) return '<div class="divider" style="margin:5px 8px"></div>';
    return '<button class="ctx-item' + (item.danger ? ' danger' : '') + '" data-idx="' + index + '">' +
      (item.icon ? icon(item.icon, 17) : '') + '<span>' + esc(item.label) + '</span></button>';
  }).join('');
  menu.hidden = false;
  notifyBackAvailability();
  menu.style.left = '0px';
  menu.style.top = '0px';
  const rect = menu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 10);
  const top = Math.min(y, window.innerHeight - rect.height - 10);
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
  $$('[data-idx]', menu).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const item = items[Number(button.dataset.idx)];
      closeContextMenu();
      if (item && item.onClick) item.onClick();
    });
  });
  notifyBackAvailability();
}

export function closeContextMenu() {
  const menu = $('#ctx-menu');
  if (menu && !menu.hidden) { menu.hidden = true; notifyBackAvailability(); }
}

// 安卓首次启动跟随系统语言：中文系统保持原文案，英文 / 繁体系统自动切到对应内置包。
// 用户在本机手动选过语言（localStorage 有 radmusic.lang）或服务器上已有非默认语言时不再干预。
function adoptSystemLanguage() {
  try {
    if (!window.RadMusicNative || typeof window.RadMusicNative.systemLanguage !== 'function') return;
    if (localStorage.getItem('radmusic.lang')) return;
    if (state.settings.language && state.settings.language !== 'zh-CN') return;
    const system = String(window.RadMusicNative.systemLanguage() || '').toLowerCase();
    if (!system) return;
    let target = '';
    if (system.indexOf('zh') === 0) {
      target = /(tw|hk|mo|hant)/.test(system) ? 'zh-TW' : 'zh-CN';
    } else if (system.indexOf('en-gb') === 0) {
      target = 'en-GB';
    } else if (system.indexOf('en') === 0) {
      target = 'en-US';
    }
    if (!target || target === currentLanguage()) return;
    setLanguage(target).catch(() => { /* 包加载失败就保持中文 */ });
  } catch (error) {
    /* 原生桥不可用：忽略 */
  }
}

// ---------------------------------------------------------------- 设置
export function applySettings(settings) {
  if (!settings) return;
  cancelFade();
  state.settings = Object.assign({}, state.settings, settings);
  if (state.settings.appearance) state.settings.appearance = normalizeAppearance(state.settings.appearance);
  // 语言：设置是异步到达的，这里比对一次再切（persist=false，避免又写回服务器形成回环）
  if (state.settings.language && state.settings.language !== currentLanguage()) {
    setLanguage(state.settings.language, {persist: false}).catch(() => {
      // 包不存在（被删了 / 名字被改）：退回简体，别让界面卡在半翻译状态
      state.settings.language = 'zh-CN';
      setLanguage('zh-CN', {persist: false}).catch(() => {});
    });
  }
  const root = document.documentElement;
  root.dataset.theme = state.settings.theme || 'violet';
  root.dataset.scheme = state.settings.color_scheme === 'light' ? 'light' : 'dark';
  root.dataset.ui = ['md3', 'miuix', 'fluent'].includes(state.settings.ui_system) ? state.settings.ui_system : 'md3';
  const sysReduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = state.settings.motion_character === 'reduced' || sysReduced ? 'reduced'
    : state.settings.motion_character === 'expressive' ? 'expressive' : 'smooth';
  root.dataset.motion = motion;
  root.style.setProperty('--player-radius', (Number(state.settings.player_radius) || 0) + 'px');
  // 竖屏底部 dock 的磨砂强度（Liquid Glass；0 = 近乎实心，40 = 强模糊）
  root.style.setProperty('--dock-blur', Math.max(0, Math.min(48, Number(state.settings.dock_blur) || 0)) + 'px');
  // 自定义外观：颜色 / 形状 / 背景图（写在 <html> 行内变量上，覆盖主题默认值）
  applyAppearance(state.settings);
  // 炫彩皮肤：色相由定时器持续推进（不依赖 CSS 动画），速度取自外观设置
  if (state.settings.theme === 'rainbow') startRainbow(state.settings.appearance.rainbow_speed);
  else stopRainbow();
  // 外观也存一份到本机缓存：下次打开先按缓存上色，不用等服务器
  writeSkinCache(state.settings);
  applySidebarChrome();
  const bar = $('#player-bar');
  if (bar) bar.classList.toggle('compact', !!state.settings.compact_player);
  const volume = Number(state.settings.volume);
  if (!isNaN(volume) && !player.playing) player.volume = Math.min(1, Math.max(0, volume));
  player.volume = Math.min(1, Math.max(0, Number(state.settings.volume) || player.volume));
  if (player.audio) player.audio.volume = player.muted ? 0 : player.volume;
  renderPlayer();
  gaplessSync();   // 开关切换后立即生效：关掉就丢掉已缓冲的下一首
}

export async function loadSettings() {
  const result = await api('GET', '/music/settings');
  if (result.code === 0 && result.data) {
    const data = result.data.settings || result.data;
    applySettings(data);
  }
  return state.settings;
}

export async function saveSettings(patch, {silent = true} = {}) {
  const next = Object.assign({}, state.settings, patch || {});
  applySettings(next);
  const result = await api('POST', '/music/settings', patch || {});
  if (result.code !== 0) {
    if (!silent) toast(errText(result), 'error');
    return result;
  }
  if (result.data) applySettings(result.data.settings || result.data);
  // 外观 / 主题变了就排一次 .rsk 自动备份（内部防抖 + 指纹去重，见 skinbackup.js）
  if (patch && (patch.appearance || patch.theme)) queueAutoBackup(next);
  return result;
}

// ---------------------------------------------------------------- 连接状态
export async function refreshConnection() {
  const result = await api('GET', '/music/status');
  const dot = $('#conn-dot');
  const text = $('#conn-text');
  if (result.code === 0) {
    state.conn = 'ok';
    const status = result.data || {};
    const map = {playing: '播放中', paused: '已暂停', stopped: '空闲', ended: '空闲', buffering: '缓冲中'};
    if (text) text.textContent = '已连接 · ' + (map[status.state] || '空闲');
    if (dot) dot.className = 'dot ok';
  } else {
    state.conn = 'err';
    if (text) text.textContent = '连接失败';
    if (dot) dot.className = 'dot err';
  }
  return state.conn;
}

// ---------------------------------------------------------------- 路由
export const ROUTE_META = {
  home: {title: '主页', subtitle: '今日推荐 · 曲库 · 歌手 · 搜索', icon: 'home'},
  recent: {title: '最近播放', subtitle: '按最近播放时间排列', icon: 'clock'},
  stats: {title: '听歌统计', subtitle: '听歌时长、趋势与常听排行', icon: 'equalizer'},
  fm: {title: '私人 FM', subtitle: '根据听歌报告无限推荐', icon: 'sparkles'},
  more: {title: '全部功能', subtitle: '所有页面与插件入口', icon: 'more'},
  plugin: {title: '插件功能', subtitle: '插件独立页面', icon: 'plugin'},
  library: {title: '曲库', subtitle: '本地音乐与在线曲目', icon: 'library'},
  search: {title: '搜索', subtitle: '跨音源搜索并折叠同一首歌', icon: 'search'},
  playlists: {title: '歌单', subtitle: '从本地曲库或在线音源同步', icon: 'playlist'},
  albums: {title: '专辑', subtitle: '专辑收藏与在线同步', icon: 'album'},
  artists: {title: '歌手', subtitle: '收藏的歌手与快速搜索', icon: 'star'},
  mv: {title: 'MV', subtitle: '视频源与音乐视频', icon: 'video'},
  downloads: {title: '下载', subtitle: '按音质下载并管理任务', icon: 'download'},
  import: {title: '导入', subtitle: '扫描、导入本地文件并查看状态', icon: 'upload'},
  convert: {title: '格式转换', subtitle: 'ffmpeg 批量转码：MP3 / FLAC / WAV / AAC…', icon: 'sliders'},
  discover: {title: '发现', subtitle: '每日推荐 · 漫游 · 探索 · 心情电台', icon: 'globe'},
  settings: {title: '设置', subtitle: '主题、音源、插件与播放体验', icon: 'settings'}
};

// 宿主核心导航项（只含宿主页面；插件入口由 /music/plugins 的 sidebar 元数据动态生成）
export const NAV_ITEMS = [
  'home', 'library', 'search', 'discover',
  'playlists', 'albums', 'artists', 'mv', 'downloads', 'import', 'settings'
];

// ---------------------------------------------------------------- 竖屏导航结构
// 竖屏（≤900：手机 + 平板竖屏）把导航拆成三层：
//   底部 tab      = 曲库 / 搜索 / 发现 / 设置
//   曲库页顶部标签 = 曲库 / 歌单 / 专辑 / 歌手 / MV
//   顶栏「更多」   = 下载 / 导入
// 桌面横屏（>900）完全走原来的侧边栏，不受影响。
export const HANDHELD_TABS = ['home', 'library', 'search', 'discover', 'settings'];
export const LIBRARY_SUBTABS = ['library', 'playlists', 'albums', 'artists', 'mv'];
const handheldQuery = window.matchMedia('(max-width: 900px)');
export function isHandheld() { return handheldQuery.matches; }

// v0.21：插件侧边栏入口完全由 /music/plugins 的 sidebar 元数据动态生成（不写死内置插件）
let navPlugins = [];
let navPluginsAt = 0;
let navPluginsLoading = false;
let navPluginsKey = '';
let navRenderSig = '';
let activePluginKey = '';

function navPluginStateKey(list) {
  return JSON.stringify((list || []).map((p) => [
    p.id, p.enabled !== false, p.sidebar && p.sidebar.enabled === true,
    p.sidebar && p.sidebar.order, p.sidebar && p.sidebar.title,
    p.sidebar && (p.sidebar.icon_svg || p.sidebar.icon), p.icon, p.name, p.version,
  ]));
}

async function loadNavPlugins(force = false) {
  if (navPluginsLoading) return;
  if (!force && navPluginsAt && Date.now() - navPluginsAt < 8000) return;
  navPluginsLoading = true;
  try {
    const result = await api('GET', '/music/plugins');
    if (result.code === 0 && result.data) {
      const list = Array.isArray(result.data.plugins) ? result.data.plugins : [];
      const key = navPluginStateKey(list);
      navPlugins = list;
      navPluginsAt = Date.now();
      if (key !== navPluginsKey) {
        navPluginsKey = key;
        navRenderSig = '';
        renderNav();
      }
    }
  } catch (error) { /* 插件列表暂不可得不影响导航 */ }
  finally { navPluginsLoading = false; }
}

export function refreshNavPlugins() {
  navPluginsAt = 0;
  navPluginsKey = '';
  loadNavPlugins(true);
  renderNav();
}

function navModel() {
  return buildNavModel({
    plugins: navPlugins,
    hidden: Array.isArray(state.settings.nav_hidden) ? state.settings.nav_hidden : [],
    mode: isHandheld() ? 'mobile' : 'desktop',
  });
}

function navItemHtml(route) {
  const meta = ROUTE_META[route] || {title: route, icon: 'music'};
  return '<button class="nav-item" data-route="' + route + '" data-label="' + esc(meta.title) + '" title="' + esc(meta.title) + '">' +
    icon(meta.icon || 'music', 19) + '<span class="nav-label">' + esc(meta.title) + '</span></button>';
}

function pluginNavItemHtml(entry) {
  const routePlugin = state.route === 'plugin' && state.routeParams ? String(state.routeParams.id || '') : '';
  const active = (activePluginKey && activePluginKey === entry.id) || (!!routePlugin && String(entry.pluginId) === routePlugin);
  return '<button class="nav-item nav-plugin' + (active ? ' active' : '') + '" type="button" data-plugin-nav="' +
    esc(entry.pluginId) + '" data-plugin-key="' + esc(entry.id) + '" data-plugin-title="' + esc(entry.title) +
    '" data-label="' + esc(entry.title) + '" title="' + esc(entry.title) + '">' +
    pluginIconMarkup(entry.icon, 19) + '<span class="nav-label">' + esc(entry.title) + '</span></button>';
}

function allFunctionsBodyHtml(model) {
  const rows = model.all.map((entry) => {
    if (entry.kind === 'plugin') {
      return '<button class="fn-item" type="button" data-plugin-nav="' + esc(entry.pluginId) +
        '" data-plugin-key="' + esc(entry.id) + '" data-plugin-title="' + esc(entry.title) + '">' +
        pluginIconMarkup(entry.icon, 20) + '<span class="fn-text"><strong>' + esc(entry.title) + '</strong>' +
        '<span>插件功能' + (entry.hidden ? ' · 已从导航隐藏' : '') + '</span></span>' +
        (entry.hidden ? '<span class="fn-tag">已隐藏</span>' : '') + '</button>';
    }
    const meta = ROUTE_META[entry.route] || {title: entry.id, icon: 'music'};
    const sub = entry.group === 'secondary' ? '更多功能' : (entry.id === 'home' ? '默认首页' : '');
    return '<button class="fn-item" type="button" data-route="' + esc(entry.route) + '">' +
      icon(meta.icon || 'music', 20) + '<span class="fn-text"><strong>' + esc(meta.title) + '</strong>' +
      (sub ? '<span>' + esc(sub) + '</span>' : '') + '</span>' +
      (entry.hidden ? '<span class="fn-tag">已隐藏</span>' : '<span class="fn-arrow">' + icon('chevronRight', 16) + '</span>') +
      '</button>';
  }).join('');
  return '<div class="fn-list">' + rows + '</div>' +
    '<p class="note fn-note">隐藏的按钮会从侧边栏 / 底栏消失，但仍可在这里和设置里重新打开；「设置」固定不可隐藏。</p>';
}

/** 「全部功能」是真实页面 #more（不是弹窗）；插件入口打开独立页面 #plugin/<id> */
export function openAllFunctions() {
  navigate('more');
}

export function openPluginPanel(pluginId, title = '', pluginKey = '') {
  if (!pluginId) return;
  navigate('plugin', { id: pluginId, title: title || '', key: pluginKey || '' });
}

function markNavActive() {
  const navHost = $('#nav');
  if (!navHost) return;
  const routePlugin = state.route === 'plugin' && state.routeParams ? String(state.routeParams.id || '') : '';
  $$('.nav-plugin', navHost).forEach((node) => {
    node.classList.toggle('active',
      (!!activePluginKey && node.dataset.pluginKey === activePluginKey) ||
      (!!routePlugin && node.dataset.pluginNav === routePlugin));
  });
}

// 重建侧边栏 / 底栏导航：核心项来自宿主，插件项来自 buildNavModel 动态生成
export function renderNav() {
  const nav = $('#nav');
  if (!nav) return;
  // 拖动中重建 innerHTML 会摘掉手指下的节点并把指示器打回起点：等松手后再补渲染
  if (nav._dockGestureActive) { nav._pendingRender = true; return; }
  nav._pendingRender = false;
  nav._indicatorTarget = null;
  if (!navPluginsAt) loadNavPlugins();
  else if (Date.now() - navPluginsAt > 15000) loadNavPlugins(true);
  const model = navModel();
  if (isHandheld()) {
    nav.innerHTML = model.dock.map((entry) => navItemHtml(entry.route)).join('');
    bindNavItems(nav);
    const moreBtn = $('#btn-more');
    if (moreBtn) moreBtn.hidden = false;
    navRenderSig = navSignature();
    renderSubnav();
    scheduleNavIndicator(nav, true);
    notifyBackAvailability();
    return;
  }
  // v0.21 rev：所有「未隐藏」的按钮都直接显示在侧栏（不再把二级项/插件项折叠进更多）；
  // 「更多」固定作为进入全部功能页面的入口放在设置上方。
  const primaryVisible = model.all.filter((e) => e.kind === 'core' && e.group === 'primary' && e.id !== 'settings' && !e.hidden);
  const pluginVisible = model.all.filter((e) => e.kind === 'plugin' && !e.hidden);
  const secondaryVisible = model.all.filter((e) => e.kind === 'core' && e.group === 'secondary' && !e.hidden);
  const ordered = [...primaryVisible, ...pluginVisible, ...secondaryVisible];
  const items = ordered.map((entry) => (
    entry.kind === 'plugin' ? pluginNavItemHtml(entry) : navItemHtml(entry.route)
  )).join('');
  const moreHtml = '<button class="nav-item nav-all-btn' + (state.route === 'more' ? ' active' : '') + '" id="nav-all-btn" type="button" title="全部功能（含已隐藏入口）">' +
    icon('more', 19) + '<span class="nav-label">更多' +
      (model.hidden.length ? '<em class="nav-more-badge">' + model.hidden.length + '</em>' : '') + '</span></button>';
  const settingsHtml = navItemHtml('settings');
  nav.innerHTML = items + moreHtml + settingsHtml;
  bindNavItems(nav);
  hydratePluginIcons(nav);
  const allBtn = $('#nav-all-btn', nav);
  if (allBtn) allBtn.addEventListener('click', () => openAllFunctions());
  renderSubnav();
  markNavActive();
  navRenderSig = navSignature();
  scheduleNavIndicator(nav, true);
  notifyBackAvailability();
}

function bindNavItems(nav) {
  const handheld = isHandheld();
  $$('.nav-item[data-route]', nav).forEach((button) => {
    // 竖屏下歌单/专辑/歌手/MV 是曲库页的二级标签，底部「曲库」要一直亮着
    const inLibraryGroup = handheld && LIBRARY_SUBTABS.indexOf(state.route) >= 0;
    button.classList.toggle('active',
      button.dataset.route === state.route || (inLibraryGroup && button.dataset.route === 'library'));
    button.addEventListener('click', (event) => {
      if (nav._suppressClickUntil && performance.now() < nav._suppressClickUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const app = $('#app');
      if (app) app.classList.remove('more-open');
      navigate(button.dataset.route);
    });
  });
  $$('.nav-item[data-plugin-nav]', nav).forEach((button) => {
    button.addEventListener('click', () => {
      const app = $('#app');
      if (app) app.classList.remove('more-open');
      navigate('plugin', { id: button.dataset.pluginNav, title: button.dataset.pluginTitle || '', key: button.dataset.pluginKey || '' });
    });
  });
}


// ---------------------------------------------------------------- 竖屏 Dock 手势（FlClash 风格）
// 按住：整个 Dock 微膨胀抬升；横向拖动：选中胶囊跟着手指滑到经过的页签（不切页）；
// 松手：切到预览页签并弹性落位；取消 / 拖出范围：回弹到当前页签。
function bindDockGestures() {
  const nav = $('#nav');
  if (!nav || nav._dockGesturesBound) return;
  nav._dockGesturesBound = true;
  let gesture = null;

  // 取消指示器上仍在播放的 WAAPI 动画与延迟同步：拖动/切换时旧动画若还在跑，
  // 会盖住 inline transform（Android WebView 上表现为胶囊抽搐/重播旧动画）。
  const cancelIndicatorMotion = () => {
    if (nav._indicatorRaf) { cancelAnimationFrame(nav._indicatorRaf); nav._indicatorRaf = 0; }
    if (nav._indicatorTimer) { clearTimeout(nav._indicatorTimer); nav._indicatorTimer = 0; }
    const ind = nav.querySelector(':scope > .nav-indicator');
    if (ind && typeof ind.getAnimations === 'function') {
      ind.getAnimations().forEach((anim) => { try { anim.cancel(); } catch (error) { /* 忽略 */ } });
    }
  };

  const dockEl = () => nav.closest('.sidebar');

  // 按下时量一次所有 slot 的中心与胶囊尺寸：拖动过程中只读写缓存的数字，
  // 不再每个 pointermove 都 getBoundingClientRect() 强制重排
  function measure() {
    const active = nav.querySelector('.nav-item[data-route].active') || nav.querySelector('.nav-item[data-route]');
    if (!active) return null;
    const navRect = nav.getBoundingClientRect();
    const target = indicatorTargetRect(nav, active);
    const items = $$('.nav-item[data-route]', nav).map((el) => {
      const r = el.getBoundingClientRect();
      return { el, center: r.left - navRect.left + r.width / 2 };
    });
    if (!items.length) return null;
    return {
      navRect, target, items,
      minX: navRect.left + target.width / 2,
      maxX: navRect.right - target.width / 2,
    };
  }

  const previewAt = (g, x) => {
    const m = g.metrics;
    if (!m || x < m.navRect.left - 24 || x > m.navRect.right + 24) return null;
    const rel = x - m.navRect.left;
    let best = null;
    let bestDist = Infinity;
    for (const item of m.items) {
      const dist = Math.abs(rel - item.center);
      if (dist < bestDist) { bestDist = dist; best = item.el; }
    }
    return best;
  };

  // 拖动中胶囊直接跟手指：只改 transform（尺寸/圆角/transition 在起拖时设好一次），
  // 不反复写 width/height —— 否则每帧触发样式重算，Android 上会带着磨砂背景一起抖。
  function paintIndicator(g, x) {
    const m = g.metrics;
    if (!m) return;
    const ind = ensureNavIndicator(nav);
    const left = Math.min(Math.max(x, m.minX), m.maxX) - m.navRect.left - m.target.width / 2;
    ind.style.opacity = '1';
    ind.style.transform = 'translate3d(' + left.toFixed(2) + 'px,' + m.target.top + 'px,0)';
    // 把拖动中的实时位置同步给指示器状态：松手切页后 renderNav / syncNavIndicator
    // 会用 _indicatorRect 作为动画起点，不更新的话会从「拖动前那个页签」重播一遍。
    nav._indicatorRect = {
      left, top: m.target.top, width: m.target.width, height: m.target.height, horizontal: true,
    };
  }

  function beginDragPaint(g, x) {
    const m = g.metrics;
    if (!m) return;
    const ind = ensureNavIndicator(nav);
    cancelIndicatorMotion();
    ind.style.transition = 'none';
    ind.style.borderRadius = '999px';
    ind.style.width = m.target.width + 'px';
    ind.style.height = m.target.height + 'px';
    ind.style.willChange = 'transform';
    paintIndicator(g, x);
  }

  const setPreview = (g, item) => {
    if (g.preview === item) return;
    if (g.preview) g.preview.classList.remove('dock-preview');
    g.preview = item;
    if (item) item.classList.add('dock-preview');
    if (item && g.lastVibrated !== item) {
      g.lastVibrated = item;
      try { if (typeof navigator.vibrate === 'function') navigator.vibrate(6); } catch (error) { /* 不支持震动 */ }
    }
  };

  const detach = () => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
  };

  const finish = (cancelled) => {
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    detach();
    if (g.raf) { cancelAnimationFrame(g.raf); g.raf = 0; }
    const dock = dockEl();
    if (dock) dock.classList.remove('dock-pressing', 'dock-dragging');
    nav.classList.remove('dock-dragging');
    nav._dockGestureActive = false;
    if (g.preview) g.preview.classList.remove('dock-preview');
    let navigated = false;
    if (g.dragging) {
      // 拖动松手后浏览器可能还补发一次 click（Android 上会晚一点）：屏蔽窗口放宽，
      // 否则合成 click 会把刚切过去的页面再 navigate 一遍、动画重播成抽搐
      nav._suppressClickUntil = performance.now() + 400;
      const route = g.preview && g.preview.dataset.route;
      if (!cancelled && route && route !== state.route) {
        const app = $('#app');
        if (app) app.classList.remove('more-open');
        navigated = true;
        navigate(route);
      }
    }
    if (!navigated) {
      if (nav._pendingRender) { nav._pendingRender = false; renderNav(); return; }
      // 原地松手 / 取消 / 普通点击：把跟手样式收回到当前页签的槽位
      const ind = ensureNavIndicator(nav);
      cancelIndicatorMotion();
      ind.style.transition = 'none';
      syncNavIndicator(nav, { animate: !!g.dragging });
    }
  };

  function onMove(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const g = gesture;
    const dx = event.clientX - g.startX;
    const dy = event.clientY - g.startY;
    if (!g.dragging) {
      // 4px 就起拖（原来 8px 会先“吃掉”一小段位移，手感发黏）；横向明显占优才接管
      if (Math.abs(dx) < 4 || Math.abs(dx) < Math.abs(dy) * 1.05) return;
      g.metrics = measure();
      if (!g.metrics) { finish(true); return; }
      g.dragging = true;
      nav.classList.add('dock-dragging');
      // CSS 的拖动样式挂在 .sidebar 上（.sidebar.dock-dragging ...）：两个元素都要带类，
      // 否则拖动预览时图标回弹过渡不会被禁用，划过多个 tab 会反复播放动画像抽搐
      const dock = dockEl();
      if (dock) dock.classList.add('dock-dragging');
      try { if (nav.setPointerCapture) nav.setPointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
      beginDragPaint(g, event.clientX);
    }
    if (event.cancelable) event.preventDefault();
    g.pendingX = event.clientX;
    if (g.raf) return;
    // 合并到每一帧只画一次：多个 pointermove 合并事件只在 rAF 里更新一次样式
    const run = () => {
      g.raf = 0;
      if (gesture !== g) return;
      const x = g.pendingX;
      setPreview(g, previewAt(g, x));
      paintIndicator(g, x);
    };
    if (typeof requestAnimationFrame === 'function') g.raf = requestAnimationFrame(run);
    else run();
  }

  function onUp(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    finish(false);
  }

  function onCancel(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    finish(true);
  }

  nav.addEventListener('pointerdown', (event) => {
    if (!isHandheld()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const item = event.target && event.target.closest ? event.target.closest('.nav-item[data-route]') : null;
    if (!item) return;
    if (gesture) finish(true);
    nav._dockGestureActive = true;
    cancelIndicatorMotion();
    gesture = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      item,
      preview: null,
      dragging: false,
      lastVibrated: null,
      metrics: null,
      pendingX: event.clientX,
      raf: 0,
    };
    const dock = dockEl();
    if (dock) dock.classList.add('dock-pressing');
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  });
}

// ---------------------------------------------------------------- 导航指示块（Q 弹滑动）
// 选中色块 / Fluent 细线是独立元素，切换页面时按非线性曲线滑到目标按钮并带一点拉伸回弹。
function ensureNavIndicator(nav) {
  let ind = nav.querySelector(':scope > .nav-indicator');
  if (!ind) {
    ind = document.createElement('span');
    ind.className = 'nav-indicator';
    ind.setAttribute('aria-hidden', 'true');
    nav.appendChild(ind);
  }
  return ind;
}

function indicatorTargetRect(nav, active) {
  const navRect = nav.getBoundingClientRect();
  const rect = active.getBoundingClientRect();
  const left = rect.left - navRect.left + nav.scrollLeft;
  const top = rect.top - navRect.top + nav.scrollTop;
  const style = getComputedStyle(nav);
  const horizontal = style.flexDirection === 'row' || nav.classList.contains('nav-horizontal');
  const theme = document.documentElement.dataset.ui || 'md3';
  if (horizontal && isHandheld()) {
    // FlClash 风格悬浮 Dock：选中胶囊与当前 tab slot 同心（4 边各缩进 2px）。
    // Dock 外壳四边统一 padding 5px + 1px 描边 → 胶囊距外壳正好 8px，
    // 外壳半径 33px = 胶囊半径 25px + 8px，左右两端的圆弧与 dock 圆角严格对齐；
    // 不再设 72px 下限：窄屏（360px）slot 只有 ~63px，旧下限会让胶囊溢出 slot 顶到外壳边。
    const width = Math.max(8, rect.width - 4);
    const height = Math.max(8, rect.height - 4);
    return {
      left: left + (rect.width - width) / 2,
      top: top + (rect.height - height) / 2,
      width, height, horizontal: true,
    };
  }
  if (theme === 'fluent') {
    // Fluent：一条圆润的细线（侧栏在左缘竖直，底栏在底部水平），不再是尖锐厚条
    if (horizontal) {
      const width = Math.min(20, Math.max(10, rect.width - 18));
      return { left: left + (rect.width - width) / 2, top: top + rect.height - 5, width, height: 3, horizontal };
    }
    const height = Math.max(16, rect.height - 20);
    return { left: left + 2, top: top + (rect.height - height) / 2, width: 4, height, horizontal };
  }
  const padX = horizontal ? 5 : 3;
  const padY = horizontal ? 5 : 3;
  return { left: left + padX, top: top + padY, width: Math.max(8, rect.width - padX * 2), height: Math.max(8, rect.height - padY * 2), horizontal };
}

function applyIndicatorRect(ind, r) {
  ind.style.width = r.width + 'px';
  ind.style.height = r.height + 'px';
  ind.style.transform = 'translate3d(' + r.left + 'px,' + r.top + 'px,0)';
}

function syncNavIndicator(nav, { animate = true } = {}) {
  if (!nav || !nav.isConnected) return;
  // 拖动中由 paintIndicator 独占胶囊位置；迟到的定时器/异步刷新不能把胶囊拽回旧页签
  if (nav.classList.contains('dock-dragging')) return;
  const active = (nav._indicatorTarget && nav._indicatorTarget.isConnected)
    ? nav._indicatorTarget
    : nav.querySelector('.nav-item.active');
  const ind = ensureNavIndicator(nav);
  if (!active) {
    ind.style.opacity = '0';
    nav._indicatorRect = null;
    return;
  }
  const target = indicatorTargetRect(nav, active);
  const prev = nav._indicatorRect || null;
  ind.style.opacity = '1';
  const theme = document.documentElement.dataset.ui || 'md3';
  const same = prev && Math.abs(prev.left - target.left) < 0.5 && Math.abs(prev.top - target.top) < 0.5
    && Math.abs(prev.width - target.width) < 0.5 && Math.abs(prev.height - target.height) < 0.5;
  const dock = isHandheld() && !!nav.closest('.sidebar');
  const dragging = nav.classList.contains('dock-dragging');
  const sizeChanged = !prev || Math.abs(prev.width - target.width) > 0.5 || Math.abs(prev.height - target.height) > 0.5;
  nav._indicatorRect = target;
  if (ind.getAnimations) ind.getAnimations().forEach((anim) => anim.cancel());
  if (!animate || !prev || same || sizeChanged) {
    // 首次出现 / 尺寸变化（旋屏、字号缩放）：直接落位，不播宽高动画
    ind.style.transition = 'none';
    applyIndicatorRect(ind, target);
    ind.style.borderRadius = '999px';
    return;
  }
  if (dock) {
    // 竖屏 Dock：同一 Dock 内所有 tab 的胶囊宽高一致，只位移 transform —— 全程走合成器，不触发布局
    ind.style.borderRadius = '999px';
    if (dragging) {
      // 拖动预览：用 CSS transition 改 transform。CSS 会从「当前视觉位置」直接重定向，
      // 快速划过多项时不会像 cancel + 重播那样跳回去，手感更跟手
      ind.style.transition = 'transform 100ms cubic-bezier(.2, .8, .2, 1)';
      applyIndicatorRect(ind, target);
      return;
    }
    ind.style.transition = 'none';
    applyIndicatorRect(ind, target);
    if (typeof ind.animate === 'function') {
      ind.animate([
        { transform: 'translate3d(' + prev.left + 'px,' + prev.top + 'px,0)' },
        { transform: 'translate3d(' + target.left + 'px,' + target.top + 'px,0)' },
      ], { duration: 280, easing: 'cubic-bezier(.3,1.22,.36,1)', fill: 'none' });
    }
    return;
  }
  const dx = target.left - prev.left;
  const dy = target.top - prev.top;
  const horizontalMove = Math.abs(dx) >= Math.abs(dy);
  // Fluent 细线只做平滑滑动；桌面侧栏保留原有的拉伸回弹
  const q = theme === 'fluent' ? 0 : 1;
  const stretchW = q ? Math.min(1.16, 1 + Math.min(0.16, Math.abs(dx) / Math.max(140, target.width * 6))) : 1;
  const stretchH = q ? Math.min(1.14, 1 + Math.min(0.14, Math.abs(dy) / Math.max(180, target.height * 4))) : 1;
  const over = q ? 0.055 : 0;
  const frames = q ? [
    { transform: 'translate3d(' + prev.left + 'px,' + prev.top + 'px,0)', width: prev.width + 'px', height: prev.height + 'px', offset: 0 },
    { transform: 'translate3d(' + (prev.left + dx * 0.78) + 'px,' + (prev.top + dy * 0.78) + 'px,0)',
      width: (target.width * (horizontalMove ? stretchW : 0.97)) + 'px',
      height: (target.height * (horizontalMove ? 0.96 : stretchH)) + 'px', offset: 0.64 },
    { transform: 'translate3d(' + (target.left + dx * over) + 'px,' + (target.top + dy * over) + 'px,0)',
      width: (target.width * (horizontalMove ? 1.02 : 1)) + 'px', height: (target.height * (horizontalMove ? 1 : 1.02)) + 'px', offset: 0.84 },
    { transform: 'translate3d(' + target.left + 'px,' + target.top + 'px,0)', width: target.width + 'px', height: target.height + 'px', offset: 1 },
  ] : [
    { transform: 'translate3d(' + prev.left + 'px,' + prev.top + 'px,0)', width: prev.width + 'px', height: prev.height + 'px', offset: 0 },
    { transform: 'translate3d(' + (prev.left + dx * 0.86) + 'px,' + (prev.top + dy * 0.86) + 'px,0)',
      width: (prev.width + (target.width - prev.width) * 0.86) + 'px', height: (prev.height + (target.height - prev.height) * 0.86) + 'px', offset: 0.72 },
    { transform: 'translate3d(' + target.left + 'px,' + target.top + 'px,0)', width: target.width + 'px', height: target.height + 'px', offset: 1 },
  ];
  applyIndicatorRect(ind, target);
  ind.style.borderRadius = '999px';
  if (typeof ind.animate === 'function') {
    ind.animate(frames, {
      duration: theme === 'fluent' ? 340 : 520,
      easing: theme === 'fluent' ? 'cubic-bezier(.22,.9,.24,1)' : 'cubic-bezier(.2,.86,.24,1)',
      fill: 'none',
    });
  }
}

function scheduleNavIndicator(nav, animate = true) {
  if (!nav) return;
  // 手指正压在 Dock 上：任何延迟同步 / 重排都不该打断跟手拖动，松手时 finish 会补一次
  if (nav._dockGestureActive) return;
  // 同一帧内可能被 renderNav / navigate / resize 连续调度多次：合并成一次，
  // 否则第二次 sync 看到 rect 相同会把第一次刚起播的滑动动画立刻 cancel 掉。
  if (nav._indicatorRaf) cancelAnimationFrame(nav._indicatorRaf);
  if (nav._indicatorTimer) clearTimeout(nav._indicatorTimer);
  nav._indicatorRaf = requestAnimationFrame(() => {
    nav._indicatorRaf = 0;
    syncNavIndicator(nav, { animate });
    // 侧栏宽度过渡（300–420ms）结束后再按最终布局对齐一次
    nav._indicatorTimer = setTimeout(() => syncNavIndicator(nav, { animate: true }), 360);
  });
}

// 曲库页顶部的二级标签（竖屏专用）：曲库 / 歌单 / 专辑 / 歌手 / MV
let subnavSig = '';
export function renderSubnav() {
  const host = $('#subnav');
  if (!host) return;
  const show = isHandheld() && LIBRARY_SUBTABS.indexOf(state.route) >= 0;
  host.hidden = !show;
  if (!show) {
    // 横屏（>900）不再有竖屏那套二级标签样式，节点留着就会以裸按钮的样子
    // 残留在页面顶部；这里直接清空，别指望 CSS 兜住
    if (host.innerHTML) host.innerHTML = '';
    subnavSig = '';
    return;
  }
  if (subnavSig === state.route) return;
  subnavSig = state.route;
  host.innerHTML = LIBRARY_SUBTABS.map((route) => {
    const meta = ROUTE_META[route] || {title: route};
    const active = route === state.route;
    return '<button class="subnav-item' + (active ? ' active' : '') + '" data-route="' + route + '"' +
      (active ? ' aria-current="page"' : '') + '>' + esc(meta.title) + '</button>';
  }).join('');
  $$('[data-route]', host).forEach((button) => {
    button.addEventListener('click', () => navigate(button.dataset.route));
  });
}

function navSignature() {
  return JSON.stringify([
    state.route, !!state.settings.sidebar_collapsed, isHandheld(),
    Array.isArray(state.settings.nav_hidden) ? state.settings.nav_hidden : [],
    navPluginsKey, activePluginKey, state.settings.ui_system || 'md3',
  ]);
}

// 侧边栏折叠（图标栏）状态 + 折叠按钮图标
export function applySidebarChrome() {
  const app = $('#app');
  const collapsed = !!state.settings.sidebar_collapsed;
  if (app) {
    app.classList.toggle('rail', collapsed);
    if (!collapsed) app.classList.remove('more-open');
  }
  // 折叠态写在 <html> 上：--nav-width 同时被 .app 的 grid 和 .player-bar 的 left 使用，
  // 只写在 #app 上会让播放栏左边距对不齐
  document.documentElement.dataset.rail = collapsed ? '1' : '0';
  const button = $('#btn-rail');
  if (button) {
    button.innerHTML = icon(collapsed ? 'chevronRight' : 'chevronLeft', 18);
    button.title = collapsed ? '展开侧边栏' : '收起侧边栏';
  }
  if (navRenderSig !== navSignature()) renderNav();
  else {
    const navHost = $('#nav');
    if (navHost) scheduleNavIndicator(navHost, true);
  }
}

// ---------------------------------------------------------------- 页面转场
// 上一个路由的「深度」：列表页 = 1，详情页（带 id）= 2。
// 靠它给转场一个方向感——进入详情从右侧推入、返回列表从左侧收回、同级切换纯淡入上浮。
const VIEW_ANIM_CLASSES = ['enter-fade', 'enter-forward', 'enter-back'];
let lastRouteDepth = 0;
let lastViewKey = '';
let viewAnimTimer = 0;

function playViewEnter(root, route, params) {
  if (!root) return;
  const key = route + (params && params.id ? '/' + params.id : '');
  const depth = params && params.id ? 2 : 1;
  // 同一页原地重渲染（例如设置异步到达后的重绘）不重播转场，否则首屏会闪两下
  if (key === lastViewKey) {
    lastRouteDepth = depth;
    return;
  }
  let mode = 'enter-fade';
  if (lastRouteDepth && depth > lastRouteDepth) mode = 'enter-forward';
  else if (lastRouteDepth && depth < lastRouteDepth) mode = 'enter-back';
  lastRouteDepth = depth;
  lastViewKey = key;
  root.classList.remove(...VIEW_ANIM_CLASSES);
  // 强制重排：连续切页时保证同一套 animation 能重新从头播放
  void root.offsetWidth;
  root.classList.add(mode);
  clearTimeout(viewAnimTimer);
  // 动画播完（280ms + 最多 7×26ms 阶梯延迟）就把类名摘掉：这段窗口内异步到达的
  // 内容块还能补一段淡入，再往后就不该反复整块闪了
  viewAnimTimer = setTimeout(() => root.classList.remove(...VIEW_ANIM_CLASSES), 560);
  const bar = $('.topbar-title');
  if (bar) {
    bar.classList.remove('swap');
    void bar.offsetWidth;
    bar.classList.add('swap');
  }
}

export function navigate(route, params = {}) {
  if (!VIEWS[route] && route !== 'settings') route = 'home';
  // 插件页面是真实页面（不是弹窗）：记录来源页，返回时回到来源（深链回全部功能）
  if (route === 'plugin') {
    const prevRoute = state.route;
    if (prevRoute !== 'plugin') {
      state.pluginOrigin = { route: prevRoute, params: Object.assign({}, state.routeParams || {}) };
    } else if (!state.pluginOrigin || state.pluginOrigin.route === 'plugin') {
      state.pluginOrigin = { route: 'more', params: {} };
    }
  } else {
    state.pluginOrigin = null;
  }
  state.route = route;
  state.routeParams = params || {};
  renderNav();
  const meta = ROUTE_META[route] || {title: route};
  const title = $('#page-title');
  const subtitle = $('#page-subtitle');
  if (title) title.textContent = params.title || meta.title;
  if (subtitle) subtitle.textContent = params.subtitle || meta.subtitle || '';
  setTopbarActions('');
  const root = $('#view-root');
  if (root) root.innerHTML = '<div class="empty"><strong>加载中…</strong></div>';
  const view = route === 'settings' ? renderSettingsView : VIEWS[route];
  try {
    view(root, params);
  } catch (error) {
    console.error(error);
    if (root) root.innerHTML = '<div class="empty"><strong>页面渲染失败</strong><span>' + esc(String(error && error.message || error)) + '</span></div>';
  }
  if (root) root.scrollTop = 0;
  playViewEnter(root, route, params);
  const sidebar = $('#sidebar');
  if (sidebar) sidebar.classList.remove('open');
  syncHash();
  notifyBackAvailability();
  const navHost = $('#nav');
  if (navHost) scheduleNavIndicator(navHost, true);
}

export function setTopbarActions(html, onMount = null) {
  const host = $('#topbar-actions');
  if (!host) return;
  const next = html || '';
  const prev = host.dataset.sig || '';
  host.innerHTML = next;
  if (onMount) onMount(host);
  if (!next) {
    host.dataset.sig = '';
    return;
  }
  // 操作区内容变了才播一次淡入（搜索联想等高频更新不应反复闪）
  if (next !== prev) {
    host.dataset.sig = next;
    host.classList.remove('actions-in');
    void host.offsetWidth;
    host.classList.add('actions-in');
  }
}

// 局部内容切换（标签页 / 筛选 / 结果重排）统一调用：重播一次轻量淡入。
// 整页转场正在进行时跳过，避免两套入场动画叠加在同一块内容上。
export function animateContentSwap(el) {
  if (!el) return;
  const root = $('#view-root');
  if (root && VIEW_ANIM_CLASSES.some((name) => root.classList.contains(name))) return;
  el.classList.remove('content-in');
  void el.offsetWidth;
  el.classList.add('content-in');
}

function syncHash() {
  // #route/id/sub：第三段给设置页的「插件详情」这类二级子页用（插件设置是独立页面，可深链）
  const target = '#' + state.route +
    (state.routeParams && state.routeParams.id ? '/' + state.routeParams.id : '') +
    (state.routeParams && state.routeParams.sub ? '/' + state.routeParams.sub : '');
  if (location.hash !== target) history.replaceState(null, '', target);
}

// 解析 #route/id/sub 形式的地址（详情页可深链、可刷新、可前进后退；
// 设置页的插件详情是 #settings/plugins/<pluginId>）
function parseHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  const route = parts[0] && (VIEWS[parts[0]] || parts[0] === 'settings') ? parts[0] : 'home';
  const params = parts[1] ? {id: parts[1], sub: parts[2] || ''} : {};
  return {route, params};
}

// ---------------------------------------------------------------- 播放器
function defaultQualityFor(item) {
  const preferred = state.settings.preferred_quality || 'auto';
  if (preferred === 'auto') return 'auto';
  const has = (item.qualities || []).some((quality) => quality && quality.available !== false &&
    (quality.quality_id === preferred || quality.level === preferred));
  return has ? preferred : 'auto';
}

function syncLoad(body) {
  api('POST', '/music/load', body).then((result) => {
    player.serverLoaded = result.code === 0;
    if (result.code === 0) player.base = result.data.base || player.base;
  }).catch(() => {});
}

function syncControl(action, extra) {
  const body = extra || {};
  api('POST', '/music/' + action, body).catch(() => {});
}

// 系统媒体面板（Windows SMTC / 安卓 MediaSession）：播放状态一变就立刻推给宿主。
// 不能只依赖 media.js 里 700ms 的轮询 —— 页面切到后台后浏览器会把定时器节流到
// 分钟级，锁屏 / 通知栏 / 任务栏浮层就会一直停在上一个状态，按钮也按着「旧状态」发指令，
// 表现就是「切歌、暂停没反应，而且显示的歌曲和实际播放的不一样」。
function syncMediaPanel() {
  try {
    const bridge = window.RadMusicMedia;
    if (bridge && typeof bridge.sync === 'function') bridge.sync();
  } catch (error) {
    // 普通浏览器里没有宿主，忽略
  }
}

// 页面在后台（App 切走 / 锁屏）时不要更新封面 DOM：<img>/background-image 一换 src
// 就会发请求，CDN 直连失败还会落到 /music/img 的同步代理上，把单线程服务端堵住 ——
// 后台按「下一首」时 /music/load 就排在它后面，表现是「只换了信息，歌没换」。
// 回到前台时统一 renderPlayer() 补一次（见 bindPlayerUi 里的 visibilitychange）。
function isPageHidden() {
  return typeof document !== 'undefined' && !!document.hidden;
}

// 本地听歌时长统计：累积到 5 秒写一次 localStorage，避免每次 timeupdate 都写盘
let listenLastPos = 0;
let listenPending = 0;
let listenPendingItem = null;
function flushListenPending() {
  if (listenPending > 0.2) {
    try { noteListenDelta(Math.min(30, listenPending), listenPendingItem); } catch (error) { /* 忽略 */ }
  }
  listenPending = 0;
  listenPendingItem = null;
}
function trackListenProgress(audio) {
  const pos = audio.currentTime || 0;
  if (audio.paused || audio.seeking) { listenLastPos = pos; return; }
  const delta = pos - listenLastPos;
  listenLastPos = pos;
  // 跳转进度 / 切歌后跳变：不计入时长
  if (delta <= 0 || delta > 1.6) return;
  if (!listenPendingItem && player.current) listenPendingItem = player.current;
  listenPending += delta;
  try { noteReportProgress(delta); } catch (error) { /* 忽略 */ }
  if (listenPending >= 5) flushListenPending();
}

function onAudioProgress(event) {
  // 预取元素也会有 timeupdate：只认当前播放元素，别让进度被另一首覆盖
  if (event && event.currentTarget && event.currentTarget !== player.audio) return;
  const audio = player.audio;
  if (!audio) return;
  trackListenProgress(audio);
  player.position = (audio.currentTime || 0) * 1000;
  player.duration = (audio.duration && isFinite(audio.duration)) ? audio.duration * 1000 : player.duration;
  renderProgress();
  highlightLyric();
  // 后台 WebView 会把 setInterval 节流到秒级甚至暂停：借着媒体事件本身也推进一次
  // 无缝预取 / 接力检查，避免锁屏听专辑时下一首没预取、结尾出现停顿。
  if (!player.loading) gaplessTick();
}

let lastEndedAt = 0;
function onAudioEnded(event) {
  // 无缝接力后旧元素也可能冒泡出 ended：只认当前播放元素的事件
  if (event && event.currentTarget && event.currentTarget !== player.audio) return;
  if (Date.now() - lastEndedAt < 400) return;
  lastEndedAt = Date.now();
  // 已经预取好下一首就直接接力：不要先渲染一遍「暂停」再接管（那一整轮重绘正是结尾那一顿）。
  // loop=one / autoplay_next=false / 顺序播到最后一首 不参与接力。
  const lastInOrder = player.loop === 'off' && !player.shuffle && player.index >= player.queue.length - 1;
  if (player.loop !== 'one' && state.settings.autoplay_next !== false && !lastInOrder && gaplessTakeover()) return;
  try { finishPlayReport(); } catch (error) { /* 忽略 */ }
  player.playing = false;
  renderPlayer();
  if (player.loop === 'one') {
    player.audio.currentTime = 0;
    player.audio.play().catch(() => {});
    return;
  }
  if (state.settings.autoplay_next === false) { player.wantPlaying = false; renderPlayer(); return; }
  if (lastInOrder) {
    // 无限队列（私人 FM）正在续批：别在这里当成「最后一首」停掉
    if (requestQueueExtend('ended')) return;
    player.wantPlaying = false;
    player.position = player.duration;
    renderProgress();
    renderPlayer();
    return;
  }
  // 已经预取好下一首就直接接力（哪怕晚了一点，也比重新解析地址快得多）
  if (gaplessTakeover()) return;
  next();
}

function onAudioError(event) {
  // 预取的临时元素加载失败不该打断正在播放的曲目
  if (event && event.currentTarget && event.currentTarget !== player.audio) return;
  const audio = player.audio;
  const url = audio ? audio.currentSrc : '';
  const host = mediaHost(url);
  // 探测说支持 CORS、实际却拉不到（各 CDN 主机行为不一致）→ 标记该主机不支持跨域，
  // 换原生元素重放同一曲目：宁可 EQ 降级，也要保证有声音
  if (audio && audio.crossOrigin === 'anonymous' && url && !isSameOriginUrl(url) &&
      host && !isLoopbackUrl(url) && mediaCorsSupport.get(host) !== false) {
    mediaCorsSupport.set(host, false);
    currentMediaCorsSafe = false;
    if (player.current) { playItem(player.current, {quality: player.quality}); }
    return;
  }
  if (!player.current || player.loading) return;
  toast('音频加载失败：' + (player.current.title || '未知曲目'), 'error');
  player.playing = false;
  renderPlayer();
}

// 起播一个 <audio>：后台切歌时偶发 AbortError（刚换 src / 播放权切换瞬间），
// 隔一拍重试一次，别让一次瞬时失败把播放器留在「暂停」上。
async function startAudioElement(audio) {
  try {
    await audio.play();
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'NotAllowedError')) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await audio.play();
      return;
    }
    throw error;
  }
}

// 音质代号 → 前端展示结构（插件只回 quality_id 字符串时用）
const QUALITY_LEVEL_BY_ID = {
  hires: 'hires', lossless: 'lossless', exhigh: 'high', higher: 'medium', standard: 'low',
  a192: 'high', a132: 'medium', a64: 'low', dolby: 'high'
};
function qualityObjectFor(id) {
  const key = String(id || '');
  return {id: key, quality_id: key, level: QUALITY_LEVEL_BY_ID[key] || 'unknown', label: ''};
}

// 在线音质探测（按 音源:id 缓存 10 分钟）：插件返回的是「当前账号真实可播」的档位清单。
// 搜索 / 歌单条目里自带的 quality / qualities 只是保守声明（安卓 Java 插件过去一律写标准档），
// 拿它去挑播放档位就会出现「界面声明最高音质、实际请求的却是标准档」。
const qualityProbeCache = new Map();
const QUALITY_PROBE_TTL = 10 * 60 * 1000;
// 播放时已经拿到插件回报的真实音质（可能与声明档不同）：徽章以它为准，别再被声明档改高
const actualQualityItems = new WeakSet();

export async function probeQualities(item, {force = false} = {}) {
  if (!item || !item.platform || item.platform === 'local' || !item.itemId) return [];
  const key = item.platform + ':' + item.itemId;
  const cached = qualityProbeCache.get(key);
  if (!force && cached && Date.now() - cached.at < QUALITY_PROBE_TTL) return cached.list;
  try {
    const result = await api('POST', '/music/request', {
      source: item.platform, op: 'get_qualities', params: {id: item.itemId, item_id: item.itemId}
    });
    if (result.code !== 0) return cached ? cached.list : [];
    const value = result.data && result.data.result;
    let list = [];
    if (Array.isArray(value)) list = value.slice();
    else if (value && typeof value === 'object') {
      const primary = Array.isArray(value.qualities) ? value.qualities : [];
      const fallback = Array.isArray(value.available_qualities) ? value.available_qualities : [];
      list = (primary.length ? primary : fallback).slice();
    }
    list = list.filter((entry) => entry && typeof entry === 'object' &&
      (entry.quality_id || entry.id || entry.level));
    qualityProbeCache.set(key, {at: Date.now(), list});
    return list;
  } catch (error) {
    return cached ? cached.list : [];
  }
}

// 真正要请求的档位：用户显式选定就用它；「自动」取探测到的最高可用档（不是列表里的保守声明）
async function targetQualityFor(item, quality) {
  if (quality && quality !== 'auto') return quality;
  const probed = await probeQualities(item);
  if (probed.length) item.qualities = probed;
  return bestQualityId(item) || '';
}

async function onlinePlaybackFor(item, qualityId) {
  if (!qualityId || qualityId === 'auto') return null;
  const result = await api('POST', '/music/request', {
    source: item.platform,
    op: 'get_url',
    params: {id: item.itemId, item_id: item.itemId, quality: qualityId}
  });
  if (result.code !== 0) return null;
  const value = result.data && result.data.result;
  if (!value) return null;
  if (typeof value === 'string') return {url: value, qualityId: '', quality: null};
  const url = value.url || value.location || value.play_url || value.src || '';
  if (typeof url !== 'string' || !url) return null;
  let actual = '';
  if (value.quality_id) actual = String(value.quality_id);
  else if (value.quality && typeof value.quality === 'object') {
    actual = String(value.quality.quality_id || value.quality.id || value.quality.level || '');
  }
  const quality = (value.quality && typeof value.quality === 'object' && (value.quality.level || value.quality.label))
    ? value.quality : (actual ? qualityObjectFor(actual) : null);
  return {url, qualityId: actual, quality};
}

// 解析曲目的可播放地址（本地 → 服务端文件；在线 → /music/load + get_url）。
// silent=true 表示只是为「无缝播放」预热下一首：不改服务端记录的「正在载入 / 开始播放」状态，
// 避免预取把播放页和统计里的当前曲目改掉。
async function resolveItemPlayback(item, quality, {silent = false} = {}) {
  const result = {url: '', base: null, serverLoaded: false, qualityId: '', quality: null};
  // 歌单 / 队列里的条目可能是很早以前写入的，没带封面；播放页的壁纸就是跟着
  // current.pic 走的，缺图时只会显示渐变。先按 sha / 音源 id 回曲库里找同一条补上。
  if (!item.pic || !item.album || !item.quality) {
    const anchor = (state.library || []).find((track) =>
      (item.sha && track.sha === item.sha) ||
      (item.platform && track.platform === item.platform && item.itemId &&
        String(track.item_id) === String(item.itemId)));
    if (anchor) {
      if (!item.pic && anchor.pic) item.pic = anchor.pic;
      if (!item.album && anchor.album) item.album = anchor.album;
      if (!item.quality && anchor.quality) item.quality = anchor.quality;
    }
  }
  if (item.platform === 'local') {
    if (!item.sha) throw new Error('缺少本地曲目 sha');
    result.url = audioUrl(item.sha);
    if (!silent) syncLoad({sha: item.sha});
    return result;
  }
  // 「自动」音质先在后台探一次真实档位清单：/music/load 内部只会按 get_song 的声明档取地址
  // （旧版安卓插件一律声明 standard），不主动按最高可用档再取一次就会「声明最高、实际标准」。
  const probePromise = targetQualityFor(item, quality).catch(() => '');
  const loaded = await api('POST', '/music/load', {platform: item.platform, id: item.itemId});
  if (loaded.code === 0) {
    result.serverLoaded = true;
    result.base = loaded.data.base || null;
    const pp = String(loaded.data.play_path || '');
    if (/^https?:/i.test(pp)) result.url = pp;
    else if (loaded.data.base && loaded.data.base.sha) result.url = audioUrl(loaded.data.base.sha);
    if (loaded.data.base) {
      if (!item.title) item.title = loaded.data.base.name || item.title;
      if (loaded.data.base.pic) item.pic = loaded.data.base.pic;
      if (loaded.data.base.quality && !item.quality) item.quality = loaded.data.base.quality;
    }
  }
  const targetQuality = await probePromise;
  const remote = await onlinePlaybackFor(item, targetQuality);
  if (remote) {
    result.url = remote.url;
    if (remote.quality) {
      // 以插件回报的真实音质为准（账号拿不到高音质时会被降级，不能继续挂最高档徽章）
      item.quality = remote.quality;
      actualQualityItems.add(item);
      result.quality = remote.quality;
      result.qualityId = remote.qualityId || String(remote.quality.quality_id || remote.quality.id || '');
    } else if (remote.qualityId) {
      item.quality = qualityObjectFor(remote.qualityId);
      actualQualityItems.add(item);
      result.qualityId = remote.qualityId;
    }
  }
  if (!result.url) throw new Error(loaded.code !== 0 ? errText(loaded) : '该音源没有返回可播放地址');
  if (!silent) syncControl('start');
  return result;
}

// 跨域音源统一经同源代理（/music/stream）中转：本地/同源音源直接播；跨域被包成同源地址后，
// Web Audio 即可安全接管音频图（EQ 可用），彻底消除「跨域无 CORS → EQ 被禁用」的反复问题。
async function normalizePlayableUrl(url) {
  if (isSameOriginUrl(url)) return {url, corsSafe: true};
  if (isLoopbackUrl(url)) {
    // 音源插件（bilibili / netease …）的 /media 代理跑在本机回环的插件端口上：它既不是同源，
    // 也不能塞给 /music/stream —— 服务端出于 SSRF 防护会拒绝回环地址，直接 400「不允许代理到
    // 本地/内网地址」，整首歌唱不出来。这里按主机探测它的 CORS 头（插件会回 ACAO:*）：放行就
    // 直连并由 Web Audio 接管（EQ 可用），不放行就退回原生播放（EQ 降级但一定有声音）。
    return {url, corsSafe: await probeMediaCors(url)};
  }
  // 安卓壳里服务端的 /music/stream 走的是 WinHTTP，Android 上没有等价实现，会直接回 502
  // "非 Windows 平台暂不支持音频代理" —— <audio> 拿到那段 JSON 就只剩一句
  // "The element has no supported sources"。跨域地址干脆直接交给元素：no-cors 下照样出声，
  // 代价只是 Web Audio（EQ / 频谱）不可用，别为了 EQ 把整首歌搞哑。
  if (isAndroidShell()) return {url, corsSafe: false};
  return {url: '/music/stream?u=' + encodeURIComponent(url), corsSafe: true};
}

export async function playItem(item, {quality = undefined, autoplay = true} = {}) {
  if (!item) return false;
  // 切歌前先结算上一首的外链听歌记录（播放结束/中断）
  try { finishPlayReport(); } catch (error) { /* 上报失败不影响播放 */ }
  // 手动切歌（播放全部 / 上一首 / 点列表…）：之前预取的下一首已经作废
  gaplessCancel();
  const token = ++player.token;
  player.loading = true;
  player.pausedWhileLoading = false;
  // 记住「用户想播放」：系统媒体面板在解析期间保持播放中，安卓端也不会释放唤醒锁
  player.wantPlaying = !!autoplay;
  // 先把上一首停掉，再去解析新地址。在线音源要等 /music/load + get_url，解析慢或失败时
  // 旧音频会一直在响，而界面 / 系统媒体面板已经显示新歌 —— 就是「只换了信息，歌没换」。
  // 标记 loading 之后再暂停：下面的 pause 监听看到 loading 会跳过，避免把切换过程误判成用户暂停。
  const previousAudio = player.audio;
  if (previousAudio && !previousAudio.paused) {
    try { previousAudio.pause(); } catch (error) { /* 忽略 */ }
  }
  // 旧音频已经停了，状态也如实回到「暂停」：系统媒体面板在这段解析时间里
  // 显示暂停，而不是「正在播放新歌但没声音」。新音频起来后 play 事件会再置 true。
  player.playing = false;
  player.current = item;
  try { noteTrackStart(item); notePlayStarted(item); } catch (error) { /* 统计失败不影响播放 */ }
  player.base = null;
  player.quality = quality === undefined ? defaultQualityFor(item) : quality;
  player.variants = [];
  player.lyric = [];
  player.lyricActive = -1;
  player.position = 0;
  player.duration = item.duration ? item.duration * 1000 : 0;
  renderPlayer();
  renderProgress();
  renderLyrics();

  // 解析失败：旧音频已经停掉，这里把播放器彻底拉回「暂停、没有音源」，
  // 否则界面显示新歌、按播放键却会放出上一首（audio 里还留着旧 src）。
  const failPlayback = (message) => {
    player.loading = false;
    if (token !== player.token) return false;
    const audio = player.audio;
    if (audio) {
      try { audio.pause(); } catch (error) { /* 忽略 */ }
      try { audio.removeAttribute('src'); audio.load(); } catch (error) { /* 忽略 */ }
    }
    player.playing = false;
    player.wantPlaying = false;
    player.position = 0;
    player.duration = 0;
    renderPlayer();
    renderProgress();
    toast(String(message || '切换歌曲失败'), 'error');
    return false;
  };

  let url = '';
  let corsSafe = true;
  let variantsPromise = null;
  try {
    const resolved = await resolveItemPlayback(item, player.quality);
    if (token !== player.token) return false;
    url = resolved.url;
    if (resolved.base) player.base = resolved.base;
    if (resolved.serverLoaded) player.serverLoaded = true;
    // 音质档位列表只影响播放页的徽章 / 菜单，拿不到不该挡住播放。
    // 不 await：get_qualities 又是一次网络往返，歌单批量播放时会把起播拖出明显停顿。
    // 先起播，回来后再校验代号写回（快速切歌时上一首的结果直接丢弃）。
    variantsPromise = variantsFor(item).catch(() => []);
    const normalized = await normalizePlayableUrl(url);
    if (token !== player.token) return false;
    url = normalized.url;
    corsSafe = normalized.corsSafe;
  } catch (error) {
    return failPlayback(error && error.message || error);
  }

  currentMediaCorsSafe = corsSafe;
  const audio = prepareAudioElement(corsSafe);
  if (corsSafe) {
    ensureEqEngine();   // 在用户手势内创建 / 恢复 Web Audio 图
    eqResume();
  }
  const dur = fadeDurationMs();
  audio.src = url;
  const fadeIn = autoplay && dur > 0;
  audio.volume = fadeIn ? 0 : targetGain();
  if (autoplay) {
    // 解析途中用户按过暂停：地址已经就绪，但不要自动播放（按播放键直接接着放）
    if (player.pausedWhileLoading) {
      player.wantPlaying = false;
      setAudioGain(targetGain());
    } else {
      try {
        await startAudioElement(audio);
        player.playing = true;
        player.wantPlaying = true;
        player.loading = false;
        renderPlayer();
        try { noteReportStarted(item, state.settings.play_record_upload !== false); } catch (error) { /* 忽略 */ }
        if (fadeIn) {
          // 后台也做淡入：正在出声的页面不会被浏览器节流定时器，极端情况下
          // fadeGainTo 还有到点兜底，不会卡在音量 0。
          fadeGainTo(targetGain(), dur, null);
        } else {
          setAudioGain(targetGain());
        }
      } catch (error) {
        player.playing = false;
        player.wantPlaying = false;
        setAudioGain(targetGain());
        // NotSupportedError 的真实含义是「这个地址给不出可解码的音频」：文件被删、音源没授权、
        // 或者代理回了一段 JSON/HTML。浏览器原文只有一句 no supported sources，对用户毫无信息量。
        if (error && error.name === 'NotSupportedError') {
          toast('无法播放：音频源不可用（文件缺失、音源未授权或格式不支持）', 'error');
        } else {
          toast('无法开始播放：' + String(error && error.message || error), 'error');
        }
      }
    }
  }
  if (token !== player.token) return false;
  player.loading = false;
  renderPlayer();
  renderQualityRow();
  if (variantsPromise) {
    variantsPromise.then((variants) => {
      if (token !== player.token) return;
      player.variants = variants;
      renderQualityRow();
      renderQualityButton();
    }).catch(() => {});
  }
  loadLyric(item);
  gaplessSync();   // 队列里还有下一首就盯住结尾：进入预取窗口时解析并缓冲
  requestQueueExtend('play');   // 私人 FM：快播到队尾时提前续下一批
  return true;
}

export async function variantsFor(item) {
  if (!item) return [];
  if (!state.libraryLoaded) await loadLibrary();

  // 曲库里「同一首歌」的全部版本：合并后同一 song_key 下可能混着本地文件与多个在线音源，
  // 不能按 platform 分流，否则播放页看不到另一半版本。
  const anchor = state.library.find((track) =>
    (item.sha && track.sha === item.sha) ||
    (item.itemId && track.item_id && String(track.item_id) === String(item.itemId) && track.platform === item.platform));
  const songKey = item.songKey || (anchor && anchor.song_key) || '';
  const libTracks = songKey
    ? state.library.filter((track) => track.song_key === songKey)
    : state.library.filter((track) => track.sha === item.sha);

  const seen = new Set();
  const variants = [];
  const push = (variant) => {
    if (!variant.id || seen.has(variant.id)) return;
    seen.add(variant.id);
    variants.push(variant);
  };
  for (const track of libTracks) {
    const platform = track.platform || 'local';
    push({
      kind: 'library',
      id: track.sha,
      sha: track.sha,
      platform,
      label: qualityLabel(track.quality),
      detail: [platformLabel(platform), qualityDetail(track.quality)].filter(Boolean).join(' · '),
      quality: track.quality,
      track
    });
  }

  if (item.platform === 'local') {
    variants.sort((a, b) => qualityRank(b.quality && b.quality.level) - qualityRank(a.quality && a.quality.level));
    return variants;
  }
  // 在线音源：叠加该源可选的其它音质（库里已有实体的不再重复列出）
  let qualities = item.qualities && item.qualities.length ? item.qualities.slice() : [];
  // 搜索/歌单条目里的音质只是保守声明（bilibili 的 Hi-Res / 杜比必须查一次 playurl
  // 才知道该视频有没有、当前账号能不能放），所以在线音源总是要一次真实列表
  if (item.platform && item.platform !== 'local' && item.itemId) {
    try {
      const probed = await probeQualities(item);
      if (probed.length) {
        qualities = probed.slice();
        item.qualities = probed;
      }
    } catch { /* 音质探测失败不影响播放，沿用已有清单 */ }
  }
  for (const quality of sortQualities(qualities)) {
    const id = quality.quality_id || quality.id || quality.level;
    if (!id || seen.has(id)) continue;
    // 库里已存在同音源同音质的实体版本 → 用库里那条（可直接播放），不重复列
    const duplicated = variants.some((entry) =>
      entry.kind === 'library' && entry.platform === item.platform &&
      entry.quality && (entry.quality.quality_id || entry.quality.level) === id);
    if (duplicated) continue;
    push({
      kind: 'online', id, label: qualityLabel(quality), detail: qualityDetail(quality), quality,
      available: quality.available !== false,
      reason: quality.reason || ''
    });
  }
  variants.sort((a, b) => qualityRank(b.quality && b.quality.level) - qualityRank(a.quality && a.quality.level));
  // 「自动」播放的其实是该源最高可用档：把徽章对齐到它，避免标着 192K 实际放的是 Hi-Res。
  // 但播放时插件已经回报了真实音质（可能因账号权限被降级）时，不能用声明档把徽章改高。
  if (player.quality === 'auto' && item.platform && item.platform !== 'local' &&
      !actualQualityItems.has(item)) {
    const best = variants.find((entry) => entry.platform === item.platform &&
      entry.available !== false && entry.quality);
    if (best && best.quality) item.quality = best.quality;
  }
  return variants;
}

export function setQuality(qualityId) {
  closeQualityMenu();
  if (!player.current) return;
  const variant = player.variants.find((entry) => entry.id === qualityId);
  if (!variant) return;
  // 视频有这一档、但当前账号拿不到地址（例如 bilibili 大会员音轨）：明确告知，不静默降级
  if (variant.available === false) {
    toast(variant.reason || '该音质当前账号不可用', 'error');
    return;
  }
  // 曲库里的具体版本（本地文件 / 在线条目，合并后可能跨音源）
  if (variant.kind === 'local' || variant.kind === 'library') {
    const track = variant.track;
    if (!track) return;
    if (track.sha === player.current.sha) { player.quality = qualityId; renderQualityRow(); renderQualityButton(); return; }
    const item = itemFromTrack(track) || itemFromLocal(track);
    item.key = player.current.key;
    if (player.index >= 0 && player.index < player.queue.length) player.queue[player.index] = item;
    player.quality = qualityId;
    playItem(item, {quality: 'auto'});
    return;
  }
  player.quality = qualityId;
  playItem(player.current, {quality: qualityId});
}

export function renderPlayer() {
  const current = player.current;
  const title = current ? current.title : i18nText('未在播放');
  const artist = current ? [current.artist, current.sourceLabel].filter(Boolean).join(' · ') : 'Rad Music';
  const coverHtml = current && current.pic ? coverImgTag(current.pic) : icon('music', 22);

  const pbCover = $('#pb-cover');
  if (pbCover && !isPageHidden()) pbCover.innerHTML = coverHtml;
  const pbTitle = $('#pb-title');
  if (pbTitle) {
    pbTitle.textContent = title;
    // 竖屏两行仍放不下的超长歌名，长按 / 悬停可以看全名
    pbTitle.title = title;
  }
  const pbArtist = $('#pb-artist');
  if (pbArtist) pbArtist.textContent = artist;
  const playIcon = player.playing ? icon('pause', 22) : icon('play', 22);
  const pbPlay = $('#pb-play');
  if (pbPlay) pbPlay.innerHTML = playIcon;
  const pbPrev = $('#pb-prev');
  if (pbPrev) pbPrev.innerHTML = icon('prev', 20);
  const pbNext = $('#pb-next');
  if (pbNext) pbNext.innerHTML = icon('next', 20);
  const pbLyric = $('#pb-lyric');
  if (pbLyric) pbLyric.innerHTML = icon('lyric', 20);
  const pbQueue = $('#pb-queue');
  if (pbQueue) pbQueue.innerHTML = icon('queue', 20);
  const pbExpand = $('#pb-expand');
  if (pbExpand) pbExpand.innerHTML = icon('expand', 20);
  const pbMv = $('#pb-mv');
  if (pbMv) pbMv.innerHTML = icon('video', 20);
  const volIcon = $('#pb-vol-icon');
  if (volIcon) volIcon.innerHTML = icon(player.muted || player.volume === 0 ? 'mute' : 'volume', 18);
  renderLoopButtons();
  const pbVolume = $('#pb-volume');
  if (pbVolume && document.activeElement !== pbVolume) pbVolume.value = String(Math.round((player.muted ? 0 : player.volume) * 100));
  renderQualityButton();
  renderPlayerPage();
  // 播放 / 暂停 / 切歌 / 换音质都会走到这里：顺手把系统媒体面板刷新掉
  syncMediaPanel();
}

function renderQualityButton() {
  const button = $('#pb-quality');
  if (!button) return;
  const current = player.current;
  if (!current) { button.style.display = 'none'; return; }
  button.style.display = '';
  const variant = player.variants.find((entry) => entry.id === player.quality)
    || player.variants.find((entry) => entry.sha && entry.sha === current.sha)
    || player.variants.find((entry) => current.quality && entry.id === (current.quality.quality_id || current.quality.level));
  const label = player.quality === 'auto'
    ? (current.quality ? qualityLabel(current.quality) : '自动')
    : (variant ? variant.label : qualityLabel(current.quality));
  button.textContent = label || '音质';
  button.title = '音质：' + (label || '自动') + '（点击切换）';
}

export function renderProgress() {
  const duration = player.duration || 0;
  const position = Math.min(player.position || 0, duration || player.position || 0);
  const ratio = duration > 0 ? Math.min(1, position / duration) : 0;
  const curText = fmtTime(position);
  const durText = fmtTime(duration);
  const seats = [
    {seek: '#pb-seek', cur: '#pb-cur', dur: '#pb-dur'},
    {seek: '#pp-seek', cur: '#pp-cur', dur: '#pp-dur'}
  ];
  for (const seat of seats) {
    const seek = $(seat.seek);
    const cur = $(seat.cur);
    const dur = $(seat.dur);
    if (cur) cur.textContent = curText;
    if (dur) dur.textContent = durText;
    if (seek && document.activeElement !== seek) {
      seek.value = String(Math.round(ratio * 1000));
      seek.style.setProperty('--fill', (ratio * 100) + '%');
    }
  }
}

// 壁纸模式下「当前这一句」的显示文案；换句时做一次淡入上移
let singleLineCache = '';
export function renderSingleLyric() {
  const lineEl = $('#pp-single-line');
  const trEl = $('#pp-single-tr');
  if (!lineEl) return;
  const lines = player.lyric || [];
  let text = '';
  let tr = '';
  if (lines.length) {
    const index = player.lyricActive >= 0 ? player.lyricActive : 0;
    const line = lines[index] || {};
    text = line.text || '';
    tr = line.tr || '';
  } else if (player.current) {
    text = '暂无歌词';
  }
  const changed = text !== singleLineCache;
  singleLineCache = text;
  lineEl.textContent = text;
  if (trEl) {
    trEl.textContent = tr;
    trEl.hidden = !tr;
  }
  if (changed && text) {
    lineEl.classList.remove('changing');
    void lineEl.offsetWidth;
    lineEl.classList.add('changing');
  }
}

// 把当前句滚到歌词区垂直偏上一点的位置。
// 关键点：不能用 offsetTop —— .lyric-line 的 offsetParent 是 .pp-body（position:relative），
// 竖屏下两者上边距差好几百像素，会导致滚动量算错、歌词「一卡一跳」。
// 这里统一用 getBoundingClientRect 求相对滚动容器的位移，并钳制在可滚动范围内。
function syncLyricScroll(behavior = 'smooth') {
  const host = $('#pp-lyrics');
  if (!host || host.hidden || !host.clientHeight) return;
  const active = host.querySelector('.lyric-line.active');
  if (!active) return;
  const max = host.scrollHeight - host.clientHeight;
  if (max <= 0) return;
  const hostRect = host.getBoundingClientRect();
  const lineRect = active.getBoundingClientRect();
  const delta = (lineRect.top - hostRect.top) - host.clientHeight * 0.42 + lineRect.height / 2;
  const top = Math.min(max, Math.max(0, host.scrollTop + delta));
  if (Math.abs(top - host.scrollTop) < 4) return;
  host.scrollTo({top, behavior});
}

export function highlightLyric() {
  if (!player.lyric.length) { renderSingleLyric(); return; }
  const ms = player.position || 0;
  let index = -1;
  for (let i = 0; i < player.lyric.length; i += 1) {
    if (player.lyric[i].time_ms <= ms + 60) index = i; else break;
  }
  if (index === player.lyricActive) return;
  player.lyricActive = index;
  const nodes = $$('.lyric-line[data-line]');
  nodes.forEach((node) => {
    const active = Number(node.dataset.line) === index;
    node.classList.toggle('active', active);
  });
  renderSingleLyric();
  if (player.pageOpen && player.pageMode === 'lyric') syncLyricScroll('smooth');
}

export async function loadLibrary(force = false) {
  if (state.libraryLoaded && !force) return state.library;
  const result = await api('GET', '/music/library');
  if (result.code === 0) {
    state.library = (result.data && result.data.tracks) || [];
    state.libraryLoaded = true;
    state.libraryBlocked = false;
  } else if (result.code === 1053) {
    // 曲库未向当前账户开放：由拥有者在 设置 → 账号 → 曲库权限 里开放
    state.libraryBlocked = true;
    state.library = [];
  } else if (!state.library.length) {
    state.library = [];
  }
  return state.library;
}

export async function loadLyric(item) {
  // 记下当前曲目的代号：快速切歌时上一次的歌词请求可能晚回来，
  // 不能让它把新歌的歌词覆盖掉（表现就是歌词和歌对不上）。
  const token = player.token;
  player.lyric = [];
  player.lyricActive = -1;
  if (!item) { renderLyrics(); return; }
  let data = null;
  const request = item.platform === 'local'
    ? api('GET', '/music/lyric?sha=' + encodeURIComponent(item.sha || ''))
    : api('GET', '/music/lyric?source=' + encodeURIComponent(item.platform) + '&id=' + encodeURIComponent(item.itemId));
  const result = await request;
  if (token !== player.token) return;
  if (result.code === 0) data = result.data;
  if ((!data || !data.lyric) && item.platform !== 'local') {
    const fallback = await api('POST', '/music/request', {
      source: item.platform, op: 'get_lyric', params: {id: item.itemId, item_id: item.itemId}
    });
    if (token !== player.token) return;
    if (fallback.code === 0) {
      const value = fallback.data && fallback.data.result;
      if (value) {
        if (typeof value === 'string') data = {lyric: value, timed: true, offset_ms: 0};
        else if (value.lrc) data = {lyric: value.lrc, timed: true, offset_ms: value.offset_ms || 0};
        else if (value.lyric) data = value;
      }
    }
  }
  let lines = lyricLinesFromData(data);
  const offset = Number(data && data.offset_ms) || 0;
  if (offset) lines = lines.map((line) => Object.assign({}, line, {time_ms: line.time_ms + offset}));
  player.lyric = lines;
  player.lyricActive = -1;
  renderLyrics();
}

export function renderLyrics() {
  const host = $('#pp-lyrics');
  const lines = player.lyric || [];
  const markup = lines.length
    ? lines.map((line, index) =>
      '<div class="lyric-line" data-line="' + index + '">' + esc(line.text || '') +
      (line.tr ? '<span class="tr">' + esc(line.tr) + '</span>' : '') + '</div>').join('')
    : '<div class="lyric-placeholder">' +
      i18nText(player.current ? '暂无歌词，或歌词还在获取中。' : '选择一首歌开始播放，歌词会显示在这里。') + '</div>';
  if (host) host.innerHTML = markup;
  if (host) {
    // 双击才跳转：歌词区整块也是「点空白处切模式」的热区，单击容易误触，
    // 而且触屏上单指滚歌词时经常带出一次 click。
    $$('.lyric-line', host).forEach((node) => {
      node.title = '双击跳转到这一句';
      node.addEventListener('dblclick', (event) => {
        event.stopPropagation();
        const index = Number(node.dataset.line);
        const line = player.lyric[index];
        if (line) seek(line.time_ms / 1000);
      });
    });
  }
  const panel = $('.lyric-panel');
  if (panel) {
    panel.innerHTML = lines.length
      ? lines.map((line, index) => '<div class="lyric-line" data-line="' + index + '">' + esc(line.text || '') + '</div>').join('')
      : '<div class="lyric-placeholder">暂无歌词</div>';
  }
  // 重渲染后 active 类被清掉，必须让 highlightLyric 重新算一次（否则同一句会「丢高亮」）
  player.lyricActive = -1;
  highlightLyric();
  renderSingleLyric();
  // 首屏/换歌后直接定位，不做平滑滚动，避免刚打开就看到歌词在跑
  requestAnimationFrame(() => syncLyricScroll('auto'));
}

export function renderQualityRow() {
  const host = $('#pp-quality-row');
  if (!host) return;
  const current = player.current;
  if (!current) { host.innerHTML = ''; return; }
  const parts = [];
  if (current.quality) parts.push(qualityBadge(current.quality));
  parts.push('<span class="tag">' + esc(current.platform === 'local' ? '本地曲库' : platformLabel(current.platform)) + '</span>');
  if (player.variants.length > 1) parts.push('<span class="tag accent">' + player.variants.length + ' 个音质版本</span>');
  // 专辑可点击：跳转到专辑库中对应的专辑（见 openAlbumFromCurrent）
  const albumName = String(current.album || '').trim();
  if (albumName) {
    parts.push('<button type="button" class="tag tag-link" data-pp-album="' + esc(albumName) + '" title="查看专辑：' + esc(albumName) + '">' +
      icon('album', 13) + '<span class="tag-text">' + esc(albumName) + '</span>' +
      icon('chevronRight', 12, 'pp-album-caret') + '</button>');
  }
  host.innerHTML = parts.join('');
}

export function renderPlayerPage() {
  const page = $('#player-page');
  if (!page || page.hidden) return;
  const current = player.current;
  page.dataset.ppMode = player.pageMode;
  // 后台不碰封面 / 壁纸：换图会发网络请求，CDN 失败时还会落到单线程的 /music/img
  // 代理上，把后台切歌要用的 /music/load 堵住。回到前台时 renderPlayer() 会整体补一次。
  const hidden = isPageHidden();
  const cover = $('#pp-cover');
  if (cover && !hidden) {
    cover.innerHTML = current && current.pic ? coverImgTag(current.pic) : icon('music', 56);
  }
  // 相对路径的封面（covers/xxx）必须走宿主 /music/cover/ 路由，否则浏览器会 404
  const bgUrl = current && current.pic ? coverUrl(current.pic) : '';
  const bg = $('#pp-bg');
  if (!hidden) setCoverBackground(bg, current && current.pic);
  if (bg && !bgUrl && !hidden) bg.style.removeProperty('background-image');
  // 壁纸层：清晰原图铺满（壁纸模式可见），没有封面时留空让毛玻璃渐变兜底
  const wall = $('#pp-wall');
  if (!hidden) {
    setCoverBackground(wall, current && current.pic);
    if (wall && !bgUrl) wall.style.removeProperty('background-image');
  }
  renderSingleLyric();
  const title = $('#pp-title');
  if (title) title.textContent = current ? current.title : i18nText('未在播放');
  const artist = $('#pp-artist');
  if (artist) {
    if (current && current.artist) {
      artist.innerHTML = '<span class="pp-artist-name">' + esc(current.artist) + '</span>' + icon('chevronRight', 15, 'pp-artist-caret');
      artist.classList.add('linkable');
      artist.title = '查看歌手：' + current.artist;
    } else {
      artist.textContent = current ? i18nText('未知歌手') : i18nText('选择一首歌开始');
      artist.classList.remove('linkable');
      artist.removeAttribute('title');
    }
  }
  const source = $('#pp-source');
  if (source) source.textContent = current ? (current.platform === 'local' ? '本地曲库' : platformLabel(current.platform)) : '—';
  const play = $('#pp-play');
  if (play) play.innerHTML = player.playing ? icon('pause', 26) : icon('play', 26);
  const prev = $('#pp-prev');
  if (prev) prev.innerHTML = icon('prev', 24);
  const nextBtn = $('#pp-next');
  if (nextBtn) nextBtn.innerHTML = icon('next', 24);
  const close = $('#pp-close');
  if (close) close.innerHTML = icon('chevronDown', 22);
  const queueToggle = $('#pp-queue-toggle');
  if (queueToggle) queueToggle.innerHTML = icon('queue', 20);
  const queueButton = $('#pp-queue-btn');
  if (queueButton) queueButton.innerHTML = icon('queue', 20);
  const vol = $('#pp-vol-icon');
  if (vol) vol.innerHTML = icon(player.muted || player.volume === 0 ? 'mute' : 'volume', 18);
  renderLoopButtons();
  const volInput = $('#pp-volume');
  if (volInput && document.activeElement !== volInput) volInput.value = String(Math.round((player.muted ? 0 : player.volume) * 100));
  const lyricToggle = $('#pp-lyric-toggle');
  if (lyricToggle) {
    // 这个 chip 现在是「模式开关」：歌词模式下显示「壁纸」，壁纸模式下显示「歌词」
    const inLyric = player.pageMode === 'lyric';
    lyricToggle.textContent = inLyric ? '壁纸' : '歌词';
    // 它是个「切过去」的动作按钮，不是当前状态的指示，所以不加选中态
    lyricToggle.classList.remove('active');
    lyricToggle.title = inLyric ? '切到壁纸模式（点空白处也可以）' : '切到歌词模式（点空白处也可以）';
  }
  const tabButtons = $$('#pp-quality-btn, #pp-add-playlist');
  tabButtons.forEach((button) => { button.classList.remove('active'); });
  renderQualityRow();
  renderQueue();
}

// 竖屏队列抽屉：开 / 关
export function openQueueDrawer() {
  player.queueOpen = true;
  renderQueue();
  notifyBackAvailability();
}
export function closeQueueDrawer() {
  if (!player.queueOpen) return;
  player.queueOpen = false;
  renderQueue();
  notifyBackAvailability();
}

let ppSwitchTimer = null;

export function setPlayerMode(mode, options = {}) {
  const next = mode === 'lyric' ? 'lyric' : 'cover';
  if (player.pageMode === next && !options.force) return;
  player.pageMode = next;
  if (options.persist !== false) writePlayerMode(next);
  // 壁纸模式是单列布局，桌面右栏的队列面板没有位置 —— 切过去时先收回歌词视图
  if (next === 'cover') player.pageTab = 'lyric';
  const page = $('#player-page');
  if (page) {
    page.dataset.ppMode = next;
    // 一次性 class：让新露出来的那一块淡入上移，切模式不再硬切
    page.classList.remove('pp-switch');
    void page.offsetWidth;
    page.classList.add('pp-switch');
    if (ppSwitchTimer) clearTimeout(ppSwitchTimer);
    ppSwitchTimer = setTimeout(() => {
      ppSwitchTimer = null;
      const node = $('#player-page');
      if (node) node.classList.remove('pp-switch');
    }, 620);
  }
  const lyricToggle = $('#pp-lyric-toggle');
  if (lyricToggle) {
    const inLyric = next === 'lyric';
    lyricToggle.textContent = inLyric ? '壁纸' : '歌词';
    lyricToggle.classList.remove('active');
  }
  renderSingleLyric();
  // 切回歌词模式时把列表定位到当前句（不做平滑滚动，避免切换瞬间歌词一路滚下去）
  if (next === 'lyric') requestAnimationFrame(() => syncLyricScroll('auto'));
  renderPlayerPage();
}

export function togglePlayerMode() {
  setPlayerMode(player.pageMode === 'cover' ? 'lyric' : 'cover');
}

// 队列面板分页渲染的步长：上千首的歌单一次性 innerHTML 会卡住整页（切歌 / 打开播放页都卡）
const QUEUE_RENDER_CHUNK = 200;

// 上一次渲染的队列快照：队列没变、只是切了当前曲目时只移动高亮行，不重建整份 DOM
const queueView = {
  host: null,
  queue: null,
  count: -1,
  windowEnd: 0,
  activeIndex: -1,
  current: null
};

function queueRowMarkup(item, index) {
  const active = index === player.index;
  return '<div class="track-row' + (active ? ' playing' : '') + '" data-queue="' + index + '">' +
    '<div class="track-index">' + (active ? icon('play', 12) : (index + 1)) + '</div>' +
    '<div class="track-main"><div class="track-title-line"><span class="track-name">' + esc(item.title) + '</span></div>' +
    '<div class="track-sub"><span>' + esc(item.artist) + '</span></div></div>' +
    (item.quality ? qualityBadge(item.quality) : '') +
    '<div class="track-duration">' + fmtDuration(item.duration) + '</div></div>';
}

function setQueueRowActive(host, index, active) {
  if (!host || index < 0) return;
  const row = host.querySelector('[data-queue="' + index + '"]');
  if (!row) return;
  row.classList.toggle('playing', active);
  const seat = row.querySelector('.track-index');
  if (seat) seat.innerHTML = active ? icon('play', 12) : String(index + 1);
}

function playQueueAt(index) {
  if (index < 0 || index >= player.queue.length) return;
  player.queueIndex = index;
  player.index = index;
  playItem(player.queue[index]);
}

// 队列面板的点击用事件委托绑定一次：每次重绘 innerHTML 不用再逐个行挂监听
function bindQueueHost(host) {
  if (host.dataset.queueBound === '1') return;
  host.dataset.queueBound = '1';
  host.addEventListener('click', (event) => {
    const more = event.target.closest('[data-queue-more]');
    if (more) {
      queueView.windowEnd = Math.min(player.queue.length, queueView.windowEnd + QUEUE_RENDER_CHUNK * 2);
      queueView.count = -1;   // 强制重绘
      renderQueue();
      return;
    }
    const closeBtn = event.target.closest('[data-queue-close]');
    if (closeBtn) {
      if (isHandheld()) { closeQueueDrawer(); return; }
      player.pageTab = 'lyric';
      renderQueue();
      renderPlayerPage();
      return;
    }
    const row = event.target.closest('[data-queue]');
    if (!row) return;
    // 竖屏抽屉里单击即播放并收起抽屉；桌面保留双击（避免和单击选中/滚动冲突）
    if (!isHandheld()) return;
    playQueueAt(Number(row.dataset.queue));
    closeQueueDrawer();
  });
  host.addEventListener('dblclick', (event) => {
    const row = event.target.closest('[data-queue]');
    if (!row) return;
    playQueueAt(Number(row.dataset.queue));
  });
}

export function renderQueue() {
  const host = $('#pp-queue');
  if (!host) return;
  const narrow = isHandheld();
  // 抽屉是竖屏专属状态；回到桌面宽度时复位，否则桌面会一直带着 data-queue="1"
  if (!narrow) player.queueOpen = false;
  const showQueue = narrow ? player.queueOpen : player.pageTab === 'queue';
  const page = $('#player-page');
  if (page) page.dataset.queue = showQueue ? '1' : '0';
  host.hidden = !showQueue;
  const lyricsHost = $('#pp-lyrics');
  // 竖屏的队列是抽屉，歌词还留在底下（透过遮罩可见）；桌面则是右栏二选一
  if (lyricsHost) lyricsHost.hidden = !narrow && showQueue;
  const backdrop = $('#pp-queue-backdrop');
  if (backdrop) backdrop.hidden = !(narrow && showQueue);
  if (!showQueue) return;
  bindQueueHost(host);
  const total = player.queue.length;
  if (!total) {
    host.innerHTML = '<div class="lyric-placeholder">播放队列为空</div>';
    queueView.host = null;
    queueView.queue = null;
    queueView.count = -1;
    queueView.windowEnd = 0;
    queueView.activeIndex = -1;
    queueView.current = null;
    return;
  }
  const sameQueue = queueView.host === host && queueView.queue === player.queue &&
    queueView.count === total && queueView.current === player.current &&
    queueView.activeIndex >= 0 && player.index >= 0 && player.index < queueView.windowEnd;
  if (sameQueue) {
    // 只是当前曲目换了：原地挪高亮，别重建整份列表
    if (queueView.activeIndex !== player.index) {
      setQueueRowActive(host, queueView.activeIndex, false);
      setQueueRowActive(host, player.index, true);
      queueView.activeIndex = player.index;
    }
    return;
  }
  if (queueView.host !== host || queueView.queue !== player.queue || queueView.count !== total) {
    queueView.windowEnd = Math.min(total, Math.max(QUEUE_RENDER_CHUNK, Math.max(0, player.index) + 60));
  }
  if (player.index >= queueView.windowEnd) {
    queueView.windowEnd = Math.min(total, player.index + 60);
  }
  const end = Math.min(total, Math.max(1, queueView.windowEnd));
  let html = '<div class="pp-queue-head"><h3>播放队列（' + total + '）</h3>' +
    '<button class="icon-btn sm" data-queue-close title="收起队列">' + icon('chevronDown', 18) + '</button></div>';
  for (let index = 0; index < end; index += 1) {
    const item = player.queue[index];
    if (item) html += queueRowMarkup(item, index);
  }
  if (end < total) {
    html += '<div class="row" style="justify-content:center;padding:10px 0">' +
      '<button class="btn" data-queue-more>显示更多（已显示 ' + end + ' / ' + total + ' 首）</button></div>';
  }
  host.innerHTML = html;
  queueView.host = host;
  queueView.queue = player.queue;
  queueView.count = total;
  queueView.windowEnd = end;
  queueView.activeIndex = player.index;
  queueView.current = player.current;
}

let playerPageCloseTimer = null;

export function openPlayerPage() {
  const page = $('#player-page');
  if (!page) return;
  // 若上一轮关闭动画还在收尾，先取消它，避免刚打开又被隐藏
  if (playerPageCloseTimer) { clearTimeout(playerPageCloseTimer); playerPageCloseTimer = null; }
  page.hidden = false;
  page.dataset.ppMode = player.pageMode;
  // 强制回流：先让元素以「关闭态」呈现，再加 .open 触发过渡，否则浏览器会直接跳到终态
  void page.offsetWidth;
  page.classList.add('open');
  player.pageOpen = true;
  renderPlayerPage();
  renderProgress();
  renderLyrics();
  notifyBackAvailability();
  // 第一次进播放页时提示一次「点空白处切换两种模式」
  try {
    if (!localStorage.getItem(PP_MODE_HINT_KEY)) {
      localStorage.setItem(PP_MODE_HINT_KEY, '1');
      setTimeout(() => {
        if (player.pageOpen) toast('点空白处切换「壁纸 / 歌词」；双击歌词跳到那一句', 'ok');
      }, 420);
    }
  } catch (error) { /* 忽略 */ }
}

export function closePlayerPage() {
  const page = $('#player-page');
  player.pageOpen = false;
  // 关播放页时顺手收起竖屏队列抽屉，下次打开不会带着抽屉
  if (player.queueOpen) { player.queueOpen = false; renderQueue(); }
  if (!page || page.hidden) return;
  // 移除 .open：触发「打开态 → 关闭态」过渡，结束后再真正隐藏，动画不被中途打断
  page.classList.remove('open');
  if (playerPageCloseTimer) clearTimeout(playerPageCloseTimer);
  notifyBackAvailability();
  playerPageCloseTimer = setTimeout(() => {
    playerPageCloseTimer = null;
    const current = $('#player-page');
    // 仅在仍未重新打开时才隐藏，避免动画中途被打断
    if (current && !player.pageOpen && !current.classList.contains('open')) current.hidden = true;
  }, 360);
}

// 播放页点歌手名 → 联网解析歌手 → 打开歌手页（歌手页再拉详情）
async function artistSearchSource(preferred) {
  const result = await api('GET', '/music/plugins');
  const plugins = result.code === 0 ? safeArray(result.data && result.data.plugins) : [];
  const candidates = [];
  const seen = new Set();
  for (const plugin of plugins) {
    if (plugin.enabled === false || plugin.has_implementation === false) continue;
    if (!safeArray(plugin.capabilities).includes('search_artist')) continue;
    for (const platform of safeArray(plugin.platforms)) {
      if (!platform || seen.has(platform)) continue;
      seen.add(platform);
      candidates.push(platform);
    }
  }
  if (preferred && candidates.includes(preferred)) return preferred;
  return candidates[0] || '';
}

async function openArtistByName(name, platformHint) {
  const keyword = String(name || '').trim();
  if (!keyword) { toast('未知歌手'); return; }
  const source = await artistSearchSource(platformHint);
  if (!source) { toast('没有可搜索歌手的音源', 'error'); return; }
  toast('正在联网查找歌手「' + keyword + '」…');
  const result = await api('POST', '/music/request', {
    source, op: 'search_artist', params: {keyword, page: 1, page_size: 8}
  });
  if (result.code !== 0) { toast('查找歌手失败：' + errText(result), 'error'); return; }
  const payload = (result.data && result.data.result) || result.data || {};
  const artists = safeArray(payload.artists);
  if (!artists.length) { toast('未找到歌手「' + keyword + '」', 'error'); return; }
  const lower = keyword.toLowerCase();
  const best = artists.find((entry) => String(entry.name || '').trim().toLowerCase() === lower) || artists[0];
  if (!best.id) { toast('未找到歌手「' + keyword + '」', 'error'); return; }
  navigate('artist', {id: source + ':' + best.id, title: best.name || keyword});
  if (player.pageOpen) closePlayerPage();
}

function openArtistFromCurrent(anchor) {
  const current = player.current;
  if (!current) return;
  const platform = current.platform;
  // bilibili 的 UP 主就是「歌手」：已知 mid 时直接打开 UP 主页，省去按名搜索
  if (platform === 'bilibili' && current.artistId) {
    navigate('artist', {id: 'bilibili:' + current.artistId, title: current.artist});
    if (player.pageOpen) closePlayerPage();
    return;
  }
  const raw = String(current.artist || '').trim();
  if (!raw) { toast('未知歌手'); return; }
  const names = raw.split(/\s*\/\s*/).map((part) => part.trim()).filter(Boolean);
  if (names.length <= 1) { openArtistByName(raw, platform); return; }
  let x = 120;
  let y = 120;
  if (anchor && anchor.getBoundingClientRect) {
    const rect = anchor.getBoundingClientRect();
    x = rect.left;
    y = rect.bottom + 6;
  }
  contextMenu(x, y, names.map((name) => ({label: name, icon: 'star', onClick: () => openArtistByName(name, platform)})));
}

// ---------------------------------------------------------------- 播放页 → 专辑
// 播放页点专辑标签：在本机专辑库里定位这首歌所属的专辑并跳转（专辑库没有时提供在线搜索）
const albumIndexCache = {at: 0, list: []};

async function loadAlbumList(force) {
  if (!force && albumIndexCache.list.length && Date.now() - albumIndexCache.at < 15000) return albumIndexCache.list;
  const result = await api('GET', '/music/album');
  if (result.code !== 0) return albumIndexCache.list;
  const list = safeArray(result.data && result.data.albums);
  albumIndexCache.at = Date.now();
  albumIndexCache.list = list;
  state.albums = list;
  return list;
}

const normalizeName = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

// 专辑与当前曲目的关联强度：3=专辑里就有这首歌，2=专辑名完全一致，1=名字互为子串，0=无关
function albumMatchRank(album, current) {
  if (!album) return 0;
  const hitTrack = safeArray(album.tracks).some((track) => {
    if (!track) return false;
    if (current.sha && track.sha && String(track.sha) === String(current.sha)) return true;
    if (!current.itemId) return false;
    return String(track.platform || '') === String(current.platform || '') &&
      String(track.item_id || '') === String(current.itemId);
  });
  if (hitTrack) return 3;
  const name = normalizeName(album.name);
  const want = normalizeName(current.album);
  if (!name || !want) return 0;
  if (name === want) return 2;
  if (name.includes(want) || want.includes(name)) return 1;
  return 0;
}

function albumArtistHit(album, current) {
  const artist = normalizeName(album && album.artist);
  const want = normalizeName(current && current.artist);
  if (!artist || !want) return false;
  return artist === want || artist.includes(want) || want.includes(artist);
}

// 无本地专辑时的兜底：把「专辑搜索」搬进搜索页（类型切到专辑，并自动搜一次）
function searchAlbumFromPlayer(keyword) {
  const value = String(keyword || '').trim();
  state.search.filters = Object.assign({}, state.search.filters || {}, {type: 'album', sources: []});
  state.search.keyword = value;
  state.search.album = null;
  state.search.all = [];
  state.search.data = null;
  state.search.page = 1;
  state.search.total = 0;
  state.search.tab = 'all';
  state.search.filtersOpen = true;
  state.search.loading = false;
  // 清掉深链去重标记，让搜索页对这次跳转自动执行一次搜索
  state.search.deepLinkApplied = '';
  if (player.pageOpen) closePlayerPage();
  navigate('search', value ? {id: value} : {});
}

async function openAlbumFromCurrent(anchor) {
  const current = player.current;
  if (!current) { toast('当前没有正在播放的歌曲'); return; }
  const want = String(current.album || '').trim();
  const list = await loadAlbumList();
  const scored = list.map((album) => ({
    album,
    rank: albumMatchRank(album, current),
    artistHit: albumArtistHit(album, current) ? 1 : 0,
    updated: Number(album.updated_at || 0)
  })).filter((entry) => entry.rank > 0)
    .sort((a, b) => (b.rank - a.rank) || (b.artistHit - a.artistHit) || (b.updated - a.updated));

  const enter = (id) => {
    closeContextMenu();
    navigate('albums', {id});
    if (player.pageOpen) closePlayerPage();
  };
  const anchorPos = (maxWidth) => {
    const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    return {
      x: rect ? Math.min(rect.left, window.innerWidth - maxWidth) : 120,
      y: rect ? rect.bottom + 6 : 120
    };
  };
  const searchItem = (label) => ({label: '在线搜索专辑「' + label + '」', icon: 'search',
    onClick: () => searchAlbumFromPlayer(label)});

  if (scored.length) {
    // 同分候选最多列 5 个，避免菜单过长
    const top = scored.filter((entry) => entry.rank === scored[0].rank).slice(0, 5);
    // 强关联（专辑里就有这首歌 / 同名）且唯一 → 直接进专辑详情
    if (top.length === 1 && top[0].rank >= 2) { enter(top[0].album.id); return; }
    const pos = anchorPos(300);
    const items = top.map((entry) => ({
      label: (entry.album.name || '未命名专辑') + ' · ' + (entry.album.track_count || 0) + ' 首',
      icon: 'album',
      onClick: () => enter(entry.album.id)
    }));
    if (want) items.push({divider: true}, searchItem(want));
    contextMenu(pos.x, pos.y, items);
    return;
  }

  if (!want) { toast('当前歌曲没有专辑信息'); return; }
  const pos = anchorPos(300);
  contextMenu(pos.x, pos.y, [
    searchItem(want),
    {divider: true},
    {label: '打开专辑库（' + list.length + ' 张）', icon: 'album', onClick: () => navigate('albums')}
  ]);
}

// 选一个能搜/放 MV 的音源：优先 bilibili（MV 最全），其次同源，再退到任意有 MV 能力的音源
function mvSearchSourceFor(preferred) {
  const plugins = safeArray(state.plugins);
  const bili = plugins.find((p) =>
    safeArray(p.platforms).includes('bilibili') && p.enabled !== false && p.has_implementation !== false);
  if (bili) return 'bilibili';
  const same = plugins.find((p) =>
    safeArray(p.platforms).includes(preferred) &&
    (safeArray(p.capabilities).includes('search_mv') || safeArray(p.capabilities).includes('get_mv')));
  if (same) return preferred;
  const any = plugins.find((p) =>
    p.enabled !== false && p.has_implementation !== false &&
    (safeArray(p.capabilities).includes('search_mv') || safeArray(p.capabilities).includes('get_mv')));
  return any ? safeArray(any.platforms)[0] : '';
}

// 从播放页一键播放当前歌曲的 MV：bilibili 曲目直接用自身视频；其它音源按「歌名+歌手」搜 MV（轻量缓存关联）
async function playMvFromCurrent() {
  const current = player.current;
  if (!current) { toast('当前没有正在播放的歌曲'); return; }
  const cacheKey = 'rmv:' + current.key;
  let stale = null;
  try {
    const cached = localStorage.getItem(cacheKey);
    if (cached) {
      const mv = JSON.parse(cached);
      if (mv && mv.platform && mv.item_id) {
        // 缓存只是「上次关联到哪个视频」的捷径：视频被删 / 换源后 get_mv 会失败，
        // 这时必须丢掉缓存走实时匹配，否则每次点按钮都只弹一条「MV 不存在」
        if (await playRemoteMv(mv.platform, mv.item_id, {silent: true})) return;
        stale = mv;
        try { localStorage.removeItem(cacheKey); } catch (error) { /* 忽略 */ }
      }
    }
  } catch (error) { /* 解析失败则忽略缓存 */ }
  if (stale) toast('上次关联的 MV 已失效，正在重新匹配…');
  // bilibili 曲目：视频本身就是 MV，直接播
  if (current.platform === 'bilibili' && current.itemId) {
    if (await playRemoteMv('bilibili', current.itemId)) return;
    // 解析失败（视频下架 / 只有 DASH 无混流 MP4）不立刻放弃，继续按关键词匹配其它版本
  }
  const source = mvSearchSourceFor(current.platform);
  if (!source) { toast('没有支持 MV 的音源，无法自动匹配', 'error'); return; }
  const keyword = [current.title, current.artist].filter(Boolean).join(' ');
  toast('正在为「' + (current.title || '') + '」查找 MV…');
  const result = await api('POST', '/music/request', {source, op: 'search_mv', params: {keyword, page: 1, page_size: 10}});
  if (result.code !== 0) { toast(errText(result), 'error'); return; }
  const payload = (result.data && result.data.result) || result.data || {};
  const list = safeArray(payload.mvs || payload.items || payload);
  if (!list.length) { toast('未找到该歌曲的 MV，可前往 MV 页手动搜索', 'error'); return; }
  // 取前几个候选依次尝试：搜索首条经常是挂着同名标题的失效 / 无权限视频，
  // 一条解析不出来就换下一条，而不是直接把「MV 不存在」丢给用户
  const candidates = list.slice(0, 3);
  for (const candidate of candidates) {
    const itemId = String((candidate && (candidate.item_id || candidate.id)) || '');
    if (!itemId) continue;
    if (await playRemoteMv(source, itemId, {silent: true})) {
      try { localStorage.setItem(cacheKey, JSON.stringify({platform: source, item_id: itemId})); } catch (error) { /* 忽略 */ }
      return;
    }
  }
  toast('匹配到的 MV 都解析失败，可前往 MV 页手动搜索', 'error');
}

function openQualityMenu() {
  const menu = $('#quality-menu');
  if (!menu) return;
  if (!menu.hidden) { closeQualityMenu(); return; }
  const inPage = player.pageOpen;
  const host = inPage ? $('#player-page') : $('#player-bar');
  if (host && menu.parentElement !== host) host.appendChild(menu);
  menu.style.right = inPage ? '24px' : '';
  menu.style.bottom = inPage ? '96px' : '';
  menu.style.left = 'auto';
  const current = player.current;
  if (!current) { toast('先选择一首歌'); return; }
  const variants = player.variants || [];
  const rows = [];
  rows.push('<div class="qm-head">音质与版本 · ' + esc(current.platform === 'local' ? '本地' : platformLabel(current.platform)) + '</div>');
  rows.push('<button class="qm-item' + (player.quality === 'auto' ? ' active' : '') + '" data-quality="auto">' +
    '<div class="qm-main"><span class="qm-label">自动（最高可用）</span>' +
    '<span class="qm-detail">由音源决定实际音质</span></div>' +
    (player.quality === 'auto' ? icon('check', 18) : '') + '</button>');
  if (!variants.length) {
    rows.push('<div class="qm-empty">该曲目没有更多可选音质</div>');
  }
  for (const variant of variants) {
    const active = (player.quality !== 'auto' && player.quality === variant.id) ||
      (player.quality === 'auto' && !!variant.sha && variant.sha === current.sha);
    const locked = variant.available === false;
    const detail = locked
      ? (variant.reason || '当前账号不可用')
      : (variant.detail || (variant.kind === 'library' ? '曲库版本' : '在线音质'));
    rows.push('<button class="qm-item' + (active ? ' active' : '') + (locked ? ' locked' : '') +
      '" data-quality="' + esc(variant.id) + '"' + (locked ? ' aria-disabled="true"' : '') + '>' +
      '<div class="qm-main"><span class="qm-label">' + esc(variant.label) +
      (locked ? '<span class="qm-lock">不可用</span>' : '') + '</span>' +
      '<span class="qm-detail">' + esc(detail) + '</span></div>' +
      (active ? icon('check', 18) : '') + '</button>');
  }
  menu.innerHTML = rows.join('');
  menu.hidden = false;
  notifyBackAvailability();
  $$('[data-quality]', menu).forEach((button) => {
    button.addEventListener('click', () => {
      const value = button.dataset.quality;
      if (value === 'auto') { closeQualityMenu(); player.quality = 'auto'; if (player.current) playItem(player.current, {quality: 'auto'}); return; }
      setQuality(value);
    });
  });
}

export function closeQualityMenu() {
  const menu = $('#quality-menu');
  if (menu) menu.hidden = true;
  notifyBackAvailability();
}

// ---------------------------------------------------------------- 播放控制
export function togglePlay() {
  if (!player.current) {
    if (player.queue.length) { playQueue(player.queue, 0); return; }
    toast('播放队列为空');
    return;
  }
  if (player.playing) pause(); else resume();
}

export function resume() {
  if (!player.current) { togglePlay(); return; }
  player.wantPlaying = true;
  // 解析途中按的播放：交给还在这轮 playItem 里等地址的流程去放，
  // 这里不要拿旧 src 先响一下（那会放出上一首）
  if (player.loading) { player.pausedWhileLoading = false; renderPlayer(); return; }
  const audio = audioEl();
  if (!audio.src) { playItem(player.current); return; }
  startAudioElement(audio).then(() => {
    player.playing = true; player.wantPlaying = true; renderPlayer(); syncControl('resume');
    const dur = fadeDurationMs();
    // 系统媒体面板 / 小部件在后台触发的恢复也要淡入，不再按页面可见性跳过
    if (dur > 0) fadeGainTo(targetGain(), dur, null);
    else setAudioGain(targetGain());
  }).catch((error) => {
    // 播放没起来：把状态和系统媒体面板一起拉回「暂停」，
    // 否则通知栏 / 锁屏会一直显示正在播放，按钮也就跟着发错指令。
    player.playing = false;
    player.wantPlaying = false;
    renderPlayer();
    toast('播放失败：' + String(error && error.message || error), 'error');
  });
}

export function pause() {
  // 先落「用户意图 = 暂停」：切歌解析途中按的暂停由 pausedWhileLoading 接管，
  // 系统媒体面板立刻显示暂停，而不是继续停在播放中。
  player.wantPlaying = false;
  const dur = fadeDurationMs();
  const audio = player.audio;
  // 切歌解析途中按暂停：记住这个意图，playItem 解析完不要又把歌放起来
  if (player.loading) player.pausedWhileLoading = true;
  // 后台（系统媒体面板 / 小部件）触发的暂停同样淡出：播放中的音频页面不会被
  // 浏览器节流定时器，fadeGainTo 还有到点兜底，不会卡在半音量或一直不停。
  if (audio && player.playing && dur > 0) {
    fadeGainTo(0, dur, () => { if (player.audio === audio) audio.pause(); });
    // 兜底：淡出过程中一旦有别的操作调了 cancelFade()（例如用户拖音量），
    // 上面那个回调就永远不会执行 —— 声音还在放，但状态已经是「暂停」，
    // 系统媒体面板、进度条、歌词全都停在暂停态。这里按时间补一刀：
    // 只要期间没有重新播放（player.playing 仍为 false），到点就真的停。
    setTimeout(() => {
      if (!player.playing && player.audio === audio && !audio.paused) audio.pause();
    }, dur + 320);
  } else if (audio) {
    audio.pause();
  }
  player.playing = false;
  renderPlayer();
  syncControl('pause');
}

export function stop() {
  const audio = player.audio;
  player.wantPlaying = false;
  gaplessCancel();
  const finish = () => {
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    player.playing = false;
    player.position = 0;
    player.duration = 0;
    syncControl('stop');
    renderPlayer();
    renderProgress();
  };
  const dur = fadeDurationMs();
  if (audio && player.playing && dur > 0) fadeGainTo(0, dur, finish);
  else finish();
}

// ---------------------------------------------------------------- MV 全窗口播放
// MV 铺满整个窗口（不是弹窗）：打开时自动暂停正在播放的音乐，关闭时先停掉视频再恢复音乐
export const mvStage = {open: false, mv: null, resumeMusic: false, keyHandler: null, closeTimer: null, quality: '', token: 0};

// 记住用户上次选的 MV 清晰度（空串 = 自动，即视频源的最高可用档）
const MV_QUALITY_KEY = 'radmusic.mv-quality';

function readMvQualityPref() {
  try { return String(localStorage.getItem(MV_QUALITY_KEY) || ''); } catch (error) { return ''; }
}

function saveMvQualityPref(value) {
  try {
    if (value) localStorage.setItem(MV_QUALITY_KEY, String(value));
    else localStorage.removeItem(MV_QUALITY_KEY);
  } catch (error) { /* 隐私模式下忽略 */ }
}

// 把各插件的清晰度列表归一化成统一结构：{value, label, width, height, url, locked, reason}
// bilibili 给 {qn,label,width,height}（没有直链，要靠 qn 重新解析）；
// netease 给 {resolution,width,height,url}（直链就在列表里，本地换源即可）
function mvResolutionsOf(mv) {
  const out = [];
  for (const entry of safeArray(mv && mv.resolutions)) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry.qn != null ? entry.qn
      : (entry.resolution != null ? entry.resolution : (entry.id != null ? entry.id : ''));
    if (raw === '' || raw == null) continue;
    const value = String(raw);
    if (out.some((item) => item.value === value)) continue;
    const width = Number(entry.width) || 0;
    const height = Number(entry.height) || 0;
    const url = String(entry.url || entry.location || '');
    out.push({
      value,
      label: String(entry.label || entry.name || (height ? height + 'P' : value)),
      width,
      height,
      url: /^https?:/i.test(url) ? url : '',
      locked: entry.available === false,
      reason: String(entry.reason || '')
    });
  }
  // 高的在前，保证菜单顺序和「最高可用」的直觉一致
  out.sort((a, b) => (b.height || 0) - (a.height || 0) || (Number(b.value) || 0) - (Number(a.value) || 0));
  return out;
}

// 当前实际生效的档位标识：优先用户选择，其次插件回报的 quality / resolution
function currentMvQualityValue(mv) {
  const source = mv || mvStage.mv || {};
  if (mvStage.quality) return String(mvStage.quality);
  const quality = source.quality;
  if (quality && typeof quality === 'object' && quality.id != null && quality.id !== '') return String(quality.id);
  if (typeof quality === 'string' && quality) return quality;
  if (source.resolution != null && source.resolution !== '') return String(source.resolution);
  return '';
}

function mvQualityLabel(mv) {
  const source = mv || mvStage.mv || {};
  const value = currentMvQualityValue(source);
  const hit = mvResolutionsOf(source).find((item) => item.value === value);
  if (hit) return hit.label;
  const quality = source.quality;
  if (quality && typeof quality === 'object' && quality.label) return String(quality.label);
  if (quality && typeof quality === 'object' && quality.id) return String(quality.id);
  if (typeof quality === 'string' && quality) return quality;
  if (source.resolution) return String(source.resolution);
  if (Number(source.height)) return source.height + 'P';
  return '';
}

export function isMvStageOpen() { return !!mvStage.open; }

export function openMvStage(mv) {
  const stage = $('#mv-stage');
  if (!stage || !mv) return;
  if (mvStage.open) {
    closeMvStage({restore: false});
    // 复用同一个舞台元素：取消上一轮关闭动画的收尾（隐藏 / 卸源），否则会把刚打开的视频掐掉
    if (mvStage.closeTimer) { clearTimeout(mvStage.closeTimer); mvStage.closeTimer = null; }
  }
  // 记下「打开 MV 之前音乐是否在播」，关闭时才知道要不要恢复
  mvStage.resumeMusic = !!(player.audio && !player.audio.paused) || (!!player.playing && !!player.current);
  if (mvStage.resumeMusic) pause();
  mvStage.open = true;
  mvStage.mv = mv;
  mvStage.quality = '';
  notifyBackAvailability();
  mvStage.token = (mvStage.token || 0) + 1;
  closeMvQualityMenu();
  stage.hidden = false;
  // 强制回流后加 .open，触发淡入 + 上滑的打开过渡
  void stage.offsetWidth;
  stage.classList.add('open');
  renderMvStage();
  // 有记住的清晰度偏好就试着沿用它（仅当该档在这支 MV 的可用列表里）
  applyMvQualityPref();
  if (!mvStage.keyHandler) {
    mvStage.keyHandler = (event) => {
      if (event.key !== 'Escape') return;
      const tag = (event.target && event.target.tagName) || '';
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
      // Esc 优先收起清晰度菜单，再按一次才关 MV
      const menu = $('#mv-quality-menu');
      if (menu && !menu.hidden) { closeMvQualityMenu(); return; }
      closeMvStage();
    };
    document.addEventListener('keydown', mvStage.keyHandler);
  }
}

// 打开 MV 时套用上次选的清晰度：先看这支 MV 自己声明的可用档，
// 没声明就交回插件判断（插件会自行回退到可用档，不会因此播不出来）
function applyMvQualityPref() {
  const preferred = readMvQualityPref();
  if (!preferred) return;
  const mv = mvStage.mv;
  if (!mv || !mvStage.open) return;
  const list = mvResolutionsOf(mv);
  if (list.length) {
    const hit = list.find((item) => item.value === preferred);
    if (!hit || hit.locked) return;
    if (hit.value === currentMvQualityValue()) return;
  }
  switchMvQuality(preferred, {silent: true});
}

export function closeMvStage({restore = true} = {}) {
  // 先暂停视频、停止声音（不立刻卸源，避免关闭动画期间画面突然黑掉）
  const video = $('#mvs-video');
  if (video) { try { video.pause(); } catch (error) { /* 忽略 */ } }
  closeMvQualityMenu();
  const stage = $('#mv-stage');
  const shouldResume = restore && mvStage.resumeMusic;
  mvStage.open = false;
  mvStage.mv = null;
  mvStage.resumeMusic = false;
  notifyBackAvailability();
  if (mvStage.keyHandler) {
    document.removeEventListener('keydown', mvStage.keyHandler);
    mvStage.keyHandler = null;
  }
  if (stage) stage.classList.remove('open');
  if (mvStage.closeTimer) { clearTimeout(mvStage.closeTimer); mvStage.closeTimer = null; }
  if (stage && !stage.hidden) {
    // 触发「打开态 → 关闭态」过渡，动画结束后再真正隐藏并卸掉视频源
    mvStage.closeTimer = setTimeout(() => {
      mvStage.closeTimer = null;
      const s = $('#mv-stage');
      const v = $('#mvs-video');
      if (v) { try { v.removeAttribute('src'); } catch (error) { /* 忽略 */ } try { v.load(); } catch (error) { /* 忽略 */ } }
      if (s) s.hidden = true;
    }, 360);
  } else if (video) {
    try { video.removeAttribute('src'); } catch (error) { /* 忽略 */ }
    try { video.load(); } catch (error) { /* 忽略 */ }
  }
  if (shouldResume && player.current) resume();
}

// 直接按「音源 + 视频标识」解析并播放 MV（不依赖本地 MV 库，适合从歌曲/歌手页即时播放）
// 返回 true 表示已成功打开舞台；silent=true 时不弹错误提示（供调用方自己决定怎么兜底）
export async function playRemoteMv(platform, itemId, {silent = false} = {}) {
  if (!platform || !itemId) { if (!silent) toast('缺少音源或视频标识'); return false; }
  if (!silent) toast('正在解析 MV 播放地址…');
  const opened = await api('POST', '/music/request', {source: platform, op: 'get_mv', params: {id: String(itemId)}});
  if (opened.code !== 0) { if (!silent) toast(errText(opened), 'error'); return false; }
  const mv = (opened.data && (opened.data.result || opened.data)) || {};
  if (!mv || !mv.location) { if (!silent) toast('没有可用的 MV 播放地址', 'error'); return false; }
  openMvStage(mv);
  return true;
}

// 重新解析时直接问视频源：从歌曲一键播放的 MV 只活在内存里，没进本地 MV 库，
// 用 sha 去 /music/mv/{sha}/open 只会拿到 1032「MV 不存在」
// extra 里可带 {qn} / {quality}：支持按清晰度请求（bilibili 用 qn，忽略未知字段的插件会回退到默认档）
async function resolveMvFromSource(mv, extra = {}) {
  const platform = String((mv && mv.platform) || '');
  const itemId = String((mv && (mv.item_id || mv.id)) || '');
  if (!platform || !itemId || platform === 'local') return null;
  const params = Object.assign({id: itemId}, extra || {});
  const opened = await api('POST', '/music/request', {source: platform, op: 'get_mv', params});
  if (opened.code !== 0) return null;
  const next = (opened.data && (opened.data.result || opened.data)) || {};
  if (!next || !(next.location || next.url)) return null;
  if (!next.location) next.location = next.url;
  return next;
}

// 把重新解析到的地址合并回舞台（本地 MV 库里若已有同 sha 条目就顺手更新）
// 换地址时保留播放进度，避免「切个清晰度/重新解析一次」就从头开始
function applyMvRefresh(mv, next, {force = false} = {}) {
  const video = $('#mvs-video');
  const seek = video ? (Number(video.currentTime) || 0) : 0;
  const resume = video ? (!video.paused && !video.ended) : true;
  mvStage.mv = Object.assign({}, mv, next);
  const list = safeArray(state.mvs);
  const index = list.findIndex((entry) => entry.sha === mvStage.mv.sha);
  if (index >= 0) {
    list[index] = Object.assign({}, list[index], mvStage.mv);
    state.mvs = list;
  }
  renderMvStage({seek, resume, force});
}

async function reopenMv() {
  const mv = mvStage.mv;
  if (!mv) { toast('没有可解析的 MV'); return; }
  toast('正在重新解析视频地址…');
  // 1) 优先问视频源（MV 有 platform + item_id 时最可靠，也不依赖是否入过库）
  //    已经手动选过清晰度就按那档请求，否则让插件给最高可用档
  const pinned = mvStage.quality ? {qn: mvStage.quality, quality: mvStage.quality} : {};
  const fromSource = await resolveMvFromSource(mv, pinned);
  if (fromSource) { applyMvRefresh(mv, fromSource, {force: true}); toast('已重新解析视频地址', 'ok'); return; }
  // 2) 退回本地 MV 库
  if (mv.sha) {
    const opened = await api('POST', '/music/mv/' + encodeURIComponent(mv.sha) + '/open', {});
    if (opened.code === 0) {
      applyMvRefresh(mv, (opened.data && (opened.data.mv || opened.data)) || {}, {force: true});
      toast('已重新解析视频地址', 'ok');
      return;
    }
    // 3) 两条路都失败：给出能继续操作的提示，而不是一句「MV 不存在」
    if (!mv.platform || !(mv.item_id || mv.id)) { toast(errText(opened), 'error'); return; }
  }
  toast('重新解析失败：视频源没有返回新的播放地址，请稍后重试或换一个视频源', 'error');
}

function renderMvStage({seek = 0, resume = true, force = false} = {}) {
  const mv = mvStage.mv || {};
  const setText = (selector, value) => { const node = $(selector); if (node) node.textContent = value || ''; };
  setText('#mvs-source', mv.platform ? platformLabel(mv.platform) : '本地');
  setText('#mvs-title', mv.title || '未命名 MV');
  setText('#mvs-artist', mv.artist || '');

  const cover = $('#mvs-cover');
  if (cover) {
    cover.innerHTML = mv.pic
      ? '<img src="' + esc(mv.pic) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()" />'
      : icon('video', 28);
  }

  const rows = [];
  const duration = Number(mv.duration_seconds || mv.duration || 0) || 0;
  if (duration) rows.push(['时长', fmtDuration(duration)]);
  rows.push(['来源', mv.platform ? platformLabel(mv.platform) : '本地']);
  if (mv.item_id) rows.push(['来源 ID', String(mv.item_id)]);
  const resolutions = mvResolutionsOf(mv);
  if (Number(mv.width) && Number(mv.height)) rows.push(['分辨率', mv.width + ' × ' + mv.height]);
  const qualityText = mvQualityLabel(mv);
  if (qualityText) {
    rows.push(['清晰度', qualityText + (resolutions.length > 1 ? '（共 ' + resolutions.length + ' 档可选）' : '')]);
  }
  if (mv.sha) rows.push(['SHA', String(mv.sha)]);
  const address = String(mv.location || '(空)');
  rows.push(['地址', address.length > 96 ? address.slice(0, 96) + '…' : address, address]);
  const info = $('#mvs-info');
  if (info) {
    info.innerHTML = rows.map((row) => '<dt>' + esc(row[0]) + '</dt><dd' +
      (row[2] ? ' title="' + esc(row[2]) + '"' : '') + '>' + esc(row[1]) + '</dd>').join('');
  }

  // 顶栏清晰度按钮：只显示当前档位名，点击弹出全部档位
  const qualityBtn = $('#mvs-quality');
  if (qualityBtn) {
    const label = qualityText || '清晰度';
    qualityBtn.textContent = label;
    qualityBtn.title = '清晰度：' + label + '（点击切换）';
    qualityBtn.hidden = resolutions.length < 2;
  }

  const location = String(mv.location || '');
  const isHttp = /^https?:/i.test(location);
  const video = $('#mvs-video');
  const box = $('#mvs-video-box');
  const note = $('#mvs-note');
  if (box) {
    const fallback = $('.mv-stage-fallback', box);
    if (fallback) fallback.remove();
    if (!isHttp) {
      box.insertAdjacentHTML('beforeend',
        '<div class="mv-stage-fallback">视频地址不是 http(s) 直链，浏览器无法直接播放：<br />' + esc(location || '(空)') + '</div>');
    }
  }
  if (note) note.textContent = '';
  if (!video) return;
  if (isHttp) {
    video.hidden = false;
    // 地址没变就别重设 src：切清晰度以外的任何重渲染都不该打断正在播的视频
    if (force || video.getAttribute('src') !== location) {
      video.setAttribute('src', location);
      // 地址没变但点了「重新解析」：显式 load 一次，把已经过期的连接丢掉重来
      if (force) { try { video.load(); } catch (error) { /* 忽略 */ } }
      const startAt = Number(seek) || 0;
      if (startAt > 0.5) {
        const seekOnce = () => {
          video.removeEventListener('loadedmetadata', seekOnce);
          try { video.currentTime = startAt; } catch (error) { /* 忽略 */ }
        };
        video.addEventListener('loadedmetadata', seekOnce);
      }
      if (!resume) { try { video.pause(); } catch (error) { /* 忽略 */ } }
    }
    if (resume) {
      video.play().catch(() => {
        if (note) note.textContent = '浏览器拦截了自动播放，点一下视频里的播放键开始。';
      });
    }
  } else {
    video.hidden = true;
    video.removeAttribute('src');
  }
}

function closeMvQualityMenu() {
  const menu = $('#mv-quality-menu');
  if (menu) menu.hidden = true;
  notifyBackAvailability();
}

function openMvQualityMenu() {
  const menu = $('#mv-quality-menu');
  if (!menu) return;
  if (!menu.hidden) { closeMvQualityMenu(); return; }
  const mv = mvStage.mv;
  if (!mv) return;
  const resolutions = mvResolutionsOf(mv);
  const autoOn = !mvStage.quality;
  const actual = currentMvQualityValue();
  const rows = [];
  rows.push('<div class="qm-head">清晰度 · ' + esc(mv.platform ? platformLabel(mv.platform) : '本地') + '</div>');
  rows.push('<button class="qm-item' + (autoOn ? ' active' : '') + '" data-mv-quality="">' +
    '<div class="qm-main"><span class="qm-label">自动（最高可用）</span>' +
    '<span class="qm-detail">由视频源决定实际清晰度</span></div>' +
    (autoOn ? icon('check', 18) : '') + '</button>');
  if (!resolutions.length) {
    rows.push('<div class="qm-empty">该视频没有更多可选清晰度</div>');
  }
  for (const item of resolutions) {
    const active = !autoOn && item.value === String(mvStage.quality);
    const size = (item.width && item.height) ? item.width + ' × ' + item.height : '';
    let detail = size || '视频清晰度';
    if (autoOn && item.value === actual) detail += ' · 当前使用';
    if (item.locked) detail = item.reason || '当前账号不可用';
    rows.push('<button class="qm-item' + (active ? ' active' : '') + (item.locked ? ' locked' : '') +
      '" data-mv-quality="' + esc(item.value) + '"' + (item.locked ? ' aria-disabled="true"' : '') + '>' +
      '<div class="qm-main"><span class="qm-label">' + esc(item.label) +
      (item.locked ? '<span class="qm-lock">不可用</span>' : '') + '</span>' +
      '<span class="qm-detail">' + esc(detail) + '</span></div>' +
      (active ? icon('check', 18) : '') + '</button>');
  }
  menu.innerHTML = rows.join('');
  menu.hidden = false;
  notifyBackAvailability();
  $$('[data-mv-quality]', menu).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const value = button.dataset.mvQuality || '';
      const hit = resolutions.find((item) => item.value === value);
      if (hit && hit.locked) { toast(hit.reason || '该清晰度当前不可用', 'error'); return; }
      switchMvQuality(value);
    });
  });
}

// 切换清晰度：优先用插件给的直链（netease 的 resolutions 自带 url），
// 没有直链就带 qn 重新解析（bilibili）。两者都保留当前播放进度。
async function switchMvQuality(value, {silent = false} = {}) {
  const mv = mvStage.mv;
  if (!mv) return;
  const target = String(value || '');
  closeMvQualityMenu();
  const video = $('#mvs-video');
  const seek = video ? (Number(video.currentTime) || 0) : 0;
  const resume = video ? (!video.paused && !video.ended) : true;

  // 选了跟当前一样的档位：只记住偏好，不折腾播放器
  const before = String(mvStage.quality || '');
  if (target === before) {
    if (!silent) toast('已经是当前清晰度');
    return;
  }

  const hit = mvResolutionsOf(mv).find((item) => item.value === target);

  // A) 该档自带直链：本地换源，零请求
  if (hit && hit.url) {
    mvStage.quality = target;
    saveMvQualityPref(target);
    const next = Object.assign({}, mv, {
      location: hit.url,
      url: hit.url,
      width: hit.width || mv.width,
      height: hit.height || mv.height,
      resolution: hit.value,
      quality: {id: hit.value, label: hit.label}
    });
    mvStage.mv = next;
    renderMvStage({seek, resume});
    if (!silent) toast('已切换到 ' + hit.label, 'ok');
    return;
  }

  // B) 只有档位标识：带 qn/quality 重新解析（自动档就传空，让插件自己挑最高）
  if (!mvStage.open) return;
  if (!silent) toast('正在切换清晰度…');
  const params = target ? {qn: target, quality: target} : {};
  // 连点几个档位时，只认最后一次请求的结果
  const token = (mvStage.token || 0) + 1;
  mvStage.token = token;
  const next = await resolveMvFromSource(mv, params);
  if (mvStage.token !== token || !mvStage.open) return;
  if (!next) {
    // 失败就保持原档位，别让按钮显示一个其实没生效的清晰度
    if (!silent) { toast('切换清晰度失败，已保持原清晰度', 'error'); renderMvStage(); }
    return;
  }
  mvStage.quality = target;
  saveMvQualityPref(target);
  const merged = Object.assign({}, mv, next);
  // 让按钮显示真正生效的档位（插件可能因权限回退）
  const actualRaw = (next.quality && next.quality.id != null) ? String(next.quality.id) : '';
  if (actualRaw && target && actualRaw !== target) {
    mvStage.quality = actualRaw;
    saveMvQualityPref(actualRaw);
    if (!silent) toast('该清晰度不可用，已用 ' + (next.quality.label || actualRaw), 'error');
  } else if (!silent) {
    toast('已切换到 ' + mvQualityLabel(merged), 'ok');
  }
  mvStage.mv = merged;
  renderMvStage({seek, resume});
}

async function copyMvLink() {
  const location = String((mvStage.mv && mvStage.mv.location) || '');
  if (!location) { toast('没有视频地址'); return; }
  try {
    await navigator.clipboard.writeText(location);
    toast('已复制视频地址', 'ok');
  } catch (error) {
    toast('复制失败：' + String(error && error.message || error), 'error');
  }
}

export async function playMvStage(mv, {resolve = false} = {}) {
  if (!mv) return;
  let target = mv;
  if (resolve || !mv.location) {
    // 先问视频源（有 platform + item_id 就行，不要求已存入本地 MV 库）；
    // 拿不到再退回 sha 查库，避免「MV 不存在」把能播的条目挡在门外
    const fromSource = await resolveMvFromSource(mv);
    if (fromSource) {
      target = Object.assign({}, mv, fromSource);
      const list = safeArray(state.mvs);
      const index = list.findIndex((entry) => entry.sha === target.sha);
      if (index >= 0) list[index] = Object.assign({}, list[index], target);
      else list.push(target);
      state.mvs = list;
    } else if (mv.sha) {
      const opened = await api('POST', '/music/mv/' + encodeURIComponent(mv.sha) + '/open', {});
      if (opened.code !== 0) { toast(errText(opened), 'error'); return; }
      target = Object.assign({}, mv, (opened.data && (opened.data.mv || opened.data)) || {});
      const list = safeArray(state.mvs);
      const index = list.findIndex((entry) => entry.sha === target.sha);
      if (index >= 0) list[index] = Object.assign({}, list[index], target);
      else list.push(target);
      state.mvs = list;
    } else {
      toast('缺少 MV 来源信息，无法解析播放地址', 'error');
      return;
    }
  }
  openMvStage(target);
}

function bindMvStage() {
  const close = $('#mvs-close');
  if (close) { close.innerHTML = icon('close', 20); close.addEventListener('click', () => closeMvStage()); }
  const reopen = $('#mvs-reopen');
  if (reopen) { reopen.innerHTML = icon('refresh', 19); reopen.addEventListener('click', () => reopenMv()); }
  const refresh = $('#mvs-refresh');
  if (refresh) refresh.addEventListener('click', () => reopenMv());
  const copy = $('#mvs-copy');
  if (copy) copy.addEventListener('click', () => copyMvLink());
  const quality = $('#mvs-quality');
  if (quality) {
    // stopPropagation：外面那层 document click 负责「点别处关菜单」，不拦住菜单刚开就被关掉
    quality.addEventListener('click', (event) => { event.stopPropagation(); openMvQualityMenu(); });
  }
  const menu = $('#mv-quality-menu');
  if (menu) {
    // 菜单内部点击不要冒泡到 document（否则选档位的同一次点击会先把菜单关掉）
    menu.addEventListener('click', (event) => event.stopPropagation());
  }
  const video = $('#mvs-video');
  if (video) {
    video.addEventListener('error', () => {
      if (!video.src) return;
      const note = $('#mvs-note');
      if (note) note.textContent = '视频加载失败，可能是地址已过期，试试「重新解析」。';
    });
  }
}

// ---------------------------------------------------------------- 专辑无缝播放（gapless）
// 曲间停顿来自两处：切歌要重新解析音源地址（/music/load + get_url，几十毫秒到一秒），
// 以及新地址的首包解码。做法是在上一首还没结束时就把它解析好、缓冲好，结尾前 LEAD 秒
// 直接接力播放。单曲循环不需要（下一首就是自己），顺序播放到最后一首也不需要。
const GAPLESS_PREFETCH_WINDOW = 25;   // 秒：剩余多少秒开始预取（太早会白下载一整首）
// 安卓 WebView / Chrome 会忽略非播放元素的 preload='auto'（省流量策略），预取元素根本不拉流，
// 接力那一下仍要重新连网取首包 → 每首歌之间都有一顿。提前几秒静音起播强制缓冲再暂停回 0。
const GAPLESS_ANDROID_PRIME_WINDOW = 6;

const gapless = {
  token: 0,        // 预取代号：切歌 / 关闭开关时作废在途的异步结果
  index: -1,       // 预取的是队列第几首
  item: null,
  from: null,      // 发起预取时正在播的那首（用于判断队列有没有被改动）
  url: '',
  corsSafe: false,
  quality: 'auto',
  base: null,
  audio: null,     // 预取的临时元素（已经缓冲好、等待接力）
  loading: false,
  primed: false,   // 安卓：已静音起播强制缓冲过
  priming: false,
  primeTimer: 0,
  timer: 0
};

function gaplessEnabled() {
  return state.settings.gapless_enabled !== false && player.queue.length > 1;
}

// 提前多久启动下一首：覆盖 play() 的启动延迟（通常 10–60ms），又不至于明显重叠
function gaplessLead() {
  const lead = Number(state.settings.gapless_lead);
  const value = lead > 0 ? lead : 0.3;
  return Math.min(1.5, Math.max(0.05, value));
}

// 与 next() 的选曲规则保持一致：单曲循环 / 顺序播完 / 队列不足时返回 -1（不预取）
function gaplessPeekIndex() {
  if (!player.queue.length || player.loop === 'one') return -1;
  if (player.shuffle && player.queue.length > 1) {
    let index;
    do { index = Math.floor(Math.random() * player.queue.length); } while (index === player.index);
    return index;
  }
  let index = player.index + 1;
  if (index >= player.queue.length) index = player.loop === 'all' ? 0 : -1;
  return index;
}

function gaplessDispose(audio) {
  if (!audio) return;
  try { audio.pause(); } catch (e) { /* 忽略 */ }
  try { audio.removeAttribute('src'); audio.load(); } catch (e) { /* 忽略 */ }
}

// 清空预取状态。正在缓冲的元素会被丢弃（已交接给 player.audio 的不动）
function gaplessCancel() {
  gapless.token += 1;
  const pending = gapless.audio;
  gapless.audio = null;
  gapless.index = -1;
  gapless.item = null;
  gapless.from = null;
  gapless.url = '';
  gapless.base = null;
  gapless.loading = false;
  gapless.primed = false;
  gapless.priming = false;
  if (gapless.primeTimer) { clearTimeout(gapless.primeTimer); gapless.primeTimer = 0; }
  if (pending && pending !== player.audio) gaplessDispose(pending);
}

// item.qualities 里最高的可用档（预取时给 get_url 用；拿不到返回空串）
function bestQualityId(item) {
  const list = sortQualities((item && item.qualities) || []);
  const usable = list.find((entry) => entry && entry.available !== false &&
    (entry.quality_id || entry.id || entry.level));
  if (usable) return usable.quality_id || usable.id || usable.level;
  const own = item && item.quality;
  if (own && own.available !== false) return own.quality_id || own.id || own.level || '';
  return '';
}

// 预取只解析地址，**不调用 /music/load** —— load 会把服务端「当前曲目」直接改成下一首
// （status / SMTC 会提前跳到还没播的那首，用户暂停时看到的是错的歌名）。
// 在线源优先走 get_url；实在拿不到再从 load 兜底，宁可状态短暂不准也要有声音。
async function gaplessResolveUrl(item, quality) {
  if (item.platform === 'local') {
    if (!item.sha) throw new Error('缺少本地曲目 sha');
    return {url: audioUrl(item.sha), base: null};
  }
  const qid = await targetQualityFor(item, quality);
  if (qid) {
    const remote = await onlinePlaybackFor(item, qid);
    if (remote) {
      if (remote.quality) { item.quality = remote.quality; actualQualityItems.add(item); }
      else if (remote.qualityId) { item.quality = qualityObjectFor(remote.qualityId); actualQualityItems.add(item); }
      return {url: remote.url, base: null};
    }
  }
  const resolved = await resolveItemPlayback(item, quality, {silent: true});
  return {url: resolved.url, base: resolved.base};
}

// 解析并缓冲下一首。失败就静默降级：结束那一刻仍会走原来的 next()，只是有停顿。
async function gaplessPrefetch() {
  if (!gaplessEnabled() || gapless.audio || gapless.loading) return;
  if (!player.current) return;
  const index = gaplessPeekIndex();
  if (index < 0 || !player.queue[index]) return;
  const item = player.queue[index];
  const token = ++gapless.token;
  gapless.loading = true;
  gapless.index = index;
  gapless.item = item;
  gapless.from = player.current;
  gapless.quality = defaultQualityFor(item);
  try {
    const resolved = await gaplessResolveUrl(item, gapless.quality);
    if (token !== gapless.token) return;
    const normalized = await normalizePlayableUrl(resolved.url);
    if (token !== gapless.token) return;
    const audio = new Audio();
    audio.preload = 'auto';
    // 与正式播放一致：能被 Web Audio 接管的音源才设 crossOrigin（否则会被污染成静音）
    if (normalized.corsSafe) audio.crossOrigin = 'anonymous';
    audio.volume = 0;   // 接力那一刻才提起来，避免提前漏音
    bindAudioListeners(audio);   // 接力上来之后它就是正式播放元素，监听必须先挂好
    audio.src = normalized.url;
    gapless.url = normalized.url;
    gapless.corsSafe = normalized.corsSafe;
    gapless.base = resolved.base;
    gapless.audio = audio;
    gapless.primed = false;
    gapless.priming = false;
    gapless.loading = false;
    try { audio.load(); } catch (e) { /* 忽略 */ }
  } catch (error) {
    if (token !== gapless.token) return;
    gapless.loading = false;
    gapless.index = -1;
    gapless.item = null;
    gapless.audio = null;
  }
}

// 安卓：在上一首结束前几秒把预取元素静音起播一小会儿强制拉流，缓冲够几秒后暂停回 0。
// 之后 gaplessAdvance 里的 play() 直接从已缓冲数据起播，不再等网络首包。
function gaplessPrimeNext() {
  if (!IS_ANDROID) return;
  const audio = gapless.audio;
  if (!audio || gapless.primed || gapless.priming || audio.error) return;
  const token = gapless.token;
  gapless.priming = true;
  let timer = 0;
  const bufferedEnd = () => {
    try {
      const ranges = audio.buffered;
      return ranges && ranges.length ? ranges.end(ranges.length - 1) : 0;
    } catch (error) { return 0; }
  };
  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (gapless.primeTimer) { clearTimeout(gapless.primeTimer); gapless.primeTimer = 0; }
    audio.removeEventListener('progress', onProgress);
    audio.removeEventListener('canplaythrough', onProgress);
  };
  const finish = () => {
    if (gapless.token !== token || gapless.audio !== audio) return;
    cleanup();
    gapless.priming = false;
    if (player.audio === audio) return;
    try { audio.pause(); } catch (error) { /* 忽略 */ }
    try { audio.currentTime = 0; } catch (error) { /* 忽略 */ }
    audio.muted = false;
    audio.volume = 0;
    gapless.primed = true;
  };
  const onProgress = () => {
    if (gapless.token !== token || gapless.audio !== audio) return;
    if (audio.readyState >= 4 || bufferedEnd() >= 3) finish();
  };
  audio.muted = true;
  audio.volume = 0;
  audio.addEventListener('progress', onProgress);
  audio.addEventListener('canplaythrough', onProgress);
  timer = setTimeout(finish, 1200);
  gapless.primeTimer = timer;
  try {
    const played = audio.play();
    if (played && typeof played.then === 'function') {
      played.then(() => {
        if (gapless.token !== token || gapless.audio !== audio) return;
        if (audio.readyState >= 4 || bufferedEnd() >= 3) finish();
      }).catch(() => { finish(); });
    }
  } catch (error) {
    finish();
  }
}

// 把预取好的下一首接上来：换元素、起播、同步状态、停旧曲、再接着预取新的下一首。
// 全程不重新解析地址，所以听感上两首是连着的；重活（渲染 / 歌词 / 音质清单）全部挪到起播之后。
async function gaplessAdvance() {
  const audio = gapless.audio;
  const item = gapless.item;
  const index = gapless.index;
  if (!audio || !item || index < 0) return false;
  // 队列在预取之后被改过（插入 / 删除 / 重排）：放弃接力，交给正常切歌
  if (player.queue[index] !== item) { gaplessCancel(); return false; }
  const old = player.audio;
  const corsSafe = gapless.corsSafe;
  const base = gapless.base;
  const quality = gapless.quality;
  gapless.audio = null;   // 交接出去，别在 cancel 里被销毁
  gaplessCancel();
  const token = ++player.token;
  player.index = index;
  player.current = item;
  player.wantPlaying = true;
  player.base = base;
  player.serverLoaded = !!base;
  player.quality = quality;
  player.variants = [];
  player.lyric = [];
  player.lyricActive = -1;
  player.position = 0;
  player.duration = item.duration ? item.duration * 1000 : 0;
  currentMediaCorsSafe = corsSafe;
  audio.muted = false;   // 安卓静音预缓冲可能还没收尾，接力时必须确保出声
  audio.volume = targetGain();
  player.audio = audio;
  eqHandoff(audio, corsSafe);   // EQ 图还给新元素接一路输入
  // 先同步发起 play()：起播不被后面的 DOM 渲染 / 歌词渲染拖慢
  const playPromise = startAudioElement(audio);
  try { finishPlayReport(); } catch (error) { /* 忽略 */ }
  try { noteTrackStart(item); notePlayStarted(item); } catch (error) { /* 统计失败不影响播放 */ }
  try {
    await playPromise;
  } catch (error) {
    // 浏览器不放行（例如临时元素没拿到播放权限）：退回完整切歌流程，宁可停顿也要有声音。
    // 注意先把旧元素停掉：它在 gaplessAdvance 里已经被 player.audio 顶替，
    // 不 dispose 的话会继续出声，而 pause() 只能停掉新元素 —— 表现就是「暂停没用、歌也没换」。
    if (token === player.token) {
      if (old && old !== audio) gaplessDispose(old);
      playItem(item);
    }
    return false;
  }
  if (token !== player.token) return false;
  player.playing = true;
  player.wantPlaying = true;
  player.loading = false;
  // 旧曲先立刻暂停（否则会和已经起播的新曲同时出声，安卓上两个解码器抢资源还会让新曲开头卡顿），
  // 清 src + load() 延后：立刻销毁解码器和下一首抢资源，开头几十毫秒会卡一下
  if (old && old !== audio) {
    try { old.pause(); } catch (error) { /* 忽略 */ }
    setTimeout(() => { gaplessDispose(old); }, 1500);
  }
  try { noteReportStarted(item, state.settings.play_record_upload !== false); } catch (error) { /* 忽略 */ }
  renderPlayer();
  renderProgress();
  renderLyrics();
  renderQueue();
  if (item.platform !== 'local') syncControl('start');
  // 歌词 / 音质清单都是网络往返：错开一拍再拉，别堵在接力这一刻
  setTimeout(() => {
    if (token !== player.token) return;
    loadLyric(item);
  }, 350);
  variantsFor(item).then((list) => {
    if (token !== player.token) return;
    player.variants = list;
    renderQualityRow();
    renderQualityButton();
  }).catch(() => {});
  gaplessSync();
  gaplessTick();
  return true;
}

// 队列里有预取结果就接力（供 ended 等「已经来不及预取」的场合兜底）
function gaplessTakeover() {
  if (!gapless.audio || gapless.index < 0) return false;
  if (!player.queue[gapless.index]) { gaplessCancel(); return false; }
  gaplessAdvance();
  return true;
}

function gaplessTick() {
  if (!gaplessEnabled()) return;
  const audio = player.audio;
  if (!audio || audio.paused) return;
  const duration = audio.duration;
  if (!isFinite(duration) || duration <= 0) return;
  const remain = duration - audio.currentTime;
  if (!gapless.audio && !gapless.loading && remain <= GAPLESS_PREFETCH_WINDOW) {
    gaplessPrefetch();
    return;
  }
  if (gapless.audio && IS_ANDROID && !gapless.primed && !gapless.priming &&
      remain <= GAPLESS_ANDROID_PRIME_WINDOW) {
    gaplessPrimeNext();
  }
  if (gapless.audio && remain <= gaplessLead()) {
    if (gapless.audio.error) { gaplessCancel(); return; }
    // 有当前可播数据就接力；完全没数据（readyState 0/1）时等 ended 兜底，避免提前静音
    if (gapless.audio.readyState >= 2 || remain <= 0.05) gaplessAdvance();
  }
}

// 播放中才需要盯结尾（60ms 一次，够精确又不费 CPU）；暂停时保留已缓冲的下一首
function gaplessSync() {
  const active = gaplessEnabled() && !!player.current && player.playing;
  if (active) {
    if (!gapless.timer) gapless.timer = setInterval(gaplessTick, 60);
  } else {
    if (gapless.timer) { clearInterval(gapless.timer); gapless.timer = 0; }
    if (!gaplessEnabled()) gaplessCancel();
  }
}

// 从头重播当前曲目：不动队列、不动索引，也不重新解析音源（除非音频还没加载过）
async function restartCurrent() {
  const item = (player.index >= 0 && player.index < player.queue.length) ? player.queue[player.index] : player.current;
  if (!item) return false;
  const audio = player.audio;
  if (audio && audio.src && player.current === item) {
    audio.currentTime = 0;
    player.position = 0;
    renderProgress();
    try {
      await startAudioElement(audio);
      player.playing = true;
      player.wantPlaying = true;
      renderPlayer();
      syncControl('resume');
      const dur = fadeDurationMs();
      if (dur > 0) fadeGainTo(targetGain(), dur, null);
      else setAudioGain(targetGain());
      return true;
    } catch (error) {
      // 浏览器拒绝自动播放时退化成重新加载，保证至少是「从头开始」的状态
    }
  }
  return playItem(item);
}

export function next() {
  if (!player.queue.length) {
    requestQueueExtend('next');
    return;
  }
  // 单曲循环：手动切下一首也只是重播当前这首，不换曲目、不改队列
  if (player.loop === 'one') { restartCurrent(); return; }
  let index;
  if (player.shuffle && player.queue.length > 1) {
    do { index = Math.floor(Math.random() * player.queue.length); } while (index === player.index);
  } else {
    index = player.index + 1;
    if (index >= player.queue.length) {
      if (player.loop === 'all') {
        // 私人 FM 等无限队列：交给扩展器续批，别回绕重播第一首
        if (requestQueueExtend('next')) return;
        index = 0;
      } else {
        // 顺序播放到了最后一首：真正暂停音频（此前只改了状态标记，声音还在放、图标却变了）
        pause();
        renderProgress();
        toast('已经是最后一首');
        return;
      }
    }
  }
  player.index = index;
  requestQueueExtend('play');
  // 这首本来就预取好了（顺序播放下就是下一首）：直接接力，点「下一首」同样没有曲间停顿
  if (gapless.audio && gapless.index === index) { gaplessAdvance(); return; }
  playItem(player.queue[index]);
}

export function prev() {
  if (!player.queue.length) return;
  // 单曲循环：与「下一首」对称，只重播当前这首
  if (player.loop === 'one') { restartCurrent(); return; }
  if (player.position > 4000) { seek(0); return; }
  let index = player.index - 1;
  if (index < 0) index = player.loop === 'all' ? player.queue.length - 1 : 0;
  player.index = index;
  playItem(player.queue[index]);
}

export function seek(seconds) {
  if (!player.audio || !player.current) return;
  const audio = player.audio;
  if (audio.readyState > 0) {
    audio.currentTime = Math.max(0, seconds);
    player.position = audio.currentTime * 1000;
    renderProgress();
    syncControl('seek', {seconds: Number(seconds) || 0});
    // 系统面板的进度条要跟着走（尤其是从锁屏拖动后回到页面再拖）
    syncMediaPanel();
  }
}

export function setVolume(value) {
  cancelFade();
  const volume = Math.min(1, Math.max(0, Number(value) || 0));
  player.volume = volume;
  player.muted = volume === 0;
  if (player.audio) player.audio.volume = volume;
  renderPlayer();
  saveSettings({volume}, {silent: true});
}

export function toggleMute() {
  cancelFade();
  player.muted = !player.muted;
  setAudioGain(targetGain());
  renderPlayer();
}

const LOOP_LABELS = {off: '顺序播放', all: '列表循环', one: '单曲循环'};

// 渲染循环模式按钮：顺序播放=灰显，列表循环=点亮，单曲循环=点亮+角标 1
function renderLoopButton(selector, size) {
  const button = $(selector);
  if (!button) return;
  const mode = player.loop;
  const badge = mode === 'one' ? '<span class="loop-badge">1</span>' : '';
  button.innerHTML = '<span class="loop-ico">' + icon('repeat', size) + '</span>' + badge;
  button.classList.toggle('active', mode !== 'off');
  button.title = '循环：' + LOOP_LABELS[mode] + '（点击切换）';
}

function renderLoopButtons() {
  renderLoopButton('#pb-loop', 18);
  renderLoopButton('#pp-loop', 20);
}

export function toggleLoop() {
  const order = ['off', 'all', 'one'];
  player.loop = order[(order.indexOf(player.loop) + 1) % order.length];
  toast(LOOP_LABELS[player.loop]);
  renderLoopButtons();
}

export function toggleShuffle() {
  player.shuffle = !player.shuffle;
  toast(player.shuffle ? '随机播放已开启' : '随机播放已关闭');
}

// ---------------------------------------------------------------- 队列自动续播扩展
// 私人 FM 等「无限队列」在这里登记：每当切歌 / 前进到接近队尾时回调，
// 返回 true 表示这个队列由扩展器接管（例如 FM 正在续批，不要回绕到第 0 首）。
const queueExtenders = new Set();
export function registerQueueExtender(fn) {
  queueExtenders.add(fn);
  return () => queueExtenders.delete(fn);
}
export function requestQueueExtend(reason = 'play') {
  if (!queueExtenders.size) return false;
  const info = { reason, index: player.index, length: player.queue.length };
  let handled = false;
  for (const fn of Array.from(queueExtenders)) {
    try {
      if (fn(info) === true) handled = true;
    } catch (error) { console.error('[queue-extend]', error); }
  }
  return handled;
}

export function playQueue(items, index = 0) {
  player.queue = (items || []).slice();
  player.index = Math.min(Math.max(0, index), Math.max(0, player.queue.length - 1));
  if (player.queue.length) playItem(player.queue[player.index]);
}

export function enqueue(items, {playNext = false} = {}) {
  const list = items || [];
  if (!list.length) return;
  if (playNext) player.queue.splice(player.index + 1, 0, ...list);
  else player.queue.push(...list);
  toast('已加入队列（' + list.length + ' 首）');
  renderQueue();
}

// 播放单曲：不清空播放队列，把曲目插入到「当前正在播放的曲目」之后并立即播放；
// 若当前没有正在播放的曲目（队列为空或未开始播放），则插入到队列开头。
// 播放歌单 / 专辑 / 播放全部等整集合请继续使用 playQueue()（会清空队列）。
export async function enqueueAndPlay(items, {quality = undefined} = {}) {
  const list = items || [];
  if (!list.length) return;
  const hasCurrent = !!player.current && player.index >= 0 && player.index < player.queue.length;
  const at = hasCurrent ? player.index + 1 : 0;
  player.queue.splice(at, 0, ...list);
  player.index = at;
  renderQueue();
  await playItem(player.queue[at], {quality});
}

// ---------------------------------------------------------------- 绑定 & 初始化
function bindRange(input, onInput) {
  if (!input) return;
  input.addEventListener('input', () => {
    const ratio = Number(input.value) / Number(input.max || 1000);
    input.style.setProperty('--fill', (ratio * 100) + '%');
    onInput(input);
  });
  input.addEventListener('change', () => onInput(input));
}

function bindPlayerUi() {
  const pbPlay = $('#pb-play');
  if (pbPlay) pbPlay.addEventListener('click', togglePlay);
  const pbPrev = $('#pb-prev');
  if (pbPrev) pbPrev.addEventListener('click', prev);
  const pbNext = $('#pb-next');
  if (pbNext) pbNext.addEventListener('click', next);
  const bindLoop = (selector) => {
    const button = $(selector);
    if (button) button.addEventListener('click', (event) => { event.stopPropagation(); toggleLoop(); });
  };
  bindLoop('#pb-loop');
  bindLoop('#pp-loop');
  const pbQuality = $('#pb-quality');
  if (pbQuality) pbQuality.addEventListener('click', (event) => { event.stopPropagation(); openQualityMenu(); });
  const pbExpand = $('#pb-expand');
  if (pbExpand) pbExpand.addEventListener('click', openPlayerPage);
  const pbCover = $('#pb-cover');
  if (pbCover) pbCover.addEventListener('click', openPlayerPage);
  const pbTitle = $('#pb-title');
  if (pbTitle) pbTitle.addEventListener('click', openPlayerPage);
  const pbLyric = $('#pb-lyric');
  if (pbLyric) pbLyric.addEventListener('click', () => {
    openPlayerPage();
    setPlayerMode('lyric');
    player.pageTab = 'lyric';
    renderQueue(); renderPlayerPage();
  });
  const pbQueue = $('#pb-queue');
  if (pbQueue) pbQueue.addEventListener('click', () => {
    openPlayerPage();
    if (isHandheld()) { openQueueDrawer(); return; }
    if (player.pageMode === 'cover') setPlayerMode('lyric');
    player.pageTab = 'queue';
    renderQueue(); renderPlayerPage();
  });
  const pbMv = $('#pb-mv');
  if (pbMv) pbMv.addEventListener('click', () => playMvFromCurrent());
  const ppMv = $('#pp-mv');
  if (ppMv) ppMv.addEventListener('click', () => playMvFromCurrent());

  const volumeHandler = (input) => setVolume(Number(input.value) / 100);
  bindRange($('#pb-volume'), volumeHandler);
  bindRange($('#pp-volume'), volumeHandler);
  const seekHandler = (input) => {
    const ratio = Number(input.value) / Number(input.max || 1000);
    seek(ratio * (player.duration || 0) / 1000);
  };
  bindRange($('#pb-seek'), seekHandler);
  bindRange($('#pp-seek'), seekHandler);

  const page = $('#player-page');
  if (page) {
    $('#pp-close') && $('#pp-close').addEventListener('click', closePlayerPage);
    $('#pp-play') && $('#pp-play').addEventListener('click', togglePlay);
    $('#pp-prev') && $('#pp-prev').addEventListener('click', prev);
    $('#pp-next') && $('#pp-next').addEventListener('click', next);
    $('#pp-quality-btn') && $('#pp-quality-btn').addEventListener('click', () => {
      // 打开音质弹层：在播放页里复用播放栏的音质菜单
      const menu = $('#quality-menu');
      if (menu) { openPlayerPage(); openQualityMenu(); }
    });
    // 「歌词 / 壁纸」chip：直接切两种模式（等价于点空白处）
    $('#pp-lyric-toggle') && $('#pp-lyric-toggle').addEventListener('click', (event) => {
      event.stopPropagation();
      togglePlayerMode();
    });
    // 播放队列：竖屏是底部抽屉，桌面是右栏切到队列
    const toggleQueuePanel = (event) => {
      if (event) event.stopPropagation();
      if (isHandheld()) {
        player.queueOpen = !player.queueOpen;
        renderQueue();
        return;
      }
      // 桌面队列面板属于歌词视图，壁纸模式下先切回歌词再展开
      if (player.pageMode === 'cover') setPlayerMode('lyric');
      player.pageTab = player.pageTab === 'queue' ? 'lyric' : 'queue';
      renderQueue(); renderPlayerPage();
    };
    $('#pp-queue-toggle') && $('#pp-queue-toggle').addEventListener('click', toggleQueuePanel);
    // 竖屏：队列按钮挪到控制条左侧（「上一首」左边），和桌面共用同一个动作
    $('#pp-queue-btn') && $('#pp-queue-btn').addEventListener('click', toggleQueuePanel);
    $('#pp-queue-backdrop') && $('#pp-queue-backdrop').addEventListener('click', () => closeQueueDrawer());
    $('#pp-add-playlist') && $('#pp-add-playlist').addEventListener('click', () => {
      if (player.current) addToPlaylistFlow([player.current]);
    });
    $('#pp-artist') && $('#pp-artist').addEventListener('click', (event) => {
      event.stopPropagation();
      openArtistFromCurrent(event.currentTarget);
    });
    // 专辑标签随播放刷新会重建，统一在容器上做事件委托
    $('#pp-quality-row') && $('#pp-quality-row').addEventListener('click', (event) => {
      const tag = event.target.closest('[data-pp-album]');
      if (!tag) return;
      event.stopPropagation();
      openAlbumFromCurrent(tag);
    });
    $('#pp-vol-icon') && $('#pp-vol-icon').addEventListener('click', toggleMute);
    // 点空白处切换「壁纸 / 歌词」两种模式。
    // 按钮、进度条、歌词行（双击它才跳转到那句）等交互元素不触发。
    // 注意：必须用 composedPath 而不是 event.target —— 播放键这类按钮会在自己的
    // click 里同步重画 innerHTML（播放/暂停图标），等冒泡到这里时 target（里面的 svg）
    // 已经从 DOM 上摘掉了，closest('button') 会返回 null，于是点播放键就被误判成
    // 「点空白处」而切了模式。composedPath 在事件派发时就固定下来，不受重画影响。
    const interactiveSelector = 'button, a, input, textarea, select, label, .lyric-line, .pp-queue, ' +
      '.quality-menu, .ctx-menu, .modal, .pp-queue-backdrop, .track-row';
    const hitInteractive = (event) => eventHits(event, interactiveSelector);
    let modeClickTimer = null;
    page.addEventListener('click', (event) => {
      if (hitInteractive(event)) return;
      if (modeClickTimer) return;
      modeClickTimer = setTimeout(() => {
        modeClickTimer = null;
        togglePlayerMode();
      }, 200);
    });
    page.addEventListener('dblclick', () => {
      if (!modeClickTimer) return;
      clearTimeout(modeClickTimer);
      modeClickTimer = null;
    });
  }
  const pbVolIcon = $('#pb-vol-icon');
  if (pbVolIcon) pbVolIcon.addEventListener('click', toggleMute);

  // 页面在后台时不更新封面 / 壁纸（见 isPageHidden 的说明），回到前台补一次
  document.addEventListener('visibilitychange', () => {
    audioDiagSnapshot('visibility hidden=' + (document.hidden ? 1 : 0));
    if (document.hidden) {
      startAudioDiag();
      return;
    }
    stopAudioDiag();
    renderPlayer();
    // 后台期间系统可能把 AudioContext 挂起（开过 EQ 的机器尤其明显），回来不 resume
    // 就会一直是「进度照走、没有声音」，看起来像播放卡死。
    if (eqEngine.preamp) eqResume();
  });

  // 封面兜底：直连失败 → 同源 /music/img 代理重试一次 → 再失败才交给行内 onerror 收尾。
  // error 事件不冒泡，只能在捕获阶段拦；捕获里 stopPropagation 能顺带阻止行内 onerror
  // 在第一次失败时就把图删掉（否则「换源重试」永远没机会执行）。
  document.addEventListener('error', (event) => {
    const img = event.target;
    if (!img || img.tagName !== 'IMG') return;
    const fallback = img.getAttribute('data-cover-fallback');
    if (!fallback || img.getAttribute('data-cover-retried') === '1') return;
    img.setAttribute('data-cover-retried', '1');
    event.stopPropagation();
    img.src = fallback;
  }, true);

  document.addEventListener('click', (event) => {
    if (!eventHits(event, '#quality-menu') && !eventHits(event, '#pb-quality') && !eventHits(event, '#pp-quality-btn')) closeQualityMenu();
    if (!eventHits(event, '#mv-quality-menu') && !eventHits(event, '#mvs-quality')) closeMvQualityMenu();
    // 打开菜单的那次点击不参与「点外面关闭」，否则菜单刚出来就被收起
    if (!eventHits(event, '#ctx-menu') && Date.now() - ctxMenuOpenedAt > 120) closeContextMenu();
  });
  document.addEventListener('keydown', (event) => {
    // MV 全窗口播放时，快捷键交给视频自己（空格 = 视频播放/暂停，Esc = 关 MV）
    if (mvStage.open) return;
    const tag = (event.target && event.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    if (event.code === 'Space') { event.preventDefault(); togglePlay(); }
    else if (event.code === 'Escape') {
      closeQualityMenu();
      if (player.pageOpen) {
        // 抽屉优先关：Esc 先把队列抽屉收起来，再按一次才关播放页
        if (player.queueOpen) closeQueueDrawer();
        else closePlayerPage();
      }
    }
    else if (event.code === 'ArrowRight' && event.altKey) next();
    else if (event.code === 'ArrowLeft' && event.altKey) prev();
    else if (event.code === 'ArrowRight' && event.shiftKey) seek((player.position + 5000) / 1000);
    else if (event.code === 'ArrowLeft' && event.shiftKey) seek(Math.max(0, player.position - 5000) / 1000);
  });
}

function bindNav() {
  renderNav();
  applySidebarChrome();
  bindDockGestures();
  const railToggle = $('#btn-rail');
  if (railToggle) {
    railToggle.addEventListener('click', () => {
      const next = !state.settings.sidebar_collapsed;
      saveSettings({sidebar_collapsed: next});
    });
  }
  const toggle = $('#btn-nav');
  if (toggle) toggle.addEventListener('click', () => { const sidebar = $('#sidebar'); if (sidebar) sidebar.classList.toggle('open'); });

  // 竖屏顶栏右上角的「更多」：打开「全部功能」（含二级入口、插件入口与已隐藏项）
  const moreButton = $('#btn-more');
  if (moreButton) {
    moreButton.innerHTML = icon('more', 20);
    moreButton.title = '全部功能';
    moreButton.addEventListener('click', (event) => {
      event.stopPropagation();
      openAllFunctions();
    });
  }

  // 横竖屏切换（窗口缩放 / 平板旋转）时重建导航：底部 tab 与侧边栏是两套结构
  const onHandheldChange = () => {
    navRenderSig = '';
    subnavSig = '';
    renderNav();
    // renderNav 内部已调 renderSubnav；这里再兜一次，防止导航容器缺失时漏更新
    renderSubnav();
    // 播放页的队列形态（抽屉 / 右栏）也跟着宽窄变，复位抽屉并重渲染
    player.queueOpen = false;
    if (player.pageOpen) renderPlayerPage();
  };
  if (handheldQuery.addEventListener) handheldQuery.addEventListener('change', onHandheldChange);
  else if (handheldQuery.addListener) handheldQuery.addListener(onHandheldChange);
  window.addEventListener('resize', () => {
    if (window.__navIndicatorResize) clearTimeout(window.__navIndicatorResize);
    window.__navIndicatorResize = setTimeout(() => {
      const navHost = $('#nav');
      if (navHost) syncNavIndicator(navHost, { animate: true });
    }, 120);
  });
}

function bindChrome() {
  const brand = $('.brand-mark');
  if (brand) brand.textContent = 'Rad';
  const boot = $('#boot-error');
  if (boot) boot.hidden = true;
}

// 队列管理弹窗：把多个曲目加入歌单 / 收藏
export async function addToPlaylistFlow(items) {
  const list = items || [];
  if (!list.length) return;
  const payloadOf = () => list.map((item) => ({
    platform: item.platform, item_id: item.itemId, sha: item.sha || '',
    name: item.title, author: item.artist, duration: item.duration || 0, group_key: item.groupKey || ''
  }));
  const result = await api('GET', '/music/playlist');
  const playlists = (result.code === 0 && result.data && result.data.playlists) || [];
  const rows = playlists.length
    ? playlists.map((list2) => '<button class="ctx-item" data-playlist="' + esc(list2.id) + '">' +
      icon('playlist', 17) + '<span>' + esc(list2.name) + '</span><span class="spacer"></span><span class="muted">' + (list2.track_count || 0) + '</span></button>').join('')
    : '<div class="qm-empty">还没有歌单，先创建一个</div>';
  openModal({
    title: '加入歌单（' + list.length + ' 首）',
    body: '<div class="col" style="gap:2px">' + rows + '</div>' +
      '<div class="divider"></div><button class="btn primary" data-new-playlist style="width:100%">' + icon('plus', 16) + '新建歌单</button>',
    onMount: (box) => {
      $$('[data-playlist]', box).forEach((button) => {
        button.addEventListener('click', async () => {
          const playlistId = button.dataset.playlist;
          const added = await api('POST', '/music/playlist/' + encodeURIComponent(playlistId) + '/add_many', {items: payloadOf()});
          if (added.code === 0) {
            const count = added.data && added.data.track_count;
            toast('已加入歌单' + (count != null ? '（共 ' + count + ' 首）' : ''), 'ok');
            closeModal();
          } else {
            toast(errText(added), 'error');
          }
        });
      });
      const create = $('[data-new-playlist]', box);
      if (create) create.addEventListener('click', async () => {
        const name = await promptDialog({title: '新建歌单', label: '歌单名称', placeholder: '例如：深夜循环'});
        if (!name) return;
        const created = await api('POST', '/music/playlist', {name});
        const playlist = created.code === 0 && created.data ? (created.data.playlist || created.data) : null;
        if (playlist && playlist.id) {
          closeModal();
          const added = await api('POST', '/music/playlist/' + encodeURIComponent(playlist.id) + '/add_many', {items: payloadOf()});
          toast(added.code === 0 ? '歌单已创建并加入曲目' : errText(added), added.code === 0 ? 'ok' : 'error');
        } else {
          toast(errText(created), 'error');
        }
      });
    }
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    flushListenPending();
    try { finishPlayReport(); } catch (error) { /* 忽略 */ }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushListenPending(); });
}

// ---------------------------------------------------------------- 返回栈 / 预测返回（v0.21）
// 严格层级：瞬时菜单 → 对话框层（LIFO）→ 静态弹窗 → 队列抽屉 → MV 舞台 → 播放页
//          → 设置子页逐级 → 详情页 → 父列表 → 一级页回主页 → 主页交给系统退出。
let backNotifyQueued = false;
let previewTarget = '';

function hasVisible(el) { return !!(el && !el.hidden); }

function currentBackTarget() {
  if (hasVisible($('#ctx-menu'))) return 'ctx';
  if (hasVisible($('#quality-menu')) || hasVisible($('#mv-quality-menu'))) return 'menu';
  if (dialogLayers.length) return 'dialog';
  if (hasVisible($('#modal-backdrop'))) return 'modal';
  if (player.queueOpen) return 'queue';
  if (mvStage.open) return 'mv';
  if (player.pageOpen) return 'player';
  if (state.route === 'settings') {
    const p = state.routeParams || {};
    if (p.sub) return 'settings-plugin';
    if (p.id) return 'settings-tab';
    return 'route';
  }
  if (state.route === 'artist' || (state.routeParams && state.routeParams.id)) return 'detail';
  if (['playlists', 'albums', 'artists', 'mv'].includes(state.route)) return 'secondary';
  if (state.route !== 'home') return 'route';
  return '';
}

function previewKindOf(target) {
  if (target === 'ctx' || target === 'menu') return 'ctx';
  if (target === 'dialog' || target === 'modal') return 'dialog';
  if (target === 'queue') return 'queue';
  if (target === 'mv' || target === 'player') return 'player';
  return 'route';
}

function applyBackPreview(progress) {
  const p = Math.max(0, Math.min(1, Number(progress) || 0));
  const html = document.documentElement;
  if (!previewTarget) html.dataset.backLive = previewKindOf(currentBackTarget() || 'route');
  html.classList.add('back-previewing');
  html.style.setProperty('--back-progress', String(p));
}

function clearBackPreview() {
  const html = document.documentElement;
  html.classList.remove('back-previewing');
  delete html.dataset.backLive;
  html.style.removeProperty('--back-progress');
  previewTarget = '';
}

function notifyBackAvailability() {
  if (backNotifyQueued) return;
  backNotifyQueued = true;
  const fire = () => {
    backNotifyQueued = false;
    let enabled = false;
    try { enabled = !!currentBackTarget(); } catch (_) { enabled = false; }
    try {
      if (window.RadMusicNative && typeof window.RadMusicNative.setBackEnabled === 'function') {
        window.RadMusicNative.setBackEnabled(enabled);
      }
    } catch (_) { /* 非安卓壳 / 旧壳 */ }
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(fire);
  else setTimeout(fire, 0);
}

function invokeBack() {
  clearBackPreview();
  let handled = false;
  if (hasVisible($('#ctx-menu'))) {
    closeContextMenu();
    handled = true;
  } else if (hasVisible($('#quality-menu'))) {
    closeQualityMenu();
    handled = true;
  } else if (hasVisible($('#mv-quality-menu'))) {
    const btn = $('#mvs-quality');
    if (btn) btn.click();
    handled = true;
  } else if (dialogLayers.length) {
    dialogLayers[dialogLayers.length - 1].close('back');
    handled = true;
  } else if (hasVisible($('#modal-backdrop'))) {
    closeModal();
    handled = true;
  } else if (player.queueOpen) {
    closeQueueDrawer();
    handled = true;
  } else if (mvStage.open) {
    closeMvStage();
    handled = true;
  } else if (player.pageOpen) {
    closePlayerPage();
    handled = true;
  } else if (state.route === 'plugin') {
    const origin = state.pluginOrigin && state.pluginOrigin.route && state.pluginOrigin.route !== 'plugin'
      ? state.pluginOrigin : { route: 'more', params: {} };
    navigate(origin.route, origin.params || {});
    handled = true;
  } else if (state.route === 'settings') {
    const p = state.routeParams || {};
    if (p.sub) navigate('settings', { id: 'plugins' });
    else if (p.id) navigate('settings', {});
    else navigate('home');
    handled = true;
  } else if (state.route === 'artist') {
    navigate('artists');
    handled = true;
  } else if (state.routeParams && state.routeParams.id && ['playlists', 'albums', 'artists', 'mv'].includes(state.route)) {
    navigate(state.route);
    handled = true;
  } else if (['playlists', 'albums', 'artists', 'mv'].includes(state.route)) {
    navigate('library');
    handled = true;
  } else if (state.route !== 'home') {
    navigate('home');
    handled = true;
  }
  notifyBackAvailability();
  return handled;
}

window.RadMusicBack = {
  canGoBack() { return !!currentBackTarget(); },
  invoke() { return invokeBack(); },
  start(progress, edge) {
    const target = currentBackTarget();
    if (!target) return false;
    previewTarget = previewKindOf(target);
    applyBackPreview(progress || 0);
    return true;
  },
  progress(progress) {
    if (!document.documentElement.classList.contains('back-previewing')) {
      if (!currentBackTarget()) return;
      applyBackPreview(0);
    }
    applyBackPreview(progress);
  },
  cancel() { clearBackPreview(); },
  commit() {
    clearBackPreview();
    return invokeBack();
  },
};

// 安卓返回（API<33 / 旧壳）：由原生在 onBackPressed 时评估调用；返回 false 时原生走退出逻辑
window.RadMusicBackFallback = function () { return invokeBack(); };

// ---------------------------------------------------------------- 更新提醒（打开应用自动检测，有新版本时弹窗）
const UPDATE_DISMISS_KEY = 'radmusic.updateDismissed';
let updateDialog = null;
let updateDialogVersion = '';

function hideUpdateBanner() {
  const layer = updateDialog;
  updateDialog = null;
  updateDialogVersion = '';
  if (layer) layer.close('disabled');
}

function showUpdateBanner(data) {
  if (!data || !(data.latest || data.tag)) return;
  if (state.settings && state.settings.update_auto_check === false) return;
  const version = String(data.latest || data.tag);
  try {
    if ((localStorage.getItem(UPDATE_DISMISS_KEY) || '') === version) return;
  } catch (error) { /* 隐私模式忽略 */ }
  if (updateDialog && updateDialogVersion === version) return;
  // 依赖安装提示优先：依赖弹窗还开着时先压住更新提醒，关掉后再弹
  if (dependencyDialog) {
    deferredUpdateData = data;
    return;
  }
  if (updateDialog) hideUpdateBanner();
  const names = {release: '正式稳定版', dev: '开发版', canary: '金丝雀版'};
  const channelName = names[data.channel] || '新版本';
  const current = String(data.current || state.version || '');
  const notes = releaseNotesSummary(data.notes, 700);
  const published = String(data.published_at || '').slice(0, 10);
  const body =
    '<div class="update-dialog">' +
      '<div class="update-dialog-head">' +
        '<span class="update-dialog-ico">' + icon('sparkles', 22) + '</span>' +
        '<div class="update-dialog-title">' +
          '<strong>Rad Music v' + esc(version) + '</strong>' +
          '<span>' + esc(channelName) + (published ? ' · ' + esc(published) : '') + ' 发布</span>' +
        '</div>' +
      '</div>' +
      '<div class="update-dialog-versions">' +
        '<span class="update-dialog-chip">当前 v' + esc(current || '—') + '</span>' +
        '<span class="update-dialog-arrow">' + icon('chevronRight', 16) + '</span>' +
        '<span class="update-dialog-chip primary">最新 v' + esc(version) + '</span>' +
      '</div>' +
      (notes ? '<div class="update-dialog-notes">' + esc(notes) + '</div>' : '') +
    '</div>';
  const footer =
    '<button class="btn ghost update-dialog-dismiss" data-update-dismiss type="button">忽略此版本</button>' +
    '<button class="btn ghost" data-update-later type="button">稍后提醒</button>' +
    '<button class="btn primary" data-update-open type="button">' + icon('download', 16) + '查看更新</button>';
  updateDialogVersion = version;
  const layer = openDialogLayer({
    title: '发现新版本',
    body,
    footer,
    onMount(box, currentLayer) {
      const open = $('[data-update-open]', box);
      if (open) open.addEventListener('click', () => {
        currentLayer.close('open');
        navigate('settings', {id: 'version'});
      });
      const later = $('[data-update-later]', box);
      if (later) later.addEventListener('click', () => currentLayer.close('later'));
      const dismiss = $('[data-update-dismiss]', box);
      if (dismiss) dismiss.addEventListener('click', () => {
        try { localStorage.setItem(UPDATE_DISMISS_KEY, version); } catch (error) { /* 忽略 */ }
        currentLayer.close('dismiss');
      });
    },
    onClose() {
      if (updateDialog === layer) {
        updateDialog = null;
        updateDialogVersion = '';
      }
    },
  });
  updateDialog = layer;
}

// ---------------------------------------------------------------- 运行依赖（插件所需的 Python 3）
// 打开应用时宿主先检测依赖，缺失时不拉起 Python 插件（/music/dependencies 查状态）。
// 这里弹出提示：是否自动下载依赖；安装期间轮询进度，失败给手动安装兜底与「重新检测」。
let dependencyDialog = null;
let dependencyPollTimer = null;
let deferredUpdateData = null;   // 依赖弹窗期间压住的更新提醒，关掉后再弹

function stopDependencyPoll() {
  if (dependencyPollTimer) {
    clearTimeout(dependencyPollTimer);
    dependencyPollTimer = null;
  }
}

function fmtDependencySize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB';
  return Math.max(0, Math.round(value / 1024)) + ' KB';
}

function dependencyDialogContent(data) {
  const dep = safeArray(data && data.dependencies)[0] || {};
  const inst = dep.install || {};
  const manual = dep.manual || {};
  const state = dep.state || 'missing';
  const names = safeArray(data && data.required_by).map((item) => item.name || item.id).filter(Boolean);
  const requiredText = names.length
    ? '被 ' + names.length + ' 个插件需要：' + names.join('、')
    : '部分插件需要它才能启动';
  const manualHtml =
    '<details class="md-details dep-manual"' + (state === 'failed' ? ' open' : '') + '>' +
      '<summary>' + icon('info', 16) + '<span>手动安装方式</span></summary>' +
      '<div class="md-details-body dep-manual-body">' +
        '<ol>' + safeArray(manual.steps).map((step) => '<li>' + esc(step) + '</li>').join('') + '</ol>' +
        (manual.url
          ? '<p class="note" style="margin:8px 0 0">下载页：<a href="' + esc(manual.url) +
            '" target="_blank" rel="noopener">' + esc(manual.url) + '</a></p>'
          : '') +
      '</div>' +
    '</details>';

  if (state === 'installing' || inst.running) {
    const percent = Math.max(0, Math.min(100, Number(inst.percent) || 0));
    const total = Number(inst.total) || 0;
    const received = Number(inst.received) || 0;
    const meta = [];
    if (total > 0) meta.push(fmtDependencySize(received) + ' / ' + fmtDependencySize(total));
    if (Number(inst.attempts) > 0) meta.push('下载源 ' + (Number(inst.attempt) || 1) + ' / ' + inst.attempts);
    return {
      body:
        '<div class="dep-dialog">' +
          '<div class="dep-head">' +
            '<span class="dep-ico">' + icon('download', 22) + '</span>' +
            '<div class="dep-title"><strong>正在安装 Python 3 运行时</strong>' +
              '<span>下载完成后自动解压到应用数据目录，并用它启动插件</span></div>' +
          '</div>' +
          '<div class="dep-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' +
            Math.round(percent) + '"><i style="width:' + percent.toFixed(1) + '%"></i></div>' +
          '<div class="dep-bar-meta"><span>' + esc(inst.message || '正在下载…') + '</span>' +
            '<span>' + Math.round(percent) + '%</span></div>' +
          (meta.length ? '<p class="note" style="margin:0">' + esc(meta.join(' · ')) + '</p>' : '') +
        '</div>',
      footer: '<button class="btn ghost" data-dep-action="cancel" type="button">取消下载</button>',
    };
  }

  if (state === 'failed') {
    return {
      body:
        '<div class="dep-dialog">' +
          '<div class="dep-head">' +
            '<span class="dep-ico danger">' + icon('warning', 22) + '</span>' +
            '<div class="dep-title"><strong>依赖安装失败</strong>' +
              '<span>' + esc(inst.error || '下载或解压失败，请重试或手动安装') + '</span></div>' +
          '</div>' +
          '<p class="dep-lead">可以重试自动下载，或按下面的方式手动安装后点「重新检测」（无需重启应用）。</p>' +
          manualHtml +
        '</div>',
      footer:
        '<button class="btn ghost" data-dep-action="later" type="button">稍后</button>' +
        '<button class="btn ghost" data-dep-action="recheck" type="button">' + icon('refresh', 16) + '重新检测</button>' +
        '<button class="btn primary" data-dep-action="install" type="button">' + icon('download', 16) + '重试下载</button>',
    };
  }

  return {
    body:
      '<div class="dep-dialog">' +
        '<p class="dep-lead">检测到缺少插件运行所需的依赖，相关插件已暂停启动：</p>' +
        '<div class="dep-card">' +
          '<span class="dep-ico">' + icon('plugin', 22) + '</span>' +
          '<div class="dep-card-text">' +
            '<strong>' + esc(dep.name || 'Python 3 运行时') + '</strong>' +
            '<span>' + esc(requiredText) + '</span>' +
            '<span>自动下载官方精简包（约 10.6 MB，仅标准库），解压到应用数据目录，不改动系统环境。</span>' +
          '</div>' +
        '</div>' +
        manualHtml +
      '</div>',
    footer:
      '<button class="btn ghost" data-dep-action="later" type="button">稍后</button>' +
      '<button class="btn ghost" data-dep-action="recheck" type="button">' + icon('refresh', 16) + '重新检测</button>' +
      '<button class="btn primary" data-dep-action="install" type="button">' + icon('download', 16) + '自动下载安装</button>',
  };
}

function renderDependencyDialog(layer, data) {
  const content = dependencyDialogContent(data);
  const body = layer.box.querySelector('.modal-body');
  const foot = layer.box.querySelector('.modal-foot');
  if (body) body.innerHTML = content.body;
  if (foot) {
    foot.innerHTML = content.footer || '';
    foot.style.display = content.footer ? '' : 'none';
  }
}

function scheduleDependencyPoll() {
  if (dependencyPollTimer) return;
  dependencyPollTimer = setTimeout(async () => {
    dependencyPollTimer = null;
    if (!dependencyDialog) return;
    const data = await fetchDependencies();
    if (!dependencyDialog || !data) return;
    applyDependencyStatus(data);
  }, 600);
}

function applyDependencyStatus(data) {
  if (!dependencyDialog || !data) return;
  const dep = safeArray(data.dependencies)[0] || {};
  renderDependencyDialog(dependencyDialog, data);
  if (dep.state === 'installing') {
    scheduleDependencyPoll();
    return;
  }
  stopDependencyPoll();
  if (dep.ready || dep.state === 'ok') {
    const version = dep.version ? ' v' + dep.version : '';
    toast('Python' + version + ' 已就绪，插件正在启动', 'ok');
    refreshNavPlugins(true);
    const layer = dependencyDialog;
    setTimeout(() => { if (dependencyDialog === layer) layer.close('done'); }, 900);
    return;
  }
  if (dep.state === 'failed') {
    toast('依赖安装失败：' + (((dep.install || {}).error) || '请重试或手动安装'), 'error');
  }
}

export async function openDependencyDialog(initialData = null) {
  if (dependencyDialog) {
    if (initialData) renderDependencyDialog(dependencyDialog, initialData);
    return dependencyDialog;
  }
  const data = initialData || await fetchDependencies();
  if (!data) { toast('无法获取依赖状态', 'error'); return null; }
  if (data.ready) {
    toast('插件运行依赖已就绪', 'ok');
    refreshNavPlugins(true);
    return null;
  }
  let layer = null;
  layer = openDialogLayer({
    title: '安装插件依赖',
    body: '',
    footer: '<span></span>',
    onMount(box, currentLayer) {
      box.addEventListener('click', async (event) => {
        const button = event.target && event.target.closest ? event.target.closest('[data-dep-action]') : null;
        if (!button) return;
        const action = button.getAttribute('data-dep-action');
        if (action === 'later') {
          currentLayer.close('later');
          return;
        }
        if (action === 'cancel') {
          button.disabled = true;
          const result = await cancelDependencyInstall();
          stopDependencyPoll();
          const next = (result && result.code === 0 && result.data) || await fetchDependencies();
          if (next) renderDependencyDialog(currentLayer, next);
          toast('已取消下载', 'ok');
          return;
        }
        if (action === 'recheck') {
          button.disabled = true;
          const result = await recheckDependencies();
          const next = result && result.code === 0 ? result.data : null;
          if (!next) {
            toast(result && result.message ? result.message : '重新检测失败', 'error');
            renderDependencyDialog(currentLayer, data);
            return;
          }
          const dep = safeArray(next.dependencies)[0] || {};
          renderDependencyDialog(currentLayer, next);
          if (dep.ready || dep.state === 'ok') {
            stopDependencyPoll();
            const version = dep.version ? ' v' + dep.version : '';
            toast('已检测到 Python' + version + '，插件正在启动', 'ok');
            refreshNavPlugins(true);
            setTimeout(() => { if (dependencyDialog === currentLayer) currentLayer.close('done'); }, 900);
          } else {
            toast('仍未检测到可用的 Python 3', 'error');
          }
          return;
        }
        if (action === 'install') {
          button.disabled = true;
          const result = await installDependency();
          if (!result || result.code !== 0) {
            toast(result && result.message ? result.message : '无法开始下载依赖', 'error');
            const fresh = await fetchDependencies();
            if (fresh) renderDependencyDialog(currentLayer, fresh);
            return;
          }
          renderDependencyDialog(currentLayer, result.data);
          scheduleDependencyPoll();
        }
      });
    },
    onClose() {
      stopDependencyPoll();
      if (dependencyDialog === layer) dependencyDialog = null;
      refreshNavPlugins(true);
      // 被压住的更新提醒：依赖弹窗关掉后再补弹
      if (deferredUpdateData) {
        const pending = deferredUpdateData;
        deferredUpdateData = null;
        setTimeout(() => showUpdateBanner(pending), 400);
      }
    },
  });
  dependencyDialog = layer;
  renderDependencyDialog(layer, data);
  const dep = safeArray(data.dependencies)[0] || {};
  if (dep.state === 'installing') scheduleDependencyPoll();
  return layer;
}

// 原生入口（桌面小部件 / 通知等）的深链：MainActivity 通过 evaluateJavascript 调 open(route)。
// 返回 true 表示已识别并执行；false 交给原生清掉待处理路由（避免无限重试）。
window.RadMusicRoute = {
  open(route) {
    const name = String(route || '');
    if (name === 'player') { openPlayerPage(); return true; }
    if (name && (VIEWS[name] || name === 'settings')) { navigate(name); return true; }
    return false;
  }
};

// ---------------------------------------------------------------- 启动
async function init() {
  // 本地账户登录门：默认启动后要求注册账户 / 输入密码，未通过前不渲染应用
  if (!(await ensureAuthenticated())) return;
  const accountStatus = getAccountStatus() || {};
  state.account = accountStatus.account || null;
  state.libraryAccess = accountStatus.library_access || 'owner';
  state.libraryBlocked = state.libraryAccess === 'none';
  state.libraryOwnerName = accountStatus.library_owner_name || '';
  // 多语言：先把语言装好（本地缓存能同步命中），再渲染任何界面，避免先闪一帧中文
  try { await initI18n(); } catch (error) { /* 语言包坏了也不能挡住启动 */ }
  // 切语言后整页重渲染：有些文案是代码里拼出来的（音质标签、错误码说明等），
  // 只翻文本节点翻不到，重画一遍最省事。语言切换本身很低频，不怕这一下开销。
  onLanguageChange(() => {
    navRenderSig = '';
    subnavSig = '';
    renderNav();
    renderPlayer();
    renderProgress();
    if (player.pageOpen) renderPlayerPage();
    navigate(state.route, state.routeParams);
  });
  // 首屏先用本地缓存上色（服务器设置是异步的，否则会闪一下默认主题）
  const cached = readSkinCache();
  if (cached) {
    document.documentElement.dataset.theme = cached.theme;
    applyAppearance({theme: cached.theme, color_scheme: cached.color_scheme, appearance: cached.appearance});
    if (cached.theme === 'rainbow') startRainbow(cached.appearance.rainbow_speed);
  }
  bindChrome();
  bindNav();
  bindPlayerUi();
  notifyBackAvailability();
  bindMvStage();
  // 系统媒体控制（Windows SMTC / 安卓 MediaSession / 超级岛）：把播放器状态同步给宿主
  initMediaBridge({player, togglePlay, resume, pause, stop, next, prev, seek});
  player.volume = Number(state.settings.volume) || 0.8;
  renderProgress();
  renderPlayer();
  loadSettings().then(() => {
    renderPlayer();
    renderProgress();
    // 设置是异步到达的：首屏为了不空白先按默认值渲染过一遍，设置到了要重渲染当前页，
    // 否则深链/刷新到 #settings 时，开关、主题高亮、明暗方案显示的都是默认值（与实际不符）；
    // 收藏歌手页（#artists）同理 —— 设置没到就渲染会显示「还没有收藏歌手」，
    // 看起来就像收藏没存住。歌手页（#artist）的收藏按钮也依赖设置。
    // 保留子页参数：竖屏设置是 #settings/<tab>，丢掉 id 会把用户踢回分类主页
    if (state.route === 'settings' || state.route === 'artists' || state.route === 'artist') {
      navigate(state.route, state.routeParams);
    }
    adoptSystemLanguage();
    configureUpdateWatch({
      enabled: state.settings.update_auto_check !== false,
      onAvailable: showUpdateBanner,
      onClear: hideUpdateBanner,
      onDisabled: hideUpdateBanner
    });
  });
  refreshConnection();
  setInterval(refreshConnection, 15000);
  // 听歌统计跨设备同步：手机连上电脑后自动互推，两端统计页看到同一份听歌报告
  initStatsSync();
  // 启动依赖检测：插件所需的 Python 3 未安装时提示是否自动下载（先检测再拉起插件由宿主负责）
  configureDependencyWatch({onMissing: (data) => openDependencyDialog(data)});
  const parsed = parseHash();
  navigate(parsed.route, parsed.params);
  window.addEventListener('hashchange', () => {
    const next = parseHash();
    const sameId = String(next.params.id || '') === String((state.routeParams && state.routeParams.id) || '');
    const sameSub = String(next.params.sub || '') === String((state.routeParams && state.routeParams.sub) || '');
    if (next.route !== state.route || !sameId || !sameSub) {
      navigate(next.route, next.params);
    }
  });
  loadLibrary().catch(() => {});
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshConnection();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

export const THEME_OPTIONS = THEMES;
