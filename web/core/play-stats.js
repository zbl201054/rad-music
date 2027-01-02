// 本地听歌统计与最近播放（只存在 localStorage，不上传）
// 统计页（#stats）、主页「最近听过」「本周听了」卡片、最近播放页（#recent）共用这里的记录。
const RECENT_KEY = 'radmusic.recentPlayed';
const STATS_KEY = 'radmusic.listenStats';
const OWN_KEY = 'radmusic.statsOwn';          // 本设备的贡献账本（跨设备同步用）
const DIRTY_KEY = 'radmusic.statsDirtyAt';    // 最近一次统计变化的时间戳（触发推送）
const RESET_KEY = 'radmusic.statsResetAt';    // 本端清空统计的标记（同步时让服务端移除本设备贡献）
const DEVICE_KEY = 'radmusic.deviceId';       // 本设备的稳定同步标识
const RECENT_MAX = 30;
const HISTORY_MAX_DAYS = 180;
const TRACK_MAX = 60;
const ARTIST_MAX = 80;
const SOURCE_MAX = 12;
const PIC_MAX = 2048;

function store() {
  try { return window.localStorage; } catch (error) { return null; }
}

function readJson(key, fallback) {
  const ls = store();
  if (!ls) return fallback;
  try {
    const raw = JSON.parse(ls.getItem(key) || 'null');
    return raw == null ? fallback : raw;
  } catch (error) { return fallback; }
}

function writeJson(key, value) {
  const ls = store();
  if (!ls) return;
  try { ls.setItem(key, JSON.stringify(value)); } catch (error) { /* 配额满 / 隐私模式忽略 */ }
}

function clampNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function round1(value) { return Math.round((Number(value) || 0) * 10) / 10; }

function trimText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// 音源统计按显示名分桶；但有些播放路径会把平台 id（netease / bilibili）写进 sourceLabel，
// 不归一会把同一个音源拆成「网易云音乐」和「netease」两条记录。
const SOURCE_LABELS = {netease: '网易云音乐', bilibili: '哔哩哔哩', local: '本地'};
function normalizeSourceLabel(label) {
  const clean = trimText(label, 32);
  if (!clean) return '';
  return SOURCE_LABELS[clean.toLowerCase()] || clean;
}

