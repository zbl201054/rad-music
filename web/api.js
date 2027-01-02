// Rad Music - 共享工具：API 调用 / 格式化 / 错误文案 / 歌词解析
export const API_BASE = location.protocol.startsWith('http') ? location.origin : 'http://127.0.0.1:8765';

// ---------------- 多语言注入点 ----------------
// 这个文件拼出来的文案（音质标签、声道单位、错误码说明）不是 DOM 里的静态文本，
// 而是运行时拼进字符串再渲染的，翻译层抓不到，所以由 i18n.js 把翻译函数挂进来，
// 在源头翻一次。没装语言包时它就是恒等函数，行为与以前完全一致。
let translateText = (text) => text;
export function setTextTranslator(fn) {
  if (typeof fn === 'function') translateText = fn;
}

export const CODE_MESSAGES = {
  0: '成功',
  1001: '平台错误',
  1002: 'SHA 无效',
  1003: '时间戳无效',
  1004: '文件不存在',
  1005: '尚未加载曲目',
  1006: '解密失败',
  1007: '元数据不合法',
  1008: '版本不兼容',
  1009: '搜索无可用源',
  1010: '音源超时',
  1011: '请求失败',
  1012: '不支持的能力',
  1013: '插件已禁用',
  1014: '请求过于频繁',
  1015: '暂无歌词',
  1016: 'SMTC 不可用',
  1017: 'DSP 初始化失败',
  1018: '下载失败',
  1019: '磁盘空间不足',
  1020: '任务不存在',
  1021: '不支持该音质',
  1022: '校验和不匹配',
  1023: 'base 冲突',
  1024: '标签解析失败',
  1025: '不支持的格式',
  1026: '曲库已锁定',
  1027: '音质未定义',
  1028: 'base 重建失败',
  1029: 'meta 路径不一致',
  1030: '歌单不存在',
  1031: '专辑不存在',
  1032: 'MV 不存在',
  1051: '未授权访问',
  1052: '会话已失效',
  1053: '权限不足',
  1054: '当前模式不支持',
  1055: '插件未就绪',
  1060: '局域网账号已停用',
  1061: '设备已断连',
  1062: '访问范围不允许'
};

// 安卓 WebView 只认标准 MIME：.rsk / .rdm / .rdl / .rlan 这类自定义扩展会被 accept 过滤掉，
// 系统文件选择器里一个都不显示，用户看到的就是「点了导入没反应」。
// 点开之前先把 accept 去掉（内容由各导入逻辑自己按字节校验）；桌面端保留过滤。
export const IS_ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');

export function openFilePicker(input) {
  if (!input) return false;
  if (IS_ANDROID) {
    try { input.removeAttribute('accept'); } catch (error) { /* ignore */ }
  }
  try {
    input.click();
    return true;
  } catch (error) {
    return false;
  }
}

// 安卓 WebView 的 <a download href="blob:…"> 不会触发可用的下载：
// DownloadListener 拿到的是 blob: 地址，DownloadManager 取不了，页面看起来就是「点了导出没反应」。
// 壳提供一个 saveFile(name, base64) 桥，把字节交给 MediaStore 写进系统「下载」。
// 没有桥（桌面 / 普通浏览器）时退回标准的 Blob + <a download>。
export function canSaveNatively() {
  try {
    return !!(IS_ANDROID && window.RadMusicNative &&
      typeof window.RadMusicNative.saveFile === 'function');
  } catch (error) {
    return false;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      const comma = url.indexOf(',');
      resolve(comma >= 0 ? url.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(new Error((reader.error && reader.error.message) || '读取文件失败'));
    reader.readAsDataURL(blob);
  });
}

