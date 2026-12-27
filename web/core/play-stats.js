// 本地听歌统计与最近播放（只存在 localStorage，不上传）
// 统计页（#stats）、主页「最近听过」「本周听了」卡片、最近播放页（#recent）共用这里的记录。
const RECENT_KEY = 'radmusic.recentPlayed';
const STATS_KEY = 'radmusic.listenStats';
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
  }
  saveState(state);
  return state;
}

export function clearListenStats(date = new Date()) {
  const state = emptyStats(date);
  writeJson(STATS_KEY, state);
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