/** 本地日期键 YYYY-MM-DD */
export function dayKey(date = new Date()) {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function parseDayKey(key) {
  const parts = String(key || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

/** 本周一的日期字符串（YYYY-MM-DD），作为周统计的桶 */
export function weekKey(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const offset = (d.getDay() + 6) % 7; // 周一 = 0
  d.setDate(d.getDate() - offset);
  return dayKey(d);
}

export function dayIndex(date = new Date()) { return (date.getDay() + 6) % 7; }

export function emptyStats(date = new Date()) {
  return {
    v: 2,
    week: weekKey(date),
    seconds: 0,
    plays: 0,
    days: [0, 0, 0, 0, 0, 0, 0],
    totalSeconds: 0,
    totalPlays: 0,
    history: {},
    tracks: {},
    artists: {},
    sources: {},
  };
}

// 兼容旧版字段：{week, seconds, plays, days}（没有 v / history / tracks）
function sanitizeState(raw, date) {
  const base = emptyStats(date);
  if (!raw || typeof raw !== 'object') return base;

  if (raw.v !== 2) {
    // 旧格式迁移：旧数据只有当前周的秒数 / 次数 / 7 天分布，全部视作累计值
    const seconds = round1(clampNum(raw.seconds));
    const plays = Math.floor(clampNum(raw.plays));
    const days = Array.isArray(raw.days) && raw.days.length === 7
      ? raw.days.map((n) => round1(clampNum(n)))
      : [0, 0, 0, 0, 0, 0, 0];
    base.totalSeconds = seconds;
    base.totalPlays = plays;
    base.week = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.week || '')) ? raw.week : base.week;
    if (raw.week === base.week) {
      base.seconds = seconds;
      base.plays = plays;
      base.days = days;
    }
    const monday = parseDayKey(raw.week);
    if (monday) {
      days.forEach((sec, i) => {
        if (sec <= 0) return;
        const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        base.history[dayKey(d)] = { seconds: sec, plays: 0 };
      });
    }
    return base;
  }

  base.totalSeconds = round1(clampNum(raw.totalSeconds));
  base.totalPlays = Math.floor(clampNum(raw.totalPlays));
  if (raw.week === base.week) {
    base.seconds = round1(clampNum(raw.seconds));
    base.plays = Math.floor(clampNum(raw.plays));
    if (Array.isArray(raw.days) && raw.days.length === 7) base.days = raw.days.map((n) => round1(clampNum(n)));
  }

  if (raw.history && typeof raw.history === 'object') {
    for (const [key, value] of Object.entries(raw.history)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !value || typeof value !== 'object') continue;
      const seconds = round1(clampNum(value.seconds));
      const plays = Math.floor(clampNum(value.plays));
      if (seconds > 0 || plays > 0) base.history[key] = { seconds, plays };
    }
  }
  if (raw.tracks && typeof raw.tracks === 'object') {
    for (const [key, value] of Object.entries(raw.tracks)) {
      if (!value || typeof value !== 'object') continue;
      const title = trimText(value.title, 120);
      if (!title) continue;
      base.tracks[key] = {
        title,
        artist: trimText(value.artist, 120),
        pic: trimText(value.pic, PIC_MAX),
        platform: trimText(value.platform, 32),
        itemId: trimText(value.itemId, 120),
        sha: trimText(value.sha, 80),
        duration: Math.max(0, Math.round(clampNum(value.duration))),
        quality: trimText(value.quality, 32) || null,
        sourceLabel: normalizeSourceLabel(value.sourceLabel),
        plays: Math.floor(clampNum(value.plays)),
        seconds: round1(clampNum(value.seconds)),
      };
    }
  }
  if (raw.artists && typeof raw.artists === 'object') {
    for (const [name, value] of Object.entries(raw.artists)) {
      const clean = trimText(name, 60);
      if (!clean || !value || typeof value !== 'object') continue;
      base.artists[clean] = { plays: Math.floor(clampNum(value.plays)), seconds: round1(clampNum(value.seconds)) };
    }
  }
  if (raw.sources && typeof raw.sources === 'object') {
    for (const [label, value] of Object.entries(raw.sources)) {
      const clean = normalizeSourceLabel(label);
      if (!clean || !value || typeof value !== 'object') continue;
      const plays = Math.floor(clampNum(value.plays));
      const seconds = round1(clampNum(value.seconds));
      const merged = base.sources[clean] || (base.sources[clean] = { plays: 0, seconds: 0 });
      merged.plays += plays;
      merged.seconds = round1(merged.seconds + seconds);
    }
  }
  return base;
}

function loadState(date = new Date()) {
  return sanitizeState(readJson(STATS_KEY, null), date);
}

function pruneMap(map, max, weightOf) {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => weightOf(map[b]) - weightOf(map[a]));
  for (const key of keys.slice(max)) delete map[key];
}

function saveState(state) {
  // 历史只保留最近 180 天；排行只保留前 N 条，避免 localStorage 无限膨胀
  const historyKeys = Object.keys(state.history).sort();
  if (historyKeys.length > HISTORY_MAX_DAYS) {
    for (const key of historyKeys.slice(0, historyKeys.length - HISTORY_MAX_DAYS)) delete state.history[key];
  }
  const weight = (entry) => (Number(entry && entry.plays) || 0) * 90 + (Number(entry && entry.seconds) || 0);
  pruneMap(state.tracks, TRACK_MAX, weight);
  pruneMap(state.artists, ARTIST_MAX, weight);
  pruneMap(state.sources, SOURCE_MAX, weight);
  writeJson(STATS_KEY, state);
  return state;
}

/** 读取归一化后的完整统计（含本周字段 seconds/plays/days，供主页卡片沿用） */
export function readListenStats(date = new Date()) {
  return loadState(date);
}

