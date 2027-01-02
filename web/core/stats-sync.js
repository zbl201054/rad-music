// Rad Music - 听歌统计跨设备同步（手机端 ↔ 电脑端）
//
// 链路：
//   * 已连接局域网主机（手机连电脑）：POST /music/lan/client/stats/sync → 主机 /lan/v1/stats/sync
//   * 未连接（本机就是统计中枢，例如桌面）：POST /music/listen-stats/sync
//
// 语义：每次推送本设备的「贡献账本」（见 play-stats.js 的 OWN 账本），服务端按设备分桶
// 幂等合并后返回全量状态，applyRemoteState() 回填本地 —— 两端统计页看到同一份听歌报告。
// 触发时机：启动 2.5s 后拉取一次；每分钟检查脏标记推送；5 分钟兜底拉取；页面隐藏时尽力补推。
import { API_BASE, api } from '../api.js';
import {
  exportListenStatsPayload, applyRemoteState, markStatsSynced, syncDirtyAt,
} from './play-stats.js';

const SYNC_TOGGLE_KEY = 'radmusic.statsSync';   // 'off' = 关闭同步，缺省开启
const SYNC_INFO_KEY = 'radmusic.statsSyncInfo'; // 最近一次同步结果（统计页展示）

let syncing = false;
let timer = null;
let lastSyncAt = 0;
let lastPushedDirtyAt = 0;
// 最近一次选定的同步目标（pagehide 尽力补推时沿用同一通道，否则连着电脑时会把手机数据错推给本机）
let lastTarget = { path: '/music/listen-stats/sync', body: {}, hub: '' };

function syncStore() {
  try { return window.localStorage; } catch (error) { return null; }
}

export function statsSyncEnabled() {
  const ls = syncStore();
  if (!ls) return true;
  try { return ls.getItem(SYNC_TOGGLE_KEY) !== 'off'; } catch (error) { return true; }
}

export function setStatsSyncEnabled(enabled) {
  const ls = syncStore();
  if (!ls) return;
  try { ls.setItem(SYNC_TOGGLE_KEY, enabled ? 'on' : 'off'); } catch (error) { /* 忽略 */ }
}

export function readSyncInfo() {
  const ls = syncStore();
  if (!ls) return null;
  try {
    const raw = JSON.parse(ls.getItem(SYNC_INFO_KEY) || 'null');
    return raw && typeof raw === 'object' ? raw : null;
  } catch (error) { return null; }
}

function writeSyncInfo(info) {
  const ls = syncStore();
  if (!ls) return;
  try { ls.setItem(SYNC_INFO_KEY, JSON.stringify(info)); } catch (error) { /* 忽略 */ }
}

// 选择同步通道：已登录局域网主机 → 经代理推给主机；否则推给本机服务端
async function pickTarget() {
  try {
    const resp = await api('GET', '/music/lan/client/hosts', null, { skipAuthEvent: true, timeoutMs: 4000 });
    const hosts = resp && resp.data && Array.isArray(resp.data.hosts) ? resp.data.hosts : [];
    const host = hosts.find((h) => h && h.authenticated && h.online && h.id) || null;
    if (host) {
      lastTarget = { path: '/music/lan/client/stats/sync', body: { host_id: host.id }, hub: host.name || '局域网主机' };
      return lastTarget;
    }
  } catch (error) { /* 无局域网模块 / 未登录 / 超时：走本机 */ }
  lastTarget = { path: '/music/listen-stats/sync', body: {}, hub: '' };
  return lastTarget;
}

/** 推送本设备贡献并拿回合并状态（force=true 时忽略开关，给统计页「立即同步」用） */
export async function syncListenStats(force = false) {
  if (syncing) return null;
  if (!force && !statsSyncEnabled()) return null;
  if (!/^https?:/i.test(API_BASE)) return null;
  const payload = exportListenStatsPayload();
  if (!payload) return null;
  syncing = true;
  try {
    const target = await pickTarget();
    const resp = await api('POST', target.path, { ...payload, ...(target.body || {}) },
                           { skipAuthEvent: true, timeoutMs: 15000 });
    if (!resp || resp.code !== 0) throw new Error((resp && resp.message) || '同步失败');
    const merged = resp.data;
    if (merged && typeof merged === 'object') applyRemoteState(merged);
    markStatsSynced();
    lastSyncAt = Date.now();
    lastPushedDirtyAt = syncDirtyAt();
    writeSyncInfo({
      at: lastSyncAt,
      device_count: (merged && merged.device_count) || 1,
      devices: (merged && merged.devices) || {},
      hub: target.hub,
      error: '',
    });
    // 通知统计页等视图重绘（启动拉取可能在页面画完之后才回来）
    try { window.dispatchEvent(new CustomEvent('radmusic-stats-synced', { detail: { device_count: (merged && merged.device_count) || 1 } })); } catch (error) { /* 忽略 */ }
    return merged;
  } catch (error) {
    const prev = readSyncInfo() || {};
    writeSyncInfo({ at: prev.at || 0, device_count: prev.device_count || 0, devices: prev.devices || {},
                    hub: prev.hub || '', error: (error && error.message) || '同步失败' });
    return null;
  } finally {
    syncing = false;
  }
}

export function initStatsSync() {
  if (timer) return;
  // 启动拉取：把其它设备（比如电脑上）已同步的统计并进来
  setTimeout(() => { syncListenStats(); }, 2500);
  timer = setInterval(() => {
    if (!statsSyncEnabled()) return;
    const dirty = syncDirtyAt();
    const stale = Date.now() - lastSyncAt > 5 * 60 * 1000;   // 兜底拉取（别的设备可能推了新数据）
    if (dirty !== lastPushedDirtyAt || stale) syncListenStats();
  }, 60 * 1000);
  // 页面隐藏时尽力补推一次（后台 WebView 可能停掉定时器）
  window.addEventListener('pagehide', () => {
    try {
      if (!statsSyncEnabled() || syncDirtyAt() === lastPushedDirtyAt || syncing) return;
      const payload = exportListenStatsPayload();
      if (!payload) return;
      const headers = { 'Content-Type': 'application/json' };
      try {
        const token = window.localStorage.getItem('radmusic.account-token');
        if (token) headers['X-Rad-Account-Token'] = token;
      } catch (error) { /* 忽略 */ }
      fetch(API_BASE + lastTarget.path, {
        method: 'POST',
        keepalive: true,
        headers,
        body: JSON.stringify({ ...payload, ...(lastTarget.body || {}) }),
      }).catch(() => { /* 尽力而为 */ });
    } catch (error) { /* 忽略 */ }
  });
}

export default { initStatsSync, syncListenStats, statsSyncEnabled, setStatsSyncEnabled, readSyncInfo };
