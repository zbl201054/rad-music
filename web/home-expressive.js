// Rad Music - 主页「表现力」布局（活泼 bento 卡片风格）
// 参考：封面拼贴波浪花边 / 大号粗标题 / 胶囊按钮 / 最近听过 / 本周听了 / 推荐横滑卡片。
// 颜色跟随当前主题的 --md-primary / --md-secondary（MD3 紫罗兰即粉紫调）；形状语言固定。
import { esc, toast, coverUrl } from './api.js';
import { icon } from './icons.js';
import {
  state, player, navigate, playQueue, loadLibrary, itemFromTrack, openPlayerPage, togglePlay,
} from './app.js';
import { readListenStats, readRecent, recentToPlayItem, dayIndex } from './core/play-stats.js';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
let fmBusy = false;
let dailyQueue = [];
let shelfQueue = [];
let recentQueue = [];
let ctaTimer = 0;

function picUrl(pic) {
  if (!pic) return '';
  const raw = String(pic);
  return /^(https?:|data:|blob:)/i.test(raw) ? raw : coverUrl(raw);
}

function dateLine(now = new Date()) {
  return (now.getMonth() + 1) + '月' + now.getDate() + '日 · ' + WEEKDAYS[now.getDay()];
}

function durationText(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function minutesHtml(seconds) {
  const mins = Math.max(0, Math.floor((Number(seconds) || 0) / 60));
  if (mins < 60) return '<strong>' + mins + '</strong><em>分钟</em>';
  return '<strong>' + Math.floor(mins / 60) + '</strong><em>小时</em> <strong>' + (mins % 60) + '</strong><em>分</em>';
}

function isDailyQueue() {
  if (!dailyQueue.length) return false;
  const queue = player.queue || [];
  if (queue.length !== dailyQueue.length) return false;
  for (let i = 0; i < queue.length; i++) if (queue[i] !== dailyQueue[i]) return false;
  return true;
}

// ---------------------------------------------------------------- Hero 状态
function heroStateMarkup(loading) {
  const now = new Date();
  const badge = '<div class="exp-date-badge"><strong>' + String(now.getDate()).padStart(2, '0') + '</strong><span>' + (now.getMonth() + 1) + '月</span></div>';
  if (loading) {
    return '<div class="exp-hero-inner exp-hero-loading">' +
      '<div class="exp-hero-copy">' +
        '<span class="exp-hero-date">' + esc(dateLine(now)) + '</span>' +
        '<h2>今日推荐</h2>' +
        '<p class="exp-hero-note">正在准备今日推荐…</p>' +
        '<div class="exp-hero-actions">' +
          '<button class="exp-cta exp-cta-main" type="button" disabled>' + icon('play', 20) + '<span>加载中</span></button>' +
          '<button class="exp-cta exp-cta-sub" type="button" disabled>全部 —</button>' +
        '</div>' +
      '</div>' +
      '<div class="exp-hero-art" aria-hidden="true">' +
        '<div class="exp-flower exp-flower-skeleton"><span class="exp-flower-fallback">' + icon('music', 46) + '</span></div>' +
        badge +
      '</div>' +
    '</div>';
  }
  return '<div class="exp-hero-inner exp-hero-fallback">' +
    '<div class="exp-hero-copy">' +
      '<span class="exp-hero-date">' + esc(dateLine(now)) + '</span>' +
      '<h2>今日推荐</h2>' +
      '<p class="exp-hero-note">推荐插件还在路上，先听听你的曲库也不错</p>' +
      '<div class="exp-hero-actions">' +
        '<button class="exp-cta exp-cta-main" id="home-play-library" type="button">' + icon('play', 20) + '<span>播放我的曲库</span></button>' +
        '<button class="exp-cta exp-cta-sub" id="home-retry-daily" type="button">' + icon('refresh', 16) + '重试推荐</button>' +
      '</div>' +
    '</div>' +
    '<div class="exp-hero-art" aria-hidden="true">' +
      '<div class="exp-flower exp-flower-skeleton"><span class="exp-flower-fallback">' + icon('sparkles', 46) + '</span></div>' +
      badge +
    '</div>' +
  '</div>';
}

function heroMarkup(items) {
  const covers = items.map((it) => it.pic).filter(Boolean);
  const first = items[0] || {};
  const seeds = [];
  items.slice(0, 4).forEach((it) => { if (it.artist && seeds.indexOf(it.artist) < 0) seeds.push(it.artist); });
  const now = new Date();
  const imgs = covers.slice(0, 4).map((cover, i) =>
    '<img class="exp-flower-img ' + ('abcd'[i] || 'd') + '" src="' + esc(picUrl(cover)) + '" alt="" loading="lazy" onerror="this.remove()" />'
  ).join('');
  const chips = covers.slice(4, 6).map((cover, i) =>
    '<span class="exp-art-chip c' + i + '"><img src="' + esc(picUrl(cover)) + '" alt="" loading="lazy" onerror="this.parentNode.remove()" /></span>'
  ).join('');
  return '<div class="exp-hero-inner">' +
    '<div class="exp-hero-copy">' +
      '<span class="exp-hero-date">' + esc(dateLine(now)) + '</span>' +
      '<h2>今日推荐</h2>' +
      '<p>' + esc(items.length) + ' 首' +
        (first.title ? ' · 第一首《' + esc(first.title) + '》' : '') +
        (seeds.length ? ' · ' + esc(seeds.slice(0, 3).join(' / ')) : '') + '</p>' +
      '<div class="exp-hero-actions">' +
        '<button class="exp-cta exp-cta-main" id="home-play-daily" type="button">' + icon('play', 20) + '<span>播放</span></button>' +
        '<button class="exp-cta exp-cta-sub" id="home-open-discover" type="button" title="查看今日推荐全部曲目">全部 ' + esc(items.length) + ' 首</button>' +
      '</div>' +
    '</div>' +
    '<div class="exp-hero-art" aria-hidden="true">' +
      '<div class="exp-flower">' + (imgs || '<span class="exp-flower-fallback">' + icon('music', 46) + '</span>') + '</div>' +
      '<div class="exp-date-badge"><strong>' + String(now.getDate()).padStart(2, '0') + '</strong><span>' + (now.getMonth() + 1) + '月</span></div>' +
      chips +
    '</div>' +
  '</div>';
}

// ---------------------------------------------------------------- 主按钮 / FM 状态刷新
export function updateHeroCta(root) {
  const btn = root && root.querySelector('#home-play-daily');
  if (!btn) return;
  const active = isDailyQueue() && !!player.current;
  const playing = active && player.playing;
  const label = playing ? '暂停' : (active ? '继续' : '播放');
  const sig = playbackSig(playing, active);
  if (btn.dataset.ctaSig === sig) return;
  btn.dataset.ctaSig = sig;
  btn.innerHTML = icon(playbackIcon(playing), 20) + '<span>' + label + '</span>';
  btn.classList.toggle('is-playing', playing);
}
function playbackSig(playing, active) { return (playing ? 'pause' : 'play') + '|' + (active ? '1' : '0'); }
function playbackIcon(playing) { return playing ? 'pause' : 'play'; }

function updateFm(root) {
  const card = root && root.querySelector('#exp-fm-play');
  if (!card) return;
  card.classList.toggle('is-busy', fmBusy);
  const desc = card.querySelector('.exp-fm-desc');
  if (desc && desc.dataset.sig !== (fmBusy ? 'busy' : 'idle')) {
    desc.dataset.sig = fmBusy ? 'busy' : 'idle';
    desc.textContent = fmBusy ? '正在调频…' : '按你的口味一直放下去';
  }
}

function startTimer(root, env) {
  if (ctaTimer) clearInterval(ctaTimer);
  ctaTimer = setInterval(() => {
    if (!root.isConnected || !root.querySelector('.exp-page')) {
      clearInterval(ctaTimer);
      ctaTimer = 0;
      return;
    }
    updateHeroCta(root);
    updateFm(root);
  }, 700);
}

// ---------------------------------------------------------------- 操作
async function playLibrary() {
  if (!state.library.length) { try { await loadLibrary(); } catch (error) { /* 忽略 */ } }
  const items = state.library.map(itemFromTrack).filter(Boolean);
  if (!items.length) { toast('曲库还是空的，先导入一些本地音乐吧', 'info'); navigate('import'); return; }
  const shuffled = items.slice().sort(() => Math.random() - 0.5);
  playQueue(shuffled, 0);
  toast('开始随机播放你的曲库', 'ok');
}

async function playFm(root) {
  if (fmBusy) return;
  fmBusy = true;
  updateFm(root);
  try {
    const res = await api('POST', '/music/request', { source: 'recommend', op: 'roam', params: {} });
    const top = res || {};
    const wrap = top.data || {};
    const result = (wrap && wrap.result !== undefined) ? wrap.result : wrap;
    const ok = top.code === 0 && result && typeof result === 'object' && !Array.isArray(result);
    const items = ok ? (Array.isArray(result.items) ? result.items : [])
      .filter((it) => it && it.title)
      .map((it) => ({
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
        qualities: Array.isArray(it.qualities) && it.qualities.length ? it.qualities : (it.quality ? [it.quality] : []),
        groupKey: '',
        songKey: '',
        sourceLabel: it.source_name || '私人 FM',
        hidden: !it.available,
      })).filter((it) => !it.hidden) : [];
    if (!ok || !items.length) {
      toast((ok ? '私人 FM 暂时没有可用曲目' : (top.message || '私人 FM 暂时不可用')), 'error');
      return;
    }
    playQueue(items, 0);
    toast('私人 FM 开始播放 · ' + items.length + ' 首', 'ok');
  } catch (error) {
    toast('私人 FM 暂时不可用', 'error');
  } finally {
    fmBusy = false;
    updateFm(root);
  }
}

// ---------------------------------------------------------------- 子区块绘制
function paintDailyCover(root, env) {
  const box = root.querySelector('#exp-daily-cover-art');
  if (!box || box.dataset.painted === '1') return;
  const daily = env.dailyItems();
  const cover = daily.find((it) => it && it.pic);
  if (cover) {
    box.innerHTML = '<img src="' + esc(picUrl(cover.pic)) + '" alt="" loading="lazy" onerror="this.remove()" />';
    box.dataset.painted = '1';
  }
}

export function paintShelf(root, env) {
  const row = root.querySelector('#exp-shelf-row');
  if (!row) return;
  const daily = env.dailyItems();
  let items = [];
  let sourceLabel = '';
  if (daily.length) {
    items = daily.map((it) => {
      const qualities = (Array.isArray(it.qualities) && it.qualities.length) ? it.qualities : (it.quality ? [it.quality] : []);
      return {
        key: 'online:' + it.platform + ':' + it.id,
        platform: it.platform, itemId: String(it.id), sha: it.sha || '',
        title: it.title || '(未知标题)',
        artist: it.artist || (Array.isArray(it.artists) ? it.artists.join(' / ') : '') || '',
        duration: Number(it.duration || it.duration_seconds || 0) || 0,
        pic: it.pic || '', quality: it.quality || null, qualities,
        groupKey: '', songKey: '', sourceLabel: it.source_name || '', hidden: !it.available,
      };
    }).filter((it) => !it.hidden);
    sourceLabel = '每日推荐 · 每天更新';
  } else {
    items = state.library.slice(0, 16).map(itemFromTrack).filter(Boolean);
    sourceLabel = items.length ? '来自你的曲库' : '等你来听';
  }
  shelfQueue = items.slice(0, 12);
  const sub = root.querySelector('.exp-shelf-title span');
  if (sub) sub.textContent = sourceLabel;
  if (!shelfQueue.length) {
    row.innerHTML = '<div class="exp-shelf-empty">多听几首歌之后，这里会出现根据你口味挑选的推荐。' +
      '<button class="exp-cta exp-cta-sub" type="button" data-home-route="discover">去发现页</button></div>';
    row.querySelectorAll('[data-home-route]').forEach((btn) =>
      btn.addEventListener('click', () => navigate(btn.dataset.homeRoute)));
    return;
  }
  row.innerHTML = shelfQueue.map((it, i) => {
    const pic = picUrl(it.pic);
    return '<button class="exp-shelf-card" type="button" data-exp-shelf="' + i + '" title="' +
        esc(it.title + (it.artist ? ' - ' + it.artist : '')) + '">' +
      '<span class="exp-shelf-art">' + (pic ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />' : icon('music', 30)) +
        '<span class="exp-shelf-play">' + icon('play', 16) + '</span></span>' +
      '<span class="exp-shelf-text"><strong>' + esc(it.title) + '</strong><span>' + esc(it.artist || '未知艺术家') +
        (it.duration ? ' · ' + durationText(it.duration) : '') + '</span></span>' +
    '</button>';
  }).join('');
  row.querySelectorAll('[data-exp-shelf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const index = Number(btn.dataset.expShelf);
      if (shelfQueue[index]) playQueue(shelfQueue, index);
    });
  });
}