function ensureDay(state, date) {
  const key = dayKey(date);
  if (!state.history[key]) state.history[key] = { seconds: 0, plays: 0 };
  return state.history[key];
}

function splitArtists(artist) {
  const out = [];
  String(artist || '').split(/\s*(?:\/|、|,|，|&|＆|;|；|\bfeat\.?|\bft\.?)\s*/i).forEach((part) => {
    const name = trimText(part, 60);
    if (!name || name === '未知艺术家' || name === '未知歌手' || name === '佚名') return;
    if (!out.includes(name)) out.push(name);
  });
  return out.slice(0, 6);
}

function sourceOf(item) {
  const explicit = normalizeSourceLabel(item && item.sourceLabel);
  if (explicit) return explicit;
  if (item && item.platform === 'local') return '本地';
  return normalizeSourceLabel(item && item.platform) || '在线';
}

function ensureTrack(state, item) {
  const key = itemKey(item);
  let entry = state.tracks[key];
  if (!entry) {
    entry = {
      title: trimText(item.title || item.name || '(未知标题)', 120),
      artist: trimText(item.artist || '', 120),
      pic: trimText(item.pic || '', PIC_MAX),
      platform: trimText(item.platform || '', 32),
      itemId: trimText(item.itemId || '', 120),
      sha: trimText(item.sha || '', 80),
      duration: Math.max(0, Math.round(Number(item.duration) || 0)),
      quality: item.quality ? trimText(item.quality, 32) : null,
      sourceLabel: normalizeSourceLabel(item.sourceLabel),
      plays: 0,
      seconds: 0,
    };
    state.tracks[key] = entry;
  } else {
    // 元数据可能变（例如封面补全）：每次播放时用最新值刷新
    if (item.title || item.name) entry.title = trimText(item.title || item.name, 120);
    if (item.artist) entry.artist = trimText(item.artist, 120);
    if (item.pic) entry.pic = trimText(item.pic, PIC_MAX);
    if (item.platform) entry.platform = trimText(item.platform, 32);
    if (item.itemId) entry.itemId = trimText(item.itemId, 120);
    if (item.sha) entry.sha = trimText(item.sha, 80);
    if (Number(item.duration) > 0) entry.duration = Math.round(Number(item.duration));
    if (item.quality) entry.quality = trimText(item.quality, 32);
    if (item.sourceLabel) entry.sourceLabel = normalizeSourceLabel(item.sourceLabel);
  }
  return entry;
}

function bumpArtists(state, item, { plays = 0, seconds = 0 }) {
  for (const name of splitArtists(item && item.artist)) {
    const entry = state.artists[name] || (state.artists[name] = { plays: 0, seconds: 0 });
    entry.plays += plays;
    entry.seconds = round1(entry.seconds + seconds);
  }
}

function bumpSource(state, item, { plays = 0, seconds = 0 }) {
  const label = sourceOf(item);
  if (!label) return;
  const entry = state.sources[label] || (state.sources[label] = { plays: 0, seconds: 0 });
  entry.plays += plays;
  entry.seconds = round1(entry.seconds + seconds);
}

/** 记录实际播放时长（秒）；item 可选，用于累计单曲 / 歌手 / 音源时长 */
export function noteListenDelta(seconds, item = null, date = new Date()) {
  const add = Number(seconds) || 0;
  if (add <= 0 || add > 60) return loadState(date);
  const state = loadState(date);
  const day = ensureDay(state, date);
  state.seconds = round1(state.seconds + add);
  state.days[dayIndex(date)] = round1(state.days[dayIndex(date)] + add);
  state.totalSeconds = round1(state.totalSeconds + add);
  day.seconds = round1(day.seconds + add);
  if (item && typeof item === 'object') {
    const track = ensureTrack(state, item);
    track.seconds = round1(track.seconds + add);
    bumpArtists(state, item, { seconds: add });
    bumpSource(state, item, { seconds: add });
    bumpOwn(item, date, { seconds: add });
  } else {
    bumpOwn(null, date, { seconds: add });
  }
  saveState(state);
  return state;
}

