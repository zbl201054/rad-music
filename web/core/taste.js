// Rad Music - 听歌偏好自动推导
// 从本地听歌报告（play-stats 统计 + 最近播放 + 收藏歌手）自动算出推荐偏好，
// 用户不需要手动填写「收藏歌手 / 偏好曲风」；recommend 插件收到 profile 后会与手动偏好合并。
// 纯函数 deriveTasteProfile 便于在 Node 里单测，不依赖 DOM / localStorage。
import { readListenStats, readRecent } from './play-stats.js';

function norm(value) {
  return String(value == null ? '' : value).trim();
}

/** 与听歌统计保持一致的歌手拆分规则（feat. / & / 、 / 斜杠…） */
export function splitArtistNames(artist) {
  const out = [];
  String(artist || '').split(/\s*(?:\/|、|,|，|&|＆|;|；|\bfeat\.?|\bft\.?)\s*/i).forEach((part) => {
    const name = norm(part);
    if (!name || name === '未知艺术家' || name === '未知歌手' || name === '佚名') return;
    if (!out.includes(name)) out.push(name);
  });
  return out.slice(0, 6);
}

function trackWeight(track) {
  return (Number(track && track.plays) || 0) * 90 + (Number(track && track.seconds) || 0);
}

/**
 * @param {object} stats readListenStats() 的返回（或同结构对象）
 * @param {Array} recent readRecent() 的返回
 * @param {Array} favoriteArtists settings.favorite_artists（string 或 {name}）
 */
export function deriveTasteProfile(stats = {}, recent = [], favoriteArtists = []) {
  const data = stats && typeof stats === 'object' ? stats : {};
  const tracksMap = data.tracks && typeof data.tracks === 'object' ? data.tracks : {};
  const artistsMap = data.artists && typeof data.artists === 'object' ? data.artists : {};
  const recents = Array.isArray(recent) ? recent.filter((it) => it && typeof it === 'object') : [];
  const favs = Array.isArray(favoriteArtists) ? favoriteArtists : [];

  // 1) 歌手权重：总收听次数/时长 + 最近播放（新近度小幅加权）
  const artistScore = new Map();
  const addArtist = (name, score) => {
    const key = norm(name);
    if (!key || key === '未知艺术家' || key === '未知歌手' || key === '佚名') return;
    artistScore.set(key, (artistScore.get(key) || 0) + score);
  };
  Object.entries(artistsMap).forEach(([name, entry]) => {
    const sec = Number(entry && entry.seconds) || 0;
    const plays = Number(entry && entry.plays) || 0;
    if (sec > 0 || plays > 0) addArtist(name, plays * 90 + sec);
  });
  recents.forEach((it, index) => {
    const recency = Math.max(8, 64 - index * 3);
    splitArtistNames(it.artist).forEach((name) => addArtist(name, recency));
  });
  favs.forEach((fav) => {
    const name = typeof fav === 'string' ? fav : (fav && (fav.name || fav.title));
    splitArtistNames(name).forEach((n) => addArtist(n, 30));
  });
  const rankedArtists = Array.from(artistScore.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  // 2) 常听曲目（真实播放过的 top tracks）
  const topTracks = Object.values(tracksMap)
    .filter((t) => t && norm(t.title))
    .map((t) => ({
      title: norm(t.title),
      artist: norm(t.artist),
      platform: norm(t.platform),
      weight: trackWeight(t),
    }))
    .filter((t) => t.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12);

  // 3) 最近播放（新近度优先，用于 FM 首批口味 + 避免重复）
  const recentTracks = recents.slice(0, 16).map((it) => ({
    title: norm(it.title || it.name),
    artist: norm(it.artist),
    platform: norm(it.platform),
  })).filter((t) => t.title);

  const recentArtists = [];
  recents.forEach((it) => {
    splitArtistNames(it.artist).forEach((name) => {
      if (!recentArtists.includes(name)) recentArtists.push(name);
    });
  });

  // 4) 已听过的曲目清单：推荐时排除，避免「每日推荐推回已经听过的歌」
  const heard = [];
  const seen = new Set();
  const pushHeard = (title, artist) => {
    const t = norm(title);
    if (!t) return;
    const a = norm(artist);
    const key = (t + '\u0000' + a).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (heard.length < 100) heard.push({ title: t, artist: a });
  };
  topTracks.forEach((t) => pushHeard(t.title, t.artist));
  recentTracks.forEach((t) => pushHeard(t.title, t.artist));
  Object.values(tracksMap).forEach((t) => { if (t && t.title) pushHeard(t.title, t.artist); });

  // 5) 音源偏好：统计里按 platform 聚合（sources 是展示用 label，不一定是 platform id）
  const platformScore = {};
  Object.values(tracksMap).forEach((t) => {
    const platform = norm(t && t.platform);
    if (!platform || platform === 'local') return;
    platformScore[platform] = (platformScore[platform] || 0) + trackWeight(t);
  });
  recents.forEach((it, index) => {
    const platform = norm(it.platform);
    if (!platform || platform === 'local') return;
    platformScore[platform] = (platformScore[platform] || 0) + Math.max(6, 36 - index * 2);
  });
  const scores = Object.values(platformScore);
  const maxPlatform = scores.length ? Math.max(...scores) : 0;
  const sourceWeights = {};
  if (maxPlatform > 0) {
    Object.entries(platformScore).forEach(([platform, score]) => {
      // 0.6 ~ 1.4：常用音源轻微加权，不把别的音源完全压死
      sourceWeights[platform] = Math.round((0.6 + 0.8 * score / maxPlatform) * 100) / 100;
    });
  }

  const plays = Number(data.totalPlays) || 0;
  const seconds = Number(data.totalSeconds) || 0;
  const hasHistory = plays > 0 || seconds > 0 || topTracks.length > 0 || recentTracks.length > 0;

  return {
    artists: rankedArtists.slice(0, 10),
    recent_artists: recentArtists.slice(0, 8),
    tracks: topTracks.slice(0, 8).map(({ title, artist, platform }) => ({ title, artist, platform })),
    recent_tracks: recentTracks.slice(0, 12),
    heard,
    source_weights: sourceWeights,
    plays,
    seconds,
    has_history: hasHistory,
  };
}

/** 读取当前设备的听歌报告并推导偏好（每次调用都是最新数据，无需缓存） */
export function buildTasteProfile({ favoriteArtists = [], date = new Date() } = {}) {
  let stats = {};
  let recent = [];
  try { stats = readListenStats(date); } catch (error) { /* 存储不可用时退回空报告 */ }
  try { recent = readRecent(); } catch (error) { /* 忽略 */ }
  return deriveTasteProfile(stats, recent, favoriteArtists);
}

/** 偏好摘要（展示给用户看「根据听歌报告算了什么」） */
export function tasteSummary(profile) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const artists = Array.isArray(p.artists) ? p.artists : [];
  const recentArtists = Array.isArray(p.recent_artists) ? p.recent_artists : [];
  const items = [];
  artists.slice(0, 4).forEach((name) => { if (name && !items.includes(name)) items.push(name); });
  recentArtists.slice(0, 2).forEach((name) => { if (name && !items.includes(name) && items.length < 5) items.push(name); });
  return {
    topArtists: items,
    trackCount: Array.isArray(p.tracks) ? p.tracks.length : 0,
    recentCount: Array.isArray(p.recent_tracks) ? p.recent_tracks.length : 0,
    hasHistory: !!p.has_history,
    artists: artists.slice(0, 8),
  };
}

export default { deriveTasteProfile, buildTasteProfile, tasteSummary, splitArtistNames };
