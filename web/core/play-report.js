// 外链音乐（网易云 / 哔哩哔哩）听歌记录自动上报
// 播放真正开始后发 start（网易云写入「最近播放」/ 哔哩哔哩写入历史记录），
// 播放结束或切歌时发 finish（网易云累计「听歌排行」时长 / 哔哩哔哩更新观看进度）。
// 是否开启由设置项 play_record_upload 控制（默认开启，可在设置 → 播放体验关闭）。
import { api } from '../api.js';

const REPORT_PLATFORMS = new Set(['netease', 'bilibili']);
let active = null;

function eligible(item, enabled) {
  return enabled !== false && !!item && REPORT_PLATFORMS.has(item.platform) && !!item.itemId;
}

function send(entry, phase, seconds) {
  if (!entry || !REPORT_PLATFORMS.has(entry.platform) || !entry.itemId) return;
  // 上报是旁路行为：失败静默忽略，不能影响播放
  api('POST', '/music/request', {
    source: entry.platform,
    op: 'report_play',
    params: {
      id: String(entry.itemId),
      phase,
      seconds: Math.max(0, Math.round(Number(seconds) || 0)),
      time: Math.max(0, Math.round(Number(seconds) || 0)),
      duration: Math.max(0, Math.round(Number(entry.duration) || 0))
    }
  }).catch(() => {});
}

/** 播放真正开始（audio.play 成功）时调用 */
export function noteReportStarted(item, enabled) {
  if (!eligible(item, enabled)) {
    active = null;
    return false;
  }
  active = {
    platform: item.platform,
    itemId: String(item.itemId),
    title: item.title || '',
    duration: Number(item.duration) || 0,
    seconds: 0
  };
  send(active, 'start', 1);
  return true;
}

/** 自然播放时累计真实收听秒数（由 trackListenProgress 的增量调用） */
export function noteReportProgress(delta) {
  const add = Number(delta) || 0;
  if (active && add > 0) active.seconds += add;
}

/** 播完 / 切歌 / 离开页面：结算本轮收听时长 */
export function finishPlayReport() {
  if (!active) return false;
  const entry = active;
  active = null;
  let seconds = entry.seconds;
  if (entry.duration > 0 && seconds > entry.duration) seconds = entry.duration;
  if (seconds >= 1) send(entry, 'finish', Math.max(1, Math.round(seconds)));
  return true;
}

/** 关闭自动上报时清掉当前轮次状态，避免重新开启后串到上一首 */
export function cancelPlayReport() {
  active = null;
}