/** 记录一首歌开始播放（次数）；item 可选，用于单曲 / 歌手 / 音源计数 */
export function notePlayStarted(item = null, date = new Date()) {
  const state = loadState(date);
  const day = ensureDay(state, date);
  state.plays += 1;
  state.totalPlays += 1;
  day.plays += 1;
  if (item && typeof item === 'object') {
    ensureTrack(state, item).plays += 1;
    bumpArtists(state, item, { plays: 1 });
    bumpSource(state, item, { plays: 1 });
    bumpOwn(item, date, { plays: 1 });
  } else {
    bumpOwn(null, date, { plays: 1 });
  }
  saveState(state);
  return state;
}

export function clearListenStats(date = new Date()) {
  const state = emptyStats(date);
  writeJson(STATS_KEY, state);
  // 跨设备同步：本设备的贡献一并清零，下次同步带 reset 标记让服务端移除
  writeJson(OWN_KEY, emptyOwn());
  touchDirty();
  const ls = syncStore();
  if (ls) {
    try { ls.setItem(RESET_KEY, String(date.getTime())); } catch (error) { /* 忽略 */ }
  }
  return state;
}

// ---------------------------------------------------------------- 汇总（统计页直接消费）
const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'];

export function summarizeListenStats(date = new Date()) {
  const state = loadState(date);
  const history = state.history;
  const today = history[dayKey(date)] || { seconds: 0, plays: 0 };

  const last30 = [];
  let monthSeconds = 0;
  for (let i = 29; i >= 0; i--) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() - i);
    const entry = history[dayKey(d)] || { seconds: 0, plays: 0 };
    const seconds = round1(clampNum(entry.seconds));
    const plays = Math.floor(clampNum(entry.plays));
    monthSeconds = round1(monthSeconds + seconds);
    last30.push({ key: dayKey(d), month: d.getMonth() + 1, day: d.getDate(), weekday: WEEKDAY_SHORT[d.getDay()], seconds, plays });
  }
  const last7 = last30.slice(-7).map((entry, index) => ({
    ...entry,
    isToday: index === 6,
    label: index === 6 ? '今天' : '周' + entry.weekday,
  }));

  const activeDays7 = last7.filter((entry) => entry.seconds > 0).length;

  // 连续听歌天数：从今天（今天还没听则从昨天）往前数秒数 > 0 的天
  let streakDays = 0;
  for (let i = 0; i < 365; i++) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() - i);
    const entry = history[dayKey(d)];
    const sec = entry ? clampNum(entry.seconds) : 0;
    if (sec > 0) { streakDays += 1; continue; }
    if (i === 0) continue; // 今天还没听不算中断
    break;
  }

  const ranked = (a, b) => ((b.plays || 0) * 90 + (b.seconds || 0)) - ((a.plays || 0) * 90 + (a.seconds || 0));
  const topTracks = Object.values(state.tracks)
    .filter((entry) => entry && entry.title)
    .sort(ranked)
    .slice(0, 12);
  const topArtists = Object.entries(state.artists)
    .map(([name, entry]) => ({ name, plays: entry.plays || 0, seconds: entry.seconds || 0 }))
    .sort(ranked)
    .slice(0, 10);
  const sources = Object.entries(state.sources)
    .map(([label, entry]) => ({
      label,
      plays: entry.plays || 0,
      seconds: entry.seconds || 0,
      share: state.totalSeconds > 0 ? entry.seconds / state.totalSeconds : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 6);

  return {
    ...state,
    todaySeconds: round1(clampNum(today.seconds)),
    todayPlays: Math.floor(clampNum(today.plays)),
    monthSeconds,
    last7,
    last30,
    activeDays7,
    streakDays,
    topTracks,
    topArtists,
    sources,
    hasData: state.totalPlays > 0 || state.totalSeconds > 0,
  };
}

// ---------------------------------------------------------------- 最近播放
function itemKey(it) {
  return [it.platform || '', it.itemId || '', it.sha || '', it.title || ''].join('|');
}

export function readRecent() {
  const raw = readJson(RECENT_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((it) => it && typeof it === 'object' && (it.title || it.name)).slice(0, RECENT_MAX);
}

export function clearRecent() {
  writeJson(RECENT_KEY, []);
  return [];
}

export function noteTrackStart(item, date = new Date()) {
  if (!item || typeof item !== 'object') return readRecent();
  const title = item.title || item.name || '';
  if (!title) return readRecent();
  const entry = {
    key: itemKey(item),
    platform: item.platform || 'local',
    itemId: String(item.itemId || ''),
    sha: item.sha || '',
    title,
    artist: item.artist || '',
    album: item.album || '',
    pic: item.pic || '',
    duration: Number(item.duration) || 0,
    quality: item.quality || null,
    qualities: Array.isArray(item.qualities) ? item.qualities : [],
    sourceLabel: item.sourceLabel || '',
    playedAt: date.getTime(),
  };
  const list = readRecent().filter((it) => it.key !== entry.key);
  list.unshift(entry);
  const trimmed = list.slice(0, RECENT_MAX);
  writeJson(RECENT_KEY, trimmed);
  touchDirty();
  return trimmed;
}

/** 把最近播放记录还原成播放引擎条目 */
export function recentToPlayItem(entry) {
  return {
    key: 'recent:' + entry.key,
    platform: entry.platform,
    itemId: entry.itemId,
    sha: entry.sha,
    title: entry.title,
    artist: entry.artist || '未知艺术家',
    album: entry.album || '',
    duration: entry.duration || 0,
    pic: entry.pic || '',
    quality: entry.quality || null,
    qualities: Array.isArray(entry.qualities) ? entry.qualities : [],
    groupKey: '',
    songKey: '',
    sourceLabel: entry.sourceLabel || '',
    hidden: false,
  };
}

/** 把统计排行里的单曲记录还原成可播放条目（缺少可播放标识时返回 null） */
export function statTrackToPlayItem(entry) {
  if (!entry || !entry.title) return null;
  if (!entry.platform || (!entry.itemId && !entry.sha)) return null;
  return {
    key: 'stat:' + [entry.platform, entry.itemId, entry.sha, entry.title].join('|'),
    platform: entry.platform,
    itemId: entry.itemId || '',
    sha: entry.sha || '',
    title: entry.title,
    artist: entry.artist || '未知艺术家',
    album: '',
    duration: Number(entry.duration) || 0,
    pic: entry.pic || '',
    quality: entry.quality || null,
    qualities: entry.quality ? [entry.quality] : [],
    groupKey: '',
    songKey: '',
    sourceLabel: entry.sourceLabel || '',
    hidden: false,
  };
}

// ---------------------------------------------------------------- 跨设备同步（手机端 ↔ 电脑端）
// 每台设备维护一份「自己的贡献」账本（OWN_KEY）：同步时整体推给服务端，
// 服务端按 device_id 分桶替换（幂等，重复推送不会翻倍），再返回合并后的全量状态，
// 由 applyRemoteState() 回填本地 —— 两端统计页看到的是同一份听歌报告。

function syncStore() {
  try { return window.localStorage; } catch (error) { return null; }
}

function emptyOwn() {
  return { days: {}, tracks: {}, artists: {}, sources: {} };
}

/** 本设备的稳定同步标识（浏览器 / WebView 内随机生成一次并持久化） */
export function getDeviceId() {
  const ls = syncStore();
  if (!ls) return 'web-unknown';
  try {
    let id = ls.getItem(DEVICE_KEY);
    if (!id) {
      id = 'web-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      ls.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch (error) { return 'web-unknown'; }
}

/** 设备展示名（同步状态里区分手机 / 电脑） */
export function deviceLabel() {
  try {
    if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || '')) return '手机端';
  } catch (error) { /* 忽略 */ }
  return '电脑端';
}

function touchDirty() {
  const ls = syncStore();
  if (!ls) return;
  try { ls.setItem(DIRTY_KEY, String(Date.now())); } catch (error) { /* 忽略 */ }
}

/** 最近一次统计变化的时间戳（stats-sync 用它判断有没有新数据要推） */
export function syncDirtyAt() {
  const ls = syncStore();
  if (!ls) return 0;
  try { return Number(ls.getItem(DIRTY_KEY)) || 0; } catch (error) { return 0; }
}

function loadOwn() {
  const raw = readJson(OWN_KEY, null);
  const own = emptyOwn();
  if (!raw || typeof raw !== 'object') return own;
  for (const bucket of ['days', 'tracks', 'artists', 'sources']) {
    const source = raw[bucket];
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source)) {
      if (!key || !value || typeof value !== 'object') continue;
      own[bucket][String(key).slice(0, 400)] = {
        plays: Math.floor(clampNum(value.plays)),
        seconds: round1(clampNum(value.seconds)),
      };
    }
  }
  return own;
}

