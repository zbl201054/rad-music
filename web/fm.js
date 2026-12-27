// Rad Music - 私人 FM 页面（#fm）
// 无限播放的「雷达」：口味自动取自听歌报告，播到队列尾部自动续批，喜欢 / 不感兴趣会反馈给推荐插件。
import { esc, fmtTime, coverUrl } from './api.js';
import { icon } from './icons.js';
import { player, playItem, openPlayerPage } from './app.js';
import {
  isFmActive, fmSnapshot, isFmLiked, currentTasteProfile,
  startFm, fmToggle, fmNext, fmPrev, fmLikeCurrent, fmDislikeCurrent, trackKey,
} from './core/fm.js';
import { tasteSummary } from './core/taste.js';

function picUrl(pic) {
  if (!pic) return '';
  const raw = String(pic);
  return /^(https?:|data:|blob:)/i.test(raw) ? raw : coverUrl(raw);
}

function tasteChips(summary, profile) {
  const chips = [];
  if (summary.hasHistory) {
    summary.topArtists.forEach((name) => chips.push('<span class="fm-taste-chip is-artist">' + icon('star', 13) + esc(name) + '</span>'));
    if (summary.trackCount) chips.push('<span class="fm-taste-chip">常听 ' + summary.trackCount + ' 首</span>');
    if (summary.recentCount) chips.push('<span class="fm-taste-chip">最近 ' + summary.recentCount + ' 首</span>');
    if (profile && profile.plays) chips.push('<span class="fm-taste-chip">累计播放 ' + profile.plays + ' 次</span>');
  } else {
    chips.push('<span class="fm-taste-chip">还没有听歌记录</span>');
    chips.push('<span class="fm-taste-chip">先按热门探索</span>');
  }
  return chips.join('');
}

function fmPageMarkup(profile) {
  const summary = tasteSummary(profile);
  return '<div class="fm-page" data-fm-status="idle">' +
    '<section class="fm-hero" aria-label="私人 FM">' +
      '<div class="fm-art" aria-hidden="true">' +
        '<span class="fm-art-glow"></span>' +
        '<div class="fm-art-img" id="fm-art-img"><span class="fm-art-fallback">' + icon('sparkles', 64) + '</span></div>' +
        '<span class="fm-art-badge">' + icon('sparkles', 14) + '<span>私人 FM</span></span>' +
      '</div>' +
      '<div class="fm-info">' +
        '<span class="fm-eyebrow">PRIVATE FM · 根据听歌报告实时推荐</span>' +
        '<h2 class="fm-title" id="fm-title">正在调频…</h2>' +
        '<p class="fm-artist" id="fm-artist">听歌报告正在生成你的专属电台</p>' +
        '<div class="fm-chips" id="fm-chips"></div>' +
        '<div class="fm-progress">' +
          '<span id="fm-cur">00:00</span>' +
          '<div class="fm-track"><i id="fm-fill"></i></div>' +
          '<span id="fm-dur">00:00</span>' +
        '</div>' +
        '<div class="fm-controls">' +
          '<button class="icon-btn fm-ctl" id="fm-prev" type="button" title="上一首" aria-label="上一首">' + icon('prev', 22) + '</button>' +
          '<button class="icon-btn fm-play" id="fm-play" type="button" title="播放" aria-label="播放">' + icon('play', 28) + '</button>' +
          '<button class="icon-btn fm-ctl" id="fm-next" type="button" title="下一首" aria-label="下一首">' + icon('next', 22) + '</button>' +
        '</div>' +
        '<div class="fm-actions">' +
          '<button class="fm-action" id="fm-like" type="button">' + icon('heart', 17) + '<span>喜欢</span></button>' +
          '<button class="fm-action" id="fm-dislike" type="button">' + icon('close', 17) + '<span>不感兴趣</span></button>' +
          '<button class="fm-action ghost" id="fm-open-player" type="button">' + icon('expand', 17) + '<span>播放页</span></button>' +
        '</div>' +
        '<div class="fm-status-line">' +
          '<p class="fm-status" id="fm-status" role="status">正在连接推荐插件…</p>' +
          '<button class="btn ghost fm-retry" id="fm-retry" type="button" hidden>' + icon('refresh', 15) + '重新调频</button>' +
        '</div>' +
      '</div>' +
    '</section>' +
    '<section class="fm-card fm-taste" aria-label="听歌报告口味">' +
      '<div class="fm-section-head">' +
        '<h3>听歌报告里的口味</h3>' +
        '<span>' + (summary.hasHistory ? '自动读取 · 无需填写' : '听得越多越准') + '</span>' +
      '</div>' +
      '<div class="fm-taste-chips" id="fm-taste-chips">' + tasteChips(summary, profile) + '</div>' +
      '<p class="fm-taste-desc">常听歌手、最近播放和音源习惯会自动参与推荐；不喜欢当前这首点「不感兴趣」，之后不会再推。</p>' +
    '</section>' +
    '<section class="fm-card fm-upnext" aria-label="接下来">' +
      '<div class="fm-section-head">' +
        '<h3>接下来</h3>' +
        '<span id="fm-upnext-count">无限续播</span>' +
      '</div>' +
      '<div class="fm-upnext-list" id="fm-upnext"></div>' +
    '</section>' +
  '</div>';
}

