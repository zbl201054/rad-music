// Rad Music - 主页 / 全部功能页面 / 插件页面（v0.21 canary rev）
// 主页两种布局：grid（规整网格，类似安卓桌面）/ expressive（Material 表现力：波浪圆圈封面、斜胶囊按钮）
import { api, esc, toast, coverUrl } from './api.js';
import { icon } from './icons.js';
import {
  state, player, navigate, platformLabel, playQueue, loadLibrary, itemFromTrack, saveSettings, openPlayerPage,
} from './app.js';
import { buildNavModel } from './core/nav-model.js';
import { pluginIconMarkup, hydratePluginIcons } from './ui/plugin-icon.js';
import { renderExpressiveHome, paintExpHero } from './home-expressive.js';
import { buildTasteProfile } from './core/taste.js';
import { paintHomeLayoutIndicator, slideHomeLayoutToggle, runHomeLayoutTransition, bindHomeLayoutResize } from './ui/home-toggle.js';

const DAILY_TTL_MS = 6 * 60 * 60 * 1000;
const DAILY_RETRY_MS = 2500;
let dailyCache = { at: 0, failedAt: 0, items: [], error: '', sig: '' };
let homeSeq = 0;
let homeRetryTimer = 0;

function safeArray(value) { return Array.isArray(value) ? value : []; }

function unwrapPlugin(res) {
  const top = res || {};
  const wrap = top.data || {};
  const result = (wrap && wrap.result !== undefined) ? wrap.result : wrap;
  const hasResult = result && typeof result === 'object' && !Array.isArray(result);
  return { ok: top.code === 0 && hasResult, message: top.message || '', data: hasResult ? result : {} };
}

/** 推荐插件扁平条目 → 播放引擎条目 */
function recommendToPlayItem(it) {
  const qualities = (Array.isArray(it.qualities) && it.qualities.length) ? it.qualities : (it.quality ? [it.quality] : []);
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
    sourceLabel: it.source_name || platformLabel(it.platform),
    hidden: !it.available,
  };
}

function picUrl(pic) {
  if (!pic) return '';
  const raw = String(pic);
  return /^(https?:|data:|blob:)/i.test(raw) ? raw : coverUrl(raw);
}

function artistImage(artist) {
  return picUrl(artist && (artist.avatar || artist.pic));
}

function artistInitial(name) {
  return (Array.from(String(name || '?').trim())[0] || '?').toUpperCase();
}