function saveOwn(own) {
  // 账本也做裁剪，避免长期使用后同步载荷无限膨胀（服务端还有一道上限）
  const weight = (entry) => (Number(entry && entry.plays) || 0) * 90 + (Number(entry && entry.seconds) || 0);
  pruneMap(own.tracks, 120, weight);
  pruneMap(own.artists, 200, weight);
  pruneMap(own.sources, 24, weight);
  const historyKeys = Object.keys(own.days).sort();
  if (historyKeys.length > 200) {
    for (const key of historyKeys.slice(0, historyKeys.length - 200)) delete own.days[key];
  }
  writeJson(OWN_KEY, own);
}

function trackMetaOf(item) {
  const it = item || {};
  return {
    title: trimText(it.title || it.name || '(未知标题)', 120),
    artist: trimText(it.artist || '', 120),
    pic: trimText(it.pic || '', PIC_MAX),
    platform: trimText(it.platform || '', 32),
    itemId: trimText(it.itemId || '', 120),
    sha: trimText(it.sha || '', 80),
    duration: Math.max(0, Math.round(Number(it.duration) || 0)),
    quality: it.quality ? trimText(it.quality, 32) : null,
    sourceLabel: normalizeSourceLabel(it.sourceLabel),
  };
}

// 首次同步前的一次性迁移：把已有本地统计整体视为本设备的贡献
function ensureOwn(date) {
  const existing = readJson(OWN_KEY, null);
  if (existing && typeof existing === 'object') return loadOwn();
  const own = emptyOwn();
  const state = loadState(date);
  for (const [key, value] of Object.entries(state.history)) {
    if (value.seconds > 0 || value.plays > 0) own.days[key] = { plays: value.plays, seconds: value.seconds };
  }
  for (const [key, value] of Object.entries(state.tracks)) {
    own.tracks[key] = { ...trackMetaOf(value), plays: value.plays, seconds: value.seconds };
  }
  for (const [key, value] of Object.entries(state.artists)) {
    own.artists[key] = { plays: value.plays, seconds: value.seconds };
  }
  for (const [key, value] of Object.entries(state.sources)) {
    own.sources[key] = { plays: value.plays, seconds: value.seconds };
  }
  saveOwn(own);
  return own;
}

