// Rad Music - 系统媒体控制（Windows SMTC / Android MediaSession）
//
// 网页播放器是唯一的播放真相来源，系统媒体面板（Windows 任务栏 / 手机锁屏与超级岛）
// 只做「显示 + 遥控」：
//   · 页面 → 宿主：状态一变就推（renderPlayer / seek 里主动调 sync），
//     另外 700ms 兜底轮询一次进度（后台会被浏览器节流，所以不能只靠轮询）；
//   · 宿主 → 页面：宿主收到系统按钮后调用 window.RadMusicMedia.command(action, positionMs)，
//     这里再转给播放器的既有函数（togglePlay / next / prev / seek …）。
//
// 桌面壳用 WebView2 的 postMessage（"media|..."），安卓壳用 RadMusicNative.mediaUpdate。
// 没有任何宿主（普通浏览器）时整个模块是空操作。

import { coverUrl, toast } from './api.js';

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
  if (!host) return false;
  try {
    if (host === 'desktop') {
      window.chrome.webview.postMessage('media|' + payload);
    } else if (host === 'android') {
      window.RadMusicNative.mediaUpdate(payload);
    }
    return true;
  } catch (error) {
    // 宿主接口偶发不可用（页面正在销毁 / 桥还没注入）：返回失败，
    // 让 sync() 不要把这次状态记成「已发送」，下一次还会重试。
    return false;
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
  // 切歌解析期间 playing 已经是 false（旧音频先停了），但用户意图仍是播放：
  // 这一小段必须继续报 playing —— 否则锁屏/通知会闪成「暂停」，安卓端还会因此
  // 释放唤醒锁，锁屏状态下后续解析与起播被系统挂起，表现就是「切歌后停住不播」。
  const switching = !!player.loading && !!player.wantPlaying;
  const active = playing || switching;
  const duration = Number(player.duration) || 0;
  const position = Math.max(0, Number(player.position) || 0);
  // 队列里只有一首歌时，列表循环 / 随机 仍然允许「下一首」（会重播或重新洗牌）
  const canSkip = !!player.queue && (player.queue.length > 1 ||
    (player.queue.length === 1 && (player.loop === 'all' || player.loop === 'one' || player.shuffle)));
  return {
    has: 1,
    state: active ? 'playing' : 'paused',
    title: current.title || '',
    artist: current.artist || '',
    album: current.album || '',
    cover: absoluteCover(current.pic),
    duration: Math.round(duration),
    position: Math.round(position > duration && duration > 0 ? duration : position),
    canNext: canSkip ? 1 : 0,
    canPrev: canSkip ? 1 : 0,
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

  if (!post(encodePayload(state))) {
    // 没发出去：把签名清掉，下一轮（或下一次状态变化）必须重发，
    // 否则系统面板会永远停在这一帧。
    lastSignature = '';
    return;
  }
  lastSignature = signature;
  lastPosition = state.position;
  lastSentAt = now;
}

// 宿主 → 页面：桌面壳回报下载（导出 .rsk、分享文件）的落盘结果。
// 壳会在默认下载目录写不了时把文件改存到程序能写的位置，这时必须告诉用户真实路径，
// 否则用户只看到「没有权限」，其实文件已经存下来了。
function onShellMessage(event) {
  const data = event && event.data;
  if (!data || data.type !== 'download') return;
  if (data.state === 'completed') {
    // 只有被改存过才需要提示：默认目录正常时浏览器自己的下载气泡已经够用
    if (data.redirected && data.path) toast('默认下载位置不可写，已保存到 ' + data.path, 'info');
  } else if (data.state === 'interrupted') {
    toast('导出失败：' + (data.reason || '未知原因'), 'error');
  }
}

// 系统按钮 → 页面。两点必须注意：
//   1. 不要用 player.playing 做「已经在播就不 play」这种门禁。系统面板上的按钮样式
//      是上一次推过去的状态决定的，页面状态一旦慢半拍，门禁就会把命令吃掉，
//      用户看到的是「按了没反应」，再按一次还是同样结果。
//      resume() / pause() 本身是幂等的，直接执行最稳。
//   2. 执行完立刻回推状态，不能等 700ms 的轮询 —— 页面在后台时定时器会被节流到
//      一分钟一次，锁屏 / 通知栏 / 任务栏浮层会长时间停在旧歌旧状态。
//      切歌是异步的（要解析地址、换封面），所以再补几次延迟回推。
const SYNC_AFTER_COMMAND = [0, 180, 650, 1600, 3200];

function command(action, positionMs) {
  if (!api) return;
  const name = String(action || '');
  try {
    switch (name) {
      case 'toggle':
        api.togglePlay();
        break;
      case 'play':
        // resume() 在没有当前曲目时会退化成 togglePlay()
        api.resume();
        break;
      case 'pause':
        api.pause();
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
  } catch (error) {
    // 命令在页面里执行失败（音源异常等）：不要让异常冒到宿主那层 ——
    // 宿主会把它当成「没送达」再重试一次，可能造成重复切歌。
    try { console.warn('[media] 系统命令执行失败:', error); } catch (ignored) { /* 忽略 */ }
  } finally {
    for (const delay of SYNC_AFTER_COMMAND) {
      if (delay === 0) {
        sync(true);
        continue;
      }
      setTimeout(() => sync(true), delay);
    }
  }
}

export function initMediaBridge(playbackApi) {
  api = playbackApi || null;
  host = detectHost();
  window.RadMusicMedia = {command, sync: () => sync(true)};

  // 桌面壳 → 页面：下载结果通知（见 onShellMessage）；不影响播放，所以放在
  // 「没有播放器 api 就早退」之前注册。
  if (host === 'desktop') {
    try {
      window.chrome.webview.addEventListener('message', onShellMessage);
    } catch (error) {
      /* 老版本 WebView2 没暴露 addEventListener，忽略即可 */
    }
  }

  if (!host || !api) return null;

  // 页面被关闭（桌面壳退到托盘 / 手机划掉任务）时告诉宿主「停止」，别留一条僵尸媒体通知。
  window.addEventListener('pagehide', () => {
    if (!host) return;
    post(encodePayload({has: 0, state: 'stopped', title: '', artist: '', album: '', cover: '',
      duration: 0, position: 0, canNext: 0, canPrev: 0}));
  });

  // 从后台回到前台：补一次完整状态。后台期间定时器被节流，进度和状态都可能落后。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync(true);
  });
  window.addEventListener('pageshow', () => sync(true));

  if (timer) clearInterval(timer);
  timer = setInterval(() => sync(false), 700);
  sync(true);
  return host;
}