function recentKeywords() {
  try {
    const raw = JSON.parse(localStorage.getItem('radmusic.recentSearch') || '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x.trim()).slice(0, 6) : [];
  } catch { return []; }
}

function dailyTasteProfile() {
  try {
    return buildTasteProfile({ favoriteArtists: (state.settings && state.settings.favorite_artists) || [] });
  } catch (error) { return {}; }
}

function profileSig(profile) {
  const p = profile || {};
  const artists = Array.isArray(p.artists) ? p.artists.slice(0, 6).join(',') : '';
  const tracks = Array.isArray(p.tracks) ? p.tracks.slice(0, 4).map((t) => t.title).join(',') : '';
  return artists + '#' + tracks;
}

async function fetchDaily(force = false) {
  const now = Date.now();
  const profile = dailyTasteProfile();
  const sig = profileSig(profile);
  if (!force && dailyCache.items.length && dailyCache.sig === sig && now - dailyCache.at < DAILY_TTL_MS) return dailyCache;
  // 失败不缓存 6 小时：插件可能刚启动还没就绪，只短暂退避后自动重试
  if (!force && dailyCache.failedAt && now - dailyCache.failedAt < DAILY_RETRY_MS) return dailyCache;
  try {
    const res = await api('POST', '/music/request', { source: 'recommend', op: 'recommend_daily', params: { profile } });
    const r = unwrapPlugin(res);
    if (!r.ok) {
      dailyCache = { at: 0, failedAt: now, items: [], error: r.message || '', sig };
    } else {
      const items = safeArray(r.data.items).filter((it) => it && it.title);
      dailyCache = { at: now, failedAt: items.length ? 0 : now, items, error: '', sig };
    }
  } catch (error) {
    dailyCache = { at: 0, failedAt: now, items: [], error: '', sig };
  }
  return dailyCache;
}

// ---------------------------------------------------------------- 主页：Hero
function heroStateMarkup(loading) {
  if (loading) {
    return '<div class="home-hero-content home-hero-loading">' +
      '<div class="home-hero-copy"><span class="home-hero-eyebrow">' + icon('sparkles', 15) + '今日推荐</span>' +
        '<h2>正在准备今日推荐…</h2>' +
        '<p>正在连接推荐插件，马上就好</p>' +
        '<div class="home-hero-actions"><button class="btn primary home-hero-play" type="button" disabled>' + icon('play', 20) + '加载中…</button></div>' +
      '</div><div class="home-hero-art home-hero-art-skeleton" aria-hidden="true"><span></span></div></div>';
  }
  return '<div class="home-hero-content home-hero-fallback">' +
    '<span class="home-fallback-icon">' + icon('music', 30) + '</span>' +
    '<div class="home-fallback-copy"><strong>先听听你的曲库</strong><p>今日推荐还在路上，点一下从曲库随机播放</p></div>' +
    '<div class="home-fallback-actions">' +
      '<button class="btn primary home-hero-play" id="home-play-library" type="button">' + icon('play', 18) + '播放我的曲库</button>' +
      '<button class="btn ghost" id="home-retry-daily" type="button">' + icon('refresh', 16) + '重试推荐</button>' +
    '</div></div>';
}

function heroMarkup(items) {
  const covers = items.map((it) => it.pic).filter(Boolean).slice(0, 3);
  const first = items[0];
  const seeds = [];
  items.slice(0, 3).forEach((it) => { if (it.artist && !seeds.includes(it.artist)) seeds.push(it.artist); });
  const art0 = covers[0] ? '<img class="home-hero-cover-main" src="' + esc(picUrl(covers[0])) + '" alt="" onerror="this.remove()" />' : icon('music', 48);
  const art1 = covers[1] ? '<img class="home-hero-cover-side home-hero-cover-side-1" src="' + esc(picUrl(covers[1])) + '" alt="" onerror="this.remove()" />' : '';
  const art2 = covers[2] ? '<img class="home-hero-cover-side home-hero-cover-side-2" src="' + esc(picUrl(covers[2])) + '" alt="" onerror="this.remove()" />' : '';
  return '<div class="home-hero-bg" aria-hidden="true">' +
      (covers[0] ? '<img src="' + esc(picUrl(covers[0])) + '" alt="" onerror="this.remove()" />' : '') +
      (covers[1] ? '<img src="' + esc(picUrl(covers[1])) + '" alt="" onerror="this.remove()" />' : '') +
    '</div>' +
    '<div class="home-hero-content">' +
      '<div class="home-hero-copy">' +
        '<span class="home-hero-eyebrow">' + icon('sparkles', 15) + '今日推荐 · ' + items.length + ' 首</span>' +
        '<h2>播放今日推荐</h2>' +
        '<p>' + esc(first.title || '为你挑选') + (items.length > 1 ? ' 等 ' + items.length + ' 首' : '') +
          (seeds.length ? ' · ' + esc(seeds.slice(0, 4).join(' / ')) : '') + '</p>' +
        '<div class="home-hero-actions">' +
          '<button class="btn primary home-hero-play" id="home-play-daily" type="button">' + icon('play', 20) + '播放今日推荐</button>' +
          '<button class="btn ghost home-pill-btn" id="home-refresh-daily" type="button" title="换一批推荐">' + icon('refresh', 17) + '换一批</button>' +
          '<button class="btn ghost home-pill-btn" id="home-open-discover" type="button">查看全部' + icon('chevronRight', 15) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="home-hero-art" aria-hidden="true">' +
        '<span class="home-hero-wave home-hero-wave-1"></span>' +
        '<span class="home-hero-wave home-hero-wave-2"></span>' +
        '<span class="home-hero-wave home-hero-wave-3"></span>' +
        '<div class="home-hero-disc">' + art0 + '</div>' +
        art1 + art2 +
      '</div>' +
    '</div>';
}

function paintHero(root) {
  const pageNow = root.querySelector('.home-page');
  if (pageNow && pageNow.dataset.homeLayout === 'expressive') { paintExpHero(expEnv(root)); return; }
  const box = root.querySelector('#home-hero');
  if (!box) return;
  if (dailyCache.items.length) {
    box.innerHTML = '<div class="home-hero">' + heroMarkup(dailyCache.items) + '</div>';
  } else {
    box.innerHTML = '<div class="home-hero home-hero-empty">' + heroStateMarkup(!dailyCache.failedAt) + '</div>';
  }
  bindHero(root);
}

function bindHero(root) {
  const playDaily = root.querySelector('#home-play-daily');
  if (playDaily) {
    playDaily.addEventListener('click', () => {
      const items = dailyCache.items.map(recommendToPlayItem).filter((it) => it && !it.hidden);
      if (!items.length) { toast('今日推荐暂无可用曲目', 'error'); return; }
      playQueue(items, 0);
      toast('开始播放今日推荐（' + items.length + ' 首）', 'ok');
    });
  }
  const playLib = root.querySelector('#home-play-library');
  if (playLib) {
    playLib.addEventListener('click', async () => {
      if (!state.library.length) { try { await loadLibrary(); } catch (_) { /* 忽略 */ } }
      const items = state.library.map(itemFromTrack).filter(Boolean);
      if (!items.length) { toast('曲库还是空的，先导入一些本地音乐吧', 'info'); navigate('import'); return; }
      const shuffled = items.slice().sort(() => Math.random() - 0.5);
      playQueue(shuffled, 0);
      toast('开始播放你的曲库', 'ok');
    });
  }
  const refresh = root.querySelector('#home-refresh-daily');
  if (refresh) refresh.addEventListener('click', () => retryDaily(root, true));
  const retry = root.querySelector('#home-retry-daily');
  if (retry) retry.addEventListener('click', () => retryDaily(root, true));
  const more = root.querySelector('#home-open-discover');
  if (more) more.addEventListener('click', () => navigate('discover'));
}

function retryDaily(root, force = true) {
  const box = root.querySelector('#home-hero');
  const pageNow = root.querySelector('.home-page');
  if (box) {
    if (pageNow && pageNow.dataset.homeLayout === 'expressive') box.innerHTML = '<div class="exp-hero-inner exp-hero-loading">' +
      '<div class="exp-hero-copy"><h2>今日推荐</h2><p class="exp-hero-note">正在准备今日推荐…</p></div></div>';
    else box.innerHTML = '<div class="home-hero home-hero-loading-wrap">' + heroStateMarkup(true) + '</div>';
  }
  fetchDaily(force).then(() => {
    if (!root.isConnected || !root.querySelector('.home-page')) return;
    paintHero(root);
    if (!dailyCache.items.length) scheduleRetry(root);
  });
}

function scheduleRetry(root) {
  if (homeRetryTimer) clearTimeout(homeRetryTimer);
  const attempts = Number(root.dataset.homeRetries || 0);
  if (attempts >= 5) return;
  homeRetryTimer = setTimeout(async () => {
    if (!root.isConnected || !root.querySelector('.home-page')) return;
    root.dataset.homeRetries = String(attempts + 1);
    dailyCache.failedAt = 0;
    await fetchDaily(false);
    if (!root.isConnected || !root.querySelector('.home-page')) return;
    paintHero(root);
    if (!dailyCache.items.length) scheduleRetry(root);
  }, attempts === 0 ? 1400 : 2600);
}

// ---------------------------------------------------------------- 主页：其余区块
function quickTile(route, iconName, label, desc) {
  return '<button class="home-tile" type="button" data-home-route="' + route + '">' +
    '<span class="home-tile-ico">' + icon(iconName, 21) + '</span>' +
    '<span class="home-tile-copy"><strong>' + esc(label) + '</strong><span>' + esc(desc) + '</span></span>' +
  '</button>';
}

function libraryCoverCard(track, index) {
  const title = track.title || track.name || '未命名';
  const artist = track.artist || '';
  const pic = track.pic ? picUrl(track.pic) : '';
  const art = pic
    ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />'
    : '<span class="home-cover-fallback">' + icon('music', 26) + '</span>';
  return '<button class="home-cover-card" type="button" data-home-track="' + index + '" title="' + esc(title + (artist ? ' - ' + artist : '')) + '">' +
    '<span class="home-cover-art">' + art + '</span>' +
    '<span class="home-cover-text"><strong>' + esc(title) + '</strong><span>' + esc(artist || '未知艺术家') + '</span></span>' +
  '</button>';
}

function artistChip(artist, index) {
  const img = artistImage(artist);
  const name = artist.name || '未知歌手';
  return '<button class="home-artist" type="button" data-artist-index="' + index + '" title="' + esc(name) + '">' +
    '<span class="home-artist-avatar"><span class="home-artist-ring" aria-hidden="true"></span>' +
      (img ? '<img src="' + esc(img) + '" alt="" loading="lazy" onerror="this.remove()" />' : '') +
      '<span class="home-artist-initial">' + esc(artistInitial(name)) + '</span>' +
    '</span>' +
    '<span class="home-artist-name">' + esc(name) + '</span></button>';
}

function homeGreeting() {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function expEnv(root, seq = homeSeq) {
  return {
    root,
    dailyItems: () => dailyCache.items,
    dailyLoading: () => !dailyCache.failedAt,
    fetchDaily: (force) => fetchDaily(force),
    scheduleRetry: () => scheduleRetry(root),
    retryDaily: () => retryDaily(root, true),
    rerender: (options) => renderHome(root, options),
    saveLayout: (next) => saveSettings({ home_layout: next }).catch(() => { /* 已本地生效 */ }),
    recentKeywords: () => recentKeywords(),
    greeting: () => homeGreeting(),
    isStale: () => seq !== homeSeq,
  };
}

export async function renderHome(root, { deferDaily = false } = {}) {
  const seq = ++homeSeq;
  root.dataset.homeRetries = '0';
  if (homeRetryTimer) { clearTimeout(homeRetryTimer); homeRetryTimer = 0; }
  if (!state.libraryLoaded) {
    try { await loadLibrary(); } catch (error) { /* 首页不因曲库失败阻塞 */ }
  }
  if (seq !== homeSeq) return;

  const layout = state.settings.home_layout === 'expressive' ? 'expressive' : 'grid';
  if (layout === 'expressive') {
    renderExpressiveHome(root, expEnv(root, seq));
    return;
  }
  const artists = safeArray(state.settings.favorite_artists).slice(0, 14);
  const recents = recentKeywords();
  const libCount = state.library.length || 0;
  const playlistCount = (state.playlists || []).length;
  const albumCount = (state.albums || []).length;
  const featured = [];
  for (let i = 0; i < state.library.length && featured.length < 14; i++) {
    const track = state.library[i];
    if (track && track.title) featured.push({ track, index: i });
  }
  const current = player.current;

  root.innerHTML =
    '<div class="home-page" data-home-layout="' + layout + '">' +
      '<div class="home-top">' +
        '<button class="home-search-entry" id="home-search-entry" type="button">' +
          '<span class="home-search-icon">' + icon('search', 19) + '</span>' +
          '<span class="home-search-text"><strong>搜索歌曲、歌手、专辑、MV</strong><span>' + esc(homeGreeting()) + '，今天想听点什么？</span></span>' +
          '<span class="home-search-go">' + icon('chevronRight', 18) + '</span>' +
        '</button>' +
        '<div class="home-layout-toggle" role="group" aria-label="主页布局">' +
          '<span class="home-layout-indicator" aria-hidden="true"></span>' +
          '<button type="button" data-home-layout-btn="grid"' + (layout === 'grid' ? ' class="active"' : '') + ' title="规整网格布局">' + icon('list', 15) + '规整</button>' +
          '<button type="button" data-home-layout-btn="expressive"' + (layout === 'expressive' ? ' class="active"' : '') + ' title="Material 表现力布局">' + icon('sparkles', 15) + '表现力</button>' +
        '</div>' +
      '</div>' +
      (recents.length ? '<div class="home-recent">' + recents.map((kw) =>
        '<button class="home-recent-chip" type="button" data-home-recent="' + esc(kw) + '">' + icon('search', 12) + esc(kw) + '</button>').join('') + '</div>' : '') +

      '<section class="home-section home-hero-section" aria-label="今日推荐">' +
        '<div id="home-hero"><div class="home-hero">' + heroStateMarkup(true) + '</div></div>' +
      '</section>' +

      '<section class="home-section home-tiles-section" aria-label="快捷入口">' +
        '<div class="home-section-head"><h2>快捷入口</h2>' +
          '<span class="home-section-meta">' + (libCount ? esc(libCount) + ' 首曲库 · ' : '') +
            (playlistCount ? esc(playlistCount) + ' 个歌单 · ' : '') + esc(albumCount) + ' 张专辑</span></div>' +
        '<div class="home-tiles">' +
          quickTile('fm', 'sparkles', '私人 FM', '按听歌报告一直放下去') +
          quickTile('library', 'library', '曲库', libCount ? libCount + ' 首曲目' : '本地与在线音乐') +
          quickTile('search', 'search', '搜索', '歌曲 / 歌手 / 专辑') +
          quickTile('artists', 'star', '歌手', artists.length ? artists.length + ' 位收藏' : '收藏与发现') +
          quickTile('playlists', 'playlist', '歌单', '整理你的收藏') +
          quickTile('albums', 'album', '专辑', '完整专辑收藏') +
          quickTile('recent', 'clock', '最近播放', '按时间回看听过的歌') +
          quickTile('stats', 'equalizer', '听歌统计', '时长趋势与常听排行') +
          quickTile('more', 'more', '全部功能', '页面与插件') +
        '</div>' +
      '</section>' +

      (current ? '<section class="home-section home-continue-section" aria-label="继续播放">' +
        '<button class="home-continue" id="home-continue" type="button">' +
          '<span class="home-continue-art">' + (current.pic ? '<img src="' + esc(picUrl(current.pic)) + '" alt="" onerror="this.remove()" />' : icon('music', 24)) + '</span>' +
          '<span class="home-continue-copy"><span class="home-continue-eyebrow">' + (player.playing ? '正在播放' : '继续播放') + '</span>' +
            '<strong>' + esc(current.title || '未在播放') + '</strong>' +
            '<span>' + esc(current.artist || '') + (current.sourceLabel ? ' · ' + esc(current.sourceLabel) : '') + '</span></span>' +
          '<span class="home-continue-go">' + icon('expand', 20) + '</span>' +
        '</button></section>' : '') +

      '<div class="home-columns">' +
        '<section class="home-section home-covers-section" aria-label="曲库精选">' +
          '<div class="home-section-head"><h2>曲库精选</h2>' +
            '<button class="home-link-btn" type="button" data-home-route="library">全部曲库' + icon('chevronRight', 15) + '</button></div>' +
          (featured.length
            ? '<div class="home-covers">' + featured.map(({ track, index }) => libraryCoverCard(track, index)).join('') + '</div>'
            : '<div class="home-empty-cards">' +
                '<button class="home-empty-card" type="button" data-home-route="import">' + icon('upload', 22) + '<span><strong>导入本地音乐</strong><span>把电脑 / 手机里的歌曲加进来</span></span></button>' +
                '<button class="home-empty-card" type="button" data-home-route="search">' + icon('search', 22) + '<span><strong>搜索在线歌曲</strong><span>跨音源搜索并试听</span></span></button>' +
                '<button class="home-empty-card" type="button" data-home-route="discover">' + icon('compass', 22) + '<span><strong>去发现页</strong><span>每日推荐、漫游与心情电台</span></span></button>' +
              '</div>') +
        '</section>' +

        '<section class="home-section home-artists-section" aria-label="歌手">' +
          '<div class="home-section-head"><h2>我的歌手</h2>' +
            '<button class="home-link-btn" type="button" data-home-route="artists">全部歌手' + icon('chevronRight', 15) + '</button></div>' +
          (artists.length
            ? '<div class="home-artists">' + artists.map(artistChip).join('') + '</div>'
            : '<button class="home-artists-empty" type="button" data-home-route="artists">' + icon('star', 20) +
                '<span><strong>还没有收藏歌手</strong><span>去歌手页收藏，首页会汇总他们的作品</span></span>' + icon('chevronRight', 18) + '</button>') +
        '</section>' +
      '</div>' +

      '<section class="home-section home-expressive-foot" aria-label="探索">' +
        '<button class="home-tilt-capsule" type="button" data-home-route="discover">' + icon('sparkles', 17) + '每日推荐</button>' +
        '<button class="home-tilt-capsule alt" type="button" data-home-route="mv">' + icon('video', 17) + 'MV 放映厅</button>' +
        '<button class="home-tilt-capsule alt2" type="button" data-home-route="downloads">' + icon('download', 17) + '下载管理</button>' +
      '</section>' +
    '</div>';

  const page = root.querySelector('.home-page');
  paintHomeLayoutIndicator(root.querySelector('.home-layout-toggle'), layout);
  bindHomeLayoutResize();

  const goSearch = (keyword) => {
    if (keyword) state.search.keyword = keyword;
    navigate('search');
    setTimeout(() => {
      const input = document.getElementById('search-keyword');
      if (input) { input.focus(); input.select && input.select(); }
    }, 60);
  };
  const searchBtn = root.querySelector('#home-search-entry');
  if (searchBtn) searchBtn.addEventListener('click', () => goSearch(''));
  root.querySelectorAll('[data-home-recent]').forEach((btn) => {
    btn.addEventListener('click', () => goSearch(btn.dataset.homeRecent));
  });

  root.querySelectorAll('[data-home-layout-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.homeLayoutBtn === 'expressive' ? 'expressive' : 'grid';
      const toggle = root.querySelector('.home-layout-toggle');
      if (!page || page.dataset.homeLayout === next || !toggle || toggle.dataset.busy) return;
      toggle.dataset.busy = '1';
      state.settings.home_layout = next;
      // 指示块先滑过去（200ms），服务端保存在后台同时进行，不再等保存返回
      const slide = slideHomeLayoutToggle(toggle, next);
      saveSettings({ home_layout: next }).catch(() => { /* 已本地生效 */ });
      await slide;
      delete toggle.dataset.busy;
      if (!root.isConnected || !root.querySelector('.home-page')) return;
      // 新布局通过 View Transition 淡入上浮，旧布局淡出，整体更连贯
      await runHomeLayoutTransition(() => renderHome(root, { deferDaily: true }));
    });
  });

  root.querySelectorAll('[data-home-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.homeRoute));
  });

  root.querySelectorAll('[data-home-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const index = Number(btn.dataset.homeTrack);
      const items = state.library.map(itemFromTrack).filter(Boolean);
      if (!items.length) return;
      const start = Math.max(0, Math.min(items.length - 1, index));
      playQueue(items, start);
    });
  });

  const cont = root.querySelector('#home-continue');
  if (cont) cont.addEventListener('click', () => openPlayerPage());

  root.querySelectorAll('[data-artist-index]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const artist = artists[Number(btn.dataset.artistIndex)];
      if (!artist) return;
      if (artist.id != null && artist.platform) navigate('artist', { id: artist.platform + ':' + artist.id, title: artist.name || '' });
      else navigate('artists');
    });
  });

  bindHero(root);
  paintHero(root);
  const refreshAfterDaily = (data) => {
    if (seq !== homeSeq || !root.isConnected || !root.querySelector('.home-page')) return;
    paintHero(root);
    if (!data.items.length) scheduleRetry(root);
  };
  if (deferDaily) {
    // 布局切换的 View Transition 只需新 DOM 就绪：每日推荐已在缓存里就直接渲染，
    // 没有缓存时让它在后台补画，避免转场把整个旧画面冻住等网络
    fetchDaily(false).then(refreshAfterDaily).catch(() => {});
    return;
  }
  const data = await fetchDaily(false);
  refreshAfterDaily(data);
}