export async function saveBlob(blob, filename) {
  if (canSaveNatively()) {
    const base64 = await blobToBase64(blob);
    if (!base64) throw new Error('文件内容为空');
    window.RadMusicNative.saveFile(filename, base64);
    return {native: true, filename};
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return {native: false, filename};
}

export function saveBytes(bytes, filename, mime = 'application/octet-stream') {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  return saveBlob(new Blob([buffer], {type: mime}), filename);
}

export function saveText(filename, text, mime = 'application/json;charset=utf-8') {
  return saveBlob(new Blob([text], {type: mime}), filename);
}

// ---------------- 本地账户会话令牌 ----------------
// 宿主默认要求先注册 / 登录本地账户；令牌只存在本机 localStorage，随每个请求走
// X-Rad-Account-Token 请求头（宿主会话仅存内存，服务重启后需要重新登录）。
const ACCOUNT_TOKEN_KEY = 'radmusic.account-token';
export function getAccountToken() {
  try { return localStorage.getItem(ACCOUNT_TOKEN_KEY) || ''; } catch (error) { return ''; }
}
export function setAccountToken(token) {
  try {
    if (token) localStorage.setItem(ACCOUNT_TOKEN_KEY, String(token));
    else localStorage.removeItem(ACCOUNT_TOKEN_KEY);
  } catch (error) { /* 隐私模式禁用 storage 时忽略 */ }
}
export function clearAccountToken() { setAccountToken(''); }

export async function api(method, path, body, options = {}) {
  // 服务端是单线程的：播放 / 代理音频期间，普通接口可能排队很久。
  // GET 默认 12 秒超时，避免「设置页一直转圈」被当成功能缺失；上传（POST）不设超时。
  const verb = method || 'GET';
  const timeoutMs = options && options.timeoutMs != null
    ? options.timeoutMs
    : (verb === 'GET' ? 12000 : 0);
  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  try {
    const request = {method: verb, headers: {}};
    const accountToken = getAccountToken();
    if (accountToken) request.headers['X-Rad-Account-Token'] = accountToken;
    if (body instanceof Uint8Array || body instanceof Blob) {
      request.body = body;
      request.headers['Content-Type'] = 'application/octet-stream';
    } else if (body !== undefined && body !== null) {
      request.body = JSON.stringify(body);
      request.headers['Content-Type'] = 'application/json';
    }
    if (controller) {
      request.signal = controller.signal;
      timer = setTimeout(() => { try { controller.abort(); } catch (e) { /* 忽略 */ } }, timeoutMs);
    }
    const response = await fetch(API_BASE + path, request);
    const text = await response.text();
    if (!text) return {code: 1011, message: `空响应 (${response.status})`, data: {}};
    try {
      const parsed = JSON.parse(text);
      // 1051 = 未登录 / 会话过期（宿主重启后内存会话清空）：通知前端弹出登录门
      if (parsed && parsed.code === 1051 && !(options && options.skipAuthEvent)) {
        try { window.dispatchEvent(new CustomEvent('radmusic:unauthorized', {detail: parsed})); } catch (error) { /* 忽略 */ }
      }
      return parsed;
    } catch {
      return {code: 1011, message: `响应不是 JSON (${response.status})`, data: {}};
    }
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || /abort/i.test(String(error.message || '')));
    return {
      code: 1011,
      message: aborted ? '请求超时（服务端正忙）' : '网络错误：' + (error && error.message ? error.message : String(error)),
      data: {}
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function errText(json) {
  if (!json) return translateText('未知错误');
  const code = json.code;
  if (code === 0) return translateText('成功');
  const base = translateText(CODE_MESSAGES[code] || '错误 ' + code);
  return json.message ? `${base}：${json.message}` : base;
}

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtTime(ms) {
  if (ms == null || isNaN(ms)) return '00:00';
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function fmtDuration(seconds) {
  if (!seconds) return '--:--';
  return fmtTime(seconds * 1000);
}

export function fmtBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
  if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB';
  return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

let toastTimer = null;
export function toast(message, kind = 'info') {
  let element = document.getElementById('toast');
  if (!element) {
    element = document.createElement('div');
    element.id = 'toast';
    document.body.appendChild(element);
  }
  element.textContent = message;
  element.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.className = 'toast ' + kind;
  }, 2800);
}

export function debounce(fn, ms) {
  let timer = null;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), ms);
  };
}