function bindHero(root, env) {
  const playDaily = root.querySelector('#home-play-daily');
  if (playDaily) {
    playDaily.addEventListener('click', () => {
      if (isDailyQueue() && player.current) { togglePlay(); updateHeroCta(root); return; }
      const items = env.dailyItems().map((it) => ({
        key: 'online:' + it.platform + ':' + it.id,
        platform: it.platform, itemId: String(it.id), sha: it.sha || '',
        title: it.title || '(未知标题)',
        artist: it.artist || (Array.isArray(it.artists) ? it.artists.join(' / ') : '') || '未知艺术家',
        album: it.album || '',
        duration: Number(it.duration || it.duration_seconds || 0) || 0,
        pic: it.pic || '', quality: it.quality || null,
        qualities: (Array.isArray(it.qualities) && it.qualities.length) ? it.qualities : (it.quality ? [it.quality] : []),
        groupKey: '', songKey: '', sourceLabel: it.source_name || '', hidden: !it.available,
      })).filter((it) => !it.hidden);
      if (!items.length) { toast('今日推荐暂无可用曲目', 'error'); return; }
      dailyQueue = items;
      playQueue(dailyQueue, 0);
      updateHeroCta(root);
      toast('开始播放今日推荐（' + items.length + ' 首）', 'ok');
    });
  }
  const discover = root.querySelector('#home-open-discover');
  if (discover) discover.addEventListener('click', () => navigate('discover'));
  const playLib = root.querySelector('#home-play-library');
  if (playLib) playLib.addEventListener('click', playLibrary);
  const retry = root.querySelector('#home-retry-daily');
  if (retry) retry.addEventListener('click', () => env.retryDaily());
}

