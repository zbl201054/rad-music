// Rad Music - 私人 FM 无限播放引擎
// - 口味来自听歌报告自动推导（core/taste.js），通过 roam + fm=true 调 recommend 插件
// - 播放到队列尾部前自动续下一批；喜欢 / 不感兴趣写回推荐插件反馈
// - 任何其它 playQueue（播放歌单 / 每日推荐 / 曲库）替换了 player.queue 后本模式自动退出
import { api, toast } from '../api.js';
import {
  state, player, playQueue, playItem, renderQueue, togglePlay, next, prev, stop,
  registerQueueExtender,
} from '../app.js';
import { buildTasteProfile } from './taste.js';
import { readRecent } from './play-stats.js';

const FM_BATCH = 18;
const FM_PREFETCH = 3;
const FM_SEEN_MAX = 400;

const fm = {
  active: false,        // 用户进入了私人 FM 模式
  queue: null,          // 属于 FM 的队列数组引用（player.queue 被其它播放替换后即失效）
  starting: false,
  loading: false,
  pendingAdvance: false,
  batch: 0,
  seen: new Set(),
  blocked: new Map(),   // key -> item（点过「不感兴趣」的歌，后续批次不再出现）
  liked: new Set(),
  status: 'idle',       // idle | loading | ready | error
  error: '',
  token: 0,
  extenderBound: false,
};

export function trackKey(item) {
  if (!item) return '';
  return [item.platform || '', item.itemId || item.sha || '', item.title || ''].join(':').toLowerCase();
}

function excludePayload(item) {
  return {
    platform: item.platform || '',
    id: item.itemId || item.sha || '',
    item_id: item.itemId || item.sha || '',
    title: item.title || '',
    artist: item.artist || '',
  };
}

function unwrapPlugin(res) {
  const top = res || {};
  const wrap = top.data || {};
  const result = (wrap && wrap.result !== undefined) ? wrap.result : wrap;
  const hasResult = result && typeof result === 'object' && !Array.isArray(result);
  return { ok: top.code === 0 && hasResult, message: top.message || '', data: hasResult ? result : {} };
}

function toPlayItem(it) {
  const qualities = (Array.isArray(it.qualities) && it.qualities.length)
    ? it.qualities : (it.quality ? [it.quality] : []);
  return {
    key: 'online:' + it.platform + ':' + it.id,
    platform: it.platform,
    itemId: String(it.id),
    sha: it.sha || '',
    title: it.title || '(未知标题)',
    artist: it.artist || (Array.isArray(it.artists) ? it.artists.join(' / ') : '') || '未知艺术家',
    album: it.album || '',
    duration: Number(it.duration || it.duration_seconds || 0) || 0,
    pic: it.pic || '',
    quality: it.quality || null,
    qualities,
    groupKey: '',
    songKey: '',
    sourceLabel: it.source_name || '私人 FM',
    hidden: !it.available,
  };
}

/** 当前是否处于私人 FM 模式（其它播放替换了队列后自动为 false） */
export function isFmActive() {
  return !!(fm.active && fm.queue && fm.queue === player.queue);
}

export function fmSnapshot() {
  return {
    active: isFmActive(),
    loading: fm.loading || fm.starting,
    status: fm.status,
    error: fm.error,
    batch: fm.batch,
    queueLength: isFmActive() ? player.queue.length : 0,
    liked: player.current ? fm.liked.has(trackKey(player.current)) : false,
  };
}

export function currentTasteProfile() {
  return buildTasteProfile({ favoriteArtists: (state.settings && state.settings.favorite_artists) || [] });
}

export function isFmLiked(item = player.current) {
  return !!item && fm.liked.has(trackKey(item));
}

function rememberSeen(keys) {
  keys.forEach((key) => fm.seen.add(key));
  if (fm.seen.size > FM_SEEN_MAX) {
    const keep = Array.from(fm.seen).slice(-Math.floor(FM_SEEN_MAX / 2));
    fm.seen = new Set(keep);
  }
}