// ---------------- 音质 ----------------
export const QUALITY_RANK = {hires: 6, lossless: 5, high: 4, medium: 3, low: 2, unknown: 1};

export function qualityRank(level) {
  return QUALITY_RANK[level] != null ? QUALITY_RANK[level] : 0;
}

// base.json 的 bitrate 单位是 kbps（见 quality.hpp）；插件清单里偶有 bps 写法（≥10000 视为 bps）
export function fmtBitrate(bitrate) {
  const value = Number(bitrate) || 0;
  if (!value) return '';
  return (value >= 10000 ? Math.round(value / 1000) : value) + 'kbps';
}

export function qualityLabel(quality) {
  if (!quality) return translateText('未知音质');
  // 插件给的 label 常是中文（无损 / 极高），也过一遍词表
  if (quality.label) return translateText(quality.label);
  const map = {hires: 'Hi-Res', lossless: '无损', high: '高音质', medium: '标准', low: '低音质', unknown: '未知'};
  if (quality.level && map[quality.level]) return translateText(map[quality.level]);
  if (quality.bitrate) return fmtBitrate(quality.bitrate);
  return translateText('未知音质');
}

export function qualityDetail(quality) {
  if (!quality) return '';
  const parts = [];
  if (quality.codec) parts.push(String(quality.codec).toUpperCase());
  if (quality.bitrate) parts.push(fmtBitrate(quality.bitrate));
  if (quality.sample_rate) parts.push((quality.sample_rate / 1000) + 'kHz');
  if (quality.bit_depth) parts.push(quality.bit_depth + 'bit');
  if (quality.channels) parts.push(quality.channels + translateText('声道'));
  return parts.join(' · ');
}

export function qualityBadge(quality, extraClass = '') {
  const label = qualityLabel(quality);
  const level = (quality && quality.level) || 'unknown';
  return `<span class="q-badge q-${esc(level)} ${extraClass}">${esc(label)}</span>`;
}

export function sortQualities(list) {
  return (list || []).slice().sort((a, b) => qualityRank(b && b.level) - qualityRank(a && a.level));
}

// ---------------- 插件分类 ----------------
// 插件清单里 type 只有 source / function 两档，但「推荐」这类插件同样声明
// type=source + platforms，却一个音频 op 都不提供。它既不是播放源（不能出现在
// 搜索的音源筛选里），也不该被标成「播放源」，所以按 capabilities 再细分一次。
export const AUDIO_SOURCE_CAPS = [
  'search', 'get_song', 'get_url', 'get_qualities', 'get_lyric', 'get_pic',
  'get_playlist', 'get_album', 'search_playlist', 'search_album', 'search_artist', 'get_artist'
];

// 推荐类插件的 op 前缀/名称（recommend_daily、roam、explore、similar、mood、recommend_feed…）
const RECOMMEND_CAPS = ['roam', 'explore', 'similar', 'mood', 'feedback', 'modes', 'preferences_get', 'preferences_set'];

export function pluginCapabilities(plugin) {
  return Array.isArray(plugin && plugin.capabilities) ? plugin.capabilities : [];
}

// 真正的播放源：type=source 且至少声明一个音频 op
export function isAudioSourcePlugin(plugin) {
  if (!plugin || plugin.type === 'function') return false;
  return pluginCapabilities(plugin).some((cap) => AUDIO_SOURCE_CAPS.includes(cap));
}