export function paintExpHero(env) {
  const root = env.root;
  const box = root && root.querySelector('#home-hero');
  if (!box) return;
  const daily = env.dailyItems();
  if (daily.length) box.innerHTML = heroMarkup(daily);
  else box.innerHTML = heroStateMarkup(env.dailyLoading());
  bindHero(root, env);
  updateHeroCta(root);
  paintDailyCover(root, env);
  paintShelf(root, env);
  updateFm(root);
  root.dataset.expReady = '1';
}

// ---------------------------------------------------------------- 页面入口
export function renderExpressiveHome(root, env) {
  const stats = readListenStats();
  const recent = readRecent();
  const artists = Array.isArray(state.settings.favorite_artists) ? state.settings.favorite_artists : [];
  const recents = env.recentKeywords();
  const libCount = state.library.length || 0;
  const playlistCount = (state.playlists || []).length;
  const albumCount = (state.albums || []).length;
  const daily = env.dailyItems();
  const today = dayIndex();
  recentQueue = recent.map(recentToPlayItem).filter(Boolean);

  const libPics = state.library.filter((t) => t && t.pic).slice(0, 5).map((t) => picUrl(t.pic));
  const heartCover = libPics[0] || '';
  const roamCover = libPics[1] || libPics[0] || '';

  const dailyCover = daily.find((it) => it && it.pic);
  const dailyCoverHtml = dailyCover
    ? '<img src="' + esc(picUrl(dailyCover.pic)) + '" alt="" onerror="this.remove()" />'
    : (picUrl(roamCover) ? '<img src="' + esc(roamCover) + '" alt="" onerror="this.remove()" />' : '');

  const recentRows = recent.slice(0, 4).map((it, i) => {
    const pic = picUrl(it.pic);
    return '<button class="exp-recent-row" type="button" data-exp-recent="' + i + '" title="' +
        esc(it.title + (it.artist ? ' - ' + it.artist : '')) + '">' +
      '<span class="exp-recent-art">' + (pic ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />' : icon('music', 18)) + '</span>' +
      '<span class="exp-recent-copy"><strong>' + esc(it.title) + '</strong><span>' + esc(it.artist || '未知艺术家') + '</span></span>' +
      '<span class="exp-recent-dur">' + esc(durationText(it.duration)) + '</span>' +
    '</button>';
  }).join('');
  const recentBody = recent.length
    ? '<div class="exp-recent-list">' + recentRows + '</div>'
    : '<div class="exp-recent-empty"><span class="exp-recent-empty-ico">' + icon('clock', 24) + '</span>' +
      '<span>还没有听歌记录，先去曲库挑几首吧</span>' +
      '<button class="exp-cta exp-cta-sub" type="button" data-home-route="library">去曲库</button></div>';

  const weekDots = stats.days.map((sec, i) =>
    '<i class="' + (sec > 0 ? 'on' : '') + (i === today ? ' today' : '') + '"></i>').join('');
  const weekSub = stats.plays ? '本周播放 ' + stats.plays + ' 次' : '还没有听歌记录';

  root.innerHTML =
    '<div class="home-page exp-page" data-home-layout="expressive">' +
      '<div class="home-top exp-top">' +
        '<button class="home-search-entry exp-search" id="home-search-entry" type="button">' +
          '<span class="home-search-icon">' + icon('search', 18) + '</span>' +
          '<span class="home-search-text"><strong>搜索歌曲、歌手、专辑、播客</strong><span>' + esc(env.greeting()) + '，今天想听点什么？</span></span>' +
          '<kbd class="exp-kbd">搜索</kbd>' +
        '</button>' +
        '<div class="home-layout-toggle" role="group" aria-label="主页布局">' +
          '<button type="button" data-home-layout-btn="grid" title="规整网格布局">' + icon('list', 15) + '规整</button>' +
          '<button type="button" data-home-layout-btn="expressive" class="active" title="表现力布局">' + icon('sparkles', 15) + '表现力</button>' +
        '</div>' +
      '</div>' +
      (recents.length ? '<div class="home-recent exp-recent-chips">' + recents.map((kw) =>
        '<button class="home-recent-chip" type="button" data-home-recent="' + esc(kw) + '">' + icon('search', 12) + esc(kw) + '</button>').join('') + '</div>' : '') +

      '<div class="exp-bento">' +
        '<section class="exp-card exp-hero" id="home-hero" aria-label="今日推荐">' + heroStateMarkup(!daily.length && env.dailyLoading()) + '</section>' +

        '<div class="exp-side">' +
          '<button class="exp-card exp-fm" id="exp-fm-play" type="button" title="打开私人 FM">' +
            '<span class="exp-fm-head"><span class="exp-ico-badge">' + icon('sparkles', 15) + '</span>' +
              '<span class="exp-fm-arrow">' + icon('chevronRight', 15) + '</span></span>' +
            '<span class="exp-fm-copy"><strong>私人 FM</strong><span class="exp-fm-desc">按你的口味一直放下去</span></span>' +
            '<span class="exp-fm-btn" aria-hidden="true">' + icon('play', 20) + '</span>' +
          '</button>' +
          '<div class="exp-side-row">' +
            '<button class="exp-card exp-heart" id="exp-play-lib" type="button" title="随机播放我的曲库">' +
              (heartCover ? '<img class="exp-heart-bg" src="' + esc(heartCover) + '" alt="" loading="lazy" onerror="this.remove()" />' : '') +
              '<span class="exp-heart-head"><span class="exp-ico-badge">' + icon('heart', 15) + '</span><span>我的曲库</span></span>' +
              '<span class="exp-heart-count">' + esc(libCount) + ' <em>首</em></span>' +
              '<span class="exp-heart-mark" aria-hidden="true">' + icon('heartFill', 104) + '</span>' +
              '<span class="exp-heart-play" aria-hidden="true">' + icon('play', 16) + '</span>' +
            '</button>' +
            '<button class="exp-card exp-week" id="exp-week-card" type="button" data-home-route="stats" title="查看听歌统计" aria-label="本周听了，点击查看听歌统计">' +
              '<span class="exp-week-head"><span class="exp-ico-badge">' + icon('clock', 15) + '</span><span>本周听了</span></span>' +
              '<strong class="exp-week-big">' + minutesHtml(stats.seconds) + '</strong>' +
              '<span class="exp-week-sub">' + esc(weekSub) + '</span>' +
              '<span class="exp-week-dots" aria-hidden="true">' + weekDots + '</span>' +
            '</button>' +
          '</div>' +
        '</div>' +

        '<section class="exp-card exp-recent" aria-label="最近听过">' +
          '<div class="exp-recent-head">' +
            '<button class="exp-recent-title" type="button" title="查看全部最近播放" data-home-route="recent">' +
              '<h3>最近听过</h3><span class="exp-recent-link">查看全部</span></button>' +
            '<button class="exp-round-link" type="button" title="查看全部最近播放" data-home-route="recent">' + icon('chevronRight', 16) + '</button></div>' +
          recentBody +
        '</section>' +

        '<div class="exp-cover-pair">' +
          '<button class="exp-cover-card exp-cover-daily" id="exp-daily-cover" type="button" title="每日推荐歌单">' +
            '<span class="exp-cover-art" id="exp-daily-cover-art">' + dailyCoverHtml + '</span>' +
            '<span class="exp-cover-shade"></span>' +
            '<span class="exp-cover-text"><em>每日推荐歌单</em><strong>今日份好歌</strong><span>每天 0 点更新</span></span>' +
          '</button>' +
          '<button class="exp-cover-card exp-cover-roam" id="exp-roam-cover" type="button" title="随机漫游">' +
            '<span class="exp-cover-art">' + (roamCover ? '<img src="' + esc(roamCover) + '" alt="" loading="lazy" onerror="this.remove()" />' : '') +
              '<span class="exp-cover-initial">' + icon('compass', 40) + '</span></span>' +
            '<span class="exp-cover-shade"></span>' +
            '<span class="exp-cover-text"><em>私人 FM</em><strong>漫游电台</strong><span>越听越发现</span></span>' +
          '</button>' +
        '</div>' +
      '</div>' +

      '<section class="exp-shelf" aria-label="为你推荐">' +
        '<div class="home-section-head">' +
          '<div class="exp-shelf-title"><h2>为你推荐</h2><span>' + (daily.length ? '每日推荐 · 每天更新' : (libCount ? '来自你的曲库' : '等你来听')) + '</span></div>' +
          '<button class="home-link-btn" type="button" data-home-route="discover">查看全部' + icon('chevronRight', 15) + '</button>' +
        '</div>' +
        '<div class="exp-shelf-row" id="exp-shelf-row"></div>' +
      '</section>' +
    '</div>';

  const page = root.querySelector('.exp-page');

  // 绑定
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
    btn.addEventListener('click', () => {
      const next = btn.dataset.homeLayoutBtn === 'expressive' ? 'expressive' : 'grid';
      if (!page || page.dataset.homeLayout === next) return;
      state.settings.home_layout = next;
      env.saveLayout(next);
      env.rerender();
    });
  });
  root.querySelectorAll('[data-home-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.homeRoute));
  });
  root.querySelectorAll('[data-exp-recent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const index = Number(btn.dataset.expRecent);
      if (recentQueue[index]) playQueue(recentQueue, index);
    });
  });
  const playLib = root.querySelector('#exp-play-lib');
  if (playLib) playLib.addEventListener('click', playLibrary);
  const fmBtn = root.querySelector('#exp-fm-play');
  if (fmBtn) fmBtn.addEventListener('click', () => playFm(root));
  const roamBtn = root.querySelector('#exp-roam-cover');
  if (roamBtn) roamBtn.addEventListener('click', () => playFm(root));
  const dailyCoverBtn = root.querySelector('#exp-daily-cover');
  if (dailyCoverBtn) dailyCoverBtn.addEventListener('click', () => navigate('discover'));

  paintExpHero(env);
  startTimer(root, env);

  // 首次进入时 daily 可能未就绪：拉取后重绘 Hero / 封面 / 推荐横滑
  const run = async () => {
    const data = await env.fetchDaily(false);
    if (env.isStale() || !root.isConnected || !root.querySelector('.exp-page')) return;
    paintExpHero(env);
    if (data && !(data.items && data.items.length)) env.scheduleRetry();
  };
  run();
}

export default { renderExpressiveHome, paintExpHero, paintShelf, updateHeroCta };
