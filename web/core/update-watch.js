// 自动检测更新 + 新版本弹窗提醒（仅服务端自带更新流程 mode=self 生效）
// 每次打开应用都会调用 /music/update/check 检测一次，有可用新版本时回调 onAvailable(data)；
// 之后每 6 小时后台再检测。开关来自设置项 update_auto_check（默认开启），
// 订阅档位由后端按 update_channel 累积判定。
import { api } from '../api.js';

// 发布说明摘要：新版 Release 说明结构为「新功能与更新 → 关联 PR → 下载与选包」，
// 应用内弹窗 / 版本页只展示前面的功能与 PR 引用，去掉下载选包表格与 Markdown 标记。
export function releaseNotesSummary(raw, maxChars = 0) {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const cut = text.indexOf('### 下载与选包');
  if (cut > 0) text = text.slice(0, cut).trim();
  text = text
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (maxChars > 0 && text.length > maxChars) text = text.slice(0, maxChars).trim() + '…';
  return text;
}

const LAST_FOUND_KEY = 'radmusic.updateLastFound';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;   // 后台定时：6 小时
const RETRY_INTERVAL_MS = 15 * 60 * 1000;      // 检测失败：15 分钟后重试
const STARTUP_DELAY_MS = 1200;                 // 打开应用后稍等首屏渲染，再自动检测

let configured = false;
let enabled = true;
let checking = false;
let timer = null;
let onAvailableCb = null;
let onClearCb = null;
let onDisabledCb = null;

function readFound() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_FOUND_KEY) || 'null');
    return raw && typeof raw === 'object' && (raw.latest || raw.tag) ? raw : null;
  } catch (error) { return null; }
}

function writeFound(data) {
  try {
    if (!data) localStorage.removeItem(LAST_FOUND_KEY);
    else localStorage.setItem(LAST_FOUND_KEY, JSON.stringify({
      current: data.current || '',
      latest: data.latest || '',
      tag: data.tag || '',
      channel: data.channel || 'release',
      notes: String(data.notes || '').slice(0, 300),
      published_at: data.published_at || '',
      page_url: data.page_url || ''
    }));
  } catch (error) { /* 忽略 */ }
}

function clearTimer() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function notifyDisabled() {
  if (typeof onDisabledCb === 'function') {
    try { onDisabledCb(); } catch (error) { /* 忽略 */ }
  }
}

function notifyClear() {
  if (typeof onClearCb === 'function') {
    try { onClearCb(); } catch (error) { /* 忽略 */ }
  }
}

function scheduleNext(delay) {
  clearTimer();
  if (!enabled) return;
  const wait = Math.max(1000, Math.min(delay, CHECK_INTERVAL_MS));
  timer = setTimeout(() => {
    timer = null;
    runCheck();
  }, wait);
}

async function runCheck() {
  if (!enabled || checking) return false;
  checking = true;
  let completed = false;
  try {
    const status = await api('GET', '/music/update', null, {timeoutMs: 10000});
    if (!status || status.code !== 0 || !status.data) return false;
    const initial = status.data;
    // Android 壳 / 不支持应用内更新的宿主由壳处理，不走服务端自动检测
    if (initial.mode && initial.mode !== 'self') return false;
    if (initial.state === 'downloading' || initial.state === 'applying') {
      scheduleNext(10 * 60 * 1000);
      return false;
    }
    // 已有可安装的新版本：直接推送并保存
    if (initial.has_update && (initial.state === 'available' || initial.state === 'downloaded')) {
      writeFound(initial);
      if (enabled && typeof onAvailableCb === 'function') onAvailableCb(initial);
      completed = true;
      return true;
    }
    // 别的入口（例如停在版本页时页面自己的自动检查）已经发起检测：
    // 等它跑完再看结果，不能直接跳过，否则启动时不弹窗。
    let data = initial;
    if (data.state !== 'checking') {
      const response = await api('POST', '/music/update/check', {}, {timeoutMs: 10000});
      if (!response || response.code !== 0) return false;
      data = response.data;
    }
    let attempts = 0;
    while (data && data.state === 'checking' && attempts < 40) {
      await sleep(600);
      const poll = await api('GET', '/music/update', null, {timeoutMs: 10000});
      if (poll && poll.code === 0 && poll.data) data = poll.data;
      attempts += 1;
    }
    if (!enabled) { notifyDisabled(); return false; }
    if (data && data.has_update && (data.state === 'available' || data.state === 'downloaded')) {
      writeFound(data);
      if (typeof onAvailableCb === 'function') onAvailableCb(data);
    } else if (data && (data.state === 'up_to_date' || data.state === 'checked')) {
      writeFound(null);
      notifyClear();
    } else {
      // checking 超时或 failed：留给下次重试，不弹错误打扰用户
      return false;
    }
    completed = true;
    return true;
  } catch (error) {
    return false;
  } finally {
    checking = false;
    if (enabled && completed) scheduleNext(CHECK_INTERVAL_MS);
    else if (enabled && !timer) scheduleNext(RETRY_INTERVAL_MS);
  }
}

export function configureUpdateWatch(options = {}) {
  if (typeof options.onAvailable === 'function') onAvailableCb = options.onAvailable;
  if (typeof options.onClear === 'function') onClearCb = options.onClear;
  if (typeof options.onDisabled === 'function') onDisabledCb = options.onDisabled;
  enabled = options.enabled !== false;
  configured = true;
  clearTimer();
  if (!enabled) {
    notifyDisabled();
    return;
  }
  // 上次检测到的新版本先弹出来（离线打开也能提醒），随后实时检测刷新
  const saved = readFound();
  if (saved && typeof onAvailableCb === 'function') {
    try { onAvailableCb(saved); } catch (error) { /* 忽略 */ }
  }
  scheduleNext(STARTUP_DELAY_MS);
}

export function setUpdateWatchEnabled(value, options = {}) {
  const next = value !== false;
  const changed = next !== enabled;
  enabled = next;
  if (!enabled) {
    clearTimer();
    notifyDisabled();
    return;
  }
  if (!configured) return;
  const force = !!(options && options.force) || changed;
  clearTimer();
  if (force) {
    // 重新开启：马上检测一次
    scheduleNext(300);
  } else {
    scheduleNext(CHECK_INTERVAL_MS);
  }
}

export function requestUpdateCheck(force = false) {
  if (!enabled) return Promise.resolve(false);
  clearTimer();
  return runCheck(force);
}