// 累计本设备的贡献（与本地统计 L 同步增长）
function bumpOwn(item, date, { plays = 0, seconds = 0 } = {}) {
  if (!plays && !seconds) return;
  const own = ensureOwn(date);
  const dk = dayKey(date);
  const day = own.days[dk] || (own.days[dk] = { plays: 0, seconds: 0 });
  day.plays += plays;
  day.seconds = round1(day.seconds + seconds);
  if (item && typeof item === 'object') {
    const tk = itemKey(item);
    const track = own.tracks[tk] || (own.tracks[tk] = { plays: 0, seconds: 0 });
    track.plays += plays;
    track.seconds = round1(track.seconds + seconds);
    Object.assign(track, trackMetaOf(item));   // 元数据随时刷新（封面补全等）
    for (const name of splitArtists(item.artist)) {
      const artist = own.artists[name] || (own.artists[name] = { plays: 0, seconds: 0 });
      artist.plays += plays;
      artist.seconds = round1(artist.seconds + seconds);
    }
    const label = sourceOf(item);
    if (label) {
      const source = own.sources[label] || (own.sources[label] = { plays: 0, seconds: 0 });
      source.plays += plays;
      source.seconds = round1(source.seconds + seconds);
    }
  }
  saveOwn(own);
  touchDirty();
}