function buildExclude() {
  const list = [];
  const seen = new Set();
  const push = (item) => {
    if (!item) return;
    const key = trackKey(item);
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push(excludePayload(item));
  };
  // 当前 FM 队列（含已播与排队中的歌）
  if (isFmActive()) player.queue.forEach(push);
  // 不感兴趣的
  fm.blocked.forEach((item) => push(item));
  // 最近播放（包括其它模式听的歌，避免 FM 一上来就重播）
  try { readRecent().forEach(push); } catch (error) { /* 忽略 */ }
  return list;
}

async function requestBatch() {
  const profile = currentTasteProfile();
  const params = {
    fm: true,               // 走 recommend 已有的 roam 能力兼容正在运行的宿主
    limit: FM_BATCH,
    batch: fm.batch,
    nonce: String(Date.now()),
    profile,
    exclude: buildExclude(),
  };
  const res = await api('POST', '/music/request', { source: 'recommend', op: 'roam', params });
  const r = unwrapPlugin(res);
  if (!r.ok) throw new Error(r.message || '推荐插件没有返回结果');
  const rawItems = Array.isArray(r.data.items) ? r.data.items : [];
  const items = rawItems
    .map(toPlayItem)
    .filter((it) => it && !it.hidden && it.platform && it.itemId && it.title);
  // 插件返回的曲目即使本轮因额度没用上，也记入 seen，避免下一批重复
  rememberSeen(items.map(trackKey));
  return items;
}

function ensureExtender() {
  if (fm.extenderBound) return;
  fm.extenderBound = true;
  registerQueueExtender((info) => {
    if (!isFmActive()) return false;
    const reason = info && info.reason;
    const atEnd = player.index >= player.queue.length - 1;
    if (reason === 'next' || reason === 'ended') {
      if (atEnd) {
        fm.pendingAdvance = true;
        refillFm();
      }
      return true;
    }
    const remaining = player.queue.length - 1 - player.index;
    if (remaining <= FM_PREFETCH) refillFm();
    return true;
  });
}

/** 向队列尾部追加一批 FM 曲目；返回追加数量 */
export async function refillFm({ force = false } = {}) {
  if (!isFmActive() || fm.loading) return 0;
  if (!force) {
    const remaining = player.queue.length - 1 - player.index;
    if (remaining > FM_PREFETCH) return 0;
  }
  fm.loading = true;
  fm.error = '';
  fm.status = fm.queue.length ? 'ready' : 'loading';
  const token = fm.token;
  const queueRef = fm.queue;
  try {
    const items = await requestBatch();
    // 等待期间用户切到了别的队列 / 开启了新会话：丢弃这批结果
    if (token !== fm.token || fm.queue !== queueRef || queueRef !== player.queue) return 0;
    if (!items.length) {
      fm.pendingAdvance = false;
      fm.error = '暂时没有更多合口味的新歌了';
      fm.status = 'ready';
      return 0;
    }
    const oldLen = queueRef.length;
    const shouldAdvance = fm.pendingAdvance
      && player.index === oldLen - 1
      && player.current
      && queueRef[player.index] === player.current;
    fm.pendingAdvance = false;
    queueRef.push(...items);
    fm.batch += 1;
    fm.status = 'ready';
    renderQueue();
    if (shouldAdvance && queueRef[oldLen]) {
      player.index = oldLen;
      playItem(queueRef[oldLen]);
    }
    return items.length;
  } catch (error) {
    if (fm.queue === queueRef) {
      fm.pendingAdvance = false;
      fm.error = (error && error.message) || '私人 FM 暂时不可用';
      fm.status = fm.queue.length ? 'ready' : 'error';
    }
    return 0;
  } finally {
    fm.loading = false;
  }
}

