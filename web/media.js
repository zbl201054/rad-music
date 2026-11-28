// Rad Music - 系统媒体控制（Windows SMTC / Android MediaSession）
//
// 网页播放器是唯一的播放真相来源，系统媒体面板（Windows 任务栏 / 手机锁屏与超级岛）
// 只做「显示 + 遥控」：
//   · 页面 → 宿主：每 1 秒把当前曲目与进度发出去（k=v&，值用 encodeURIComponent 编码）；
//   · 宿主 → 页面：宿主收到系统按钮后调用 window.RadMusicMedia.command(action, positionMs)，
//     这里再转给播放器的既有函数（togglePlay / next / prev / seek …）。
//
// 桌面壳用 WebView2 的 postMessage（"media|..."），安卓壳用 RadMusicNative.mediaUpdate。
// 没有任何宿主（普通浏览器）时整个模块是空操作。

import { coverUrl } from './api.js';

let host = null;
let api = null;
let timer = null;
let lastSignature = '';
let lastPosition = -1;
let lastSentAt = 0;

function detectHost() {
  try {
    if (window.chrome && window.chrome.webview &&
        typeof window.chrome.webview.postMessage === 'function') return 'desktop';
    if (window.RadMusicNative && typeof window.RadMusicNative.mediaUpdate === 'function') return 'android';
  } catch (error) {
    /* 某些 WebView 访问 chrome 对象会抛，按没有宿主处理 */
  }
  return null;
}

function absoluteCover(pic) {
  if (!pic) return '';
  try {
    return new URL(coverUrl(pic), location.href).href;
  } catch (error) {
    return '';
  }
}

function encodePayload(fields) {
  return Object.keys(fields).map((key) =>
    key + '=' + encodeURIComponent(String(fields[key] == null ? '' : fields[key]))).join('&');
}

function post(payload) {
  if (host === 'desktop') {
    window.chrome.webview.postMessage('media|' + payload);
  } else if (host === 'android') {
    window.RadMusicNative.mediaUpdate(payload);
  }
}

function buildState() {
  if (!api || !api.player) return null;
  const player = api.player;
  const current = player.current;
  if (!current) {
    return {
      has: 0, state: 'stopped', title: '', artist: '', album: '', cover: '',
      duration: 0, position: 0, canNext: 0, canPrev: 0
    };
  }
  const playing = !!player.playing;
  const duration = Number(player.duration) || 0;
  const position = Math.max(0, Number(player.position) || 0);
  return {
    has: 1,
    state: playing ? 'playing' : 'paused',
    title: current.title || '',
    artist: current.artist || '',
    album: current.album || '',
    cover: absoluteCover(current.pic),
    duration: Math.round(duration),
    position: Math.round(position > duration && duration > 0 ? duration : position),
    canNext: player.queue && player.queue.length > 1 ? 1 : 0,
    canPrev: player.queue && player.queue.length > 1 ? 1 : 0,
    key: current.key || ''
  };
}

function sync(force = false) {
  if (!host || !api) return;
  const state = buildState();
  if (!state) return;
  const signature = [state.has, state.state, state.title, state.artist, state.album, state.cover,
    state.duration, state.canNext, state.canPrev, state.key].join('\u0001');
  const now = Date.now();
  const metadataChanged = signature !== lastSignature;
  // 进度没必要每次轮询都发：状态 / 曲目变了立即发，否则每 1 秒一次；拖动进度会跳变。
  const positionJumped = Math.abs(state.position - lastPosition) > 1500;
  const due = state.state === 'playing' && now - lastSentAt >= 1000;
  if (!force && !metadataChanged && !positionJumped && !due) return;

  lastSignature = signature;
  lastPosition = state.position;
  lastSentAt = now;
  post(encodePayload(state));
}

function command(action, positionMs) {
  if (!api) return;
  switch (String(action || '')) {
    case 'toggle':
      api.togglePlay();
      break;
    case 'play':
      if (!api.player.playing) {
        if (api.player.current) api.resume();
        else api.togglePlay();
      }
      break;
    case 'pause':
      if (api.player.playing) api.pause();
      break;
    case 'next':
      api.next();
      break;
    case 'prev':
      api.prev();
      break;
    case 'seek': {
      const seconds = Math.max(0, Number(positionMs) || 0) / 1000;
      api.seek(seconds);
      break;
    }
    case 'stop':
      api.stop();
      break;
    default:
      return;
  }
  // 系统按钮触发的状态变化不必等下一次轮询
  setTimeout(() => sync(true), 80);
}

export function initMediaBridge(playbackApi) {
  api = playbackApi || null;
  host = detectHost();
  window.RadMusicMedia = {command, sync: () => sync(true)};
  if (!host || !api) return null;

  // 页面被关闭（桌面壳退到托盘 / 手机划掉任务）时告诉宿主「停止」，别留一条僵尸媒体通知。
  window.addEventListener('pagehide', () => {
    if (!host) return;
    post(encodePayload({has: 0, state: 'stopped', title: '', artist: '', album: '', cover: '',
      duration: 0, position: 0, canNext: 0, canPrev: 0}));
  });

  if (timer) clearInterval(timer);
  timer = setInterval(() => sync(false), 700);
  sync(true);
  return host;
}