/** 组装同步推送载荷（本设备的贡献 + 最近播放；stats-sync.js 消费） */
export function exportListenStatsPayload(date = new Date()) {
  const own = ensureOwn(date);
  const payload = {
    device_id: getDeviceId(),
    device_name: deviceLabel(),
    days: own.days,
    tracks: own.tracks,
    artists: own.artists,
    sources: own.sources,
    recent: readRecent(),
  };
  const ls = syncStore();
  if (ls) {
    try { if (ls.getItem(RESET_KEY)) payload.reset = true; } catch (error) { /* 忽略 */ }
  }
  return payload;
}

/** 同步成功后清除「本端已清空」标记（stats-sync.js 调用） */
export function markStatsSynced() {
  const ls = syncStore();
  if (!ls) return;
  try { ls.removeItem(RESET_KEY); } catch (error) { /* 忽略 */ }
}

// 把服务端返回的合并状态整体回填本地（本地视图 = 各设备贡献之和）
export function applyRemoteState(remote, date = new Date()) {
  if (!remote || typeof remote !== 'object') return loadState(date);
  const raw = {
    v: 2,
    week: weekKey(date),
    history: {},
    tracks: remote.tracks && typeof remote.tracks === 'object' ? remote.tracks : {},
    artists: remote.artists && typeof remote.artists === 'object' ? remote.artists : {},
    sources: remote.sources && typeof remote.sources === 'object' ? remote.sources : {},
  };
  const history = remote.days && typeof remote.days === 'object' ? remote.days : {};
  for (const [key, value] of Object.entries(history)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !value || typeof value !== 'object') continue;
    const seconds = round1(clampNum(value.seconds));
    const plays = Math.floor(clampNum(value.plays));
    if (seconds > 0 || plays > 0) raw.history[key] = { seconds, plays };
  }
  const state = sanitizeState(raw, date);

  // 周聚合与累计值从合并后的 history 重新推导
  const monday = parseDayKey(weekKey(date));
  state.week = weekKey(date);
  state.seconds = 0;
  state.plays = 0;
  state.days = [0, 0, 0, 0, 0, 0, 0];
  let totalSeconds = 0;
  let totalPlays = 0;
  for (const [key, value] of Object.entries(state.history)) {
    totalSeconds = round1(totalSeconds + value.seconds);
    totalPlays += value.plays;
  }
  if (monday) {
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
      const entry = state.history[dayKey(d)];
      if (!entry) continue;
      state.days[i] = round1(entry.seconds);
      state.seconds = round1(state.seconds + entry.seconds);
      state.plays += entry.plays;
    }
  }
  state.totalSeconds = totalSeconds;
  state.totalPlays = totalPlays;
  saveState(state);

  // 最近播放：取服务端合并后的列表（两端按 playedAt 统一）
  if (Array.isArray(remote.recent)) {
    const list = remote.recent
      .filter((it) => it && typeof it === 'object' && (it.title || it.name))
      .map((it) => ({
        key: it.key || [it.platform || '', it.itemId || '', it.sha || '', it.title || ''].join('|'),
        platform: it.platform || 'local',
        itemId: String(it.itemId || ''),
        sha: it.sha || '',
        title: it.title || it.name,
        artist: it.artist || '',
        album: it.album || '',
        pic: it.pic || '',
        duration: Number(it.duration) || 0,
        quality: it.quality || null,
        qualities: Array.isArray(it.qualities) ? it.qualities : [],
        sourceLabel: it.sourceLabel || '',
        playedAt: Number(it.playedAt) || 0,
      }))
      .sort((a, b) => b.playedAt - a.playedAt)
      .slice(0, RECENT_MAX);
    writeJson(RECENT_KEY, list);
  }
  return state;
}