/** 进入私人 FM：若已在 FM 模式则继续播放，否则取第一批新歌开始播放 */
export async function startFm() {
  ensureExtender();
  if (isFmActive() && player.current) {
    if (!player.playing) togglePlay();
    return true;
  }
  const token = ++fm.token;
  fm.active = true;
  fm.starting = true;
  fm.loading = false;
  fm.pendingAdvance = false;
  fm.queue = null;
  fm.batch = 0;
  fm.seen.clear();
  fm.blocked.clear();
  fm.status = 'loading';
  fm.error = '';
  const queueBefore = player.queue;
  try {
    const items = await requestBatch();
    if (token !== fm.token || player.queue !== queueBefore || !fm.active) return false;
    if (!items.length) {
      fm.starting = false;
      fm.status = 'error';
      fm.error = '暂时没有可用的推荐曲目（请检查音源插件是否已启动）';
      return false;
    }
    playQueue(items, 0);
    // playQueue 会重建 player.queue 数组；同步引用以便 extender 识别为 FM 队列
    fm.queue = player.queue;
    fm.batch = 1;
    fm.starting = false;
    fm.status = 'ready';
    return true;
  } catch (error) {
    if (token === fm.token) {
      fm.starting = false;
      fm.status = 'error';
      fm.error = (error && error.message) || '私人 FM 暂时不可用';
    }
    return false;
  }
}

/** 页面播放/暂停按钮 */
export async function fmToggle() {
  if (!isFmActive() || !player.current) {
    return startFm();
  }
  togglePlay();
  return true;
}

/** 下一首：在队尾时先续批再播，避免 FM 回绕到第一首 */
export async function fmNext() {
  if (!isFmActive()) return startFm();
  if (player.index >= player.queue.length - 1) {
    fm.pendingAdvance = true;
    const added = await refillFm({ force: true });
    if (!added) {
      fm.pendingAdvance = false;
      toast(fm.error || '暂时没有更多歌曲了', 'error');
    }
    return true;
  }
  next();
  return true;
}

export function fmPrev() {
  if (!isFmActive()) return;
  prev();
}

async function sendFeedback(action, item) {
  if (!item) return;
  try {
    await api('POST', '/music/request', {
      source: 'recommend',
      op: 'feedback',
      params: {
        action,
        track: {
          platform: item.platform,
          item_id: item.itemId || '',
          title: item.title || '',
          artist: item.artist || '',
          sha: item.sha || '',
        },
      },
    });
  } catch (error) { /* 反馈失败不影响播放 */ }
}

/** 喜欢当前 FM 曲目（写回推荐反馈，后续批次更偏向这类歌） */
export function fmLikeCurrent() {
  const item = player.current;
  if (!isFmActive() || !item) return false;
  const key = trackKey(item);
  if (fm.liked.has(key)) {
    toast('已经喜欢过这首了', 'info');
    return true;
  }
  fm.liked.add(key);
  sendFeedback('like', item);
  toast('已喜欢，私人 FM 会多放类似的歌', 'ok');
  return true;
}

/** 不感兴趣：写回 dislike、从队列里移除并立刻切到下一首（必要时续批） */
export async function fmDislikeCurrent() {
  const item = player.current;
  if (!isFmActive() || !item) return;
  const key = trackKey(item);
  fm.blocked.set(key, item);
  sendFeedback('dislike', item);
  const queue = player.queue;
  let index = player.index;
  if (index >= 0 && queue[index] === item) queue.splice(index, 1);
  // 删掉的是队尾（或队列被清空）：先续一批新歌
  if (index >= queue.length) {
    fm.pendingAdvance = false;
    const added = await refillFm({ force: true });
    if (!added && queue.length === 0) {
      fm.status = 'error';
      fm.error = fm.error || '暂时没有更多可播放的推荐了';
      stop();
      renderQueue();
      return;
    }
    if (index >= queue.length) index = queue.length - 1;
  }
  if (index < 0 || index >= queue.length) {
    renderQueue();
    return;
  }
  player.index = index;
  renderQueue();
  await playItem(queue[index]);
  refillFm();
}

/** 退出 FM 模式（例如用户播放别的队列后调用；playQueue 替换队列本身也会自然退出） */
export function deactivateFm() {
  fm.token += 1;
  fm.active = false;
  fm.queue = null;
  fm.starting = false;
  fm.loading = false;
  fm.pendingAdvance = false;
  fm.status = 'idle';
  fm.error = '';
}