// 插件归类：source（播放源）/ function（功能插件）/ recommend（推荐插件）/ content（其它内容插件）
export function pluginCategory(plugin) {
  const caps = pluginCapabilities(plugin);
  if (plugin && plugin.type === 'function') {
    return {id: 'function', label: translateText('功能插件'), icon: 'equalizer'};
  }
  if (isAudioSourcePlugin(plugin)) {
    return {id: 'source', label: translateText('播放源'), icon: 'globe'};
  }
  if (caps.some((cap) => String(cap).indexOf('recommend') === 0 || RECOMMEND_CAPS.includes(cap))) {
    return {id: 'recommend', label: translateText('推荐插件'), icon: 'sparkles'};
  }
  return {id: 'content', label: translateText('内容插件'), icon: 'list'};
}

// ---------------- 封面 ----------------
// 曲库条目的 pic 可能是：在线 URL（http/https）、data: URL、或相对路径 covers/<hash>.<ext>。
// 相对路径需要经宿主 /music/cover/ 路由读取，否则浏览器会 404。
const HTTPS_COVER_HOSTS = /(^|\.)(126\.net|127\.net|music\.163\.com|hdslb\.com|bilibili\.com)$/i;

export function coverUrl(pic) {
  let value = String(pic || '');
  if (!value) return '';
  // 网易云这类 CDN 常给 http:// 的封面：安卓 WebView 对明文资源更严格（个别 ROM 直接拦掉），
  // 这些域名全都支持 https，统一升级，省掉一类「整片没封面」的成因。
  if (/^http:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (HTTPS_COVER_HOSTS.test(parsed.hostname)) value = 'https://' + value.slice('http://'.length);
    } catch (error) { /* 解析失败就按原样用 */ }
  }
  if (/^(https?:|data:|blob:)/i.test(value)) return value;
  if (value.indexOf('covers/') === 0) return API_BASE + '/music/cover/' + value;
  return value;
}

// 远程封面直连失败时的同源兜底：/music/img 由服务端带正常 UA 取图并回正确的 Content-Type。
// 只对 http(s) 地址有效（本地 covers/<hash> 与 data: 不需要、也不该经过代理）。
export function coverProxyUrl(pic) {
  const value = String(pic || '');
  if (!/^https?:\/\//i.test(value)) return '';
  return API_BASE + '/music/img?u=' + encodeURIComponent(value);
}

// ---------------- LRC ----------------
export function parseLrc(text) {
  const lines = [];
  if (!text) return lines;
  const timeExp = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of String(text).split(/\r?\n/)) {
    let match;
    let lastIndex = 0;
    const times = [];
    while ((match = timeExp.exec(raw)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const fraction = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) : 0;
      times.push(minutes * 60000 + seconds * 1000 + fraction);
      lastIndex = timeExp.lastIndex;
    }
    if (!times.length) continue;
    const content = raw.slice(lastIndex).trim();
    if (!content) continue;
    for (const time of times) lines.push({time_ms: time, text: content});
  }
  lines.sort((a, b) => a.time_ms - b.time_ms);
  return lines;
}

export function lyricLinesFromData(data) {
  if (!data) return [];
  const lyric = data.lyric;
  if (!lyric) return [];
  if (typeof lyric === 'string') return parseLrc(lyric);
  if (Array.isArray(lyric.lines)) {
    return lyric.lines
      .map((line) => ({
        time_ms: Number(line.time_ms != null ? line.time_ms : line.time || 0),
        text: line.text != null ? line.text : line.content || '',
        tr: line.tr || line.translation || '',
        roma: line.roma || line.roman || ''
      }))
      .filter((line) => line.text)
      .sort((a, b) => a.time_ms - b.time_ms);
  }
  if (typeof lyric.text === 'string') return parseLrc(lyric.text);
  return [];
}

export function formatDate(value) {
  if (value === undefined || value === null || value === '') return '';
  // 后端时间戳统一为秒级 epoch，也兼容毫秒级与可解析字符串
  const date = typeof value === 'number'
    ? new Date(value < 100000000000 ? value * 1000 : value)
    : new Date(value);
  if (isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