function updateNow(root, current, snap) {
  const title = root.querySelector('#fm-title');
  const artist = root.querySelector('#fm-artist');
  const art = root.querySelector('#fm-art-img');
  if (current) {
    if (title) title.textContent = current.title || '(未知标题)';
    if (artist) artist.textContent = [current.artist || '未知艺术家', current.sourceLabel].filter(Boolean).join(' · ');
    if (art) {
      const pic = picUrl(current.pic);
      if (pic) art.innerHTML = '<img src="' + esc(pic) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()" />';
      else art.innerHTML = '<span class="fm-art-fallback">' + icon('music', 64) + '</span>';
    }
  } else {
    if (title) title.textContent = snap.active || snap.loading ? '正在调频…' : '私人 FM';
    if (artist) artist.textContent = snap.error || '根据你的听歌报告，挑一些适合现在听的歌';
    if (art) art.innerHTML = '<span class="fm-art-fallback">' + icon('sparkles', 64) + '</span>';
  }
}

function updateChips(root, current, snap) {
  const chips = root.querySelector('#fm-chips');
  if (!chips) return;
  if (!current) {
    if (chips.innerHTML) { chips.innerHTML = ''; chips.dataset.sig = ''; }
    return;
  }
  const queue = snap.active ? player.queue : [];
  const local = snap.active ? (player.index + 1) : 0;
  const sig = [current.sourceLabel || '', queue.length, local].join('|');
  if (chips.dataset.sig === sig) return;
  chips.dataset.sig = sig;
  chips.innerHTML =
    (current.sourceLabel ? '<span class="fm-chip">' + icon('link', 13) + esc(current.sourceLabel) + '</span>' : '') +
    (queue.length ? '<span class="fm-chip">队列第 ' + local + ' / ' + queue.length + ' 首 · 自动续播</span>' : '<span class="fm-chip">无限播放</span>');
}