// ---------------------------------------------------------------- 全部功能页面（真实页面，不是弹窗）
export async function renderMore(root) {
  let plugins = [];
  try {
    const res = await api('GET', '/music/plugins');
    if (res.code === 0 && res.data && Array.isArray(res.data.plugins)) plugins = res.data.plugins;
  } catch (error) { /* 插件列表失败时仍显示核心页面 */ }
  const hidden = new Set((Array.isArray(state.settings.nav_hidden) ? state.settings.nav_hidden : []).filter((id) => id !== 'settings'));
  const model = buildNavModel({ plugins, hidden: Array.from(hidden), mode: 'desktop' });
  const core = model.all.filter((entry) => entry.kind === 'core');
  const pluginEntries = model.all.filter((entry) => entry.kind === 'plugin');
  const labels = {
    home: '主页', recent: '最近播放', stats: '听歌统计', fm: '私人 FM', library: '曲库', search: '搜索', discover: '发现', playlists: '歌单', albums: '专辑',
    artists: '歌手', mv: 'MV', downloads: '下载', import: '导入', settings: '设置',
    convert: '格式转换', more: '全部功能',
  };
  const iconsMeta = {
    home: 'home', recent: 'clock', stats: 'equalizer', fm: 'sparkles', library: 'library', search: 'search', discover: 'globe', playlists: 'playlist',
    albums: 'album', artists: 'star', mv: 'video', downloads: 'download', import: 'upload', settings: 'settings',
  };
  const coreCards = core.filter((entry) => entry.id !== 'settings').map((entry) =>
    '<button class="more-card' + (entry.hidden ? ' is-hidden' : '') + '" type="button" data-more-route="' + esc(entry.route) + '">' +
      '<span class="more-ico">' + icon(iconsMeta[entry.id] || 'music', 22) + '</span>' +
      '<span class="more-text"><strong>' + esc(labels[entry.id] || entry.id) + '</strong>' +
        '<span>' + (entry.hidden ? '已从导航隐藏 · 点击进入' : (entry.group === 'secondary' ? '二级入口' : '页面')) + '</span></span>' +
      icon('chevronRight', 17) +
    '</button>').join('');
  const pluginCards = pluginEntries.length
    ? pluginEntries.map((entry) =>
        '<button class="more-card plugin' + (entry.hidden ? ' is-hidden' : '') + '" type="button" data-more-plugin="' +
          esc(entry.pluginId) + '" data-more-title="' + esc(entry.title) + '">' +
          '<span class="more-ico">' + pluginIconMarkup(entry.icon, 22) + '</span>' +
          '<span class="more-text"><strong>' + esc(entry.title) + '</strong>' +
            '<span>' + (entry.hidden ? '已从导航隐藏 · ' : '') + '插件功能页面</span></span>' +
          icon('chevronRight', 17) +
        '</button>').join('')
    : '<div class="more-empty">还没有声明 sidebar 的已启用插件。插件入口只由插件的 sidebar 元数据生成，不在宿主写死。</div>';

  root.innerHTML =
    '<div class="page-more">' +
      '<div class="page-more-head">' +
        '<div><h2>全部功能</h2><p>所有页面与插件入口；被隐藏的按钮也会出现在这里。设置入口固定显示、不可隐藏。</p></div>' +
        '<button class="btn ghost page-back-btn" id="more-back" type="button">' + icon('chevronLeft', 17) + '返回</button>' +
      '</div>' +
      '<section class="more-group"><h3>页面</h3><div class="more-grid">' + coreCards + '</div></section>' +
      '<section class="more-group"><h3>插件功能</h3><div class="more-grid">' + pluginCards + '</div></section>' +
    '</div>';
  hydratePluginIcons(root);
  const back = root.querySelector('#more-back');
  if (back) back.addEventListener('click', () => { if (!window.RadMusicBack || !window.RadMusicBack.invoke()) navigate('home'); });
  root.querySelectorAll('[data-more-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.moreRoute));
  });
  root.querySelectorAll('[data-more-plugin]').forEach((btn) => {
    btn.addEventListener('click', () => navigate('plugin', { id: btn.dataset.morePlugin, title: btn.dataset.moreTitle || '' }));
  });
}

