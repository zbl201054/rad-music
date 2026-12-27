// 自动检测更新 + 新版本推送（仅服务端自带更新流程 mode=self 生效）
// 启动时与后台定时调用 /music/update/check，有可用新版本时回调 onAvailable(data)。
// 开关来自设置项 update_auto_check（默认开启），订阅档位由后端按 update_channel 累积判定。
import { api } from '../api.js';

const LAST_ATTEMPT_KEY = 'radmusic.updateAutoCheckAt';
const LAST_FOUND_KEY = 'radmusic.updateLastFound';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;   // 后台定时：6 小时
const STARTUP_COOLDOWN_MS = 15 * 60 * 1000;      // 刷新/重启防抖：15 分钟

let configured = false;
let enabled = true;
let checking = false;
let timer = null;
let onAvailableCb = null;
let onDisabledCb = null;

function readNumber(key) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch (error) { return 0; }
}

function writeNumber(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (error) { /* 忽略 */ }
}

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
      latest: data.latest || '',
      tag: data.tag || '',
      channel: data.channel || 'release',
      notes: String(data.notes || '').slice(0, 300),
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

function scheduleNext(delay) {
  clearTimer();
  if (!enabled) return;
  const wait = Math.max(1000, Math.min(delay, CHECK_INTERVAL_MS));
  timer = setTimeout(() => {
    timer = null;
    runCheck(false);
  }, wait);
}

async function runCheck(force) {
  if (!enabled || checking) return false;
  if (!force) {
    const last = readNumber(LAST_ATTEMPT_KEY);
    if (last && Date.now() - last < STARTUP_COOLDOWN_MS) {
      const saved = readFound();
      if (saved && typeof onAvailableCb === 'function') {
        try { onAvailableCb(saved); } catch (error) { /* 忽略 */ }
      }
      scheduleNext(CHECK_INTERVAL_MS - (Date.now() - last));
      return false;
    }
  }
  checking = true;
  try {
    const status = await api('GET', '/music/update', null, {timeoutMs: 10000});
    if (!status || status.code !== 0 || !status.data) return false;
    const initial = status.data;
    // Android 壳 / 不支持应用内更新的宿主由壳处理，不走服务端自动检测
    if (initial.mode && initial.mode !== 'self') return false;
    if (initial.state === 'checking' || initial.state === 'downloading' || initial.state === 'applying') {
      scheduleNext(10 * 60 * 1000);
      return false;
    }
    // 已有可安装的新版本：直接推送并保存
    if (initial.has_update && (initial.state === 'available' || initial.state === 'downloaded')) {
      writeFound(initial);
      if (typeof onAvailableCb === 'function') onAvailableCb(initial);
      scheduleNext(CHECK_INTERVAL_MS);
      return true;
    }
    const response = await api('POST', '/music/update/check', {}, {timeoutMs: 10000});
    if (!response || response.code !== 0) return false;
    let data = response.data;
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
    }
    return true;
  } catch (error) {
    return false;
  } finally {
    checking = false;
    writeNumber(LAST_ATTEMPT_KEY, Date.now());
    if (enabled) scheduleNext(CHECK_INTERVAL_MS);
  }
}

export function configureUpdateWatch(options = {}) {
  if (typeof options.onAvailable === 'function') onAvailableCb = options.onAvailable;
  if (typeof options.onDisabled === 'function') onDisabledCb = options.onDisabled;
  enabled = options.enabled !== false;
  configured = true;
  clearTimer();
  if (!enabled) {
    notifyDisabled();
    return;
  }
  const saved = readFound();
  if (saved && typeof onAvailableCb === 'function') {
    try { onAvailableCb(saved); } catch (error) { /* 忽略 */ }
  }
  const last = readNumber(LAST_ATTEMPT_KEY);
  const stale = !last || Date.now() - last >= STARTUP_COOLDOWN_MS;
  if (stale) {
    scheduleNext(2500);
  } else {
    scheduleNext(Math.max(60000, STARTUP_COOLDOWN_MS - (Date.now() - last)));
  }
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
    // 重新开启：忽略防抖，马上检测一次
    lastAttemptReset();
    scheduleNext(300);
  } else {
    scheduleNext(CHECK_INTERVAL_MS);
  }
}

function lastAttemptReset() {
  try { localStorage.removeItem(LAST_ATTEMPT_KEY); } catch (error) { /* 忽略 */ }
}

export function requestUpdateCheck(force = false) {
  if (!enabled) return Promise.resolve(false);
  clearTimer();
  return runCheck(force);
}