function updateUpnext(root, snap) {
  const list = root.querySelector('#fm-upnext');
  const count = root.querySelector('#fm-upnext-count');
  if (!list) return;
  const active = snap.active;
  const queue = active ? player.queue : [];
  const start = active ? player.index + 1 : 0;
  const upcoming = queue.slice(start, start + 6);
  const sig = active + '|' + queue.length + '|' + start + '|' + upcoming.map((it) => trackKey(it)).join('~');
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  if (count) count.textContent = active ? ('还有 ' + Math.max(0, queue.length - start) + ' 首 · 播完自动续' ) : '无限续播';
  if (!upcoming.length) {
    list.innerHTML = '<div class="fm-upnext-empty">' +
      (snap.active ? (snap.loading ? '正在续下一批…' : '快播完了，下一批会很快接上') : '开始播放后会显示接下来的歌') + '</div>';
    return;
  }
  list.innerHTML = upcoming.map((it, i) => {
    const index = start + i;
    const pic = picUrl(it.pic);
    return '<button class="fm-upnext-row" type="button" data-fm-jump="' + index + '" title="播放这首">' +
      '<span class="fm-upnext-art">' + (pic ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />' : icon('music', 16)) + '</span>' +
      '<span class="fm-upnext-text"><strong>' + esc(it.title || '(未知标题)') + '</strong><span>' + esc(it.artist || '未知艺术家') + '</span></span>' +
      '<span class="fm-upnext-dur">' + (it.duration ? fmtTime(it.duration * 1000) : '--:--') + '</span>' +
    '</button>';
  }).join('');
}

function updateTaste(root, profile) {
  const box = root.querySelector('#fm-taste-chips');
  if (!box) return;
  const summary = tasteSummary(profile);
  const sig = JSON.stringify([summary.topArtists, summary.hasHistory, summary.trackCount, profile.plays]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.innerHTML = tasteChips(summary, profile);
}

function tick(root, timerRef) {
  if (!root.isConnected || !root.querySelector('.fm-page')) {
    if (timerRef.id) { clearInterval(timerRef.id); timerRef.id = 0; }
    return;
  }
  const snap = fmSnapshot();
  const page = root.querySelector('.fm-page');
  const stateName = snap.active
    ? (player.current ? (player.playing ? 'playing' : 'paused') : 'loading')
    : (snap.loading ? 'loading' : (snap.status === 'error' ? 'error' : 'idle'));
  if (page) page.dataset.fmStatus = stateName;

  const current = snap.active ? player.current : null;
  const sig = current ? [trackKey(current), current.title, current.artist, current.pic, current.sourceLabel].join('|') : '';
  if (page && page.dataset.fmSig !== sig) {
    page.dataset.fmSig = sig;
    updateNow(root, current, snap);
  }
  updateChips(root, current, snap);

  const playBtn = root.querySelector('#fm-play');
  if (playBtn) {
    const playing = snap.active && player.playing;
    const iconName = snap.loading && !current ? 'refresh' : (playing ? 'pause' : 'play');
    if (playBtn.dataset.sig !== iconName) {
      playBtn.dataset.sig = iconName;
      playBtn.innerHTML = icon(iconName, 28);
      playBtn.title = playing ? '暂停' : '播放';
      playBtn.classList.toggle('is-playing', playing);
      playBtn.classList.toggle('is-busy', snap.loading && !current);
    }
  }

  const dur = (player.duration || (current && current.duration ? current.duration * 1000 : 0) || 0);
  const pos = Math.max(0, Math.min(dur || 0, player.position || 0));
  const curEl = root.querySelector('#fm-cur');
  const durEl = root.querySelector('#fm-dur');
  const fill = root.querySelector('#fm-fill');
  if (curEl) curEl.textContent = fmtTime(pos);
  if (durEl) durEl.textContent = dur ? fmtTime(dur) : '--:--';
  if (fill) fill.style.width = (dur > 0 ? Math.min(100, (pos / dur) * 100) : 0) + '%';

  const likeBtn = root.querySelector('#fm-like');
  if (likeBtn) {
    const liked = !!current && isFmLiked(current);
    likeBtn.classList.toggle('is-on', liked);
    if (likeBtn.dataset.sig !== (liked ? '1' : '0')) {
      likeBtn.dataset.sig = liked ? '1' : '0';
      likeBtn.innerHTML = icon(liked ? 'heartFill' : 'heart', 17) + '<span>' + (liked ? '已喜欢' : '喜欢') + '</span>';
    }
  }

  const status = root.querySelector('#fm-status');
  const retry = root.querySelector('#fm-retry');
  if (status) {
    let text = '';
    if (snap.active) {
      if (snap.loading) text = '正在续播下一批…';
      else if (snap.error) text = snap.error;
      else if (player.playing) text = '正在播放 · 私人 FM 会一直放下去';
      else text = '已暂停 · 按播放继续';
    } else if (snap.loading) {
      text = '正在根据你的听歌报告调频…';
    } else if (snap.status === 'error') {
      text = snap.error || '私人 FM 暂时不可用';
    } else {
      text = '点播放开始私人 FM';
    }
    if (status.dataset.sig !== text) { status.dataset.sig = text; status.textContent = text; }
  }
  if (retry) retry.hidden = !(stateName === 'error' || (!snap.active && snap.status === 'error'));

  updateUpnext(root, snap);
  if (!tick._tasteAt || Date.now() - tick._tasteAt > 4000) {
    tick._tasteAt = Date.now();
    try { updateTaste(root, currentTasteProfile()); } catch (error) { /* 忽略 */ }
  }
}

export async function renderFm(root) {
  let profile = { has_history: false, artists: [], tracks: [], recent_tracks: [], plays: 0 };
  try { profile = currentTasteProfile(); } catch (error) { /* 使用空报告兜底 */ }
  root.innerHTML = fmPageMarkup(profile);
  const timerRef = { id: 0 };

  const page = root.querySelector('.fm-page');
  const on = (selector, handler) => {
    const el = root.querySelector(selector);
    if (el) el.addEventListener('click', handler);
  };
  on('#fm-play', () => { fmToggle(); tick(root, timerRef); });
  on('#fm-next', () => { fmNext(); tick(root, timerRef); });
  on('#fm-prev', () => { fmPrev(); tick(root, timerRef); });
  on('#fm-like', () => { fmLikeCurrent(); tick(root, timerRef); });
  on('#fm-dislike', () => { fmDislikeCurrent(); tick(root, timerRef); });
  on('#fm-open-player', () => openPlayerPage());
  on('#fm-retry', () => { startFm(); tick(root, timerRef); });
  const upnext = root.querySelector('#fm-upnext');
  if (upnext) upnext.addEventListener('click', (event) => {
    const btn = event.target && event.target.closest ? event.target.closest('[data-fm-jump]') : null;
    if (!btn || !isFmActive()) return;
    const index = Number(btn.dataset.fmJump);
    if (!Number.isFinite(index) || index < 0 || index >= player.queue.length) return;
    const item = player.queue[index];
    if (!item) return;
    player.index = index;
    playItem(item);
    tick(root, timerRef);
  });
  if (page) page.dataset.fmSig = '';

  tick(root, timerRef);
  if (timerRef.id) clearInterval(timerRef.id);
  timerRef.id = setInterval(() => tick(root, timerRef), 400);

  // 进入页面：若当前不是 FM 队列就自动调频开始播放；已在 FM 中则只刷新页面不打断
  if (!isFmActive()) {
    startFm().then(() => tick(root, timerRef));
  }
  tick(root, timerRef);
}

export default { renderFm };