// ---------------------------------------------------------------- 插件独立页面（iframe，不是弹窗）
export async function renderPluginPage(root, params = {}) {
  const id = String((params && params.id) || '');
  root.innerHTML = '<div class="plugin-page"><div class="plugin-page-loading"><strong>正在打开插件页面…</strong></div></div>';
  let plugins = [];
  try {
    const res = await api('GET', '/music/plugins');
    if (res.code === 0 && res.data && Array.isArray(res.data.plugins)) plugins = res.data.plugins;
  } catch (error) { /* 下面按缺失处理 */ }
  const plugin = plugins.find((p) => String(p.id) === id || String(p.pakagename) === id);
  if (!plugin) {
    root.innerHTML = '<div class="page-more"><div class="empty"><strong>插件页面不可用</strong><span>未找到已启用的插件「' +
      esc((params && params.title) || id) + '」。可到「设置 → 插件」检查它是否启用。</span>' +
      '<button class="btn primary" id="plugin-page-goto-more" type="button">返回全部功能</button></div></div>';
    const btn = root.querySelector('#plugin-page-goto-more');
    if (btn) btn.addEventListener('click', () => navigate('more'));
    return;
  }
  const title = (params && params.title) || plugin.name || id;
  const enabled = plugin.enabled !== false;
  root.innerHTML =
    '<div class="plugin-page">' +
      '<div class="plugin-page-head">' +
        '<button class="btn ghost page-back-btn" id="plugin-page-back" type="button">' + icon('chevronLeft', 17) + '返回</button>' +
        '<div class="plugin-page-title"><h2>' + esc(title) + '</h2>' +
          '<p>' + esc(plugin.description || plugin.developer || '插件功能页面') +
            (plugin.version ? ' · v' + esc(plugin.version) : '') + '</p></div>' +
        '<button class="btn ghost" id="plugin-page-settings" type="button">' + icon('settings', 16) + '插件设置</button>' +
      '</div>' +
      (enabled
        ? '<div class="plugin-page-frame"><iframe id="plugin-page-iframe" src="/music/plugins/' + encodeURIComponent(id) +
          '/panel" title="' + esc(title) + '" loading="eager"></iframe></div>'
        : '<div class="empty"><strong>插件已禁用</strong><span>到「设置 → 插件」启用后即可使用。</span></div>') +
    '</div>';
  const back = root.querySelector('#plugin-page-back');
  if (back) back.addEventListener('click', () => { if (!window.RadMusicBack || !window.RadMusicBack.invoke()) navigate('more'); });
  const settings = root.querySelector('#plugin-page-settings');
  if (settings) settings.addEventListener('click', () => navigate('settings', { id: 'plugins', sub: id }));
}

export default { renderHome, renderMore, renderPluginPage };
