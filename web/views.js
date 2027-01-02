// Rad Music - 各功能页面视图
import { api, esc, errText, fmtTime, fmtDuration, fmtBytes, toast, formatDate,
  qualityBadge, qualityLabel, qualityDetail, sortQualities, qualityRank,
  lyricLinesFromData, coverUrl, coverProxyUrl, isAudioSourcePlugin, openFilePicker } from './api.js';
import { icon } from './icons.js';
import {
  state, player, $, $$, openModal, closeModal, confirmDialog, promptDialog,
  contextMenu, closeContextMenu, navigate, setTopbarActions, loadLibrary,
  playQueue, enqueue, enqueueAndPlay, addToPlaylistFlow, itemFromTrack, itemFromResult,
  platformLabel, variantsFor, saveSettings, renderPlayer, openMvStage, playRemoteMv, stop,
  animateContentSwap
} from './app.js';
// 歌单分享 / 曲库导出导入（.rdl / .rdm），实现见 share.js
import {
  sharePlaylistFile, exportPlaylistPackage, playlistShareMenu, openLibraryExportDialog,
  pickAndImportShare, importShareFiles, SHARE_ACCEPT
} from './share.js';
// 「打开所在文件夹」：打不开时统一弹窗说明（见 reveal.js）
import { revealInFolder } from './reveal.js';
import { renderHome, renderMore, renderPluginPage } from './home.js';
import { renderRecent } from './recent.js';
import { renderStats } from './stats.js';
import { renderFm } from './fm.js';
import { buildTasteProfile, tasteSummary } from './core/taste.js';

// ---------------------------------------------------------------- 小工具
// 封面可能是在线 URL、data: URL，或曲库相对路径 covers/<hash>.<ext>；
// 相对路径必须经 coverUrl() 走宿主 /music/cover/ 路由，否则浏览器直接 404。
// data-cover-fallback 交给 app.js 的全局 error 捕获：直连失败（防盗链 / 明文被拦 / UA 被拒）
// 时先换同源代理再试一次，两次都失败才 remove —— 别让一次网络抖动把整行封面永久抹掉。
function coverImgMarkup(pic, extraAttrs = '') {
  if (!pic) return '';
  const proxy = coverProxyUrl(pic);
  return '<img src="' + esc(coverUrl(pic)) + '" alt="" referrerpolicy="no-referrer"' +
    (proxy ? ' data-cover-fallback="' + esc(proxy) + '"' : '') + extraAttrs + ' onerror="this.remove()" />';
}

function coverMarkup(pic, size = 20) {
  if (pic) return coverImgMarkup(pic);
  return icon('music', size);
}

// ---------------------------------------------------------------- 搜索补海报
// 搜索结果里有的曲目本身没有封面（本地文件、部分在线条目）→ 行内只剩一个音符图标。
// 这里按「第一个可用在线源」的 platform|id 向宿主补一张：宿主调插件 get_pic 拿远程图，
// 下载后落 covers/<hash>.<ext>，返回相对路径，下次搜索直接命中本地海报。
function searchCoverKey(source) {
  if (!source || !source.platform || !source.id) return '';
  return source.platform + '|' + String(source.id);
}

function searchCoverCache() {
  if (!state.search.covers) state.search.covers = {};
  return state.search.covers;
}

// 取不到海报的键记下来，同一首歌不要反复问插件（负缓存只在本次会话有效）
function searchCoverMisses() {
  if (!state.search.coverMiss) state.search.coverMiss = new Set();
  return state.search.coverMiss;
}

function preferredOnlineSource(entry) {
  const sources = safeArray(entry && entry.sources)
    .filter((source) => source.platform && source.platform !== 'local');
  return sources.find((source) => source.available !== false) || sources[0] || null;
}

// 补图对象：优先在线音源；纯本地行的曲目也能补——宿主按歌名 + 歌手去音源找封面
function preferredCoverSource(entry) {
  const online = preferredOnlineSource(entry);
  if (online) return online;
  return safeArray(entry && entry.sources)
    .find((source) => source.platform === 'local' && source.id) || null;
}

function patchSearchCover(host, ri, pic) {
  const box = $('[data-card="' + ri + '"] .track-cover', host);
  if (!box) return;
  box.classList.remove('cover-pending');
  box.innerHTML = coverMarkup(pic);
}

function markCoverPending(host, ri, pending) {
  const box = $('[data-card="' + ri + '"] .track-cover', host);
  if (box) box.classList.toggle('cover-pending', !!pending);
}

async function requestSearchCovers(tasks) {
  const result = new Map();
  if (!tasks.length) return result;
  const response = await api('POST', '/music/search/covers', {items: tasks});
  if (response.code !== 0) return result;
  for (const item of safeArray(response.data && response.data.items)) {
    if (item && item.pic) result.set(item.platform + '|' + String(item.id), item.pic);
  }
  return result;
}

// 只为「整行都没有封面」的曲目补图；在线行每批 8 条，本地行一次一首
// （本地行要宿主联网匹配，串行问才不会把单线程宿主堵住）
async function fillSearchCovers(entries, host) {
  const cache = searchCoverCache();
  const misses = searchCoverMisses();
  const online = [];
  const local = [];
  entries.forEach((entry, ri) => {
    const sources = safeArray(entry && entry.sources);
    const item = (entry && entry.item) || {};
    const hasCover = !!item.pic || sources.some((source) =>
      (source.base && source.base.pic) || (searchCoverKey(source) && cache[searchCoverKey(source)]));
    if (hasCover) return;
    const source = preferredCoverSource(entry);
    const key = searchCoverKey(source);
    if (!key || cache[key] || misses.has(key)) return;
    const task = {ri, key, platform: source.platform, id: String(source.id)};
    if (source.platform === 'local') {
      task.title = item.title || '';
      task.artist = safeArray(item.artists).join(' / ');
      task.duration = Number(item.duration) || 0;
      if (!task.title) return;
      local.push(task);
    } else {
      online.push(task);
    }
  });
  if (!online.length && !local.length) return;
  const applyTasks = async (chunk, payloadOf) => {
    chunk.forEach((task) => markCoverPending(host, task.ri, true));
    const got = await requestSearchCovers(chunk.map(payloadOf));
    for (const task of chunk) {
      const pic = got.get(task.key);
      if (pic) {
        cache[task.key] = pic;
        patchSearchCover(host, task.ri, pic);
      } else {
        misses.add(task.key);
        markCoverPending(host, task.ri, false);
      }
    }
  };
  for (let i = 0; i < online.length; i += 8) {
    await applyTasks(online.slice(i, i + 8), (task) => ({platform: task.platform, id: task.id}));
  }
  // 本地行每屏最多补 3 首（每首都要联网匹配 + 下图），剩下的滚动/重渲染时再补
  for (const task of local.slice(0, 3)) {
    await applyTasks([task], () => ({platform: 'local', id: task.id, title: task.title,
      artist: task.artist, duration: task.duration}));
  }
}

// 远程封面加载失败（换网络 / 防盗链 / 域名被劫持）→ 让宿主下载一份本地副本再换上去
function bindSearchCoverRetry(host) {
  if (!host || host.dataset.coverRetry === '1') return;
  host.dataset.coverRetry = '1';
  host.addEventListener('error', (event) => {
    const img = event.target;
    if (!img || img.tagName !== 'IMG') return;
    const card = img.closest ? img.closest('.result-card') : null;
    if (!card) return;
    const ri = Number(card.dataset.card);
    const entry = safeArray(state.search.entries)[ri];
    const source = preferredOnlineSource(entry);
    const key = searchCoverKey(source);
    if (!key) return;
    const cache = searchCoverCache();
    const misses = searchCoverMisses();
    if (cache[key] || misses.has(key)) return;
    misses.add(key);   // 同一首只重试一次，失败也不循环
    const remote = img.getAttribute('src') || '';
    const payload = {platform: source.platform, id: String(source.id)};
    if (/^https?:/i.test(remote)) payload.url = remote;
    markCoverPending(host, ri, true);
    requestSearchCovers([payload]).then((got) => {
      const pic = got.get(key);
      if (pic && pic !== remote) {
        cache[key] = pic;
        patchSearchCover(host, ri, pic);
      } else {
        // 宿主也拿不到 → 退回音符图标，别留一个空白方块
        patchSearchCover(host, ri, '');
      }
    });
  }, true);
}

function qualityLine(quality) {
  const detail = qualityDetail(quality);
  return esc(qualityLabel(quality)) + (detail ? ' · ' + esc(detail) : '');
}

function emptyState(title, detail, iconName = 'music') {
  return '<div class="empty">' + icon(iconName, 42) + '<strong>' + esc(title) + '</strong>' +
    (detail ? '<span>' + esc(detail) + '</span>' : '') + '</div>';
}

function spinnerRow(text) {
  return '<div class="empty"><strong>' + esc(text || '加载中…') + '</strong></div>';
}

function safeArray(value) { return Array.isArray(value) ? value : []; }

async function libraryItems() {
  const tracks = await loadLibrary();
  return tracks;
}

// 把本地曲目按 song_key 聚合成「同一首歌的不同音质」
function groupLibrary(tracks) {
  const groups = new Map();
  for (const track of tracks) {
    const key = track.song_key || track.group_key || ('sha:' + track.sha);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(track);
  }
  const list = [];
  for (const [key, variantsRaw] of groups) {
    const variants = variantsRaw.slice().sort((a, b) =>
      qualityRank(b.quality && b.quality.level) - qualityRank(a.quality && a.quality.level));
    const best = variants[0];
    list.push({
      key,
      best,
      variants,
      // 最高音质那条未必有封面（常见于本地文件），回退到任一带封面的版本
      pic: best.pic || (variants.find((track) => track.pic) || {}).pic || '',
      title: best.name || '(未知标题)',
      artist: best.author || '未知艺术家',
      album: best.album || '',
      duration: Number(best.duration) || 0,
      // 自定义合并：这些音质版本是用户手动合到一起的（可取消合并）
      merged: !!best.merged,
      mergeCount: Number(best.merge_count) || 0
    });
  }
  list.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
  return list;
}

function bindTrackActions(root, {onPlay, onAdd, extraMenu} = {}) {
  $$('[data-play-key]', root).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (onPlay) onPlay(button.dataset.playKey, button.dataset.playSha || '');
    });
  });
  $$('[data-add-key]', root).forEach((button) => {
    button.addEventListener('click', (event) => { event.stopPropagation(); if (onAdd) onAdd(button.dataset.addKey); });
  });
  $$('[data-more-key]', root).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const rect = button.getBoundingClientRect();
      const key = button.dataset.moreKey;
      const items = [];
      if (extraMenu) items.push(...extraMenu(key));
      contextMenu(rect.left - 160, rect.bottom + 6, items);
    });
  });
}

function trackRowMarkup({index, title, artist, pic, duration, qualityHtml, actionsHtml, expandable, expandCount, key, sha, playing, dataAttrs = '', lead = null, selected = false}) {
  return '<div class="track-row' + (playing ? ' playing' : '') + (selected ? ' selected' : '') + '" ' + dataAttrs + ' data-track="' + esc(key || '') + '">' +
    '<div class="track-index">' + (lead != null ? lead : (playing ? icon('play', 12) : (index != null ? index : ''))) + '</div>' +
    '<div class="track-cover">' + coverMarkup(pic) + '</div>' +
    '<div class="track-main">' +
      '<div class="track-title-line"><span class="track-name">' + esc(title) + '</span>' +
      (expandable ? '<button class="chip-btn" style="height:22px;padding:0 9px;font-size:11px" data-expand="' + esc(key) + '">' +
        icon('chevronDown', 13, 'caret') + (expandCount || '') + '</button>' : '') +
      '</div>' +
      '<div class="track-sub"><span>' + esc(artist) + '</span>' +
        (qualityHtml ? '<span class="sep">·</span>' + qualityHtml : '') + '</div>' +
    '</div>' +
    (actionsHtml || '') +
    '<div class="track-duration">' + (duration ? fmtDuration(duration) : '--:--') + '</div>' +
  '</div>';
}

// ---------------------------------------------------------------- 曲库
export async function renderLibrary(root) {
  // 曲库有账户属性：未向当前本地账户开放时不展示曲库内容
  if (state.libraryBlocked) {
    setTopbarActions('');
    const owner = state.libraryOwnerName || '曲库所有者';
    root.innerHTML = '<div class="empty library-blocked"><strong>当前曲库未向此账户开放</strong>' +
      '<p>曲库所有者：' + esc(owner) + '。请让所有者在「设置 → 账号 → 曲库权限」中把曲库开放给当前账户后重试。</p>' +
      '<div class="row" style="justify-content:center;margin-top:12px">' +
        '<button class="btn primary" id="lib-goto-accounts">前往账号设置</button>' +
        '<button class="btn ghost" id="lib-recheck-access">重新检查</button>' +
      '</div></div>';
    const go = $('#lib-goto-accounts', root);
    if (go) go.addEventListener('click', () => { location.hash = '#settings/accounts'; });
    const recheck = $('#lib-recheck-access', root);
    if (recheck) recheck.addEventListener('click', async () => {
      const status = await api('GET', '/music/accounts/status');
      if (status.code === 0 && status.data) {
        state.libraryAccess = status.data.library_access || 'none';
        state.libraryBlocked = state.libraryAccess === 'none';
        state.libraryOwnerName = status.data.library_owner_name || state.libraryOwnerName;
      }
      if (!state.libraryBlocked) { await loadLibrary(true); renderLibrary(root); }
      else toast('曲库仍未向当前账户开放', 'warn');
    });
    return;
  }
  const selectMode = librarySelectMode();
  setTopbarActions(
    '<button class="btn" id="lib-import">' + icon('upload', 16) + '导入</button>' +
    '<button class="btn' + (selectMode ? ' primary' : '') + '" id="lib-select" title="多选：批量加入歌单、加入队列、导出或合并曲目">' +
      icon('checkSquare', 16) + (selectMode ? '退出多选' : '多选') + '</button>' +
    '<button class="btn" id="lib-export" title="把曲库里的音频导出为普通文件或 .rdm 音频包">' +
      icon('download', 16) + '导出</button>' +
    '<button class="icon-btn" id="lib-refresh" title="刷新曲库">' + icon('refresh', 19) + '</button>' +
    '<button class="icon-btn" id="lib-playall" title="播放全部">' + icon('play', 19) + '</button>',
    (host) => {
      $('#lib-import', host).addEventListener('click', (event) => {
        // 必须阻止冒泡：document 上的点击监听会在本次点击结束时把刚打开的菜单关掉
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const reload = () => { loadLibrary(true).then(() => renderLibrary(root)); };
        contextMenu(rect.left - 160, rect.bottom + 6, [
          {label: '导入音频文件…', icon: 'upload', onClick: () => pickAndImportShare({onDone: reload})},
          {label: '导入歌单 / 音频包…', icon: 'file', onClick: () => pickAndImportShare({onDone: reload})},
          {divider: true},
          {label: '打开导入页（扫描目录 / 报告）', icon: 'chevronRight', onClick: () => navigate('import')}
        ]);
      });
      $('#lib-export', host).addEventListener('click', () => {
        // 导出当前列表（尊重筛选与搜索）：每个音质版本都算一条
        const groups = Array.isArray(state.viewGroups) ? state.viewGroups : [];
        const tracks = groups.flatMap((group) => group.variants);
        const filter = libraryFilter();
        const keyword = String((state.viewState && state.viewState.libraryKeyword) || '').trim();
        openLibraryExportDialog({
          tracks,
          filtered: !!keyword || !!filter.platform || !!filter.qualityMin || filter.sort !== 'title'
        });
      });
      $('#lib-select', host).addEventListener('click', () => {
        state.viewState.librarySelectMode = !librarySelectMode();
        librarySelected().length = 0;
        renderLibrary(root);
      });
      $('#lib-refresh', host).addEventListener('click', async () => {
        await loadLibrary(true);
        renderLibrary(root);
        toast('曲库已刷新', 'ok');
      });
      $('#lib-playall', host).addEventListener('click', async () => {
        // 「播放全部」播的是眼前这份列表（尊重筛选 / 搜索 / 排序），与单曲播放口径一致
        const groups = Array.isArray(state.viewGroups) ? state.viewGroups : groupLibrary(await libraryItems());
        if (!groups.length) { toast('没有可播放的曲目'); return; }
        const items = groups.map((group) => itemFromTrack(group.best)).filter(Boolean);
        if (!items.length) { toast('没有可播放的曲目'); return; }
        playQueue(items, 0);
        toast('播放曲库 · 队列共 ' + items.length + ' 首', 'ok');
      });
    });

  root.innerHTML = spinnerRow('读取曲库…');
  await Promise.all([loadLibrary(), ensureSearchPlatforms().catch(() => {})]);
  renderLibraryBody(root);
  backfillCovers(root);
}

// 封面补齐（后台静默，最多 3 轮、每轮 6 条）
//
// 曲库里多数条目的 pic 还是音源 CDN 的远程地址，本地导入的甚至没有 pic —— 列表每行都得
// 现拉一次 CDN，弱网或带 Referer 校验的源直接掉成默认占位图。服务端能把它们落成
// covers/ 本地文件并回写 base.json（同源 /music/cover/ 路由），这里分几轮叫它做，
// 拿到结果就地替换 pic 再重画列表，用户不用手动刷新。
let coverBackfillRunning = false;

async function backfillCovers(root) {
  if (coverBackfillRunning) return;
  const needsCover = () => (state.library || []).filter((item) => {
    const pic = String(item.pic || '');
    return !pic || /^https?:/i.test(pic);
  });
  if (!needsCover().length) return;
  coverBackfillRunning = true;
  try {
    for (let round = 0; round < 3; round++) {
      if (!needsCover().length) break;
      const result = await api('POST', '/music/library/covers', {limit: 6});
      if (!result || result.code !== 0) break;
      const items = (result.data && result.data.items) || [];
      if (!items.length) break;
      for (const entry of items) {
        const target = (state.library || []).find((item) => item.sha && item.sha === entry.sha);
        if (target) target.pic = entry.pic;
      }
      // 页面还在曲库上才重画（用户可能已经切走），否则只更新内存，下次进来自带封面
      if (root && root.isConnected) renderLibraryBody(root);
      if (!Number(result.data && result.data.remaining)) break;
    }
  } catch (error) {
    // 补封面是锦上添花：失败就留着远程图，不影响曲库其他功能
  } finally {
    coverBackfillRunning = false;
  }
}

function libraryFilter() {
  state.viewState = state.viewState || {};
  state.viewState.libraryFilter = Object.assign(
    {platform: '', qualityMin: '', sort: 'title'}, state.viewState.libraryFilter || {});
  return state.viewState.libraryFilter;
}

// 多选：开关与已选 song_key（页面级临时状态，不持久化）
function librarySelectMode() {
  state.viewState = state.viewState || {};
  return !!state.viewState.librarySelectMode;
}

function librarySelected() {
  state.viewState = state.viewState || {};
  if (!Array.isArray(state.viewState.librarySelected)) state.viewState.librarySelected = [];
  return state.viewState.librarySelected;
}

// 播放曲库里的某一首：把「当前可见曲库」（尊重筛选与排序）整体作为播放列表，
// 从点中的这首开始播，其余曲目自动排在它前后一起进队列，播完一首不会就此停住。
// variantSha：指定播放某个具体音质版本（多音质堆叠展开行里的「播放」）。
function playLibrarySelection(groups, key, {variantSha = ''} = {}) {
  const at = (groups || []).findIndex((group) => group.key === key);
  if (at < 0) return;
  const items = [];
  let start = 0;
  groups.forEach((group, index) => {
    const variant = (variantSha && index === at)
      ? safeArray(group.variants).find((track) => track.sha === variantSha)
      : null;
    const item = itemFromTrack(variant || group.best);
    if (!item) return;
    if (index === at) start = items.length;
    items.push(item);
  });
  if (!items.length) return;
  playQueue(items, start);
  toast('播放曲库 · 队列共 ' + items.length + ' 首', 'ok');
}

// listOnly：只重建列表区（#lib-list），不动工具栏与搜索框。
// 搜索框每次输入都重绘整页 innerHTML 的话，输入法组字中的拼音元素会被销毁，
// 中文就「打不出字」；所以输入过滤只替换列表。
function renderLibraryBody(root, options) {
  const listOnly = !!(options && options.listOnly);
  const keyword = String((state.viewState && state.viewState.libraryKeyword) || '').trim().toLowerCase();
  state.viewState = state.viewState || {};
  const filter = libraryFilter();
  const qualityNeed = filter.qualityMin ? qualityRank(filter.qualityMin) : 0;
  const platforms = Array.from(new Set(state.library.map((track) => track.platform || 'local'))).sort();
  const groups = groupLibrary(state.library).filter((group) => {
    if (keyword && !(group.title + ' ' + group.artist + ' ' + group.album).toLowerCase().includes(keyword)) return false;
    if (filter.platform && !group.variants.some((track) => (track.platform || 'local') === filter.platform)) return false;
    if (qualityNeed && !group.variants.some((track) => qualityRank(track.quality && track.quality.level) >= qualityNeed)) return false;
    return true;
  });
  if (filter.sort === 'artist') {
    groups.sort((a, b) => String(a.artist).localeCompare(String(b.artist), 'zh-Hans-CN'));
  } else if (filter.sort === 'duration') {
    groups.sort((a, b) => Number(a.duration) - Number(b.duration));
  } else if (filter.sort === 'quality') {
    groups.sort((a, b) => qualityRank(b.best.quality && b.best.quality.level) - qualityRank(a.best.quality && a.best.quality.level));
  } else if (filter.sort === 'album') {
    groups.sort((a, b) => String(a.album || '').localeCompare(String(b.album || ''), 'zh-Hans-CN'));
  }
  state.viewGroups = groups;
  const totalTracks = state.library.length;
  const filterActive = !!(filter.platform || filter.qualityMin || filter.sort !== 'title');
  const selectMode = librarySelectMode();
  const selected = librarySelected().filter((key) => groups.some((group) => group.key === key));
  const toolbar =
    '<div class="toolbar">' +
      '<div class="search-field">' + icon('search', 18) +
        '<input type="search" id="lib-filter" placeholder="筛选曲目（歌名 / 歌手 / 专辑）" value="' + esc(keyword) + '" />' +
      '</div>' +
      '<select class="filter-select" id="lib-platform" title="按音源筛选">' +
        '<option value="">全部音源</option>' +
        platforms.map((platform) => '<option value="' + esc(platform) + '"' +
          (filter.platform === platform ? ' selected' : '') + '>' +
          esc(platform === 'local' ? '本地文件' : platformName(platform)) + '</option>').join('') +
      '</select>' +
      '<select class="filter-select" id="lib-quality" title="按音质筛选">' +
        SEARCH_QUALITIES.map((option) => '<option value="' + esc(option.id) + '"' +
          (filter.qualityMin === option.id ? ' selected' : '') + '>' +
          (option.id ? option.label : '全部音质') + '</option>').join('') +
      '</select>' +
      '<select class="filter-select" id="lib-sort" title="排序方式">' +
        '<option value="title"' + (filter.sort === 'title' ? ' selected' : '') + '>按标题</option>' +
        '<option value="artist"' + (filter.sort === 'artist' ? ' selected' : '') + '>按歌手</option>' +
        '<option value="album"' + (filter.sort === 'album' ? ' selected' : '') + '>按专辑</option>' +
        '<option value="quality"' + (filter.sort === 'quality' ? ' selected' : '') + '>按音质</option>' +
        '<option value="duration"' + (filter.sort === 'duration' ? ' selected' : '') + '>按时长</option>' +
      '</select>' +
      (filterActive ? '<button class="chip-btn" id="lib-reset">' + icon('refresh', 14) + '重置</button>' : '') +
      '<span class="tag" id="lib-count">' + groups.length + ' 首 / ' + totalTracks + ' 个版本</span>' +
      (groups.some((group) => group.variants.length > 1) ? '<span class="tag accent">含多音质堆叠</span>' : '') +
    '</div>';
  // 多选操作条：批量加入歌单 / 加入队列 / 导出所选 / 合并所选
  const selectBar = selectMode
    ? '<div class="toolbar select-bar">' +
        '<span class="tag accent">多选</span>' +
        '<span class="tag" id="lib-select-count">已选 ' + selected.length + ' 首</span>' +
        '<button class="chip-btn" id="lib-select-all">全选</button>' +
        '<button class="chip-btn" id="lib-select-invert">反选</button>' +
        '<button class="chip-btn" id="lib-select-clear"' + (selected.length ? '' : ' disabled') + '>清空</button>' +
        '<span class="spacer"></span>' +
        '<button class="btn primary" id="lib-select-playlist"' + (selected.length ? '' : ' disabled') + '>' +
          icon('playlist', 16) + '加入歌单</button>' +
        '<button class="btn" id="lib-select-queue"' + (selected.length ? '' : ' disabled') + '>' +
          icon('queue', 16) + '加入队列</button>' +
        '<button class="btn" id="lib-select-export"' + (selected.length ? '' : ' disabled') + '>' +
          icon('download', 16) + '导出所选</button>' +
        '<button class="btn" id="lib-select-merge"' + (selected.length >= 2 ? '' : ' disabled') +
          ' title="把识别错误拆开的多条曲目合并为同一首歌">' + icon('link', 16) + '合并所选</button>' +
        '<button class="chip-btn" id="lib-select-exit">退出</button>' +
      '</div>'
    : '';
  const head = toolbar + selectBar;
  // 列表区独立容器：搜索时只重建 #lib-list，输入框本身不替换（否则打断中文输入法组字）
  if (!listOnly || !$('#lib-list', root)) {
    root.innerHTML = '<div id="lib-head">' + head + '</div><div id="lib-list"></div>';
    bindLibrarySearch(root);
    bindLibraryFilters(root);
    if (selectMode) bindLibrarySelectBar(root, groups);
  }
  const countTag = $('#lib-count', root);
  if (countTag) countTag.textContent = groups.length + ' 首 / ' + totalTracks + ' 个版本';
  const host = $('#lib-list', root) || root;
  if (!groups.length) {
    host.innerHTML = emptyState(totalTracks ? '没有匹配的曲目' : '曲库还是空的',
      totalTracks ? '换个关键词，或放宽音源 / 音质筛选。' : '到「导入」页上传音频文件，或扫描本地目录。', 'library');
    bindLibraryRows(host, root, groups, selectMode);
    return;
  }
  host.innerHTML = '<div class="track-list">' +
    groups.map((group, index) => {
      const best = group.best;
      const playing = player.current && !!best.song_key && player.current.songKey === best.song_key;
      const actions =
        '<div class="track-actions">' +
          '<button class="icon-btn" data-play-key="' + esc(group.key) + '" title="播放">' + icon('play', 17) + '</button>' +
          '<button class="icon-btn" data-add-key="' + esc(group.key) + '" title="加入歌单">' + icon('plus', 17) + '</button>' +
          '<button class="icon-btn" data-more-key="' + esc(group.key) + '" title="更多">' + icon('more', 17) + '</button>' +
        '</div>';
      const sourcePlatform = best.platform || 'local';
      // 在线曲目额外标出音源，避免和本地文件混淆
      const sourceTag = sourcePlatform === 'local' ? ''
        : '<span class="mini-tag">' + esc(platformName(sourcePlatform)) + '</span>';
      const mergeTag = group.merged ? '<span class="mini-tag accent">已合并 ' + group.mergeCount + ' 条</span>' : '';
      const qualityHtml = mergeTag + sourceTag + (best.quality ? qualityBadge(best.quality) : '');
      const isChecked = selected.indexOf(group.key) >= 0;
      const lead = selectMode
        ? '<input type="checkbox" class="track-check" data-check="' + esc(group.key) + '"' +
          (isChecked ? ' checked' : '') + ' title="勾选曲目" />'
        : null;
      const row = trackRowMarkup({
        index: index + 1, title: group.title, artist: group.artist, pic: group.pic || best.pic,
        duration: group.duration, qualityHtml, actionsHtml: actions, lead, selected: selectMode && isChecked,
        expandable: group.variants.length > 1, expandCount: group.variants.length + ' 个音质',
        key: group.key, playing
      });
      const stack = group.variants.length > 1
        ? '<div class="stack-list" data-stack="' + esc(group.key) + '" hidden="true">' +
            group.variants.map((track) =>
              '<div class="stack-item' + (player.current && player.current.sha === track.sha ? ' playing' : '') + '">' +
                icon('music', 14) +
                '<span class="q-meta">' + qualityLine(track.quality) + ' · ' + esc(track.quality_key || '') +
                  (track.orig_name && track.orig_name !== group.title ? ' · 原名：' + esc(track.orig_name) : '') +
                '</span>' +
                '<button class="chip-btn stack-play" data-stack-play="' + esc(track.sha) + '" data-stack-key="' + esc(group.key) + '">' +
                  icon('play', 13) + '播放</button>' +
                '<button class="chip-btn" data-stack-add="' + esc(track.sha) + '" title="加入歌单">' + icon('plus', 13) + '</button>' +
                '<button class="chip-btn" data-stack-remove="' + esc(track.sha) + '" title="从曲库移除">' + icon('trash', 13) + '</button>' +
              '</div>').join('') +
          '</div>'
        : '';
      return row + stack;
    }).join('') + '</div>';

  bindLibraryRows(host, root, groups, selectMode);
}

// 列表行内的交互：每次重建 #lib-list 后都要重绑（工具栏的绑定不在这里）
function bindLibraryRows(host, root, groups, selectMode) {
  $$('[data-expand]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const key = button.dataset.expand;
      const stack = $('[data-stack="' + CSS.escape(key) + '"]', host);
      if (!stack) return;
      const open = stack.hidden;
      stack.hidden = !open;
      const caret = $('.caret', button);
      if (caret) caret.classList.toggle('open', open);
    });
  });
  $$('[data-play-key]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      // 单曲播放：整份曲库进队列、从这首开始，其余曲目自动排在前后继续播
      playLibrarySelection(groups, button.dataset.playKey);
    });
  });
  $$('[data-add-key]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const group = groups.find((entry) => entry.key === button.dataset.addKey);
      if (group) addToPlaylistFlow(group.variants.map((track) => itemFromTrack(track)));
    });
  });
  $$('[data-more-key]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const group = groups.find((entry) => entry.key === button.dataset.moreKey);
      if (!group) return;
      const rect = button.getBoundingClientRect();
      const rerender = () => renderLibraryBody(root);
      const menuItems = [
        {label: '播放整首（最高音质）', icon: 'play', onClick: () => playLibrarySelection(groups, group.key)},
        {label: '加入播放队列', icon: 'queue', onClick: () => enqueue(group.variants.map((track) => itemFromTrack(track)))},
        {label: '加入歌单', icon: 'playlist', onClick: () => addToPlaylistFlow([itemFromTrack(group.best)])},
        {label: '加入专辑', icon: 'album', onClick: () => addToAlbumFlow([itemFromTrack(group.best)])},
        {divider: true},
        {label: '下载当前音质', icon: 'download', onClick: () => downloadTrack(group.best)},
        {label: '打开所在文件夹', icon: 'folder', onClick: () => openTrackFolder(group.best)},
        {label: '查看文件信息', icon: 'info', onClick: () => showTrackInfo(group)},
        {divider: true},
        {label: '从曲库移除（当前音质）', icon: 'trash', danger: true,
          onClick: () => removeTrackFromLibrary(group.best, {rerender})}
      ];
      // 手动合并过的曲目：可以拆回合并前的多条
      if (group.merged) {
        menuItems.push({
          label: '取消合并（拆回 ' + group.mergeCount + ' 条）', icon: 'link',
          onClick: () => unmergeGroup(group, root)
        });
      }
      // 多音质堆叠：整首歌（所有音质版本）也可以一次移除
      if (group.variants.length > 1) {
        menuItems.push({
          label: '移除整首歌（' + group.variants.length + ' 个音质）', icon: 'trash', danger: true,
          onClick: () => removeTrackFromLibrary(group.best, {all: true, rerender})
        });
      }
      contextMenu(rect.left - 170, rect.bottom + 6, menuItems);
    });
  });
  $$('[data-stack-play]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const group = groups.find((entry) => entry.key === button.dataset.stackKey);
      if (!group) return;
      // 指定音质版本播放：同样把整份曲库带进队列，只是这首换成选中的版本
      playLibrarySelection(groups, group.key, {variantSha: button.dataset.stackPlay});
    });
  });
  $$('[data-stack-add]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const track = state.library.find((entry) => entry.sha === button.dataset.stackAdd);
      if (track) addToPlaylistFlow([itemFromTrack(track)]);
    });
  });
  $$('[data-stack-remove]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const track = state.library.find((entry) => entry.sha === button.dataset.stackRemove);
      removeTrackFromLibrary(track, {rerender: () => renderLibraryBody(root)});
    });
  });
  $$('.track-row', host).forEach((row) => {
    // 多选模式下单击整行 = 勾选/取消（见下方 data-check 绑定），双击播放不干扰
    if (selectMode) return;
    row.addEventListener('dblclick', () => {
      const group = groups.find((entry) => entry.key === row.dataset.track);
      if (group) playLibrarySelection(groups, group.key);
    });
  });
  // 多选：勾选框 / 整行点击。列表重建后要重绑，所以放在这里（工具栏按钮见 bindLibrarySelectBar）
  if (selectMode) {
    $$('[data-check]', host).forEach((box) => {
      box.addEventListener('change', () => {
        setLibraryChecked(box.dataset.check, box.checked);
        const row = box.closest('.track-row');
        if (row) row.classList.toggle('selected', box.checked);
        syncLibrarySelectUi(root);
      });
    });
    $$('.track-row', host).forEach((row) => {
      row.addEventListener('click', (event) => {
        if (event.target.closest('button, input, a, label')) return;
        const box = $('[data-check]', row);
        if (!box) return;
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
      });
    });
  }
}

// ---------------------------------------------------------------- 曲库多选
// 勾选曲目后批量操作：加入歌单 / 加入播放队列 / 导出所选 / 合并所选。
// 选中粒度是「一首歌」（song_key），导出时会带上这首歌的全部音质版本。
// 多选状态与工具栏按钮的显隐/禁用同步（列表重建不影响工具栏，可单独调用）
function syncLibrarySelectUi(root) {
  const total = librarySelected().length;
  const count = $('#lib-select-count', root);
  if (count) count.textContent = '已选 ' + total + ' 首';
  ['lib-select-playlist', 'lib-select-queue', 'lib-select-export'].forEach((id) => {
    const button = $('#' + id, root);
    if (button) button.disabled = !total;
  });
  const clearBtn = $('#lib-select-clear', root);
  if (clearBtn) clearBtn.disabled = !total;
  const mergeBtn = $('#lib-select-merge', root);
  if (mergeBtn) mergeBtn.disabled = total < 2;
}

function setLibraryChecked(key, on) {
  const list = librarySelected();
  const at = list.indexOf(key);
  if (on && at < 0) list.push(key);
  else if (!on && at >= 0) list.splice(at, 1);
}

// 只绑工具栏上的批量操作按钮；行内勾选在 bindLibraryRows 里（列表重建后需重绑）
function bindLibrarySelectBar(root, groups) {
  const chosenGroups = () => groups.filter((group) => librarySelected().indexOf(group.key) >= 0);
  syncLibrarySelectUi(root);
  const all = $('#lib-select-all', root);
  if (all) all.addEventListener('click', () => {
    const list = librarySelected();
    groups.forEach((group) => { if (list.indexOf(group.key) < 0) list.push(group.key); });
    renderLibraryBody(root);
  });
  const invert = $('#lib-select-invert', root);
  if (invert) invert.addEventListener('click', () => {
    const keys = groups.map((group) => group.key);
    state.viewState.librarySelected = keys.filter((key) => librarySelected().indexOf(key) < 0);
    renderLibraryBody(root);
  });
  const clear = $('#lib-select-clear', root);
  if (clear) clear.addEventListener('click', () => {
    librarySelected().length = 0;
    renderLibraryBody(root);
  });
  const playlist = $('#lib-select-playlist', root);
  if (playlist) playlist.addEventListener('click', () => {
    const items = chosenGroups().map((group) => itemFromTrack(group.best)).filter(Boolean);
    if (!items.length) { toast('请先勾选曲目'); return; }
    addToPlaylistFlow(items);
  });
  const queue = $('#lib-select-queue', root);
  if (queue) queue.addEventListener('click', () => {
    const items = chosenGroups().map((group) => itemFromTrack(group.best)).filter(Boolean);
    if (!items.length) { toast('请先勾选曲目'); return; }
    enqueue(items);
    toast('已加入播放队列 · ' + items.length + ' 首', 'ok');
  });
  const exportBtn = $('#lib-select-export', root);
  if (exportBtn) exportBtn.addEventListener('click', () => {
    const chosen = chosenGroups();
    if (!chosen.length) { toast('请先勾选曲目'); return; }
    const tracks = chosen.flatMap((group) => group.variants);
    openLibraryExportDialog({
      tracks,
      scope: '已选 ' + chosen.length + ' 首曲目（共 ' + tracks.length + ' 个音质版本）'
    });
  });
  const merge = $('#lib-select-merge', root);
  if (merge) merge.addEventListener('click', () => {
    const chosen = chosenGroups();
    if (chosen.length < 2) { toast('请至少勾选两条曲目'); return; }
    openMergeDialog(chosen, root);
  });
  const exit = $('#lib-select-exit', root);
  if (exit) exit.addEventListener('click', () => exitSelectMode(root));
  bindLibraryEsc();
}

// Esc 退出多选（弹窗打开时让弹窗自己处理，避免一次 Esc 关两层）
let libraryEscBound = false;
function bindLibraryEsc() {
  if (libraryEscBound) return;
  libraryEscBound = true;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !librarySelectMode()) return;
    const backdrop = document.getElementById('modal-backdrop');
    if (backdrop && !backdrop.hidden) return;
    const tag = (event.target && event.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    exitSelectMode($('#view-root'));
  });
}

function exitSelectMode(root) {
  state.viewState.librarySelectMode = false;
  librarySelected().length = 0;
  if (root) renderLibrary(root);
}

// 自定义合并：识别错误常把同一首歌拆成多条（歌名多了后缀、歌手写法不同、时长差几秒），
// 勾选两条以上后从这里手动归一到同一首歌：合并后按音质堆叠，原始标签保留以支持取消合并。
function openMergeDialog(groups, root) {
  const base = groups[0];
  openModal({
    title: '合并曲目',
    wide: true,
    body:
      '<p class="note" style="margin:0 0 10px">合并后这些曲目会成为同一首歌的不同音质版本，' +
      '以「基准」的歌名 / 歌手 / 时长为准。原始标签会保留，随时可以取消合并。</p>' +
      '<div class="pick-list">' +
        groups.map((group, index) =>
          '<label class="pick-row">' +
            '<input type="radio" name="merge-base" value="' + esc(group.key) + '"' +
              (index === 0 ? ' checked' : '') + ' />' +
            '<span class="pick-main">' +
              '<strong>' + esc(group.title) + '</strong>' +
              '<span class="note">' + esc(group.artist) + ' · ' + fmtDuration(group.duration) + ' · ' +
                group.variants.length + ' 个音质' + (group.merged ? ' · 已合并' : '') + '</span>' +
            '</span>' +
          '</label>').join('') +
      '</div>' +
      '<div class="merge-fields">' +
        '<label class="col"><span class="note">合并后的歌名</span>' +
          '<input type="text" id="merge-title" value="' + esc(base.title) + '" /></label>' +
        '<label class="col"><span class="note">歌手</span>' +
          '<input type="text" id="merge-artist" value="' + esc(base.artist) + '" /></label>' +
      '</div>',
    footer: '<button class="btn ghost" data-modal-close>取消</button>' +
            '<button class="btn primary" id="merge-confirm">合并</button>',
    onMount: (box, close) => {
      const titleInput = $('#merge-title', box);
      const artistInput = $('#merge-artist', box);
      $$('input[name="merge-base"]', box).forEach((radio) => {
        radio.addEventListener('change', () => {
          const picked = groups.find((group) => group.key === radio.value);
          if (!picked) return;
          titleInput.value = picked.title;
          artistInput.value = picked.artist;
        });
      });
      $('#merge-confirm', box).addEventListener('click', async () => {
        const checked = $$('input[name="merge-base"]', box).filter((radio) => radio.checked)[0];
        const picked = (checked && groups.find((group) => group.key === checked.value)) || groups[0];
        const payload = {
          target: picked.key,
          sources: groups.filter((group) => group.key !== picked.key).map((group) => group.key),
          title: (titleInput.value || '').trim() || picked.title,
          artist: (artistInput.value || '').trim() || picked.artist
        };
        close();
        const result = await api('POST', '/music/library/merge', payload);
        if (result.code !== 0) { toast(errText(result), 'error'); return; }
        toast('已合并为同一首歌（' + (result.data.moved || 0) + ' 个音质版本）', 'ok');
        await loadLibrary(true);
        exitSelectMode(root);
      });
    }
  });
}

async function unmergeGroup(group, root) {
  const ok = await confirmDialog({
    title: '取消合并',
    message: '把「' + group.title + '」拆回合并前的 ' + group.mergeCount + ' 条独立曲目？' +
      '各音质版本会恢复它们原来的歌名 / 歌手。',
    okLabel: '取消合并'
  });
  if (!ok) return;
  const result = await api('POST', '/music/library/unmerge', {song_key: group.key});
  if (result.code !== 0) { toast(errText(result), 'error'); return; }
  toast('已拆回 ' + (result.data.restored || 0) + ' 条曲目', 'ok');
  await loadLibrary(true);
  renderLibraryBody(root);
}

function bindLibrarySearch(root) {
  const input = $('#lib-filter', root);
  if (!input) return;
  let timer = null;
  // 输入法组字（拼音）期间绝不能重绘列表：input 元素还在，#lib-list 换掉没关系，
  // 但若重建包含输入框的整块 DOM，组字上下文会被销毁 → 中文「打不出字」。
  let composing = false;
  let imeJustEnded = false;
  const sync = () => {
    state.viewState = state.viewState || {};
    state.viewState.libraryKeyword = input.value;
  };
  const repaint = (delay) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (composing) return; // 还在组字，等 compositionend 再刷
      renderLibraryBody(root, {listOnly: true});
    }, delay);
  };
  input.addEventListener('compositionstart', () => { composing = true; clearTimeout(timer); });
  input.addEventListener('compositionend', () => {
    composing = false;
    imeJustEnded = true;
    setTimeout(() => { imeJustEnded = false; }, 0); // 上屏后浏览器会补发一次 input，别再排一次刷新
    sync();
    repaint(60);
  });
  input.addEventListener('input', (event) => {
    // Chrome 在组字期间也会派发 input（isComposing=true），此时只记值、不重绘
    if (composing || event.isComposing) return;
    if (imeJustEnded) { sync(); return; }
    sync();
    repaint(160);
  });
}

function bindLibraryFilters(root) {
  const filter = libraryFilter();
  const update = (patch) => {
    Object.assign(filter, patch);
    renderLibraryBody(root);
  };
  const platform = $('#lib-platform', root);
  if (platform) platform.addEventListener('change', () => update({platform: platform.value}));
  const quality = $('#lib-quality', root);
  if (quality) quality.addEventListener('change', () => update({qualityMin: quality.value}));
  const sort = $('#lib-sort', root);
  if (sort) sort.addEventListener('change', () => update({sort: sort.value}));
  const reset = $('#lib-reset', root);
  if (reset) reset.addEventListener('click', () => update({platform: '', qualityMin: '', sort: 'title'}));
}

// 根据 POST /music/download 的返回决定提示：已存在的文件不再谎报「已创建任务」
function downloadResultToast(result) {
  if (result.code !== 0) { toast(errText(result), 'error'); return; }
  const t = (result.data && result.data.tasks && result.data.tasks[0]) || null;
  if (t && t.state === 'done' && (t.message === 'already exists' || t.message === '已存在')) {
    toast('文件已存在，无需重复下载', 'ok');
  } else {
    toast('已创建下载任务', 'ok');
  }
}

// 在系统文件管理器里定位曲目的本地文件（需要已经落盘，在线占位记录会报错）
async function openTrackFolder(track) {
  if (!track) return;
  await revealInFolder({sha: track.sha}, '已打开文件所在位置');
}

// 打开下载落盘根目录（tracks/）
async function openDownloadFolder() {
  await revealInFolder({}, '已打开下载目录');
}

async function downloadLocal(track) {
  const result = await api('POST', '/music/download', {
    source: 'local', item_id: track.sha, quality: 'auto', filename: '{artist} - {title} [{quality}]'
  });
  downloadResultToast(result);
}

// 曲库条目下载：本地曲目按 sha，在线曲目按 platform + item_id 交给插件
async function downloadTrack(track) {
  if (!track) return;
  const platform = track.platform || 'local';
  if (platform === 'local') return downloadLocal(track);
  const itemId = track.item_id || track.sha;
  if (!itemId) { toast('该曲目缺少在线 id，无法下载', 'error'); return; }
  const quality = (track.quality && (track.quality.quality_id || track.quality.level)) || 'auto';
  const result = await api('POST', '/music/download', {
    source: platform, item_id: String(itemId), quality,
    filename: '{artist} - {title} [{quality}]'
  });
  downloadResultToast(result);
}

// ---------------------------------------------------------------- 从曲库移除
// 曲库记录 = cache/meta 里的 base.json + 库索引；删文件 = tracks/<sha>/ 下的音频与其附属资源。
// 在线曲目若没有落盘（location 是 http 占位），只能移除记录，不存在可删的文件。
function askRemoveConfirm(track, {all = false} = {}) {
  const location = String((track && track.location) || '');
  const hasFile = !!location && !/^https?:\/\//i.test(location);
  const scope = all ? '这首歌的全部音质版本' : '这个音质版本';
  const body =
    '<p class="note" style="font-size:13.5px;line-height:1.7">' +
      '确定要把 <strong>' + esc((track && track.name) || '该曲目') + '</strong> 的' + esc(scope) +
      '移出曲库吗？' +
    '</p>' +
    (hasFile
      ? '<label class="row" style="gap:8px;align-items:center;margin-top:12px">' +
          '<input type="checkbox" data-del checked />' +
          '<span style="font-size:13px">同时删除本地音频文件（不可恢复）</span>' +
        '</label>'
      : '<p class="note" style="margin-top:10px;font-size:12.5px">该曲目没有本地文件，只会移除曲库记录。</p>') +
    '<p class="note" style="margin-top:8px;font-size:12.5px">歌单 / 专辑中的对应条目也会一并清理。</p>';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); closeModal(); };
    openModal({
      title: '从曲库移除',
      body,
      footer: '<button class="btn ghost" data-cancel>取消</button>' +
              '<button class="btn danger" data-ok>' + icon('trash', 16) + '移除</button>',
      onMount: (box) => {
        const del = $('[data-del]', box);
        $('[data-ok]', box).addEventListener('click', () => finish({deleteFile: !!(del && del.checked)}));
        $('[data-cancel]', box).addEventListener('click', () => finish(null));
      },
      onClose: () => finish(null)
    });
  });
}

// 移除并刷新；返回是否真的移除了
async function removeTrackFromLibrary(track, {all = false, rerender = null} = {}) {
  if (!track || !track.sha) { toast('无法定位该曲目', 'error'); return false; }
  const choice = await askRemoveConfirm(track, {all});
  if (!choice) return false;
  const query = '?delete_file=' + (choice.deleteFile ? 'true' : 'false') + (all ? '&all=true' : '');
  const result = await api('DELETE', '/music/library/' + encodeURIComponent(track.sha) + query);
  if (result.code !== 0) { toast(errText(result), 'error'); return false; }
  const data = result.data || {};
  const removed = Array.isArray(data.shas) && data.shas.length ? data.shas : [track.sha];
  // 正在播放的被删掉了：复位播放器 UI（后端已停掉播放）
  if (player.current && removed.indexOf(player.current.sha) >= 0) {
    player.current = null;
    stop();
  }
  await loadLibrary(true);
  if (rerender) rerender();
  const parts = ['已移除 ' + (Number(data.removed) || 1) + ' 条曲库记录'];
  if (data.deleted_files || data.deleted_dirs) parts.push('删除 ' + fmtBytes(Number(data.deleted_bytes) || 0));
  if (data.playlist_refs) parts.push('清理歌单 ' + data.playlist_refs + ' 处');
  if (data.album_refs) parts.push('清理专辑 ' + data.album_refs + ' 处');
  if (Array.isArray(data.skipped) && data.skipped.length) parts.push(data.skipped.length + ' 个曲库外文件已保留');
  toast(parts.join(' · '), 'ok');
  return true;
}

function showTrackInfo(group) {
  const best = group.best;
  const rows = [
    ['标题', best.name || ''],
    ['艺术家', best.author || ''],
    ['专辑', best.album || ''],
    ['时长', fmtDuration(best.duration)],
    ['SHA', best.sha || ''],
    ['song_key', best.song_key || ''],
    ['quality_key', best.quality_key || ''],
    ['位置', best.location || ''],
    ['音质', best.quality ? qualityLabel(best.quality) + '（' + qualityDetail(best.quality) + '）' : '—'],
    ['音质版本', group.variants.map((track) => qualityLabel(track.quality)).join(' / ')]
  ];
  openModal({
    title: '曲目信息',
    body: '<dl class="kv">' + rows.map(([key, value]) =>
      '<dt>' + esc(key) + '</dt><dd>' + esc(value) + '</dd>').join('') + '</dl>',
    footer: '<button class="btn primary" data-modal-close>关闭</button>'
  });
}

// ---------------------------------------------------------------- 搜索
// 插件清单（含 capabilities）：搜索引擎与 MV 都靠它判断谁能提供什么
async function ensurePlugins() {
  if (state.pluginsLoaded) return state.plugins;
  const result = await api('GET', '/music/plugins');
  if (result.code === 0 && result.data) {
    state.plugins = safeArray(result.data.plugins);
    // 顺手补齐平台显示名（下载任务、来源标签都用 platformName 显示）
    const meta = Object.assign({}, state.platformMeta);
    for (const plugin of state.plugins) {
      for (const platform of safeArray(plugin.platforms)) {
        if (!meta[platform]) meta[platform] = {name: plugin.name || platform};
      }
    }
    state.platformMeta = meta;
    state.pluginsLoaded = true;
  }
  return state.plugins;
}

function pluginPlatforms(plugins, capability) {
  const list = [];
  const seen = new Set();
  for (const plugin of safeArray(plugins)) {
    if (plugin.enabled === false) continue;
    if (plugin.has_implementation === false) continue;
    if (capability && !safeArray(plugin.capabilities).includes(capability)) continue;
    for (const platform of safeArray(plugin.platforms)) {
      if (!platform || seen.has(platform)) continue;
      seen.add(platform);
      list.push({platform, name: plugin.name || platform, pluginId: plugin.id || ''});
    }
  }
  return list;
}

// 支持 MV 的视频源（与设置页「音源」判断保持一致）
function mvPlatformList(plugins) {
  const list = [];
  const seen = new Set();
  for (const plugin of safeArray(plugins)) {
    if (plugin.enabled === false) continue;
    if (plugin.has_implementation === false) continue;
    const caps = safeArray(plugin.capabilities);
    if (!caps.includes('search_mv') && !caps.includes('get_mv')) continue;
    for (const platform of safeArray(plugin.platforms)) {
      if (!platform || seen.has(platform)) continue;
      seen.add(platform);
      list.push({platform, name: plugin.name || platform, pluginId: plugin.id || ''});
    }
  }
  return list;
}

// 歌单 / 专辑搜索专用：找声明了对应 op 的插件平台
function collectionPlatformList(plugins, op) {
  const list = [];
  const seen = new Set();
  for (const plugin of safeArray(plugins)) {
    if (plugin.enabled === false) continue;
    if (plugin.has_implementation === false) continue;
    if (!safeArray(plugin.capabilities).includes(op)) continue;
    for (const platform of safeArray(plugin.platforms)) {
      if (!platform || seen.has(platform)) continue;
      seen.add(platform);
      list.push({platform, name: plugin.name || platform, pluginId: plugin.id || ''});
    }
  }
  return list;
}
const SEARCH_TYPES = [
  {id: 'song', label: '歌曲'},
  {id: 'album', label: '专辑'},
  {id: 'artist', label: '歌手'},
  {id: 'playlist', label: '歌单'},
  {id: 'mv', label: 'MV'}
];

const SEARCH_QUALITIES = [
  {id: '', label: '不限'},
  {id: 'medium', label: '标准及以上'},
  {id: 'high', label: '高音质及以上'},
  {id: 'lossless', label: '无损及以上'},
  {id: 'hires', label: '仅 Hi-Res'}
];

const SEARCH_DURATIONS = [
  {id: '', label: '不限'},
  {id: 'short', label: '2 分钟内', min: 1, max: 119},
  {id: 'normal', label: '2 - 5 分钟', min: 120, max: 300},
  {id: 'long', label: '5 分钟以上', min: 301, max: 0}
];

const SEARCH_SORTS = [
  {id: 'relevance', label: '相关度'},
  {id: 'title', label: '标题'},
  {id: 'artist', label: '歌手'},
  {id: 'duration', label: '时长'},
  {id: 'quality', label: '音质'}
];

const SEARCH_FILTER_DEFAULTS = {
  sources: [],            // 空 = 全部音源（含本地曲库）
  type: 'song',
  qualityMin: '',
  duration: '',
  availableOnly: false,
  sort: 'relevance'
};

function searchFilters() {
  state.search.filters = Object.assign({}, SEARCH_FILTER_DEFAULTS, state.search.filters || {});
  state.search.filters.sources = safeArray(state.search.filters.sources);
  return state.search.filters;
}

function searchFilterCount() {
  const filters = searchFilters();
  let count = 0;
  if (filters.sources.length) count += 1;
  if (filters.type !== 'song') count += 1;
  // 音质 / 仅可用 / 排序只对歌曲搜索有意义，MV 模式下这三项不参与
  if (filters.type !== 'mv') {
    if (filters.qualityMin) count += 1;
    if (filters.availableOnly) count += 1;
    if (filters.sort !== 'relevance') count += 1;
  }
  if (filters.duration) count += 1;
  return count;
}

function platformName(platform) {
  return platformLabel(platform);
}

// 平台清单（音源筛选 chips）：本地 + 所有已启用插件的平台
// 注意：只收真正的播放源。推荐类插件也声明了 platforms（recommend），但它不提供
// 任何搜索 / 播放能力，出现在音源筛选里选了也搜不出东西。
async function ensureSearchPlatforms() {
  if (state.platforms && state.platforms.length) return state.platforms;
  const list = [{platform: 'local', name: '本地'}];
  const meta = {};
  const seen = new Set(['local']);
  const [plugins, quality] = await Promise.all([ensurePlugins(), api('GET', '/music/quality')]);
  for (const plugin of safeArray(plugins)) {
    if (plugin.enabled === false) continue;
    if (!isAudioSourcePlugin(plugin)) continue;
    for (const platform of safeArray(plugin.platforms)) {
      if (seen.has(platform)) continue;
      seen.add(platform);
      const name = plugin.name || platform;
      meta[platform] = {name};
      list.push({platform, name});
    }
  }
  if (quality.code === 0 && quality.data) {
    for (const source of safeArray(quality.data.sources)) {
      if (!source.platform || seen.has(source.platform)) continue;
      // 不提供音频的「源」（推荐插件等）levels 为空，不进音源筛选
      if (!safeArray(source.levels).length) continue;
      seen.add(source.platform);
      const name = (state.platformMeta && state.platformMeta[source.platform] &&
        state.platformMeta[source.platform].name) || source.platform;
      list.push({platform: source.platform, name: name});
    }
  }
  state.platformMeta = Object.assign({}, state.platformMeta, meta);
  state.platforms = list;
  return list;
}

// MV 模式下的视频源清单：只保留声明了 search_mv / get_mv 的插件平台
async function ensureMvPlatforms() {
  if (state.mvPlatforms && state.mvPlatforms.length) return state.mvPlatforms;
  const plugins = await ensurePlugins();
  const list = mvPlatformList(plugins);
  const meta = Object.assign({}, state.platformMeta);
  for (const entry of list) meta[entry.platform] = {name: entry.name};
  state.platformMeta = meta;
  state.mvPlatforms = list;
  return list;
}

// 歌单搜索：声明了 search_playlist 的平台
async function ensurePlaylistPlatforms() {
  if (state.playlistPlatforms && state.playlistPlatforms.length) return state.playlistPlatforms;
  const plugins = await ensurePlugins();
  const list = collectionPlatformList(plugins, 'search_playlist');
  const meta = Object.assign({}, state.platformMeta);
  for (const entry of list) meta[entry.platform] = {name: entry.name};
  state.platformMeta = meta;
  state.playlistPlatforms = list;
  return list;
}

// 专辑搜索：声明了 search_album 的平台
async function ensureAlbumPlatforms() {
  if (state.albumPlatforms && state.albumPlatforms.length) return state.albumPlatforms;
  const plugins = await ensurePlugins();
  const list = collectionPlatformList(plugins, 'search_album');
  const meta = Object.assign({}, state.platformMeta);
  for (const entry of list) meta[entry.platform] = {name: entry.name};
  state.platformMeta = meta;
  state.albumPlatforms = list;
  return list;
}

function sourceChipsMarkup(platforms, mvMode = false) {
  const filters = searchFilters();
  const chips = ['<button class="chip-btn' + (filters.sources.length ? '' : ' active') + '" data-source-chip="">' +
    (mvMode ? '全部视频源' : '全部音源') + '</button>'];
  for (const platform of platforms) {
    const active = filters.sources.includes(platform.platform);
    chips.push('<button class="chip-btn' + (active ? ' active' : '') + '" data-source-chip="' + esc(platform.platform) + '">' +
      esc(platform.name) + '</button>');
  }
  return chips.join('');
}

function typeChipsMarkup() {
  const filters = searchFilters();
  return SEARCH_TYPES.map((type) =>
    '<button class="chip-btn' + (filters.type === type.id ? ' active' : '') + '" data-type-chip="' + esc(type.id) + '">' +
    esc(type.label) + '</button>').join('');
}

function durationSelectMarkup(filters) {
  return '<select id="filter-duration" class="filter-select">' +
    SEARCH_DURATIONS.map((option) => '<option value="' + esc(option.id) + '"' +
      (filters.duration === option.id ? ' selected' : '') + '>' + esc(option.label) + '</option>').join('') +
    '</select>';
}

function filterPanelMarkup(platforms) {
  const filters = searchFilters();
  const mvMode = filters.type === 'mv';
  const typeRow = '<div class="filter-row">' +
      '<span class="filter-label">类型</span>' +
      '<div class="chip-row">' + typeChipsMarkup() + '</div>' +
    '</div>';
  const sourceRow = '<div class="filter-row">' +
      '<span class="filter-label">' + (mvMode ? '视频源' : '音源') + '</span>' +
      '<div class="chip-row" id="filter-sources">' + sourceChipsMarkup(safeArray(platforms), mvMode) + '</div>' +
      (mvMode ? '<span class="note">MV 搜索一次只用一个视频源</span>' : '') +
    '</div>';
  if (mvMode) {
    return '<div class="filter-panel" id="search-filters"' + (state.search.filtersOpen === false ? ' hidden' : '') + '>' +
      sourceRow + typeRow +
      '<div class="filter-row">' +
        '<span class="filter-label">时长</span>' + durationSelectMarkup(filters) +
        '<span class="spacer"></span>' +
        '<span class="note">结果来自视频源，点卡片即可播放；未入库的会先自动入库</span>' +
      '</div>' +
    '</div>';
  }
  return '<div class="filter-panel" id="search-filters"' + (state.search.filtersOpen === false ? ' hidden' : '') + '>' +
    sourceRow + typeRow +
    '<div class="filter-row">' +
      '<span class="filter-label">音质</span>' +
      '<select id="filter-quality" class="filter-select">' +
        SEARCH_QUALITIES.map((option) => '<option value="' + esc(option.id) + '"' +
          (filters.qualityMin === option.id ? ' selected' : '') + '>' + esc(option.label) + '</option>').join('') +
      '</select>' +
      '<span class="filter-label">时长</span>' + durationSelectMarkup(filters) +
      '<span class="filter-label">排序</span>' +
      '<select id="filter-sort" class="filter-select">' +
        SEARCH_SORTS.map((option) => '<option value="' + esc(option.id) + '"' +
          (filters.sort === option.id ? ' selected' : '') + '>' + esc(option.label) + '</option>').join('') +
      '</select>' +
    '</div>' +
    '<div class="filter-row">' +
      '<label class="check-inline"><input type="checkbox" id="filter-available"' + (filters.availableOnly ? ' checked' : '') + ' />' +
        '<span>仅显示可用音源</span></label>' +
      '<label class="check-inline"><input type="checkbox" id="filter-fold"' +
        (state.settings.fold_results !== false ? ' checked' : '') + ' /><span>折叠同一首歌</span></label>' +
      '<span class="spacer"></span>' +
      '<span class="note">本地曲库始终参与搜索，音源可多选</span>' +
    '</div>' +
  '</div>';
}

export async function renderSearch(root) {
  const searchState = state.search;
  // 支持 #search/<关键词> 深链（可分享、可刷新）
  const deepLink = state.routeParams && state.routeParams.id ? String(state.routeParams.id) : '';
  let autoSearch = false;
  if (deepLink && searchState.deepLinkApplied !== deepLink) {
    searchState.deepLinkApplied = deepLink;
    searchState.keyword = deepLink;
    searchState.all = [];
    searchState.data = null;
    searchState.page = 1;
    searchState.total = 0;
    searchState.tab = 'all';
    autoSearch = true;
  }
  const keyword = searchState.keyword || '';
  const filtersType = searchFilters().type;
  const mvMode = filtersType === 'mv';
  const playlistMode = filtersType === 'playlist';
  const albumMode = filtersType === 'album';
  const artistMode = filtersType === 'artist';
  // 不同类型的「可用平台」分别取：MV 用视频源；歌单/专辑用声明了对应 op 的音源；歌手用声明了 search_artist 的音源；其它走通用音源
  let platforms = [];
  if (mvMode) platforms = await ensureMvPlatforms();
  else if (playlistMode) platforms = await ensurePlaylistPlatforms();
  else if (albumMode) platforms = await ensureAlbumPlatforms();
  else if (artistMode) platforms = await ensureArtistPlatforms();
  else platforms = await ensureSearchPlatforms();
  if (!mvMode && (playlistMode || albumMode)) {
    // 歌单 / 专辑搜索一次只用一个源；歌手搜索要聚合多个音源（歌手 + UP 主），不在此限制
    const allowed = new Set(platforms.map((entry) => entry.platform));
    const kept = searchFilters().sources.filter((platform) => allowed.has(platform)).slice(0, 1);
    if (kept.length !== searchFilters().sources.length) searchFilters().sources = kept;
  }
  if (mvMode) {
    // 视频源只接受一个平台，切到 MV 时清掉不支持的音源
    const allowed = new Set(platforms.map((entry) => entry.platform));
    const kept = searchFilters().sources.filter((platform) => allowed.has(platform)).slice(0, 1);
    if (kept.length !== searchFilters().sources.length) searchFilters().sources = kept;
  }
  const activeCount = searchFilterCount();

  root.innerHTML =
    '<div class="toolbar search-toolbar">' +
      '<div class="search-field">' + icon('search', 18) +
        '<input type="search" id="search-keyword" placeholder="' +
          (mvMode ? '搜索 MV（视频源里的标题 / UP 主）'
            : playlistMode ? '搜索歌单（歌单名 / 创建者）'
            : albumMode ? '搜索专辑（专辑名 / 歌手）'
            : artistMode ? '搜索歌手 / UP 主（名字）'
            : '搜索歌曲、歌手、专辑（本地 + 在线音源）') +
          '" value="' + esc(keyword) + '" />' +
      '</div>' +
      '<button class="btn primary" id="search-go">' + icon('search', 16) +
        (mvMode ? '搜索 MV' : playlistMode ? '搜索歌单' : albumMode ? '搜索专辑' : artistMode ? '搜索歌手' : '搜索') + '</button>' +
      '<button class="chip-btn' + (activeCount ? ' active' : '') + '" id="search-filter-toggle" title="展开筛选">' +
        icon('equalizer', 15) + '筛选' + (activeCount ? '<span class="chip-count">' + activeCount + '</span>' : '') + '</button>' +
      (activeCount ? '<button class="chip-btn" id="search-reset">' + icon('refresh', 14) + '重置</button>' : '') +
    '</div>' +
    filterPanelMarkup(platforms) +
    '<div id="search-body"></div>';

  const go = () => {
    const input = $('#search-keyword', root);
    const value = String((input && input.value) || '').trim();
    if (!value) { toast('请输入搜索关键词'); return; }
    searchState.keyword = value;
    searchState.deepLinkApplied = value;
    state.routeParams = Object.assign({}, state.routeParams, {id: value});
    try { history.replaceState(null, '', '#search/' + encodeURIComponent(value)); } catch { /* noop */ }
    runSearch(root);
  };

  // 改了查询条件（音源 / 类型）：先重建页面，再按新条件重新搜索
  // 只要有关键词就重搜——切到 MV 类型时上一条 Mv 缓存是空的，不能拿它当"搜过"的依据
  const refreshAndSearch = () => {
    Promise.resolve(renderSearch(root)).then(() => {
      if (searchState.keyword) runSearch(root);
    });
  };

  $('#search-go', root).addEventListener('click', go);
  const input = $('#search-keyword', root);
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') go(); });

  $('#search-filter-toggle', root).addEventListener('click', () => {
    searchState.filtersOpen = searchState.filtersOpen === false;
    const panel = $('#search-filters', root);
    if (panel) panel.hidden = !searchState.filtersOpen;
    $('#search-filter-toggle', root).classList.toggle('active', !!searchFilterCount());
  });

  const reset = $('#search-reset', root);
  if (reset) reset.addEventListener('click', () => {
    searchState.filters = Object.assign({}, SEARCH_FILTER_DEFAULTS);
    refreshAndSearch();
  });

  // 音源 chips：歌曲模式多选，MV 模式单选（后端 mv/search 只接受一个 source）
  const chipHost = $('#filter-sources', root);
  if (chipHost) {
    $$('[data-source-chip]', chipHost).forEach((button) => {
      button.addEventListener('click', () => {
        const platform = button.dataset.sourceChip;
        const current = searchFilters().sources.slice();
        let next;
        if (searchFilters().type === 'mv') {
          next = platform ? [platform] : [];
        } else if (!platform) {
          next = [];
        } else if (current.includes(platform)) {
          next = current.filter((entry) => entry !== platform);
        } else {
          next = current.concat(platform);
        }
        searchFilters().sources = next;
        searchState.filtersOpen = true;
        refreshAndSearch();
      });
    });
  }

  $$('[data-type-chip]', root).forEach((button) => {
    button.addEventListener('click', () => {
      const nextType = button.dataset.typeChip || 'song';
      if (nextType === searchFilters().type) return;
      searchFilters().type = nextType;
      // 歌曲音源与视频源不是同一批平台，切换类型时清空已选音源
      searchFilters().sources = [];
      searchState.filtersOpen = true;
      refreshAndSearch();
    });
  });

  const quality = $('#filter-quality', root);
  if (quality) quality.addEventListener('change', () => {
    searchFilters().qualityMin = quality.value;
    renderSearchResults(root);
    renderFilterSummary(root);
  });
  const duration = $('#filter-duration', root);
  if (duration) duration.addEventListener('change', () => {
    searchFilters().duration = duration.value;
    if (searchFilters().type === 'mv') renderMvSearchResults(root);
    else renderSearchResults(root);
    renderFilterSummary(root);
  });
  const sort = $('#filter-sort', root);
  if (sort) sort.addEventListener('change', () => {
    searchFilters().sort = sort.value;
    renderSearchResults(root);
    renderFilterSummary(root);
  });
  const available = $('#filter-available', root);
  if (available) available.addEventListener('change', () => {
    searchFilters().availableOnly = available.checked;
    renderSearchResults(root);
    renderFilterSummary(root);
  });
  const foldInput = $('#filter-fold', root);
  if (foldInput) foldInput.addEventListener('change', async () => {
    await saveSettings({fold_results: foldInput.checked});
    if (searchState.keyword) runSearch(root);
  });

  if (autoSearch) runSearch(root);
  else if (mvMode && searchState.mv && safeArray(searchState.mv.list).length) renderMvSearchResults(root);
  else if (playlistMode && searchState.playlist && safeArray(searchState.playlist.list).length) renderPlaylistSearchResults(root);
  else if (albumMode && searchState.album && safeArray(searchState.album.list).length) renderAlbumSearchResults(root);
  // 歌手要先于歌曲结果判断，否则刚从歌曲切到歌手会先渲染上一轮的歌曲列表
  else if (artistMode && searchState.artist && safeArray(searchState.artist.list).length) renderArtistSearchResults(root);
  else if (!mvMode && searchState.all && searchState.all.length) renderSearchResults(root);
  else if (searchState.keyword && searchState.loading) $('#search-body', root).innerHTML = spinnerRow('正在搜索…');
  else if (mvMode) {
    $('#search-body', root).innerHTML = platforms.length
      ? emptyState('搜索 MV', '输入关键词后按 Enter，结果来自视频源，点卡片即可播放。', 'video')
      : emptyState('没有可用的视频源', '没有插件声明 search_mv / get_mv 能力，请先在「设置 → 音源」检查插件。', 'video');
  } else if (playlistMode) {
    $('#search-body', root).innerHTML = platforms.length
      ? emptyState('搜索歌单', '输入关键词后按 Enter，结果来自音源，点卡片即可把曲目同步到本地库。', 'playlist')
      : emptyState('没有可用的歌单搜索源', '没有插件声明 search_playlist 能力，请先在「设置 → 音源」检查插件。', 'playlist');
  } else if (albumMode) {
    $('#search-body', root).innerHTML = platforms.length
      ? emptyState('搜索专辑', '输入关键词后按 Enter，结果来自音源，点卡片即可把曲目同步到本地专辑。', 'album')
      : emptyState('没有可用的专辑搜索源', '没有插件声明 search_album 能力，请先在「设置 → 音源」检查插件。', 'album');
  } else if (artistMode) {
    $('#search-body', root).innerHTML = platforms.length
      ? emptyState('搜索歌手 / UP 主', '输入关键词后按 Enter，结果含各音源歌手与 bilibili UP 主，点卡片即可进入主页。', 'star')
      : emptyState('没有可用的歌手搜索源', '没有插件声明 search_artist 能力，请先在「设置 → 音源」检查插件。', 'star');
  } else {
    $('#search-body', root).innerHTML = emptyState('搜索本地与在线音乐',
      '输入关键词后按 Enter；可以在筛选里选择单个音源，或勾选本地曲库之外的平台。', 'search');
  }
}

// 筛选项变化后同步顶部按钮上的计数
function renderFilterSummary(root) {
  const button = $('#search-filter-toggle', root);
  if (!button) return;
  const count = searchFilterCount();
  button.classList.toggle('active', count > 0);
  const badge = $('.chip-count', button);
  if (count > 0) {
    if (badge) badge.textContent = count;
    else button.insertAdjacentHTML('beforeend', '<span class="chip-count">' + count + '</span>');
  } else if (badge) {
    badge.remove();
  }
}

async function runSearch(root, {append = false} = {}) {
  const filters = searchFilters();
  const keyword = String(state.search.keyword || '').trim();
  if (!keyword) { toast('请输入搜索关键词'); return; }
  // MV 走视频源接口，和歌曲搜索是两条链路
  if (filters.type === 'mv') { await runMvSearch(root); return; }
  // 歌单 / 专辑走专属搜索接口（结果不是曲目）
  if (filters.type === 'playlist') { await runPlaylistSearch(root); return; }
  if (filters.type === 'album') { await runAlbumSearch(root); return; }
  // 歌手走 request(op=search_artist)，结果是一组歌手实体（不是曲目）
  if (filters.type === 'artist') { await runArtistSearch(root); return; }
  const host = $('#search-body', root);
  const page = append ? (Number(state.search.page) || 1) + 1 : 1;
  const scope = filters.sources.length ? filters.sources.map(platformName).join(' / ') : '全部音源';
  state.search.loading = true;
  if (!append && host) host.innerHTML = spinnerRow('正在搜索「' + keyword + '」· ' + scope);

  const payload = {
    keyword,
    page,
    page_size: 60,
    strategy: 'fanout',
    type: filters.type,
    fold: state.settings.fold_results !== false
  };
  if (filters.sources.length) payload.sources = filters.sources;

  const result = await api('POST', '/music/search', payload);
  state.search.loading = false;
  if (result.code !== 0) {
    if (append) { toast(errText(result), 'error'); return; }
    state.search.all = [];
    state.search.data = null;
    state.search.statuses = [];
    if (host) host.innerHTML = emptyState('搜索失败', errText(result), 'search');
    return;
  }

  const data = result.data || {};
  const incoming = safeArray(data.results);
  state.search.data = data;
  state.search.page = Number(data.page) || page;
  state.search.total = Number(data.total) || incoming.length;
  state.search.statuses = safeArray(data.sources_status);
  if (append) {
    const seen = new Set(state.search.all.map((item) => String(item.group_key || '') + '|' + String(item.title || '')));
    for (const item of incoming) {
      const key = String(item.group_key || '') + '|' + String(item.title || '');
      if (seen.has(key)) continue;
      seen.add(key);
      state.search.all.push(item);
    }
  } else {
    state.search.all = incoming;
    state.search.tab = 'all';
  }
  renderSearchResults(root);
}

// ---------------------------------------------------------------- MV 搜索（在搜索页的 MV 类型下）
function mvPayloadFromResult(mv, source) {
  const data = mv || {};
  return {
    sha: data.sha || '',
    platform: data.platform || source || '',
    item_id: String(data.id || data.item_id || ''),
    version: data.version || '',
    title: data.title || data.name || '',
    artist: data.artist || data.author || '',
    album: data.album || '',
    location: data.url || data.location || '',
    pic: data.pic || data.cover || '',
    duration_seconds: Number(data.duration || data.duration_seconds || 0) || 0,
    width: Number(data.width) || 0,
    height: Number(data.height) || 0
  };
}

function upsertMvState(mv) {
  if (!mv || !mv.sha) return null;
  const list = safeArray(state.mvs);
  const index = list.findIndex((entry) => entry.sha === mv.sha);
  if (index >= 0) list[index] = Object.assign({}, list[index], mv);
  else list.push(mv);
  state.mvs = list;
  return index >= 0 ? list[index] : mv;
}

async function saveMvResult(mv, source) {
  const payload = mvPayloadFromResult(mv, source);
  if (!payload.sha) { toast('该结果没有 sha，无法入库'); return false; }
  if (!payload.item_id) payload.item_id = payload.sha;
  const response = await api('POST', '/music/mv', payload);
  if (response.code !== 0) { toast(errText(response), 'error'); return false; }
  upsertMvState(response.data || payload);
  toast('已加入 MV 库', 'ok');
  return true;
}

async function playMvResult(mv, source, root) {
  const payload = mvPayloadFromResult(mv, source);
  if (!payload.sha) { toast('该结果没有 sha，无法播放'); return; }
  const existing = safeArray(state.mvs).find((entry) => entry.sha === payload.sha);
  if (!existing) {
    // 视频源的搜索结果通常只有 ID，先入库拿到稳定记录，再走 open 解析播放地址
    const response = await api('POST', '/music/mv', payload);
    if (response.code !== 0) { toast(errText(response), 'error'); return; }
    upsertMvState(response.data || payload);
    if (root) renderMvSearchResults(root);
  }
  playMv(payload.sha, true);
}

async function runMvSearch(root) {
  const filters = searchFilters();
  const keyword = String(state.search.keyword || '').trim();
  if (!keyword) { toast('请输入 MV 关键词'); return; }
  const platform = filters.sources[0] || '';
  const host = $('#search-body', root);
  state.search.loading = true;
  if (host) {
    host.innerHTML = spinnerRow('正在搜索 MV「' + keyword + '」· ' +
      (platform ? platformName(platform) : '自动选择视频源'));
  }
  const payload = {keyword, page: 1, page_size: 40};
  if (platform) payload.source = platform;
  const result = await api('POST', '/music/mv/search', payload);
  state.search.loading = false;
  if (result.code !== 0) {
    state.search.mv = null;
    if (host) host.innerHTML = emptyState('MV 搜索失败', errText(result), 'video');
    return;
  }
  const value = result.data && result.data.result;
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (value && Array.isArray(value.mvs)) list = value.mvs;
  else if (value && Array.isArray(value.results)) list = value.results;
  else if (value && Array.isArray(value.list)) list = value.list;
  else if (value && typeof value === 'object') list = [value];
  state.search.mv = {
    list,
    source: (result.data && result.data.source) || platform,
    op: (result.data && result.data.op) || '',
    keyword
  };
  renderMvSearchResults(root);
}

// 歌单搜索：与 MV 类似的形态（结果不是曲目，是「歌单条目」）
async function runPlaylistSearch(root) {
  const filters = searchFilters();
  const keyword = String(state.search.keyword || '').trim();
  if (!keyword) { toast('请输入歌单关键词'); return; }
  const source = filters.sources[0] || '';
  const host = $('#search-body', root);
  state.search.loading = true;
  if (host) {
    host.innerHTML = spinnerRow('正在搜索歌单「' + keyword + '」· ' +
      (source ? platformName(source) : '自动选择'));
  }
  const payload = {keyword, page: 1, page_size: 30};
  if (source) payload.source = source;
  const result = await api('POST', '/music/playlist/search', payload);
  state.search.loading = false;
  if (result.code !== 0) {
    state.search.playlist = null;
    if (host) host.innerHTML = emptyState('歌单搜索失败', errText(result), 'playlist');
    return;
  }
  const value = result.data && result.data.result;
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (value && Array.isArray(value.playlists)) list = value.playlists;
  else if (value && Array.isArray(value.results)) list = value.results;
  else if (value && Array.isArray(value.list)) list = value.list;
  else if (value && Array.isArray(value.items)) list = value.items;
  state.search.playlist = {
    list,
    source: (result.data && result.data.source) || source,
    keyword
  };
  renderPlaylistSearchResults(root);
}

async function runAlbumSearch(root) {
  const filters = searchFilters();
  const keyword = String(state.search.keyword || '').trim();
  if (!keyword) { toast('请输入专辑关键词'); return; }
  const source = filters.sources[0] || '';
  const host = $('#search-body', root);
  state.search.loading = true;
  if (host) {
    host.innerHTML = spinnerRow('正在搜索专辑「' + keyword + '」· ' +
      (source ? platformName(source) : '自动选择'));
  }
  const payload = {keyword, page: 1, page_size: 30};
  if (source) payload.source = source;
  const result = await api('POST', '/music/album/search', payload);
  state.search.loading = false;
  if (result.code !== 0) {
    state.search.album = null;
    if (host) host.innerHTML = emptyState('专辑搜索失败', errText(result), 'album');
    return;
  }
  const value = result.data && result.data.result;
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (value && Array.isArray(value.albums)) list = value.albums;
  else if (value && Array.isArray(value.results)) list = value.results;
  else if (value && Array.isArray(value.list)) list = value.list;
  else if (value && Array.isArray(value.items)) list = value.items;
  state.search.album = {
    list,
    source: (result.data && result.data.source) || source,
    keyword
  };
  renderAlbumSearchResults(root);
}

function renderPlaylistSearchResults(root) {
  const host = $('#search-body', root);
  if (!host) return;
  const data = state.search.playlist;
  if (!data) {
    host.innerHTML = emptyState('搜索歌单',
      '输入关键词后按 Enter，结果来自音源；点卡片会把歌单曲目同步到本地库。', 'playlist');
    return;
  }
  const list = safeArray(data.list);
  const source = String(data.source || '');
  const keyword = String(data.keyword || '');
  if (!list.length) {
    host.innerHTML = emptyState('没有找到歌单',
      '换一个关键词，或在筛选里换一个音源。', 'playlist');
    return;
  }
  host.innerHTML =
    '<div class="section-head"><h2>歌单结果</h2><span class="sub">' +
      esc(platformName(source) || '音源') + ' · ' + list.length + ' 个' +
      (keyword ? ' · 「' + esc(keyword) + '」' : '') + '</span></div>' +
    '<div class="card-grid">' + list.map((pl, index) => {
      const id = pl.id || pl.item_id || '';
      const title = pl.name || ('歌单 ' + (index + 1));
      const creator = pl.creator || pl.owner || '';
      const tracks = Number(pl.track_count || pl.size || 0);
      const pic = pl.pic || pl.cover || '';
      return '<div class="media-card collection-card" data-pl-result="' + index + '">' +
        '<div class="media-art wide">' + coverMarkup(pic, 34) +
          (tracks ? '<span class="collection-count">' + tracks + ' 首</span>' : '') +
        '</div>' +
        '<div class="media-title">' + esc(title) + '</div>' +
        '<div class="media-sub">' + esc(creator || platformName(pl.platform || source)) + '</div>' +
        '<div class="media-actions">' +
          '<button class="icon-btn" data-pl-result-import="' + index + '" title="导入到本地库">' + icon('plus', 17) + '</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';

  const pick = (value) => list[Number(value)] || null;
  $$('[data-pl-result]', host).forEach((card) =>
    card.addEventListener('click', () => importPlaylistResult(pick(card.dataset.plResult), source, root)));
  $$('[data-pl-result-import]', host).forEach((button) =>
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      importPlaylistResult(pick(button.dataset.plResultImport), source, root);
    }));
}

function renderAlbumSearchResults(root) {
  const host = $('#search-body', root);
  if (!host) return;
  const data = state.search.album;
  if (!data) {
    host.innerHTML = emptyState('搜索专辑',
      '输入关键词后按 Enter，结果来自音源；点卡片会把专辑曲目同步到本地库。', 'album');
    return;
  }
  const list = safeArray(data.list);
  const source = String(data.source || '');
  const keyword = String(data.keyword || '');
  if (!list.length) {
    host.innerHTML = emptyState('没有找到专辑',
      '换一个关键词，或在筛选里换一个音源。', 'album');
    return;
  }
  host.innerHTML =
    '<div class="section-head"><h2>专辑结果</h2><span class="sub">' +
      esc(platformName(source) || '音源') + ' · ' + list.length + ' 张' +
      (keyword ? ' · 「' + esc(keyword) + '」' : '') + '</span></div>' +
    '<div class="card-grid">' + list.map((album, index) => {
      const id = album.id || album.item_id || '';
      const title = album.name || ('专辑 ' + (index + 1));
      const artist = album.artist || '';
      const tracks = Number(album.size || album.track_count || 0);
      const pic = album.pic || album.cover || '';
      const year = Number(album.year || 0);
      return '<div class="media-card collection-card" data-al-result="' + index + '">' +
        '<div class="media-art wide">' + coverMarkup(pic, 34) +
          (year ? '<span class="collection-count">' + year + '</span>' : '') +
        '</div>' +
        '<div class="media-title">' + esc(title) + '</div>' +
        '<div class="media-sub">' + esc(artist || platformName(album.platform || source)) + '</div>' +
        '<div class="media-actions">' +
          '<button class="icon-btn" data-al-result-import="' + index + '" title="导入到本地库">' + icon('plus', 17) + '</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';

  const pick = (value) => list[Number(value)] || null;
  $$('[data-al-result]', host).forEach((card) =>
    card.addEventListener('click', () => importAlbumResult(pick(card.dataset.alResult), source, root)));
  $$('[data-al-result-import]', host).forEach((button) =>
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      importAlbumResult(pick(button.dataset.alResultImport), source, root);
    }));
}

// 从插件结果导入歌单：POST /music/playlist 注册后用 sync 拉曲目
async function importPlaylistResult(item, source, root) {
  const id = String((item && (item.id || item.item_id)) || '').trim();
  if (!id) { toast('该结果缺少 id', 'error'); return; }
  toast('正在导入「' + ((item && item.name) || id) + '」…');
  const created = await api('POST', '/music/playlist', {
    name: (item && item.name) || ('歌单 ' + id),
    description: (item && item.description) || '',
    platform: source || (item && item.platform) || 'netease',
    source_id: id,
    pic: (item && item.pic) || ''
  });
  if (created.code !== 0) { toast(errText(created), 'error'); return; }
  const playlistId = (created.data && created.data.id) || '';
  if (!playlistId) { toast('导入失败：未返回歌单 id', 'error'); return; }
  const sync = await api('POST', '/music/playlist/' + encodeURIComponent(playlistId) + '/sync', {});
  if (sync.code !== 0) { toast('导入失败：' + errText(sync), 'error'); return; }
  const count = (sync.data && sync.data.tracks && sync.data.tracks.length) || 0;
  toast('已导入「' + ((item && item.name) || id) + '」共 ' + count + ' 首', 'ok');
  if (root) renderPlaylistSearchResults(root);
}

async function importAlbumResult(item, source, root) {
  const id = String((item && (item.id || item.item_id)) || '').trim();
  if (!id) { toast('该结果缺少 id', 'error'); return; }
  toast('正在导入「' + ((item && item.name) || id) + '」…');
  const created = await api('POST', '/music/album', {
    name: (item && item.name) || ('专辑 ' + id),
    artist: (item && item.artist) || '',
    platform: source || (item && item.platform) || 'netease',
    source_id: id,
    pic: (item && item.pic) || '',
    year: (item && (item.year || 0)) || 0
  });
  if (created.code !== 0) { toast(errText(created), 'error'); return; }
  const albumId = (created.data && created.data.id) || '';
  if (!albumId) { toast('导入失败：未返回专辑 id', 'error'); return; }
  const sync = await api('POST', '/music/album/' + encodeURIComponent(albumId) + '/sync', {});
  if (sync.code !== 0) { toast('导入失败：' + errText(sync), 'error'); return; }
  const count = (sync.data && sync.data.tracks && sync.data.tracks.length) || 0;
  toast('已导入「' + ((item && item.name) || id) + '」共 ' + count + ' 首', 'ok');
  if (root) renderAlbumSearchResults(root);
}

function renderMvSearchResults(root) {
  const host = $('#search-body', root);
  if (!host) return;
  const data = state.search.mv;
  if (!data) {
    host.innerHTML = emptyState('搜索 MV', '输入关键词后按 Enter，结果来自视频源，点卡片即可播放。', 'video');
    return;
  }
  const source = String(data.source || '');
  const keyword = String(data.keyword || '');
  const filters = searchFilters();
  const durationOption = SEARCH_DURATIONS.find((option) => option.id === filters.duration) || null;
  const list = safeArray(data.list).filter((mv) => {
    if (!durationOption || !durationOption.id) return true;
    const duration = Number(mv.duration || mv.duration_seconds || 0) || 0;
    if (!duration) return true;
    if (durationOption.min && duration < durationOption.min) return false;
    if (durationOption.max && duration > durationOption.max) return false;
    return true;
  });
  if (!list.length) {
    host.innerHTML = emptyState('没有找到 MV', '换个关键词，或在「视频源」里换一个平台再试。', 'video');
    return;
  }
  const savedShas = new Set(safeArray(state.mvs).map((entry) => entry.sha).filter(Boolean));
  host.innerHTML =
    '<div class="section-head"><h2>视频源结果</h2><span class="sub">' +
      esc(platformName(source) || '视频源') + ' · ' + list.length + ' 个' +
      (keyword ? ' · 「' + esc(keyword) + '」' : '') + '</span></div>' +
    '<div class="card-grid mv-grid">' + list.map((mv, index) => {
      const title = mv.title || mv.name || ('结果 ' + (index + 1));
      const artist = mv.artist || mv.author || '';
      const pic = mv.pic || mv.cover || '';
      const duration = Number(mv.duration || mv.duration_seconds || 0) || 0;
      const saved = !!mv.sha && savedShas.has(mv.sha);
      return '<div class="media-card mv-card" data-mv-result="' + index + '">' +
        '<div class="media-art wide">' + coverMarkup(pic, 34) +
          (duration ? '<span class="mv-duration">' + esc(fmtDuration(duration)) + '</span>' : '') +
        '</div>' +
        '<div class="media-title">' + esc(title) + '</div>' +
        '<div class="media-sub">' + esc(artist || platformName(mv.platform || source)) + '</div>' +
        '<div class="media-actions">' +
          '<button class="icon-btn" data-mv-result-play="' + index + '" title="播放">' + icon('play', 17) + '</button>' +
          '<button class="icon-btn' + (saved ? ' active' : '') + '" data-mv-result-save="' + index +
            '" title="' + (saved ? '已在 MV 库' : '加入 MV 库') + '">' + icon(saved ? 'check' : 'plus', 17) + '</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';

  const pick = (value) => list[Number(value)] || null;
  $$('[data-mv-result]', host).forEach((card) =>
    card.addEventListener('click', () => playMvResult(pick(card.dataset.mvResult), source, root)));
  $$('[data-mv-result-play]', host).forEach((button) =>
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      playMvResult(pick(button.dataset.mvResultPlay), source, root);
    }));
  $$('[data-mv-result-save]', host).forEach((button) =>
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (await saveMvResult(pick(button.dataset.mvResultSave), source)) renderMvSearchResults(root);
    }));
}

function sourceQualityList(source) {
  const list = safeArray(source && source.qualities).slice();
  if (source && source.quality) {
    const id = source.quality.quality_id || source.quality.level;
    if (!list.some((quality) => (quality.quality_id || quality.level) === id)) list.unshift(source.quality);
  }
  return sortQualities(list);
}

function bestQualityOf(sources) {
  const list = [];
  for (const source of safeArray(sources)) {
    if (source.available === false) continue;
    list.push(...sourceQualityList(source));
  }
  return sortQualities(list)[0] || null;
}

function maxQualityRank(sources) {
  let best = 0;
  for (const source of safeArray(sources)) {
    if (source.available === false) continue;
    for (const quality of sourceQualityList(source)) best = Math.max(best, qualityRank(quality && quality.level));
  }
  return best;
}

// 把服务端结果按当前筛选条件过一遍（不含 tab），返回 [{item, sources}]
function filteredResultEntries() {
  const filters = searchFilters();
  const durationOption = SEARCH_DURATIONS.find((option) => option.id === filters.duration) || null;
  const qualityNeed = filters.qualityMin ? qualityRank(filters.qualityMin) : 0;
  const entries = [];
  for (const item of state.search.all || []) {
    const sources = safeArray(item.sources).filter((source) => {
      if (filters.availableOnly && source.available === false) return false;
      if (filters.sources.length && !filters.sources.includes(source.platform)) return false;
      return true;
    });
    if (!sources.length) continue;
    if (qualityNeed && maxQualityRank(sources) < qualityNeed) continue;
    if (durationOption && durationOption.id) {
      const duration = Number(item.duration) || 0;
      if (duration > 0) {
        if (durationOption.min && duration < durationOption.min) continue;
        if (durationOption.max && duration > durationOption.max) continue;
      }
    }
    entries.push({item, sources});
  }

  const sort = filters.sort;
  if (sort === 'quality') {
    entries.sort((a, b) => maxQualityRank(b.sources) - maxQualityRank(a.sources));
  } else if (sort === 'duration') {
    entries.sort((a, b) => (Number(a.item.duration) || 0) - (Number(b.item.duration) || 0));
  } else if (sort === 'artist') {
    entries.sort((a, b) => String((a.item.artists || [])[0] || '').localeCompare(String((b.item.artists || [])[0] || ''), 'zh-Hans-CN'));
  } else if (sort === 'title') {
    entries.sort((a, b) => String(a.item.title || '').localeCompare(String(b.item.title || ''), 'zh-Hans-CN'));
  }
  return entries;
}

function statusMarkup(statuses) {
  if (!statuses.length) return '';
  return '<div class="source-status">' + statuses.map((status) => {
    const ok = status.code === 0;
    return '<span class="source-status-item' + (ok ? '' : ' bad') + '">' +
      esc(platformName(status.platform)) +
      (ok
        ? '<span class="muted">' + (status.result_count || 0) + ' 条 · ' + (status.elapsed_ms || 0) + 'ms</span>'
        : '<span class="muted">' + esc(errText(status).replace(/^.*?：/, '')) + '</span>') +
      '</span>';
  }).join('') + '</div>';
}

function renderSearchResults(root) {
  const host = $('#search-body', root);
  if (!host) return;
  const entriesAll = filteredResultEntries();
  let tab = state.search.tab || 'all';

  // 各音源（按当前筛选后的结果计数）
  const counts = new Map();
  for (const entry of entriesAll) {
    const platforms = new Set(safeArray(entry.sources).map((source) => source.platform));
    for (const platform of platforms) counts.set(platform, (counts.get(platform) || 0) + 1);
  }
  // 当前 tab 已不在结果里（例如切换了音源）→ 回到全部
  if (tab !== 'all' && !counts.has(tab)) {
    tab = 'all';
    state.search.tab = 'all';
  }
  const entries = tab === 'all' ? entriesAll : entriesAll.filter((entry) =>
    safeArray(entry.sources).some((source) => source.platform === tab));

  const tabs = ['<button class="source-tab' + (tab === 'all' ? ' active' : '') + '" data-tab="all">全部<span>' + entriesAll.length + '</span></button>'];
  for (const [platform, count] of counts) {
    tabs.push('<button class="source-tab' + (tab === platform ? ' active' : '') + '" data-tab="' + esc(platform) + '">' +
      esc(platformName(platform)) + '<span>' + count + '</span></button>');
  }

  if (!entriesAll.length) {
    host.innerHTML =
      '<div class="section-head"><h2>搜索结果</h2><span class="sub">0 首</span></div>' +
      emptyState(state.search.all && state.search.all.length ? '没有符合筛选条件的结果' : '没有找到结果',
        state.search.all && state.search.all.length ? '试试放宽音质 / 时长条件，或切换音源。' : '换一个关键词，或在筛选里选择其它音源。', 'search') +
      statusMarkup(safeArray(state.search.statuses));
    bindSearchTabs(root, host);
    return;
  }

  const cards = entries.map((entry, ri) => {
    const item = entry.item;
    const sources = entry.sources;
    const available = sources.filter((source) => source.available !== false);
    const best = available[0] || sources[0];
    const bestQuality = bestQualityOf(sources);
    // 封面：补图缓存（本地海报）> 折叠行的 pic > 最佳音源的 base.pic > 任一音源封面
    const coverCache = searchCoverCache();
    const coverPic = sources.map(searchCoverKey).filter(Boolean).map((key) => coverCache[key]).find(Boolean) ||
      item.pic || (best && best.base && best.base.pic) ||
      sources.map((source) => (source.base && source.base.pic) || '').find(Boolean) || '';
    const platforms = sources.map((source) =>
      '<span class="mini-tag' + (source.platform === 'local' ? ' local' : '') + (source.available === false ? ' off' : '') + '">' +
      esc(platformName(source.platform)) + '</span>').join('');
    return '<div class="result-card" data-card="' + ri + '">' +
      '<div class="result-head" data-result="' + ri + '">' +
        '<div class="track-cover">' + coverMarkup(coverPic) + '</div>' +
        '<div class="track-main">' +
          '<div class="track-title-line"><span class="track-name">' + esc(item.title || '(未知标题)') + '</span>' +
            (bestQuality ? qualityBadge(bestQuality) : '') + '</div>' +
          '<div class="track-sub"><span>' + esc((item.artists || []).join(' / ') || '未知艺术家') + '</span>' +
            (item.album ? '<span class="sep">·</span><span>' + esc(item.album) + '</span>' : '') +
            '<span class="sep">·</span><span>' + fmtDuration(item.duration) + '</span></div>' +
          '<div class="mini-tags">' + platforms + '</div>' +
        '</div>' +
        '<div class="search-actions">' +
          '<button class="icon-btn" data-result-play="' + ri + '" title="播放最佳音源">' + icon('play', 18) + '</button>' +
          '<button class="icon-btn" data-add-playlist="' + ri + '" title="加入歌单">' + icon('plus', 18) + '</button>' +
          '<button class="icon-btn" data-add-album="' + ri + '" title="加入专辑">' + icon('album', 18) + '</button>' +
          '<button class="icon-btn" data-more="' + ri + '" title="更多">' + icon('more', 18) + '</button>' +
        '</div>' +
        '<span class="caret">' + icon('chevronDown', 18) + '</span>' +
      '</div>' +
      '<div class="result-sources" data-sources="' + ri + '" hidden="true">' +
        sources.map((source, si) => {
          const qualities = sourceQualityList(source);
          const current = source.quality || qualities[0] || null;
          const options = (source.platform === 'local' ? [] : qualities).map((quality) => {
            const id = quality.quality_id || quality.level || '';
            return '<option value="' + esc(id) + '"' +
              (current && (current.quality_id === id || current.level === id) ? ' selected' : '') + '>' +
              esc(qualityLabel(quality)) + (qualityDetail(quality) ? ' · ' + esc(qualityDetail(quality)) : '') + '</option>';
          }).join('');
          return '<div class="source-row' + (source.available === false ? ' unavailable' : '') + '">' +
            '<span class="source-platform' + (source.platform === 'local' ? ' local' : '') + '">' +
              esc(platformName(source.platform)) + '</span>' +
            '<div class="source-q">' +
              (source.available === false
                ? '<span class="source-reason">' + esc(source.reason || '不可用') + '</span>'
                : (options
                  ? '<select class="quality-pick" data-quality-select="' + ri + ':' + si + '">' + options + '</select>'
                  : '<span class="q-badge q-' + esc((current && current.level) || 'unknown') + '">' + esc(qualityLabel(current)) + '</span>')) +
              (source.platform === 'local' && source.base && source.base.location
                ? '<span class="tag">本地文件</span>'
                : (source.location ? '<span class="tag">含播放地址</span>' : '')) +
            '</div>' +
            '<div class="source-actions">' +
              (source.available === false ? '' :
                '<button class="icon-btn" data-source-play="' + ri + ':' + si + '" title="播放此音源">' + icon('play', 17) + '</button>' +
                '<button class="icon-btn" data-source-lyric="' + ri + ':' + si + '" title="查看歌词">' + icon('lyric', 17) + '</button>' +
                '<button class="icon-btn" data-source-download="' + ri + ':' + si + '" title="下载">' + icon('download', 17) + '</button>') +
            '</div>' +
          '</div>';
        }).join('') +
      '</div></div>';
  }).join('');

  const shown = state.search.all.length;
  const total = Number(state.search.total) || shown;
  host.innerHTML =
    '<div class="source-tabs" id="search-tabs">' + tabs.join('') + '</div>' +
    statusMarkup(safeArray(state.search.statuses)) +
    '<div class="section-head" style="margin-top:12px"><h2>搜索结果</h2><span class="sub">' +
      (tab === 'all' ? '' : esc(platformName(tab)) + ' · ') + entries.length + ' 首 · 已加载 ' + shown + ' / 共 ' + total + '</span></div>' +
    cards +
    (shown < total
      ? '<div class="row" style="justify-content:center;margin-top:18px"><button class="btn" id="search-more">' +
        icon('chevronDown', 16) + '加载更多结果</button></div>'
      : '');

  bindSearchTabs(root, host);

  const playSource = async (ri, si, qualityId) => {
    const source = entries[ri] && entries[ri].sources[si];
    const item = entries[ri] && entries[ri].item;
    if (!source || !item) return;
    let quality = source.quality;
    if (qualityId) {
      quality = sourceQualityList(source).find((entry) => (entry.quality_id || entry.level) === qualityId) || quality;
    }
    const playable = itemFromResult(item, source, quality);
    // 单曲播放：把该曲目追加进播放队列并立即播放，不清空原有队列
    await enqueueAndPlay([playable], {quality: qualityId || 'auto'});
    renderSearchResults(root);
  };

  const itemsOf = (ri) => {
    const entry = entries[ri];
    if (!entry) return [];
    return entry.sources
      .filter((source) => source.available !== false)
      .map((source) => itemFromResult(entry.item, source, source.quality));
  };

  $$('[data-result]', host).forEach((head) => {
    head.addEventListener('click', () => {
      const box = $('[data-sources="' + head.dataset.result + '"]', host);
      if (!box) return;
      box.hidden = !box.hidden;
      const caret = $('.caret', head);
      if (caret) caret.classList.toggle('open', !box.hidden);
    });
  });

  $$('[data-result-play]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const ri = Number(button.dataset.resultPlay);
      const sources = (entries[ri] && entries[ri].sources) || [];
      const index = sources.findIndex((source) => source.available !== false);
      if (index >= 0) playSource(ri, index);
      else toast('该歌曲没有可用音源', 'error');
    });
  });

  $$('[data-source-play]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const [ri, si] = button.dataset.sourcePlay.split(':').map(Number);
      const select = $('[data-quality-select="' + ri + ':' + si + '"]', host);
      playSource(ri, si, select ? select.value : '');
    });
  });

  $$('[data-source-lyric]', host).forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      const [ri, si] = button.dataset.sourceLyric.split(':').map(Number);
      const entry = entries[ri];
      const source = entry && entry.sources[si];
      if (!source) return;
      const sha = (source.base && source.base.sha) || (source.platform === 'local' ? source.id : '');
      const url = source.platform === 'local'
        ? '/music/lyric?sha=' + encodeURIComponent(sha)
        : '/music/lyric?source=' + encodeURIComponent(source.platform) + '&id=' + encodeURIComponent(source.id || sha);
      const response = await api('GET', url);
      const lines = lyricLinesFromData(response.code === 0 && response.data ? response.data : null);
      openModal({
        title: (entry.item.title || '') + ' · 歌词',
        body: '<div class="lyric-panel">' + (lines.length
          ? lines.map((line) => '<div class="lyric-line">' + esc(line.text || '') + '</div>').join('')
          : '<div class="lyric-placeholder">' + esc(response.code === 0 ? '暂无歌词' : errText(response)) + '</div>') + '</div>'
      });
    });
  });

  $$('[data-source-download]', host).forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      const [ri, si] = button.dataset.sourceDownload.split(':').map(Number);
      const entry = entries[ri];
      const source = entry && entry.sources[si];
      if (!source) return;
      const select = $('[data-quality-select="' + ri + ':' + si + '"]', host);
      const quality = select && select.value ? select.value : 'auto';
      if (source.platform === 'local') {
        await downloadLocal({sha: source.base && source.base.sha ? source.base.sha : source.id});
        return;
      }
      const response = await api('POST', '/music/download', {
        source: source.platform, item_id: source.id, quality,
        filename: '{artist} - {title} [{quality}]'
      });
      toast(response.code === 0 ? '已创建下载任务' : errText(response), response.code === 0 ? 'ok' : 'error');
    });
  });

  $$('[data-add-playlist]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      addToPlaylistFlow(itemsOf(Number(button.dataset.addPlaylist)));
    });
  });

  $$('[data-add-album]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      addToAlbumFlow(itemsOf(Number(button.dataset.addAlbum)));
    });
  });

  $$('[data-more]', host).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const ri = Number(button.dataset.more);
      const entry = entries[ri];
      if (!entry) return;
      const rect = button.getBoundingClientRect();
      contextMenu(rect.left - 170, rect.bottom + 6, [
        {label: '播放最佳音源', icon: 'play', onClick: () => {
          const index = entry.sources.findIndex((source) => source.available !== false);
          if (index >= 0) playSource(ri, index);
        }},
        {label: '加入播放队列', icon: 'queue', onClick: () => enqueue(itemsOf(ri))},
        {label: '加入歌单', icon: 'playlist', onClick: () => addToPlaylistFlow(itemsOf(ri))},
        {label: '加入专辑', icon: 'album', onClick: () => addToAlbumFlow(itemsOf(ri))},
        {divider: true},
        {label: '只搜这首歌', icon: 'search', onClick: () => {
          state.search.keyword = entry.item.title || '';
          renderSearch(root);
          runSearch(root);
        }}
      ]);
    });
  });

  $$('[data-card]', host).forEach((card) => {
    card.addEventListener('dblclick', (event) => {
      if (event.target.closest('button, select, input')) return;
      const ri = Number(card.dataset.card);
      const entry = entries[ri];
      if (!entry) return;
      const index = entry.sources.findIndex((source) => source.available !== false);
      if (index >= 0) playSource(ri, index);
    });
  });

  const more = $('#search-more', host);
  if (more) more.addEventListener('click', () => runSearch(root, {append: true}));

  // 缺封面的行懒加载海报（先渲染再补，搜索本身不等待图片）；失败图兜底走同一条链路
  state.search.entries = entries;
  bindSearchCoverRetry(host);
  fillSearchCovers(entries, host);
}

function bindSearchTabs(root, host) {
  $$('[data-tab]', host).forEach((button) => {
    button.addEventListener('click', () => {
      state.search.tab = button.dataset.tab || 'all';
      renderSearchResults(root);
      animateContentSwap($('#search-body', root));
    });
  });
}

// ---------------------------------------------------------------- 歌单
// 导入外部音源歌单：粘贴分享链接 / ID → POST /music/playlist/import
async function openPlaylistImportDialog(root) {
  const plugins = await ensurePlugins();
  const platforms = pluginPlatforms(plugins, 'get_playlist');
  if (!platforms.length) {
    toast('没有可导入的歌单源：请先在「设置 → 音源」启用网易云音乐等插件', 'error');
    return;
  }
  const options = platforms.map((entry) =>
    '<option value="' + esc(entry.platform) + '">' + esc(entry.name || entry.platform) + '</option>').join('');
  const {box, close} = openModal({
    title: '导入歌单',
    body:
      '<label class="col" style="gap:8px"><span class="note">音源</span>' +
      '<select data-import-source>' + options + '</select></label>' +
      '<label class="col" style="gap:8px;margin-top:14px"><span class="note">歌单链接或 ID</span>' +
      '<input type="text" data-import-input placeholder="https://music.163.com/#/playlist?id=…" /></label>' +
      '<p class="note" style="margin-top:12px;font-size:12.5px;line-height:1.7">' +
      '支持网易云歌单分享链接（music.163.com）或直接输入歌单 ID；' +
      '导入后曲目保存在本地歌单中，之后可随时「同步」更新。同一歌单重复导入会刷新曲目，不会重复建库。</p>',
    footer: '<button class="btn ghost" data-modal-close>取消</button>' +
            '<button class="btn primary" data-import-ok>导入</button>'
  });
  const input = $('[data-import-input]', box);
  const source = $('[data-import-source]', box);
  if (input) { input.focus(); }
  const run = async () => {
    const raw = (input && input.value || '').trim();
    if (!raw) { toast('请输入歌单链接或 ID', 'error'); if (input) input.focus(); return; }
    const okBtn = $('[data-import-ok]', box);
    if (okBtn) { okBtn.disabled = true; okBtn.textContent = '导入中…'; }
    const result = await api('POST', '/music/playlist/import', {
      platform: (source && source.value) || 'netease',
      source_id: raw
    });
    if (result.code === 0) {
      const data = result.data || {};
      const count = Number(data.track_count || (data.tracks && data.tracks.length) || 0) || 0;
      toast('已导入「' + (data.name || '歌单') + '」共 ' + count + ' 首' + (data.existed ? '（刷新了已有歌单）' : ''), 'ok');
      close();
      if (data.id) navigate('playlists', {id: data.id});
      else if (root) renderPlaylists(root);
      return;
    }
    if (okBtn) { okBtn.disabled = false; okBtn.textContent = '导入'; }
    toast(errText(result), 'error');
  };
  $('[data-import-ok]', box).addEventListener('click', run);
  if (input) input.addEventListener('keydown', (event) => { if (event.key === 'Enter') run(); });
}

export async function renderPlaylists(root, params = {}) {
  if (params && params.id) return renderPlaylistDetail(root, params.id);
  setTopbarActions(
    '<button class="btn primary" id="pl-new">' + icon('plus', 16) + '新建歌单</button>' +
    '<button class="btn" id="pl-import">' + icon('download', 16) + '导入歌单</button>' +
    '<button class="icon-btn" id="pl-refresh" title="刷新">' + icon('refresh', 19) + '</button>',
    (host) => {
      $('#pl-new', host).addEventListener('click', async () => {
        const name = await promptDialog({title: '新建歌单', label: '歌单名称', placeholder: '例如：通勤路上'});
        if (!name) return;
        const created = await api('POST', '/music/playlist', {name});
        if (created.code === 0) { toast('歌单已创建', 'ok'); renderPlaylists(root); }
        else toast(errText(created), 'error');
      });
      $('#pl-import', host).addEventListener('click', () => openPlaylistImportDialog(root));
      $('#pl-refresh', host).addEventListener('click', () => renderPlaylists(root));
    });
  root.innerHTML = spinnerRow('读取歌单…');
  const result = await api('GET', '/music/playlist');
  if (result.code !== 0) { root.innerHTML = emptyState('读取歌单失败', errText(result), 'playlist'); return; }
  const playlists = safeArray(result.data && result.data.playlists);
  state.playlists = playlists;
  if (!playlists.length) {
    root.innerHTML = emptyState('还没有歌单', '点击右上角新建歌单，或在曲库里把歌曲加入歌单。', 'playlist');
    return;
  }
  root.innerHTML = '<div class="card-grid">' + playlists.map((list) =>
    '<div class="media-card" data-playlist-card="' + esc(list.id) + '">' +
      '<div class="media-art">' + coverMarkup(list.pic, 38) + '</div>' +
      '<div class="media-title">' + esc(list.name || '未命名歌单') + '</div>' +
      '<div class="media-sub">' + (list.track_count || 0) + ' 首 · ' + fmtDuration(list.total_duration) + '</div>' +
      '<div class="media-actions">' +
        '<button class="icon-btn" data-playlist-play="' + esc(list.id) + '" title="播放">' + icon('play', 17) + '</button>' +
        '<button class="icon-btn" data-playlist-more="' + esc(list.id) + '" title="更多">' + icon('more', 17) + '</button>' +
      '</div>' +
    '</div>').join('') + '</div>';
  $$('[data-playlist-card]', root).forEach((card) => {
    card.addEventListener('click', () => navigate('playlists', {id: card.dataset.playlistCard}));
  });
  $$('[data-playlist-play]', root).forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      await playPlaylist(button.dataset.playlistPlay);
    });
  });
  $$('[data-playlist-more]', root).forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const playlist = playlists.find((entry) => entry.id === button.dataset.playlistMore);
      if (!playlist) return;
      const rect = button.getBoundingClientRect();
      contextMenu(rect.left - 150, rect.bottom + 6, [
        {label: '打开', icon: 'chevronRight', onClick: () => navigate('playlists', {id: playlist.id})},
        {label: '播放全部', icon: 'play', onClick: () => playPlaylist(playlist.id)},
        {label: '分享歌单（.rdl）', icon: 'upload', onClick: () => sharePlaylistFile(playlist.id)},
        {label: '导出音频包（.rdm）', icon: 'download', onClick: () => exportPlaylistPackage(playlist)},
        {divider: true},
        {label: '重命名', icon: 'edit', onClick: async () => {
          const name = await promptDialog({title: '重命名歌单', label: '新的名称', value: playlist.name || ''});
          if (!name) return;
          const updated = await api('POST', '/music/playlist/' + encodeURIComponent(playlist.id), {name});
          if (updated.code === 0) { toast('已重命名', 'ok'); renderPlaylists(root); }
          else toast(errText(updated), 'error');
        }},
        {label: '同步（来自音源）', icon: 'refresh', onClick: async () => {
          const synced = await api('POST', '/music/playlist/' + encodeURIComponent(playlist.id) + '/sync', {});
          toast(synced.code === 0 ? '同步完成' : errText(synced), synced.code === 0 ? 'ok' : 'error');
        }},
        {divider: true},
        {label: '删除歌单', icon: 'trash', danger: true, onClick: async () => {
          if (!(await confirmDialog({title: '删除歌单', message: '确定删除「' + (playlist.name || '') + '」？此操作不可撤销。', okLabel: '删除', danger: true}))) return;
          const removed = await api('DELETE', '/music/playlist/' + encodeURIComponent(playlist.id));
          if (removed.code === 0) { toast('已删除', 'ok'); renderPlaylists(root); }
          else toast(errText(removed), 'error');
        }}
      ]);
    });
  });
}

async function playPlaylist(id) {
  const result = await api('GET', '/music/playlist/' + encodeURIComponent(id));
  if (result.code !== 0) { toast(errText(result), 'error'); return; }
  const playlist = result.data && (result.data.playlist || result.data);
  const tracks = safeArray(playlist && playlist.tracks);
  if (!tracks.length) { toast('歌单是空的'); return; }
  playQueue(tracks.map(playlistTrackToItem), 0);
}

function playlistTrackToItem(track) {
  return {
    key: (track.platform || 'local') + ':' + (track.sha || track.item_id),
    platform: track.platform || 'local',
    itemId: track.item_id || track.sha,
    sha: track.sha || '',
    title: track.name || '(未知标题)',
    artist: track.author || '未知艺术家',
    album: '',
    duration: Number(track.duration) || 0,
    pic: track.pic || '',
    quality: track.quality || null,
    qualities: Array.isArray(track.qualities) ? track.qualities : [],
    groupKey: track.group_key || '',
    songKey: '',
    sourceLabel: platformLabel(track.platform || 'local')
  };
}

async function renderPlaylistDetail(root, id, opts = {}) {
  setTopbarActions('<button class="btn ghost" id="pl-back">' + icon('chevronLeft', 16) + '返回歌单</button>',
    (host) => $('#pl-back', host).addEventListener('click', () => navigate('playlists')));
  root.innerHTML = spinnerRow('读取歌单详情…');
  const result = await api('GET', '/music/playlist/' + encodeURIComponent(id));
  if (result.code !== 0) { root.innerHTML = emptyState('歌单不存在', errText(result), 'playlist'); return; }
  const playlist = result.data && (result.data.playlist || result.data);
  const tracks = safeArray(playlist && playlist.tracks);
  // 搜索关键词（移除曲目后重渲染时沿用）
  let keyword = String((opts && opts.keyword) || '');
  root.innerHTML =
    '<div class="pl-hero">' +
      '<div class="pl-art">' + coverMarkup(playlist.pic, 34) + '</div>' +
      '<div class="pl-info">' +
        '<h2>' + esc(playlist.name || '未命名歌单') + '</h2>' +
        '<p class="note">' + esc(playlist.description || '没有描述') + '</p>' +
        '<p class="note" id="pl-meta">' + tracks.length + ' 首 · ' + fmtDuration(playlist.total_duration) + ' · 更新于 ' + esc(formatDate(playlist.updated_at) || '—') + '</p>' +
      '</div>' +
      '<div class="pl-actions">' +
        '<button class="btn primary" id="pl-detail-play">' + icon('play', 16) + '播放全部</button>' +
        '<button class="btn" id="pl-detail-share">' + icon('upload', 16) + '分享</button>' +
        '<button class="btn" id="pl-detail-add">' + icon('plus', 16) + '从曲库添加</button>' +
        '<button class="btn" id="pl-detail-sync">' + icon('refresh', 16) + '同步</button>' +
        '<button class="btn danger" id="pl-detail-delete">' + icon('trash', 16) + '删除</button>' +
      '</div>' +
    '</div>' +
    (tracks.length
      ? '<div class="toolbar pl-toolbar">' +
          '<div class="search-field">' + icon('search', 17) +
            '<input type="search" id="pl-filter" placeholder="搜索歌单内的歌曲（歌名 / 歌手 / 音源）" value="' + esc(keyword) + '" />' +
          '</div>' +
          '<span class="tag" id="pl-filter-count">共 ' + tracks.length + ' 首</span>' +
          '<button class="chip-btn" id="pl-filter-clear"' + (keyword.trim() ? '' : ' hidden') + '>' + icon('refresh', 14) + '清空搜索</button>' +
        '</div>' +
        '<div class="track-list" id="pl-tracks"></div>'
      : emptyState('歌单为空', '在曲库或搜索结果里把歌曲加入这个歌单。', 'playlist'));

  // ---------------------------------------------------------------- 曲目列表（搜索 + 双击播放）
  const tracksHost = $('#pl-tracks', root);
  const filterInput = $('#pl-filter', root);
  const clearBtn = $('#pl-filter-clear', root);
  let visible = [];
  let renderLimit = 300;

  const matchedTracks = () => {
    const needle = keyword.trim().toLowerCase();
    if (!needle) return tracks.slice();
    return tracks.filter((track) => {
      const hay = [track.name, track.author, track.album, track.platform].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(needle);
    });
  };

  const paintMeta = () => {
    const meta = $('#pl-meta', root);
    if (meta) {
      const total = tracks.reduce((sum, track) => sum + (Number(track.duration) || 0), 0);
      meta.textContent = tracks.length + ' 首 · ' + fmtDuration(total) + ' · 更新于 ' + (formatDate(playlist.updated_at) || '—');
    }
    const count = $('#pl-filter-count', root);
    if (count) count.textContent = keyword.trim() ? '匹配 ' + visible.length + ' / ' + tracks.length + ' 首' : '共 ' + tracks.length + ' 首';
    if (clearBtn) clearBtn.hidden = !keyword.trim();
  };

  const paintRows = () => {
    visible = matchedTracks();
    paintMeta();
    if (!tracksHost) return;
    if (!visible.length) {
      tracksHost.innerHTML = '<div class="empty"><strong>没有匹配的歌曲</strong><span>换个关键词试试，或点「清空搜索」查看全部曲目。</span></div>';
      return;
    }
    // 大歌单分页渲染：几千行一次性写进 DOM 会把整页卡住，先画前几百行，其余点按钮再续
    const shown = visible.slice(0, Math.min(visible.length, renderLimit));
    tracksHost.innerHTML = shown.map((track, index) =>
      '<div class="track-row" data-pl-row="' + index + '" title="双击播放">' +
        '<div class="track-index">' + (index + 1) + '</div>' +
        '<div class="track-cover">' + (coverMarkup(track.pic) || icon('music', 20)) + '</div>' +
        '<div class="track-main"><div class="track-title-line"><span class="track-name">' + esc(track.name || '') + '</span></div>' +
        '<div class="track-sub"><span>' + esc(track.author || '') + '</span><span class="sep">·</span><span>' + esc(track.platform || 'local') + '</span></div></div>' +
        '<div class="track-actions">' +
          '<button class="icon-btn" data-pl-track-play="' + index + '" title="播放">' + icon('play', 17) + '</button>' +
          '<button class="icon-btn" data-pl-track-remove="' + index + '" title="移出歌单">' + icon('minus', 17) + '</button>' +
        '</div>' +
        '<div class="track-duration">' + fmtDuration(track.duration) + '</div>' +
      '</div>').join('') +
      (visible.length > shown.length
        ? '<div class="row" style="justify-content:center;padding:12px 0">' +
          '<button class="btn" data-pl-more>显示更多（已显示 ' + shown.length + ' / ' + visible.length + ' 首）</button></div>'
        : '');
  };

  if (tracksHost) {
    const playVisibleFrom = (index) => {
      if (!visible.length) return;
      playQueue(visible.map(playlistTrackToItem), index);
    };
    tracksHost.addEventListener('click', async (event) => {
      const moreBtn = event.target.closest('[data-pl-more]');
      if (moreBtn) { renderLimit += 500; paintRows(); return; }
      const playBtn = event.target.closest('[data-pl-track-play]');
      if (playBtn) { playVisibleFrom(Number(playBtn.dataset.plTrackPlay)); return; }
      const removeBtn = event.target.closest('[data-pl-track-remove]');
      if (!removeBtn) return;
      const track = visible[Number(removeBtn.dataset.plTrackRemove)];
      if (!track) return;
      const removed = await api('POST', '/music/playlist/' + encodeURIComponent(id) + '/remove',
        {platform: track.platform || 'local', item_id: track.item_id || track.sha});
      if (removed.code !== 0) { toast(errText(removed), 'error'); return; }
      toast('已移除', 'ok');
      const at = tracks.indexOf(track);
      if (at >= 0) tracks.splice(at, 1);
      if (!tracks.length) { renderPlaylistDetail(root, id, {keyword}); return; }
      paintRows();
    });
    tracksHost.addEventListener('dblclick', (event) => {
      if (event.target.closest('button')) return;
      const row = event.target.closest('[data-pl-row]');
      if (!row) return;
      playVisibleFrom(Number(row.dataset.plRow));
    });
    paintRows();
  }

  if (filterInput) {
    // 大歌单（上千首）输入时做轻量防抖，避免每次按键都重建整张列表
    let filterTimer = 0;
    filterInput.addEventListener('input', () => {
      keyword = filterInput.value;
      renderLimit = 300;
      window.clearTimeout(filterTimer);
      filterTimer = window.setTimeout(paintRows, 80);
      if (clearBtn) clearBtn.hidden = !keyword.trim();
    });
    filterInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      window.clearTimeout(filterTimer);
      filterInput.value = '';
      keyword = '';
      renderLimit = 300;
      paintRows();
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      keyword = '';
      renderLimit = 300;
      if (filterInput) { filterInput.value = ''; filterInput.focus(); }
      paintRows();
    });
  }

  $('#pl-detail-play').addEventListener('click', () => {
    // 搜索状态下「播放全部」只播当前匹配的结果，符合所见即所得的预期
    const queue = keyword.trim() ? visible : tracks;
    if (!queue.length) { toast(keyword.trim() ? '没有匹配的歌曲' : '歌单是空的'); return; }
    playQueue(queue.map(playlistTrackToItem), 0);
  });
  $('#pl-detail-share').addEventListener('click', (event) => {
    // 同 #lib-import：不阻止冒泡的话菜单会被 document 上的关闭逻辑立刻收起
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    playlistShareMenu(rect.left - 40, rect.bottom + 6, playlist);
  });
  $('#pl-detail-add').addEventListener('click', async () => {
    const picked = await pickLibraryTracks({title: '从曲库添加到「' + (playlist.name || '') + '」'});
    if (!picked || !picked.length) return;
    const existing = new Set(tracks.map((track) => (track.platform || 'local') + ':' + (track.item_id || track.sha)));
    const items = picked.map((track) => itemFromTrack(track))
      .filter((item) => !existing.has(item.platform + ':' + item.itemId));
    if (!items.length) { toast('所选曲目都已在歌单中'); return; }
    const added = await api('POST', '/music/playlist/' + encodeURIComponent(id) + '/add_many',
      {items: items.map(itemToAlbumPayload)});
    if (added.code === 0) { toast('已加入歌单', 'ok'); renderPlaylistDetail(root, id, {keyword}); }
    else toast(errText(added), 'error');
  });
  $('#pl-detail-sync').addEventListener('click', async () => {
    const synced = await api('POST', '/music/playlist/' + encodeURIComponent(id) + '/sync', {});
    toast(synced.code === 0 ? '同步完成' : errText(synced), synced.code === 0 ? 'ok' : 'error');
    if (synced.code === 0) renderPlaylistDetail(root, id, {keyword});
  });
  $('#pl-detail-delete').addEventListener('click', async () => {
    if (!(await confirmDialog({title: '删除歌单', message: '确定删除这个歌单？', okLabel: '删除', danger: true}))) return;
    const removed = await api('DELETE', '/music/playlist/' + encodeURIComponent(id));
    if (removed.code === 0) { toast('已删除', 'ok'); navigate('playlists'); }
    else toast(errText(removed), 'error');
  });
}

// ---------------------------------------------------------------- 专辑
function albumTrackKey(track) {
  return (track.platform || 'local') + ':' + (track.item_id || track.sha || '');
}

function itemToAlbumPayload(item) {
  return {
    platform: item.platform,
    item_id: item.itemId,
    sha: item.sha || '',
    name: item.title,
    author: item.artist,
    pic: item.pic || '',
    duration: item.duration || 0,
    group_key: item.groupKey || ''
  };
}

async function albumAddItems(albumId, items) {
  const payload = {items: items.map(itemToAlbumPayload)};
  const response = await api('POST', '/music/album/' + encodeURIComponent(albumId) + '/add_many', payload);
  if (response.code === 0) {
    const data = response.data || {};
    toast('已加入专辑（共 ' + (data.track_count || 0) + ' 首）', 'ok');
    return true;
  }
  toast(errText(response), 'error');
  return false;
}

// 从曲库多选（专辑 / 歌单的「从曲库选取」）
async function pickLibraryTracks({title = '从曲库选取曲目'} = {}) {
  await loadLibrary();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    const groups = groupLibrary(state.library || []);
    const selected = new Map();
    let keyword = '';

    const visibleGroups = () => {
      const needle = keyword.trim().toLowerCase();
      if (!needle) return groups;
      return groups.filter((group) => (group.title + ' ' + group.artist + ' ' + group.album).toLowerCase().includes(needle));
    };

    openModal({
      title,
      wide: true,
      body:
        '<div class="toolbar pick-toolbar">' +
          '<div class="search-field">' + icon('search', 17) +
            '<input type="search" id="pick-filter" placeholder="筛选歌名 / 歌手 / 专辑" /></div>' +
          '<button class="chip-btn" id="pick-all">' + icon('check', 14) + '全选当前</button>' +
          '<button class="chip-btn" id="pick-none">清空</button>' +
          '<span class="tag accent" id="pick-count">已选 0 首</span>' +
        '</div>' +
        '<div class="pick-list" id="pick-list"></div>',
      footer: '<button class="btn ghost" data-cancel>取消</button>' +
        '<button class="btn primary" data-ok>' + icon('check', 16) + '加入</button>',
      onMount: (box) => {
        const countEl = () => $('#pick-count', box);
        const paint = () => {
          const host = $('#pick-list', box);
          if (!host) return;
          const list = visibleGroups();
          if (!list.length) {
            host.innerHTML = '<div class="empty"><strong>' + (groups.length ? '没有匹配的曲目' : '曲库还是空的') + '</strong>' +
              '<span>' + (groups.length ? '换个关键词试试。' : '先到「导入」页导入本地音乐。') + '</span></div>';
            return;
          }
          host.innerHTML = list.map((group) => {
            const best = group.best;
            const checked = selected.has(group.key);
            return '<label class="pick-row">' +
              '<input type="checkbox" data-pick-key="' + esc(group.key) + '"' + (checked ? ' checked' : '') + ' />' +
              '<div class="track-cover">' + coverMarkup(best.pic, 18) + '</div>' +
              '<div class="pick-main"><strong>' + esc(group.title) + '</strong>' +
                '<span>' + esc(group.artist) + (group.album ? ' · ' + esc(group.album) : '') +
                (group.variants.length > 1 ? ' · ' + group.variants.length + ' 个音质' : '') + '</span></div>' +
              (best.quality ? qualityBadge(best.quality) : '') +
              '<span class="pick-duration">' + fmtDuration(group.duration) + '</span>' +
            '</label>';
          }).join('');
          if (countEl()) countEl().textContent = '已选 ' + selected.size + ' 首';
          $$('[data-pick-key]', host).forEach((input) => {
            input.addEventListener('change', () => {
              const group = groups.find((entry) => entry.key === input.dataset.pickKey);
              if (!group) return;
              if (input.checked) selected.set(group.key, group.best);
              else selected.delete(group.key);
              if (countEl()) countEl().textContent = '已选 ' + selected.size + ' 首';
            });
          });
        };

        paint();

        const filter = $('#pick-filter', box);
        if (filter) {
          filter.addEventListener('input', () => { keyword = filter.value; paint(); });
          filter.focus();
        }
        $('#pick-all', box).addEventListener('click', () => {
          for (const group of visibleGroups()) selected.set(group.key, group.best);
          paint();
        });
        $('#pick-none', box).addEventListener('click', () => { selected.clear(); paint(); });
        $('[data-ok]', box).addEventListener('click', () => {
          if (!selected.size) { toast('还没有选择曲目'); return; }
          finish(Array.from(selected.values()));
          closeModal();
        });
        $('[data-cancel]', box).addEventListener('click', () => { finish(null); closeModal(); });
      },
      onClose: () => finish(null)
    });
  });
}

async function addToAlbumFlow(items) {
  const list = items || [];
  if (!list.length) return;
  const response = await api('GET', '/music/album');
  const albums = (response.code === 0 && response.data && response.data.albums) || [];
  const rows = albums.length
    ? albums.map((album) => '<button class="ctx-item" data-album="' + esc(album.id) + '">' +
        icon('album', 17) + '<span>' + esc(album.name || '未命名专辑') + '</span>' +
        '<span class="spacer"></span><span class="muted">' + (album.track_count || 0) + ' 首</span></button>').join('')
    : '<div class="qm-empty">还没有专辑，先创建一个</div>';

  openModal({
    title: '加入专辑（' + list.length + ' 首）',
    body: '<div class="col" style="gap:2px">' + rows + '</div>' +
      '<div class="divider"></div><button class="btn primary" data-new-album style="width:100%">' +
      icon('plus', 16) + '新建专辑并加入</button>',
    onMount: (box) => {
      $$('[data-album]', box).forEach((button) => {
        button.addEventListener('click', async () => {
          const ok = await albumAddItems(button.dataset.album, list);
          if (ok) closeModal();
        });
      });
      const create = $('[data-new-album]', box);
      if (create) create.addEventListener('click', async () => {
        const name = await promptDialog({title: '新建专辑', label: '专辑名称', placeholder: '例如：丑奴儿'});
        if (!name) return;
        const created = await api('POST', '/music/album', {name, artist: list[0].artist || ''});
        if (created.code !== 0) { toast(errText(created), 'error'); return; }
        const album = created.data && (created.data.album || created.data);
        closeModal();
        if (album && album.id) await albumAddItems(album.id, list);
      });
    }
  });
}

// 从曲库选取并加入指定专辑（列表页 / 详情页共用）
async function addLibraryTracksToAlbum(albumId, existingTracks) {
  const picked = await pickLibraryTracks({title: '从曲库选取曲目'});
  if (!picked || !picked.length) return false;
  const existing = new Set(safeArray(existingTracks).map(albumTrackKey));
  const items = picked.map((track) => itemFromTrack(track))
    .filter((item) => !existing.has(item.platform + ':' + item.itemId));
  if (!items.length) { toast('所选曲目都已在专辑中'); return false; }
  return albumAddItems(albumId, items);
}

export async function renderAlbums(root, params = {}) {
  if (params && params.id) return renderAlbumDetail(root, params.id);
  setTopbarActions(
    '<button class="btn primary" id="al-new">' + icon('plus', 16) + '新建专辑</button>' +
    '<button class="icon-btn" id="al-refresh" title="刷新">' + icon('refresh', 19) + '</button>',
    (host) => {
      $('#al-new', host).addEventListener('click', () => createAlbumFlow(root));
      $('#al-refresh', host).addEventListener('click', () => renderAlbums(root));
    });
  root.innerHTML = spinnerRow('读取专辑…');
  const result = await api('GET', '/music/album');
  if (result.code !== 0) { root.innerHTML = emptyState('读取专辑失败', errText(result), 'album'); return; }
  const albums = safeArray(result.data && result.data.albums);
  state.albums = albums;
  if (!albums.length) {
    root.innerHTML = emptyState('还没有专辑', '点击右上角新建专辑，再从曲库中选取曲目；也可以从音源同步一张专辑。', 'album');
    return;
  }
  root.innerHTML =
    '<div class="section-head"><h2>专辑</h2><span class="sub">' + albums.length + ' 张 · 曲目可从本地曲库自由挑选</span></div>' +
    '<div class="card-grid">' + albums.map((album) =>
      '<div class="media-card" data-album-card="' + esc(album.id) + '">' +
        '<div class="media-art">' + coverMarkup(album.pic, 38) + '</div>' +
        '<div class="media-title">' + esc(album.name || '未命名专辑') + '</div>' +
        '<div class="media-sub">' + esc(album.artist || '未知艺术家') +
          (album.year ? ' · ' + album.year : '') + ' · ' + (album.track_count || 0) + ' 首</div>' +
        '<div class="media-actions">' +
          '<button class="icon-btn" data-album-play="' + esc(album.id) + '" title="播放">' + icon('play', 17) + '</button>' +
          '<button class="icon-btn" data-album-add="' + esc(album.id) + '" title="从曲库添加">' + icon('plus', 17) + '</button>' +
          '<button class="icon-btn" data-album-more="' + esc(album.id) + '" title="更多">' + icon('more', 17) + '</button>' +
        '</div></div>').join('') + '</div>';

  const findAlbum = (id) => albums.find((entry) => entry.id === id);

  $$('[data-album-card]', root).forEach((card) =>
    card.addEventListener('click', () => navigate('albums', {id: card.dataset.albumCard})));
  $$('[data-album-play]', root).forEach((button) =>
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      await playAlbum(button.dataset.albumPlay);
    }));
  $$('[data-album-add]', root).forEach((button) =>
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      const album = findAlbum(button.dataset.albumAdd);
      if (!album) return;
      const detail = await api('GET', '/music/album/' + encodeURIComponent(album.id));
      const tracks = safeArray(detail.code === 0 && detail.data && detail.data.tracks);
      if (await addLibraryTracksToAlbum(album.id, tracks)) renderAlbums(root);
    }));
  $$('[data-album-more]', root).forEach((button) =>
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const album = findAlbum(button.dataset.albumMore);
      if (!album) return;
      const rect = button.getBoundingClientRect();
      contextMenu(rect.left - 170, rect.bottom + 6, [
        {label: '打开', icon: 'chevronRight', onClick: () => navigate('albums', {id: album.id})},
        {label: '播放全部', icon: 'play', onClick: () => playAlbum(album.id)},
        {label: '从曲库添加曲目', icon: 'plus', onClick: () => {
          const card = button.closest('.media-card');
          const add = card ? $('[data-album-add]', card) : null;
          if (add) add.click();
          else addLibraryTracksToAlbum(album.id, safeArray(album.tracks)).then((ok) => { if (ok) renderAlbums(root); });
        }},
        {label: '编辑信息', icon: 'edit', onClick: () => editAlbumFlow(album, () => renderAlbums(root))},
        {label: '同步（来自音源）', icon: 'refresh', onClick: async () => {
          const synced = await api('POST', '/music/album/' + encodeURIComponent(album.id) + '/sync', {});
          toast(synced.code === 0 ? '同步完成' : errText(synced), synced.code === 0 ? 'ok' : 'error');
          if (synced.code === 0) renderAlbums(root);
        }},
        {divider: true},
        {label: '删除专辑', icon: 'trash', danger: true, onClick: async () => {
          if (!(await confirmDialog({title: '删除专辑', message: '确定删除「' + (album.name || '') + '」？', okLabel: '删除', danger: true}))) return;
          const removed = await api('DELETE', '/music/album/' + encodeURIComponent(album.id));
          if (removed.code === 0) { toast('已删除', 'ok'); renderAlbums(root); }
          else toast(errText(removed), 'error');
        }}
      ]);
    }));
}

// formDialog 的输入值都是字符串，后端 get_int 只接受数字，这里统一转换
function normalizeAlbumValues(values) {
  const year = Number(values.year);
  values.year = Number.isFinite(year) ? Math.trunc(year) : 0;
  for (const key of ['name', 'artist', 'description', 'pic', 'platform', 'source_id']) {
    if (values[key] == null) values[key] = '';
  }
}

async function createAlbumFlow(root) {
  const values = await formDialog({    title: '新建专辑',
    fields: [
      {key: 'name', label: '专辑名称', placeholder: '必填'},
      {key: 'artist', label: '艺术家', placeholder: '可选'},
      {key: 'year', label: '年份', placeholder: '可选', type: 'number'},
      {key: 'description', label: '简介', placeholder: '可选'},
      {key: 'pic', label: '封面地址', placeholder: '可选（图片 URL 或本地路径）'},
      {key: 'platform', label: '来源平台', placeholder: '默认 local', value: 'local'},
      {key: 'source_id', label: '来源专辑 ID', placeholder: '可选（用于从音源同步）'}
    ]
  });
  if (!values || !values.name) return;
  normalizeAlbumValues(values);
  const created = await api('POST', '/music/album', values);
  if (created.code !== 0) { toast(errText(created), 'error'); return; }
  const album = created.data && (created.data.album || created.data);
  toast('专辑已创建，可以从曲库选取曲目了', 'ok');
  if (album && album.id) navigate('albums', {id: album.id});
  else renderAlbums(root);
}

async function editAlbumFlow(album, after) {
  const values = await formDialog({
    title: '编辑专辑',
    fields: [
      {key: 'name', label: '专辑名称', value: album.name || ''},
      {key: 'artist', label: '艺术家', value: album.artist || ''},
      {key: 'year', label: '年份', value: album.year ? String(album.year) : '', type: 'number'},
      {key: 'description', label: '简介', value: album.description || ''},
      {key: 'pic', label: '封面地址', value: album.pic || ''}
    ]
  });
  if (!values) return;
  normalizeAlbumValues(values);
  const updated = await api('POST', '/music/album/' + encodeURIComponent(album.id), values);
  if (updated.code === 0) {
    toast('专辑已更新', 'ok');
    if (after) after();
  } else {
    toast(errText(updated), 'error');
  }
}

async function playAlbum(id) {
  const result = await api('GET', '/music/album/' + encodeURIComponent(id));
  if (result.code !== 0) { toast(errText(result), 'error'); return; }
  const album = result.data && (result.data.album || result.data);
  const tracks = safeArray(album && album.tracks);
  if (!tracks.length) { toast('专辑里还没有曲目'); return; }
  playQueue(tracks.map(playlistTrackToItem), 0);
}

async function renderAlbumDetail(root, id) {
  setTopbarActions('<button class="btn ghost" id="al-back">' + icon('chevronLeft', 16) + '返回专辑</button>',
    (host) => $('#al-back', host).addEventListener('click', () => navigate('albums')));
  root.innerHTML = spinnerRow('读取专辑详情…');
  const result = await api('GET', '/music/album/' + encodeURIComponent(id));
  if (result.code !== 0) { root.innerHTML = emptyState('专辑不存在', errText(result), 'album'); return; }
  const album = result.data && (result.data.album || result.data);
  const tracks = safeArray(album && album.tracks);

  root.innerHTML =
    '<div class="album-hero">' +
      '<div class="album-art">' + coverMarkup(album.pic, 42) + '</div>' +
      '<div class="album-info">' +
        '<span class="eyebrow">' + esc(album.platform || 'local') + (album.year ? ' · ' + album.year : '') + '</span>' +
        '<h2>' + esc(album.name || '未命名专辑') + '</h2>' +
        '<p class="note">' + esc(album.artist || '未知艺术家') + '</p>' +
        (album.description ? '<p class="note">' + esc(album.description) + '</p>' : '') +
        '<p class="note">' + tracks.length + ' 首 · ' + fmtDuration(album.total_duration) + '</p>' +
      '</div>' +
      '<div class="album-actions">' +
        '<button class="btn primary" id="al-detail-play">' + icon('play', 16) + '播放全部</button>' +
        '<button class="btn" id="al-detail-add">' + icon('plus', 16) + '从曲库添加</button>' +
        '<button class="btn" id="al-detail-edit">' + icon('edit', 16) + '编辑</button>' +
        '<button class="btn" id="al-detail-sync">' + icon('refresh', 16) + '同步</button>' +
        '<button class="btn danger" id="al-detail-delete">' + icon('trash', 16) + '删除</button>' +
      '</div>' +
    '</div>' +
    (tracks.length
      ? '<div class="section-head"><h2>曲目</h2><span class="sub">' + tracks.length + ' 首</span></div>' +
        '<div class="track-list">' + tracks.map((track, index) =>
          '<div class="track-row" data-al-row="' + index + '">' +
            '<div class="track-index">' + (index + 1) + '</div>' +
            '<div class="track-cover">' + (coverMarkup(track.pic) || icon('music', 20)) + '</div>' +
            '<div class="track-main"><div class="track-title-line"><span class="track-name">' + esc(track.name || '') + '</span></div>' +
            '<div class="track-sub"><span>' + esc(track.author || '') + '</span>' +
              '<span class="sep">·</span><span class="mini-tag' + (track.platform === 'local' ? ' local' : '') + '">' +
              esc(track.platform || 'local') + '</span></div></div>' +
            '<div class="track-actions">' +
              '<button class="icon-btn" data-al-track-play="' + index + '" title="播放">' + icon('play', 17) + '</button>' +
              '<button class="icon-btn" data-al-track-remove="' + index + '" title="移出专辑">' + icon('minus', 17) + '</button>' +
            '</div>' +
            '<div class="track-duration">' + fmtDuration(track.duration) + '</div>' +
          '</div>').join('') + '</div>'
      : emptyState('专辑里还没有曲目', '点击「从曲库添加」，勾选本地曲目即可组成专辑。', 'album'));

  $('#al-detail-play').addEventListener('click', () => {
    if (!tracks.length) { toast('专辑里还没有曲目'); return; }
    playQueue(tracks.map(playlistTrackToItem), 0);
  });
  $('#al-detail-add').addEventListener('click', async () => {
    if (await addLibraryTracksToAlbum(album.id, tracks)) renderAlbumDetail(root, id);
  });
  $('#al-detail-edit').addEventListener('click', () =>
    editAlbumFlow(album, () => renderAlbumDetail(root, id)));
  $('#al-detail-sync').addEventListener('click', async () => {
    const synced = await api('POST', '/music/album/' + encodeURIComponent(id) + '/sync', {});
    toast(synced.code === 0 ? '同步完成' : errText(synced), synced.code === 0 ? 'ok' : 'error');
    if (synced.code === 0) renderAlbumDetail(root, id);
  });
  $('#al-detail-delete').addEventListener('click', async () => {
    if (!(await confirmDialog({title: '删除专辑', message: '确定删除「' + (album.name || '') + '」？', okLabel: '删除', danger: true}))) return;
    const removed = await api('DELETE', '/music/album/' + encodeURIComponent(id));
    if (removed.code === 0) { toast('已删除', 'ok'); navigate('albums'); }
    else toast(errText(removed), 'error');
  });
  $$('[data-al-track-play]', root).forEach((button) =>
    button.addEventListener('click', () => playQueue(tracks.map(playlistTrackToItem), Number(button.dataset.alTrackPlay))));
  $$('[data-al-track-remove]', root).forEach((button) =>
    button.addEventListener('click', async () => {
      const track = tracks[Number(button.dataset.alTrackRemove)];
      const removed = await api('POST', '/music/album/' + encodeURIComponent(id) + '/remove',
        {platform: track.platform || 'local', item_id: track.item_id || track.sha});
      if (removed.code === 0) { toast('已移出专辑', 'ok'); renderAlbumDetail(root, id); }
      else toast(errText(removed), 'error');
    }));
  $$('[data-al-row]', root).forEach((row) =>
    row.addEventListener('dblclick', () => playQueue(tracks.map(playlistTrackToItem), Number(row.dataset.alRow))));
}

// ---------------------------------------------------------------- MV
// MV 搜索统一放在「搜索」页（类型选 MV），这里只做入口跳转
function openMvSearch(keyword) {
  const value = String(keyword || '').trim();
  state.search.filters = Object.assign({}, SEARCH_FILTER_DEFAULTS, {type: 'mv'});
  state.search.keyword = value;
  state.search.mv = null;
  state.search.all = [];
  state.search.data = null;
  state.search.page = 1;
  state.search.total = 0;
  state.search.tab = 'all';
  state.search.filtersOpen = true;
  state.search.loading = false;
  // 清掉去重标记，让搜索页的深链逻辑对这次跳转执行一次自动搜索
  state.search.deepLinkApplied = '';
  navigate('search', value ? {id: value} : {});
}

export async function renderMv(root) {
  const platforms = await ensureMvPlatforms();
  const current = String(state.settings.mv_source || '');
  const gotoSearch = () => {
    const input = $('#mv-keyword');
    openMvSearch(input ? input.value : '');
  };
  setTopbarActions(
    '<div class="search-field" style="width:220px">' + icon('search', 17) +
      '<input type="search" id="mv-keyword" placeholder="搜索 MV…" /></div>' +
    '<button class="btn" id="mv-search">' + icon('search', 16) + '搜索 MV</button>' +
    '<button class="btn primary" id="mv-add">' + icon('plus', 16) + '添加 MV</button>' +
    '<button class="icon-btn" id="mv-refresh" title="刷新">' + icon('refresh', 19) + '</button>',
    (host) => {
      $('#mv-search', host).addEventListener('click', gotoSearch);
      $('#mv-keyword', host).addEventListener('keydown', (event) => { if (event.key === 'Enter') gotoSearch(); });
      $('#mv-add', host).addEventListener('click', () => addMvFlow(root));
      $('#mv-refresh', host).addEventListener('click', () => renderMv(root));
    });
  root.innerHTML = spinnerRow('读取 MV…');
  const result = await api('GET', '/music/mv');
  if (result.code !== 0) { root.innerHTML = emptyState('读取 MV 失败', errText(result), 'video'); return; }
  const mvs = safeArray(result.data && result.data.mvs);
  state.mvs = mvs;
  const sourceText = platforms.length
    ? '可用视频源：' + platforms.map((entry) => entry.name).join(' / ') +
      (current ? '，默认 ' + platformName(current) : '')
    : '当前没有声明 search_mv / get_mv 的插件，请到「设置 → 音源」检查。';
  root.innerHTML =
    '<div class="mv-hint">' + icon('info', 16) +
      '<span>MV 搜索已整合到「搜索」页：在类型里选 <strong>MV</strong> 即可搜索和切换视频源。' + esc(sourceText) + '</span>' +
    '</div>' +
    (mvs.length ? '<div class="section-head"><h2>MV 库</h2><span class="sub">' + mvs.length + ' 个视频</span></div>' +
      '<div class="card-grid">' + mvs.map((mv) =>
        '<div class="media-card" data-mv-card="' + esc(mv.sha) + '">' +
          '<div class="media-art wide">' + coverMarkup(mv.pic, 34) + '</div>' +
          '<div class="media-title">' + esc(mv.title || '未命名 MV') + '</div>' +
          '<div class="media-sub">' + esc(mv.artist || '') + ' · ' + esc(platformName(mv.platform) || mv.platform || '') + '</div>' +
          '<div class="media-actions">' +
            '<button class="icon-btn" data-mv-open="' + esc(mv.sha) + '" title="解析并播放">' + icon('play', 17) + '</button>' +
            '<button class="icon-btn" data-mv-more="' + esc(mv.sha) + '" title="更多">' + icon('more', 17) + '</button>' +
          '</div></div>').join('') + '</div>'
      : emptyState('还没有 MV', '点右上角「搜索 MV」到搜索页找视频，或手动添加一个 MV 条目。', 'video'));
  bindMvActions(root);
}

function bindMvActions(root) {
  $$('[data-mv-card]', root).forEach((card) =>
    card.addEventListener('click', () => playMv(card.dataset.mvCard)));
  $$('[data-mv-open]', root).forEach((button) =>
    button.addEventListener('click', (event) => { event.stopPropagation(); playMv(button.dataset.mvOpen, true); }));
  $$('[data-mv-more]', root).forEach((button) =>
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const mv = state.mvs.find((entry) => entry.sha === button.dataset.mvMore);
      if (!mv) return;
      const rect = button.getBoundingClientRect();
      contextMenu(rect.left - 150, rect.bottom + 6, [
        {label: '播放', icon: 'play', onClick: () => playMv(mv.sha, true)},
        {label: '复制视频地址', icon: 'link', onClick: async () => {
          if (!mv.location) { toast('没有视频地址'); return; }
          try { await navigator.clipboard.writeText(mv.location); toast('已复制', 'ok'); }
          catch { toast('复制失败'); }
        }},
        {divider: true},
        {label: '删除 MV', icon: 'trash', danger: true, onClick: async () => {
          if (!(await confirmDialog({title: '删除 MV', message: '确定从 MV 库删除「' + (mv.title || '') + '」？', okLabel: '删除', danger: true}))) return;
          const removed = await api('DELETE', '/music/mv/' + encodeURIComponent(mv.sha));
          if (removed.code === 0) { toast('已删除', 'ok'); renderMv(root); }
          else toast(errText(removed), 'error');
        }}
      ]);
    }));
}

async function playMv(sha, resolveFirst = false) {
  let mv = state.mvs.find((entry) => entry.sha === sha);
  if (!mv) return;
  if (resolveFirst || !mv.location) {
    const opened = await api('POST', '/music/mv/' + encodeURIComponent(sha) + '/open', {});
    if (opened.code === 0) {
      mv = opened.data && (opened.data.mv || opened.data);
      toast('已从视频源解析地址', 'ok');
    } else {
      // 本地条目丢了「MV 不存在」不该直接挡住播放：有来源信息就直接问视频源
      const remote = mv && mv.platform && mv.item_id ? await playRemoteMv(mv.platform, mv.item_id, {silent: true}) : false;
      if (remote) return;
      toast(errText(opened), 'error');
      return;
    }
  }
  // 全窗口播放：打开时自动暂停音乐，关闭时停掉视频并恢复音乐
  openMvStage(mv);
}

async function addMvFlow(root) {
  const values = await formDialog({
    title: '添加 MV',
    fields: [
      {key: 'sha', label: 'SHA（必填）', placeholder: '64 位 sha，用于唯一标识'},
      {key: 'platform', label: '平台', value: 'local'},
      {key: 'item_id', label: '来源 ID'},
      {key: 'title', label: '标题'},
      {key: 'artist', label: '艺术家'},
      {key: 'location', label: '视频地址', placeholder: 'http(s) 直链或本地相对路径'},
      {key: 'pic', label: '封面地址'},
      {key: 'duration_seconds', label: '时长（秒）', type: 'number'}
    ]
  });
  if (!values || !values.sha) return;
  const saved = await api('POST', '/music/mv', values);
  if (saved.code === 0) { toast('已添加 MV', 'ok'); renderMv(root); }
  else toast(errText(saved), 'error');
}

// ---------------------------------------------------------------- 下载
// 任务卡片的标题：优先用后端落盘的真实文件名，老数据从 path 兜底
function downloadFileName(task) {
  const explicit = String((task && task.filename) || '').trim();
  if (explicit) return explicit;
  const path = String((task && task.path) || '');
  const base = path.split(/[\\/]/).pop() || '';
  if (base && base.indexOf('{') === -1) return base;
  return String((task && task.item_id) || '');
}

export async function renderDownloads(root) {
  await ensurePlugins();   // 让来源标签显示中文名
  setTopbarActions(
    '<button class="btn primary" id="dl-new">' + icon('plus', 16) + '新建下载</button>' +
    '<button class="icon-btn" id="dl-open-dir" title="打开下载目录">' + icon('folder', 19) + '</button>' +
    '<button class="icon-btn" id="dl-refresh" title="刷新">' + icon('refresh', 19) + '</button>',
    (host) => {
      $('#dl-new', host).addEventListener('click', () => newDownloadFlow(root));
      $('#dl-open-dir', host).addEventListener('click', () => openDownloadFolder());
      $('#dl-refresh', host).addEventListener('click', () => renderDownloads(root));
    });
  root.innerHTML = '<div id="dl-body">' + spinnerRow('读取下载任务…') + '</div>';
  await refreshDownloads(root);
  if (state._downloadTimer) clearInterval(state._downloadTimer);
  state._downloadTimer = setInterval(() => {
    if (!document.body.contains(root)) { clearInterval(state._downloadTimer); return; }
    refreshDownloads(root, true);
  }, 2000);
}

// 轮询时发现有任务刚变成 done 就提示一句，顺带告诉用户可以打开所在文件夹。
// 首次渲染（quiet=false）只记录已有完成项，不打扰用户。
function announceFinished(tasks, quiet) {
  const doneIds = state._dlDoneIds || (state._dlDoneIds = new Set());
  const fresh = [];
  tasks.forEach((task) => {
    if (task.state !== 'done' || doneIds.has(task.id)) return;
    doneIds.add(task.id);
    if (quiet) fresh.push(task);
  });
  if (!fresh.length) return;
  if (fresh.length > 1) toast('已完成 ' + fresh.length + ' 个下载，可点文件夹图标打开所在位置', 'ok');
  else toast('下载完成：' + downloadFileName(fresh[0]) + '（点文件夹图标可打开所在位置）', 'ok');
}

async function refreshDownloads(root, quiet = false) {
  const host = $('#dl-body', root);
  if (!host) return;
  const result = await api('GET', '/music/download');
  if (result.code !== 0) { if (!quiet) host.innerHTML = emptyState('读取下载任务失败', errText(result), 'download'); return; }
  const tasks = safeArray(result.data && result.data.tasks);
  state.downloads = tasks;
  announceFinished(tasks, quiet);
  if (!tasks.length) {
    host.innerHTML = emptyState('没有下载任务', '新建下载，把在线歌曲按指定音质保存到曲库。', 'download');
    return;
  }
  host.innerHTML = '<div class="track-list">' + tasks.map((task) => {
    const total = Number(task.total) || 0;
    const received = Number(task.received) || 0;
    const percent = total > 0 ? Math.min(100, Math.round(received * 100 / total)) : (task.state === 'done' ? 100 : 0);
    const stateText = {queued: '排队中', running: '下载中', paused: '已暂停', done: '已完成', failed: '失败', canceled: '已取消'}[task.state] || task.state;
    const fileName = downloadFileName(task);
    const failed = task.state === 'failed';
    let errorText = failed ? String(task.message || task.error || '') : '';
    if (errorText === 'ok') errorText = '';
    const qualityValue = task.quality_resolved || task.quality;
    const qualityText = qualityValue && typeof qualityValue === 'object' ? qualityLabel(qualityValue) : (qualityValue || 'auto');
    return '<div class="panel" style="margin-bottom:8px;padding:12px 14px">' +
      '<div class="row" style="gap:10px">' +
        '<div class="plugin-icon">' + icon(task.state === 'done' ? 'check' : 'download', 20) + '</div>' +
        '<div class="track-main">' +
          '<div class="track-title-line"><span class="track-name" title="' + esc(fileName) + '">' + esc(fileName) + '</span>' +
            '<span class="tag">' + esc(platformName(task.source) || task.source || '') + '</span>' +
            '<span class="tag">' + esc(qualityText) + '</span>' +
            '<span class="tag ' + (failed ? 'accent' : '') + '">' + esc(stateText) + '</span></div>' +
          '<div class="track-sub"><span>' + fmtBytes(received) + ' / ' + fmtBytes(total) + '</span>' +
            (errorText ? '<span class="sep">·</span><span style="color:var(--danger)">' + esc(errorText) + '</span>' : '') + '</div>' +
        '</div>' +
        '<div class="field-control" style="gap:4px">' +
          (task.state === 'running' ? '<button class="icon-btn" data-dl-pause="' + esc(task.id) + '" title="暂停">' + icon('pause', 17) + '</button>' : '') +
          (task.state === 'paused' ? '<button class="icon-btn" data-dl-resume="' + esc(task.id) + '" title="继续">' + icon('play', 17) + '</button>' : '') +
          (task.state !== 'canceled' && task.state !== 'done' ? '<button class="icon-btn" data-dl-cancel="' + esc(task.id) + '" title="取消">' + icon('close', 17) + '</button>' : '') +
          (task.path ? '<button class="icon-btn" data-dl-folder="' + esc(task.id) + '" title="打开所在文件夹">' + icon('folder', 17) + '</button>' : '') +
          '<button class="icon-btn" data-dl-remove="' + esc(task.id) + '" title="删除任务">' + icon('trash', 17) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="layer-row" style="margin-top:8px"><span class="bar"><i style="width:' + percent + '%"></i></span>' +
      '<span class="num">' + percent + '%</span></div>' +
    '</div>';
  }).join('') + '</div>';
  const action = async (id, kind, body) => {
    const response = await api('POST', '/music/download/' + encodeURIComponent(id) + '/' + kind, body || {});
    toast(response.code === 0 ? '操作成功' : errText(response), response.code === 0 ? 'ok' : 'error');
    refreshDownloads(root, true);
  };
  $$('[data-dl-pause]', host).forEach((button) => button.addEventListener('click', () => action(button.dataset.dlPause, 'pause')));
  $$('[data-dl-resume]', host).forEach((button) => button.addEventListener('click', () => action(button.dataset.dlResume, 'resume')));
  $$('[data-dl-cancel]', host).forEach((button) => button.addEventListener('click', () => action(button.dataset.dlCancel, 'cancel')));
  $$('[data-dl-folder]', host).forEach((button) => button.addEventListener('click', async () => {
    await revealInFolder({task_id: button.dataset.dlFolder}, '已打开文件所在位置');
  }));
  $$('[data-dl-remove]', host).forEach((button) => button.addEventListener('click', async () => {
    const response = await api('DELETE', '/music/download/' + encodeURIComponent(button.dataset.dlRemove));
    toast(response.code === 0 ? '已删除任务' : errText(response), response.code === 0 ? 'ok' : 'error');
    refreshDownloads(root, true);
  }));
}

async function newDownloadFlow(root) {
  // 音源平台从已加载插件取，避免手输平台名拼错导致 1001
  const platforms = ['local'];
  const info = await api('GET', '/music/plugins');
  if (info.code === 0) {
    safeArray(info.data && info.data.plugins).forEach((plugin) => {
      safeArray(plugin.platforms).forEach((platform) => {
        if (platform && !platforms.includes(platform)) platforms.push(platform);
      });
    });
  }
  const values = await formDialog({
    title: '新建下载',
    fields: [
      {key: 'source', label: '音源平台', type: 'select', value: 'local',
        options: platforms.map((platform) => ({value: platform, label: platform === 'local' ? 'local（本地曲库）' : platform}))},
      {key: 'item_id', label: '曲目 ID / sha', placeholder: '必填；在线曲目建议在搜索结果里直接点下载'},
      {key: 'quality', label: '音质', placeholder: 'auto 或 quality_id', value: 'auto'},
      {key: 'filename', label: '文件名模板', value: '{artist} - {title} [{quality}]'}
    ]
  });
  if (!values || !values.item_id) return;
  const response = await api('POST', '/music/download', values);
  if (response.code === 0) { toast('已创建下载任务', 'ok'); refreshDownloads(root, true); }
  else toast(errText(response), 'error');
}

// ---------------------------------------------------------------- 导入
export async function renderImport(root) {
  const api2 = api;
  setTopbarActions('<button class="icon-btn" id="im-refresh" title="刷新">' + icon('refresh', 19) + '</button>',
    (host) => $('#im-refresh', host).addEventListener('click', () => renderImport(root)));
  root.innerHTML =
    '<div class="settings-layout import-layout">' +
      '<div class="settings-panel">' +
        '<div class="set-card">' +
          '<h4>上传音频 / 分享文件</h4>' +
          '<p class="hint">选择本地音频（mp3 / flac / m4a / wav / ogg 等）会自动解析标签导入曲库；' +
            '选 <code>.rdl</code> 歌单或 <code>.rdm</code> 音频包则按对应格式导入。可一次选多个。</p>' +
          '<div class="row" style="gap:10px"><button class="btn primary" id="im-pick">' + icon('upload', 16) + '选择文件</button>' +
          '<span class="note" id="im-upload-state">未选择文件</span></div>' +
          '<input type="file" id="im-file" multiple accept="' + esc(SHARE_ACCEPT) + '" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" />' +
        '</div>' +
        '<div class="set-card">' +
          '<h4>导入歌单 / 音频包</h4>' +
          '<p class="hint">' +
            '<strong>.rdl</strong> 是 Rad Music 的歌单分享文件（JSON，只含曲目引用，不带音频）；' +
            '<strong>.rdm</strong> 是曲库导出的音频包（zip，含 base.json 清单与音频、封面）。' +
            '导入 .rdm 会把音频并进曲库，并按清单还原同名歌单。</p>' +
          '<div class="row" style="gap:10px">' +
            '<button class="btn" id="im-share-pick">' + icon('file', 16) + '选择 .rdl / .rdm</button>' +
            '<span class="note" id="im-share-state">支持拖入或选择多个文件</span>' +
          '</div>' +
        '</div>' +
        '<div class="set-card">' +
          '<h4>扫描 / 导入目录</h4>' +
          '<p class="hint">输入服务器可访问的目录路径（每行一个），先扫描再导入。模式支持 copy / move / link。</p>' +
          '<label class="col" style="gap:6px;margin-bottom:10px"><span class="note">目录路径</span>' +
            '<textarea id="im-paths" placeholder="D:\\\\Music\\\\专辑&#10;D:\\\\Music\\\\单曲"></textarea></label>' +
          '<div class="field-grid">' +
            '<label>导入模式<select id="im-mode"><option value="copy">copy（复制）</option><option value="move">move（移动）</option><option value="link">link（链接）</option></select></label>' +
            '<label>冲突处理<select id="im-conflict"><option value="skip">skip（跳过）</option><option value="overwrite">overwrite（覆盖）</option><option value="merge">merge（合并）</option></select></label>' +
            '<label>标签回退<select id="im-tag"><option value="filename">filename（用文件名）</option><option value="none">none（不解析）</option></select></label>' +
            '<label>递归<select id="im-recursive"><option value="1">是</option><option value="0">否</option></select></label>' +
          '</div>' +
          '<div class="row" style="gap:10px;margin-top:12px">' +
            '<button class="btn" id="im-scan">' + icon('search', 16) + '扫描</button>' +
            '<button class="btn primary" id="im-run">' + icon('download', 16) + '开始导入</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="settings-panel">' +
        '<div class="set-card"><h4>导入报告</h4><p class="hint">最近一次扫描或导入的结果。</p><div id="im-report">' +
        '<div class="note">还没有执行过任务。</div></div></div>' +
      '</div>' +
    '</div>';

  const fileInput = $('#im-file', root);
  $('#im-pick', root).addEventListener('click', () => openFilePicker(fileInput));
  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files || []);
    if (!files.length) return;
    const stateText = $('#im-upload-state', root);
    const summary = await importShareFiles(files, (file, index, total) => {
      if (stateText) stateText.textContent = '导入中（' + (index + 1) + '/' + total + '）：' + file.name;
    });
    const parts = [];
    if (summary.audio) parts.push('音频 ' + summary.audio + ' 个');
    if (summary.playlist) parts.push('歌单 ' + summary.playlist + ' 个（' + summary.tracks + ' 首）');
    if (summary.package) parts.push('音频包 ' + summary.package + ' 个');
    if (summary.failed) parts.push('失败 ' + summary.failed + ' 个');
    if (stateText) stateText.textContent = '完成：' + (parts.join('，') || '没有导入内容');
    toast('导入完成：' + (parts.join('，') || '没有导入内容'), summary.failed ? 'error' : 'ok');
    await loadLibrary(true);
    fileInput.value = '';
  });

  // 只收分享文件（.rdl / .rdm）的独立入口：语义更清楚，避免和音频混在一起
  const sharePick = $('#im-share-pick', root);
  if (sharePick) {
    sharePick.addEventListener('click', () => {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.multiple = true;
      picker.accept = '.rdl,.rdm';
      picker.style.display = 'none';
      document.body.appendChild(picker);
      picker.addEventListener('change', async () => {
        const files = Array.from(picker.files || []);
        picker.remove();
        if (!files.length) return;
        const shareState = $('#im-share-state', root);
        const summary = await importShareFiles(files, (file, index, total) => {
          if (shareState) shareState.textContent = '导入中（' + (index + 1) + '/' + total + '）：' + file.name;
        });
        const parts = [];
        if (summary.playlist) parts.push('歌单 ' + summary.playlist + ' 个（' + summary.tracks + ' 首）');
        if (summary.package) parts.push('音频包 ' + summary.package + ' 个（' + summary.tracks + ' 首）');
        if (summary.failed) parts.push('失败 ' + summary.failed + ' 个');
        if (shareState) shareState.textContent = '完成：' + (parts.join('，') || '没有导入内容');
        await loadLibrary(true);
        if (summary.playlists.length) {
          const target = summary.playlists[0];
          toast('已导入「' + target.name + '」，可到「歌单」查看', 'ok');
        }
      });
      picker.click();
    });
  }

  const pathsValue = () => String($('#im-paths', root).value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  $('#im-scan', root).addEventListener('click', async () => {
    const paths = pathsValue();
    if (!paths.length) { toast('请输入至少一个目录'); return; }
    const result = await api2('POST', '/music/import/scan', {paths});
    renderImportReport(root, result, '扫描结果');
  });
  $('#im-run', root).addEventListener('click', async () => {
    const paths = pathsValue();
    if (!paths.length) { toast('请输入至少一个目录'); return; }
    const body = {
      paths,
      mode: $('#im-mode', root).value,
      conflict: $('#im-conflict', root).value,
      tag_fallback: $('#im-tag', root).value,
      recursive: $('#im-recursive', root).value === '1'
    };
    const result = await api2('POST', '/music/import', body);
    renderImportReport(root, result, '导入报告');
    if (result.code === 0) await loadLibrary(true);
  });
}

function renderImportReport(root, result, title) {
  const host = $('#im-report', root);
  if (!host) return;
  if (result.code !== 0) {
    host.innerHTML = '<div class="note" style="color:var(--danger)">' + esc(errText(result)) + '</div>';
    return;
  }
  const data = result.data || {};
  const rows = [];
  if (data.import_id) rows.push(['任务 ID', data.import_id]);
  if (data.scanned != null) rows.push(['扫描曲目', data.scanned]);
  if (data.imported != null) rows.push(['成功导入', data.imported]);
  if (data.skipped != null) rows.push(['跳过', data.skipped]);
  if (data.failed != null) rows.push(['失败', data.failed]);
  if (data.total != null) rows.push(['总数', data.total]);
  const items = safeArray(data.items).slice(0, 40);
  host.innerHTML = '<h4 style="margin-bottom:8px">' + esc(title) + '</h4>' +
    (rows.length ? '<dl class="kv">' + rows.map(([key, value]) => '<dt>' + esc(key) + '</dt><dd>' + esc(value) + '</dd>').join('') + '</dl>' : '') +
    (items.length ? '<div class="divider"></div><div class="log-list">' + items.map((item) =>
      '<div class="log-row"><span class="lvl ' + esc(item.status === 'failed' ? 'error' : item.status === 'skipped' ? 'warn' : 'info') + '">' +
      esc(item.status || '') + '</span><span class="msg">' + esc(item.path || item.source || '') +
      (item.message ? ' — ' + esc(item.message) : '') + '</span></div>').join('') + '</div>' : '');
}

// ---------------------------------------------------------------- 通用表单弹窗
export function formDialog({title, fields, okLabel = '保存'}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    const body = '<div class="col" style="gap:10px">' + fields.map((field) => {
      const type = field.type || 'text';
      const id = 'field-' + field.key;
      const control = field.options
        ? '<select id="' + id + '" data-field="' + esc(field.key) + '">' +
          field.options.map((option) => {
            const optionValue = option && option.value != null ? option.value : option;
            const optionLabel = option && option.label != null ? option.label : optionValue;
            const selected = String(optionValue) === String(field.value == null ? '' : field.value) ? ' selected' : '';
            return '<option value="' + esc(optionValue) + '"' + selected + '>' + esc(optionLabel) + '</option>';
          }).join('') + '</select>'
        : '<input id="' + id + '" type="' + type + '" data-field="' + esc(field.key) + '" placeholder="' + esc(field.placeholder || '') +
          '" value="' + esc(field.value != null ? field.value : '') + '" />';
      return '<label class="col" style="gap:5px"><span class="note">' + esc(field.label || field.key) + '</span>' +
        control + '</label>';
    }).join('') + '</div>';
    openModal({
      title,
      body,
      footer: '<button class="btn ghost" data-cancel>取消</button><button class="btn primary" data-ok>' + esc(okLabel) + '</button>',
      onMount: (box) => {
        $('[data-ok]', box).addEventListener('click', () => {
          const values = {};
          $$('[data-field]', box).forEach((input) => { values[input.dataset.field] = input.value; });
          finish(values);
          closeModal();
        });
        $('[data-cancel]', box).addEventListener('click', () => { finish(null); closeModal(); });
        const first = $('[data-field]', box);
        if (first) first.focus();
      },
      onClose: () => finish(null)
    });
  });
}

// ---------------------------------------------------------------- 歌手搜索 / 歌手页 / 收藏
async function ensureArtistPlatforms() {
  if (state.artistPlatforms && state.artistPlatforms.length) return state.artistPlatforms;
  const plugins = await ensurePlugins();
  // 「歌手」搜索聚合所有声明 search_artist 的音源：网易云返回歌手，bilibili 返回 UP 主，
  // 一起展示，点卡片都能进入各自的歌手 / UP 主页。
  const list = pluginPlatforms(plugins, 'search_artist');
  const meta = Object.assign({}, state.platformMeta);
  for (const entry of list) meta[entry.platform] = {name: entry.name};
  state.platformMeta = meta;
  state.artistPlatforms = list;
  return list;
}

async function runArtistSearch(root) {
  const filters = searchFilters();
  const keyword = String(state.search.keyword || '').trim();
  if (!keyword) { toast('请输入歌手名 / UP 主名'); return; }
  let platforms = await ensureArtistPlatforms();
  // 用户在筛选里勾选了特定音源就只查那些；没勾则查全部（歌手 + UP 主一起）
  const selected = safeArray(filters.sources).filter((p) => platforms.some((e) => e.platform === p));
  if (selected.length) platforms = platforms.filter((e) => selected.includes(e.platform));
  const host = $('#search-body', root);
  state.search.loading = true;
  if (!platforms.length) {
    state.search.loading = false;
    if (host) host.innerHTML = emptyState('没有可用的歌手搜索源', '没有插件声明 search_artist 能力，请先在「设置 → 音源」检查插件。', 'star');
    return;
  }
  if (host) host.innerHTML = spinnerRow('正在搜索歌手 / UP 主「' + keyword + '」…');
  // 多源并发：网易云歌手 + bilibili UP 主一起查，再合并排序
  const settled = await Promise.allSettled(platforms.map((entry) =>
    api('POST', '/music/request', {
      source: entry.platform, op: 'search_artist',
      params: {keyword, page: 1, page_size: 30}
    }).then((r) => ({entry, r}))
  ));
  state.search.loading = false;
  const perSource = [];
  const all = [];
  for (const s of settled) {
    if (s.status !== 'fulfilled') { perSource.push({platform: '?', ok: false, message: '请求未完成'}); continue; }
    const {entry, r} = s.value;
    if (r.code !== 0) { perSource.push({platform: entry.platform, ok: false, message: errText(r)}); continue; }
    const value = (r.data && r.data.result) || r.data || {};
    let list = [];
    if (Array.isArray(value.artists)) list = value.artists;
    else if (Array.isArray(value)) list = value;
    // 标记来源平台，方便卡片角标与跳转
    list = list.map((a) => Object.assign({}, a, {platform: a.platform || entry.platform}));
    perSource.push({platform: entry.platform, ok: true, count: list.length});
    all.push(...list);
  }
  const kw = keyword.toLowerCase();
  all.sort((a, b) => artistRelevance(b, kw) - artistRelevance(a, kw));
  state.search.artist = {list: all, sources: perSource, keyword};
  renderArtistSearchResults(root);
}

// 歌手 / UP 主与关键词的匹配度 + 热度微调，决定合并后的排序
function artistRelevance(a, kw) {
  const name = String(a.name || '').toLowerCase();
  let s = 0;
  if (name === kw) s += 100;
  else if (name.startsWith(kw)) s += 60;
  else if (name.includes(kw)) s += 30;
  s += Math.min(15, Math.log10((Number(a.fans) || Number(a.music_count) || Number(a.videos) || 1)) * 3);
  return s;
}

// 粉丝数友好显示：12345 → 1.2万，1234567 → 123.5万
function fmtFans(n) {
  n = Number(n) || 0;
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

function renderArtistSearchResults(root) {
  const host = $('#search-body', root);
  if (!host) return;
  const data = state.search.artist || {list: [], sources: [], keyword: ''};
  const list = safeArray(data.list);
  const sources = safeArray(data.sources);
  // 多源状态条：哪些音源查到了、哪些失败
  let statusHtml = '';
  if (sources.length > 1) {
    const parts = sources.map((s) => {
      const name = platformName(s.platform);
      return s.ok
        ? '<span class="src-ok">' + esc(name) + ' ' + s.count + ' 位</span>'
        : '<span class="src-fail">' + esc(name) + ' 失败</span>';
    });
    statusHtml = '<div class="search-source-status">' + parts.join('<span class="sep">/</span>') + '</div>';
  }
  if (!list.length) {
    host.innerHTML = statusHtml + emptyState('没有找到歌手 / UP 主', '换个关键词，或在筛选里选择其它音源。', 'star');
    return;
  }
  const isBili = (p) => p === 'bilibili';
  const cards = list.map((artist, i) => {
    const pic = artist.avatar || artist.pic || '';
    const plat = artist.platform || '';
    const alias = safeArray(artist.alias).filter(Boolean).slice(0, 2).join(' / ');
    let sub;
    let badge = '';
    if (isBili(plat)) {
      const fans = Number(artist.fans) || 0;
      sub = fans ? fmtFans(fans) + ' 粉丝' : (artist.sign || '哔哩哔哩 UP 主');
      badge = '<span class="artist-badge bili">UP 主</span>';
    } else {
      const songs = Number(artist.music_count) || 0;
      const albums = Number(artist.album_count) || 0;
      sub = alias || (albums ? albums + ' 张专辑' : '') || (songs ? songs + ' 首单曲' : '') || platformName(plat);
    }
    const srcChip = plat ? '<span class="src-chip">' + esc(platformName(plat)) + '</span>' : '';
    return '<div class="media-card collection-card" data-artist="' + i + '" tabindex="0" role="button">' +
      '<div class="media-art">' + (pic
        ? coverImgMarkup(pic)
        : icon('music', 40)) +
        (isBili(plat) && (Number(artist.videos) || 0) ? '<span class="collection-count">' + artist.videos + ' 稿</span>' : '') +
      '</div>' +
      '<div class="media-title">' + esc(artist.name || '(未知)') + badge + '</div>' +
      '<div class="media-sub">' + esc(sub) + srcChip + '</div>' +
    '</div>';
  }).join('');
  host.innerHTML = statusHtml +
    '<div class="section-head"><h2>歌手 / UP 主</h2><span class="sub">' + list.length + ' 位</span></div>' +
    '<div class="card-grid">' + cards + '</div>';
  $$('[data-artist]', host).forEach((card) => {
    card.addEventListener('click', () => {
      const artist = list[Number(card.dataset.artist)];
      if (!artist) return;
      const plat = artist.platform || '';
      navigate('artist', {id: plat + ':' + artistBareId(plat, artist.id), title: artist.name});
    });
  });
}

function artistNames(author) {
  if (Array.isArray(author)) return author;
  return String(author || '').split('/').map((part) => part.trim()).filter(Boolean);
}

function artistSongToItem(song) {
  const item = {
    title: song.name || '(未知标题)',
    artists: artistNames(song.author),
    album: song.album || '',
    duration: Number(song.duration_seconds) || 0,
    pic: song.pic || ''
  };
  const source = {
    platform: song.platform || 'netease',
    id: String(song.item_id != null ? song.item_id : song.id),
    base: {
      name: song.name, author: song.author, pic: song.pic, sha: song.sha,
      duration: Number(song.duration_seconds) || 0, album: song.album,
      quality: song.quality, qualities: song.qualities,
      available: song.available, reason: song.reason
    },
    quality: song.quality, qualities: song.qualities, available: song.available
  };
  return itemFromResult(item, source, song.quality);
}

function favoriteArtists() { return safeArray(state.settings.favorite_artists); }

// 歌手 id 归一化：各音源返回的 source_id 前缀不统一 —— Python 版网易云给裸 id，
// Java 版（安卓内置）给 "netease:6452"，bilibili 两边都给 "bilibili:12345"。
// 收藏与路由统一只认裸 id，否则会拼出 netease:netease:6452 这种二级前缀，
// 插件按错 id 查不到歌手，页面就退化成「未知歌手」的空壳。
function artistBareId(platform, id) {
  let value = String(id == null ? '' : id).trim();
  for (let guard = 0; guard < 3; guard += 1) {
    const cut = value.indexOf(':');
    if (cut <= 0) break;
    const head = value.slice(0, cut).trim().toLowerCase();
    // 只剥「像音源名」的前缀，避免把真正的复合 id 拆坏
    if (!/^[a-z][a-z0-9_.-]{0,15}$/.test(head)) break;
    value = value.slice(cut + 1).trim();
  }
  return value;
}

function sameArtist(platform, id, entry) {
  if (!entry) return false;
  return String(entry.platform || '') === String(platform || '') &&
    artistBareId(platform, entry.id) === artistBareId(platform, id);
}

function isFavoriteArtist(platform, id) {
  return favoriteArtists().some((entry) => sameArtist(platform, id, entry));
}

// 老收藏修复：早期版本把带前缀的 source_id 当 id 存了下来，打开必然「未知歌手」。
// 这里统一改回裸 id 并去重，返回修好的列表 + 是否有变化（由调用方决定何时落盘，
// 避免「修复」和「收藏」两次写回互相覆盖）。
function normalizeFavoriteList() {
  const list = [];
  const seen = new Set();
  let changed = false;
  favoriteArtists().forEach((entry) => {
    if (!entry || typeof entry !== 'object') { changed = true; return; }
    const platform = String(entry.platform || '').trim();
    const id = artistBareId(platform, entry.id);
    if (!platform || !id) { changed = true; return; }
    const key = platform + ':' + id;
    if (seen.has(key)) { changed = true; return; }
    seen.add(key);
    if (String(entry.id) !== id) {
      changed = true;
      list.push(Object.assign({}, entry, {id}));
      return;
    }
    list.push(entry);
  });
  return {list, changed};
}

function normalizedFavoriteArtists() {
  const {list, changed} = normalizeFavoriteList();
  if (changed) saveSettings({favorite_artists: list}).catch(() => {});
  return list;
}

async function toggleFavoriteArtist(artist) {
  const platform = String(artist.platform || '').trim();
  const artistId = artistBareId(platform, artist.id);
  const list = normalizeFavoriteList().list;
  const index = list.findIndex((entry) => sameArtist(platform, artistId, entry));
  let nowFav;
  if (index >= 0) { list.splice(index, 1); nowFav = false; }
  else {
    list.push({
      platform, id: artistId,
      name: artist.name || '',
      pic: artist.pic || artist.avatar || '',
      avatar: artist.avatar || artist.pic || '',
      alias: artist.alias || []
    });
    nowFav = true;
  }
  const result = await saveSettings({favorite_artists: list});
  if (result.code !== 0) { toast(errText(result), 'error'); return nowFav; }
  toast(nowFav ? '已收藏歌手' : '已取消收藏', 'ok');
  return nowFav;
}

export async function renderArtists(root) {
  setTopbarActions(
    '<button class="btn primary" id="artists-search">' + icon('search', 16) + '搜索歌手</button>',
    (host) => {
      $('#artists-search', host).addEventListener('click', () => {
        state.search.filters = Object.assign({}, searchFilters(), {type: 'artist'});
        navigate('search');
      });
    });
  const favs = normalizedFavoriteArtists();
  if (!favs.length) {
    root.innerHTML = emptyState('还没有收藏歌手', '在搜索页切到「歌手」类型找到喜欢的歌手，进入主页即可收藏。', 'star') +
      '<div class="row" style="justify-content:center"><button class="btn primary" id="go-search">' +
        icon('search', 16) + '去搜索歌手</button></div>';
    const button = $('#go-search', root);
    if (button) button.addEventListener('click', () => {
      state.search.filters = Object.assign({}, searchFilters(), {type: 'artist'});
      navigate('search');
    });
    return;
  }
  const cards = favs.map((entry, i) => {
    const pic = entry.pic || entry.avatar || '';
    return '<div class="media-card collection-card" data-fav="' + i + '" tabindex="0" role="button">' +
      '<div class="media-art">' + (pic
        ? coverImgMarkup(pic)
        : icon('music', 40)) + '</div>' +
      '<div class="media-title">' + esc(entry.name || '(未知)') + '</div>' +
      '<div class="media-sub">' + esc(platformName(entry.platform)) + '</div>' +
    '</div>';
  }).join('');
  root.innerHTML =
    '<div class="section-head"><h2>收藏的歌手</h2><span class="sub">' + favs.length + ' 位</span></div>' +
    '<div class="card-grid">' + cards + '</div>';
  $$('[data-fav]', root).forEach((card) => {
    card.addEventListener('click', () => {
      const entry = favs[Number(card.dataset.fav)];
      if (entry) navigate('artist', {id: entry.platform + ':' + artistBareId(entry.platform, entry.id), title: entry.name});
    });
  });
}

export async function renderArtist(root, params) {
  const idArg = String((params && params.id) || '').trim();
  const separator = idArg.indexOf(':');
  const platform = separator > 0 ? idArg.slice(0, separator) : 'netease';
  // 老收藏里可能存着带前缀的 id（如 netease:6452），这里再剥一层
  const artistId = artistBareId(platform, separator > 0 ? idArg.slice(separator + 1) : idArg);
  setTopbarActions('');
  root.innerHTML = spinnerRow('加载歌手信息…');
  const result = await api('POST', '/music/request', {
    source: platform, op: 'get_artist', params: {id: artistId, item_id: artistId}
  });
  if (result.code !== 0) {
    root.innerHTML = emptyState('歌手信息加载失败', errText(result), 'star');
    return;
  }
  const data = (result.data && result.data.result) || result.data || {};
  // 插件查不到歌手时常常「成功返回空对象」（网易云对错 id 回 code=400 的 JSON，
  // 插件当成 200 正常响应），渲染出来就是一页「未知歌手」。这种空壳直接报错更诚实。
  if (!data || (!data.name && !safeArray(data.hot_songs).length)) {
    root.innerHTML = emptyState('没取到歌手资料', '音源没有返回这位歌手的信息（ID：' + esc(artistId) + '），可以稍后重试，或回搜索页重新搜一次歌手。', 'star');
    return;
  }
  renderArtistDetail(root, data, platform, artistId);
}

const ARTIST_SONG_PAGE = 50;

function renderArtistDetail(root, data, platform, artistId) {
  const id = artistBareId(platform, data.source_id || data.id || artistId);
  const name = data.name || '未知歌手';
  const alias = safeArray(data.alias).filter(Boolean);
  const pic = data.avatar || data.pic || '';
  const fav = isFavoriteArtist(platform, id);
  // 早期收藏可能没存到头像（插件当时不返回）：打开歌手页时顺手补一次，列表不再一直空图。
  // 顺带把带前缀的老 id 修成裸 id，两种情况合成一次写回。
  if (fav) {
    const {list, changed} = normalizeFavoriteList();
    const entry = list.find((item) => sameArtist(platform, id, item));
    let dirty = changed;
    if (entry && pic && (!entry.pic || !entry.avatar)) {
      entry.pic = entry.pic || pic;
      entry.avatar = entry.avatar || pic;
      dirty = true;
    }
    if (dirty) saveSettings({favorite_artists: list}).catch(() => {});
  }
  const stats = [];
  if (data.album_count) stats.push('专辑 ' + data.album_count);
  if (data.music_count) stats.push('单曲 ' + data.music_count);
  if (data.mv_count) stats.push('MV ' + data.mv_count);
  const desc = data.brief_desc || '';
  const firstRaw = safeArray(data.hot_songs);
  const songs = firstRaw.map((song) => artistSongToItem(song));
  // 分页状态：歌手页支持「加载更多 / 全部歌曲 / 热门↔最新」，不再只显示接口第一页的几首
  const listState = {
    items: songs,
    order: data.song_order === 'time' ? 'time' : 'hot',
    nextOffset: (Number(data.hot_songs_offset) || 0) + firstRaw.length,
    total: Number(data.hot_songs_total) || firstRaw.length,
    hasMore: typeof data.has_more === 'boolean'
      ? data.has_more
      : ((Number(data.hot_songs_total) || firstRaw.length) > firstRaw.length),
    loading: false,
    mode: 'list'
  };
  const isBili = platform === 'bilibili';
  const artistMid = data.mid || (isBili ? artistId : '');
  const mvSource = isBili ? 'bilibili' : mvSourceForArtist(platform);
  const showMvTab = !!mvSource;

  root.innerHTML =
    '<div class="artist-hero">' +
      '<div class="artist-avatar">' + (pic
        ? coverImgMarkup(pic)
        : icon('music', 52)) + '</div>' +
      '<div class="artist-hero-text">' +
        '<h2 class="artist-name">' + esc(name) + '</h2>' +
        (alias.length ? '<div class="artist-alias">' + alias.map((part) => '<span class="tag">' + esc(part) + '</span>').join('') + '</div>' : '') +
        (stats.length ? '<div class="artist-stats">' + stats.map((part) => '<span>' + esc(part) + '</span>').join('<span class="sep">·</span>') + '</div>' : '') +
        '<div class="artist-actions">' +
          '<button class="btn primary" id="artist-playall">' + icon('play', 16) + '播放全部</button>' +
          '<button class="btn' + (fav ? ' fav-on' : '') + '" id="artist-fav">' + icon(fav ? 'heartFill' : 'heart', 16) + (fav ? '已收藏' : '收藏') + '</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    (desc ? '<p class="artist-desc">' + esc(desc) + '</p>' : '') +
    (showMvTab
      ? '<div class="artist-tabs" id="artist-tabs">' +
          '<button class="tab-btn active" data-tab="songs">' + icon('music', 16) + '歌曲</button>' +
          '<button class="tab-btn" data-tab="mv">' + icon('video', 16) + 'MV</button>' +
        '</div>'
      : '') +
    (isBili ? '<div class="artist-fav" id="artist-fav-wrap"><div class="section-head"><h2>TA 的收藏夹</h2><span class="sub">点击导入到歌单</span></div><div id="artist-fav-body">' + spinnerRow('读取收藏夹…') + '</div></div>' : '') +
    '<div class="artist-search">' +
      '<div class="search-field">' + icon('search', 18) +
        '<input type="search" id="artist-song-search" placeholder="搜索 TA 的歌曲（歌名 / 关键词）" /></div>' +
      '<button class="btn" id="artist-song-go">搜索</button>' +
      '<button class="chip-btn" id="artist-song-reset" hidden="true">返回列表</button>' +
    '</div>' +
    '<div id="artist-songs"></div>' +
    (showMvTab ? '<div id="artist-mv" hidden></div>' : '');

  const songHost = $('#artist-songs', root);

  const paintSongs = () => {
    if (!songHost) return;
    const title = listState.order === 'time' ? '最新歌曲' : '热门歌曲';
    const loaded = listState.items.length;
    const totalText = listState.total > loaded ? ('已加载 ' + loaded + ' / 共 ' + listState.total + ' 首') : (loaded + ' 首');
    let body;
    if (!loaded && listState.loading) {
      body = spinnerRow('加载歌曲…');
    } else if (!loaded && !listState.hasMore) {
      body = emptyState('没有歌曲', '这位歌手暂时没有可展示的歌曲。', 'music');
    } else {
      body = '<div class="track-list" id="artist-track-list">' +
        listState.items.map((item, i) => songRow(item, i)).join('') + '</div>' +
        (listState.hasMore
          ? '<div class="row" style="justify-content:center;margin:16px 0">' +
              '<button class="btn" id="artist-load-more"' + (listState.loading ? ' disabled' : '') + '>' +
              (listState.loading ? '加载中…' : ('加载更多（还有 ' + Math.max(0, listState.total - loaded) + ' 首）')) +
              '</button>' +
              ((listState.total - loaded > ARTIST_SONG_PAGE && loaded < 1000)
                ? '<button class="btn" id="artist-load-all"' + (listState.loading ? ' disabled' : '') + '>全部加载</button>'
                : '') +
            '</div>'
          : '');
    }
    songHost.innerHTML =
      '<div class="section-head" style="margin-top:18px">' +
        '<h2>' + esc(title) + '</h2>' +
        '<span class="sub">' + totalText + '</span>' +
        '<span class="artist-order" style="margin-left:auto;display:inline-flex;gap:6px">' +
          '<button class="chip-btn' + (listState.order === 'hot' ? ' active' : '') + '" data-artist-order="hot">热门</button>' +
          '<button class="chip-btn' + (listState.order === 'time' ? ' active' : '') + '" data-artist-order="time">最新</button>' +
        '</span>' +
      '</div>' + body;
    const trackList = $('#artist-track-list', songHost);
    if (trackList) bindSongRows(trackList, listState.items);
    $$('[data-artist-order]', songHost).forEach((button) => {
      button.addEventListener('click', () => {
        const next = button.dataset.artistOrder === 'time' ? 'time' : 'hot';
        if (next === listState.order && listState.items.length) return;
        listState.mode = 'list';
        listState.order = next;
        listState.bulk = false;
        listState.generation = (listState.generation || 0) + 1;
        listState.loading = false;
        listState.items = [];
        listState.nextOffset = 0;
        listState.total = 0;
        listState.hasMore = true;
        loadPage();
      });
    });
    const more = $('#artist-load-more', songHost);
    if (more) more.addEventListener('click', () => loadPage());
    const loadAll = $('#artist-load-all', songHost);
    if (loadAll) loadAll.addEventListener('click', () => {
      listState.bulk = true;
      loadPage();
    });
  };

  const loadPage = async () => {
    if (listState.loading || !listState.hasMore) return;
    listState.loading = true;
    paintSongs();
    const gen = listState.generation || 0;
    const result = await api('POST', '/music/request', {
      source: platform, op: 'get_artist',
      params: {
        id: artistId, item_id: artistId,
        song_offset: listState.nextOffset, song_limit: ARTIST_SONG_PAGE,
        song_order: listState.order, album_limit: 0
      }
    });
    // 请求期间切换了排序 / 重新加载：丢弃旧响应，别把旧顺序的页追加到新列表里
    if ((listState.generation || 0) !== gen) return;
    listState.loading = false;
    if (result.code !== 0) {
      listState.bulk = false;
      toast(errText(result), 'error');
      if (!listState.items.length) listState.hasMore = false;
      paintSongs();
      return;
    }
    const pageData = (result.data && result.data.result) || result.data || {};
    const raw = safeArray(pageData.hot_songs);
    const added = raw.map((song) => artistSongToItem(song));
    listState.items = listState.items.concat(added);
    listState.nextOffset += raw.length;
    const pageTotal = Number(pageData.hot_songs_total) || 0;
    if (pageTotal > 0) listState.total = pageTotal;
    else if (listState.total < listState.items.length) listState.total = listState.items.length;
    if (!raw.length) listState.hasMore = false;
    else if (typeof pageData.has_more === 'boolean') listState.hasMore = pageData.has_more;
    else listState.hasMore = listState.nextOffset < listState.total;
    if (listState.nextOffset >= listState.total && listState.total > 0) listState.hasMore = false;
    paintSongs();
    if (listState.bulk) {
      if (!listState.hasMore) { listState.bulk = false; return; }
      if (listState.items.length >= 1000) {
        listState.bulk = false;
        toast('已连续加载 1000 首，更多歌曲请点「加载更多」');
        paintSongs();
        return;
      }
      setTimeout(loadPage, 20);
    }
  };

  $('#artist-playall', root).addEventListener('click', () => {
    if (listState.items.length) playQueue(listState.items, 0);
    else toast('没有可播放的歌曲');
  });
  const favButton = $('#artist-fav', root);
  favButton.addEventListener('click', async () => {
    const now = await toggleFavoriteArtist({platform, id, name, pic, alias});
    favButton.className = 'btn' + (now ? ' fav-on' : '');
    favButton.innerHTML = icon(now ? 'heartFill' : 'heart', 16) + (now ? '已收藏' : '收藏');
  });

  if (songs.length) paintSongs();
  else if (listState.hasMore) loadPage();
  else paintSongs();

  const searchInput = $('#artist-song-search', root);
  const doSearch = () => {
    const query = String(searchInput.value || '').trim();
    if (!query) return;
    listState.mode = 'search';
    searchArtistSongs(songHost, data, platform, query);
    $('#artist-song-reset', root).hidden = false;
  };
  $('#artist-song-go', root).addEventListener('click', doSearch);
  searchInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') doSearch(); });
  $('#artist-song-reset', root).addEventListener('click', () => {
    searchInput.value = '';
    $('#artist-song-reset', root).hidden = true;
    listState.mode = 'list';
    if (listState.items.length) paintSongs();
    else loadPage();
  });

  // MV 标签切换：首次切到 MV 时才加载
  if (showMvTab) {
    const tabs = $('#artist-tabs', root);
    const mvPane = $('#artist-mv', root);
    $$('[data-tab]', tabs).forEach((button) => {
      button.addEventListener('click', () => {
        const tab = button.dataset.tab;
        $$('[data-tab]', tabs).forEach((b) => b.classList.toggle('active', b === button));
        const showMv = tab === 'mv';
        songHost.hidden = showMv;
        mvPane.hidden = !showMv;
        animateContentSwap(showMv ? mvPane : songHost);
        if (showMv && !mvPane.dataset.loaded) {
          mvPane.dataset.loaded = '1';
          renderArtistMvs(mvPane, mvSource, artistMid, name);
        }
      });
    });
  }
  // bilibili：加载 TA 的公开收藏夹
  if (isBili && artistMid) {
    renderArtistFavFolders($('#artist-fav-body', root), artistMid);
  }
}

// 选一个能展示歌手 MV 的音源：优先同源，其次 bilibili，再退到任意有 MV 能力的音源
function mvSourceForArtist(platform) {
  const plugins = safeArray(state.plugins);
  if (plugins.some((p) => safeArray(p.platforms).includes(platform) &&
        (safeArray(p.capabilities).includes('search_mv') || safeArray(p.capabilities).includes('get_mv')) &&
        p.enabled !== false && p.has_implementation !== false)) {
    return platform;
  }
  const bili = plugins.find((p) => safeArray(p.platforms).includes('bilibili') && p.enabled !== false && p.has_implementation !== false);
  if (bili) return 'bilibili';
  const any = plugins.find((p) => p.enabled !== false && p.has_implementation !== false &&
        (safeArray(p.capabilities).includes('search_mv') || safeArray(p.capabilities).includes('get_mv')));
  return any ? safeArray(any.platforms)[0] : '';
}

async function renderArtistMvs(host, source, artistId, artistName) {
  if (!host) return;
  if (!source) { host.innerHTML = emptyState('该音源暂不支持 MV', '可尝试切换到 bilibili 等视频源。', 'video'); return; }
  host.innerHTML = spinnerRow('加载 MV…');
  let result;
  if (source === 'bilibili' && artistId) {
    result = await api('POST', '/music/request', {source, op: 'get_artist_mvs', params: {id: artistId}});
  } else {
    result = await api('POST', '/music/request', {source, op: 'search_mv', params: {keyword: artistName, page: 1, page_size: 30}});
  }
  if (result.code !== 0) { host.innerHTML = emptyState('MV 加载失败', errText(result), 'video'); return; }
  const payload = (result.data && result.data.result) || result.data || {};
  const list = safeArray(payload.mvs || payload.items || payload);
  if (!list.length) { host.innerHTML = emptyState('没有找到 MV', '这位歌手暂时没有可展示的 MV。', 'video'); return; }
  host.innerHTML = mvGridMarkup(list, source);
  bindMvGrid(host, source, list);
}

function mvGridMarkup(list, source) {
  const savedShas = new Set(safeArray(state.mvs).map((entry) => entry.sha).filter(Boolean));
  return '<div class="card-grid mv-grid">' + list.map((mv, index) => {
    const title = mv.title || mv.name || ('结果 ' + (index + 1));
    const artist = mv.artist || mv.author || '';
    const pic = mv.pic || mv.cover || '';
    const duration = Number(mv.duration || mv.duration_seconds || 0) || 0;
    const saved = !!mv.sha && savedShas.has(mv.sha);
    return '<div class="media-card mv-card" data-mv-result="' + index + '">' +
      '<div class="media-art wide">' + coverMarkup(pic, 34) +
        (duration ? '<span class="mv-duration">' + esc(fmtDuration(duration)) + '</span>' : '') +
      '</div>' +
      '<div class="media-title">' + esc(title) + '</div>' +
      '<div class="media-sub">' + esc(artist || platformName(mv.platform || source)) + '</div>' +
      '<div class="media-actions">' +
        '<button class="icon-btn" data-mv-result-play="' + index + '" title="播放">' + icon('play', 17) + '</button>' +
        '<button class="icon-btn' + (saved ? ' active' : '') + '" data-mv-result-save="' + index +
          '" title="' + (saved ? '已在 MV 库' : '加入 MV 库') + '">' + icon(saved ? 'check' : 'plus', 17) + '</button>' +
      '</div>' +
    '</div>';
  }).join('') + '</div>';
}

function bindMvGrid(host, source, list) {
  const pick = (value) => list[Number(value)] || null;
  const rebind = () => { host.innerHTML = mvGridMarkup(list, source); bindMvGrid(host, source, list); };
  $$('[data-mv-result]', host).forEach((card) =>
    card.addEventListener('click', () => { const mv = pick(card.dataset.mvResult); if (mv) playRemoteMv(source, mv.item_id || mv.id); }));
  $$('[data-mv-result-play]', host).forEach((button) =>
    button.addEventListener('click', (event) => { event.stopPropagation(); const mv = pick(button.dataset.mvResultPlay); if (mv) playRemoteMv(source, mv.item_id || mv.id); }));
  $$('[data-mv-result-save]', host).forEach((button) =>
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (await saveMvResult(pick(button.dataset.mvResultSave), source)) rebind();
    }));
}

async function renderArtistFavFolders(host, mid) {
  if (!host) return;
  const result = await api('POST', '/music/request', {source: 'bilibili', op: 'get_fav_folders', params: {mid}});
  if (result.code !== 0) { host.innerHTML = emptyState('收藏夹加载失败', errText(result), 'folder'); return; }
  const data = (result.data && result.data.result) || result.data || {};
  const folders = safeArray(data.folders);
  if (!folders.length) {
    host.innerHTML = emptyState('该 UP 主没有公开收藏夹',
      data.error ? ('（' + data.error + '）') : '部分 UP 主的收藏夹为私密，仅本人可见。', 'folder');
    return;
  }
  host.innerHTML = '<div class="card-grid folder-grid">' + folders.map((f, i) =>
    '<div class="media-card" data-fav-folder="' + i + '" tabindex="0" role="button">' +
      '<div class="media-art">' + (f.cover
        ? coverImgMarkup(f.cover)
        : icon('folder', 40)) + '</div>' +
      '<div class="media-title">' + esc(f.title || ('收藏夹 ' + (i + 1))) + '</div>' +
      '<div class="media-sub">' + (f.count != null ? f.count + ' 个内容' : '') + '</div>' +
    '</div>').join('') + '</div>';
  $$('[data-fav-folder]', host).forEach((card) => {
    card.addEventListener('click', () => {
      const f = folders[Number(card.dataset.favFolder)];
      if (f) importBiliFolder(f);
    });
  });
}

async function importBiliFolder(folder) {
  toast('正在导入收藏夹「' + (folder.title || folder.id) + '」…');
  const result = await api('POST', '/music/playlist/import', {platform: 'bilibili', source_id: 'fav:' + folder.id});
  if (result.code === 0) {
    const data = result.data || {};
    toast('已导入「' + (data.name || folder.title || '收藏夹') + '」', 'ok');
    if (data.id) navigate('playlists', {id: data.id});
  } else {
    toast(errText(result), 'error');
  }
}

async function searchArtistSongs(host, data, platform, query) {
  if (!host) return;
  host.innerHTML = spinnerRow('正在搜索「' + query + '」的歌曲…');
  const result = await api('POST', '/music/search', {
    keyword: query, type: 'song', sources: [platform], page: 1, page_size: 60,
    fold: state.settings.fold_results !== false
  });
  if (result.code !== 0) { host.innerHTML = emptyState('搜索失败', errText(result), 'search'); return; }
  const target = String(data.name || '').toLowerCase();
  const matched = [];
  for (const entry of safeArray(result.data && result.data.results)) {
    const names = safeArray(entry.artists).map((part) => String(part).toLowerCase());
    if (!names.length && entry.author) names.push(String(entry.author).toLowerCase());
    if (names.some((part) => part.includes(target) || target.includes(part))) {
      const source = safeArray(entry.sources).find((item) => item.platform === platform)
        || safeArray(entry.sources).find((item) => item.available !== false)
        || entry.sources[0];
      if (source) matched.push(itemFromResult(entry, source, source.quality));
    }
  }
  if (!matched.length) {
    host.innerHTML = emptyState('未找到 TA 的歌曲', '换个关键词试试，或检查是否选对音源。', 'music');
    return;
  }
  renderArtistSongs(host, matched, '搜索结果');
}

function renderArtistSongs(host, items, title) {
  if (!host) return;
  if (!items.length) {
    host.innerHTML = emptyState('没有歌曲', '这位歌手暂时没有可展示的歌曲。', 'music');
    return;
  }
  host.innerHTML =
    '<div class="section-head" style="margin-top:18px"><h2>' + esc(title) + '</h2>' +
      '<span class="sub">' + items.length + ' 首</span></div>' +
    '<div class="track-list">' + items.map((item, i) => songRow(item, i)).join('') + '</div>';
  bindSongRows(host, items);
}

function songRow(item, index) {
  const playing = player.current && player.current.key === item.key;
  return '<div class="track-row' + (playing ? ' playing' : '') + '" data-song="' + index + '">' +
    '<div class="track-index">' + (playing ? icon('play', 12) : (index + 1)) + '</div>' +
    '<div class="track-cover">' + coverMarkup(item.pic) + '</div>' +
    '<div class="track-main">' +
      '<div class="track-title-line"><span class="track-name">' + esc(item.title) + '</span></div>' +
      '<div class="track-sub"><span>' + esc(item.artist) + '</span>' +
        (item.album ? '<span class="sep">·</span><span>' + esc(item.album) + '</span>' : '') + '</div>' +
    '</div>' +
    '<div class="track-actions">' +
      '<button class="icon-btn" data-play="' + index + '" title="播放">' + icon('play', 18) + '</button>' +
      '<button class="icon-btn" data-add="' + index + '" title="加入歌单">' + icon('plus', 18) + '</button>' +
      '<button class="icon-btn" data-more="' + index + '" title="更多">' + icon('more', 18) + '</button>' +
    '</div>' +
    '<div class="track-duration">' + fmtDuration(item.duration) + '</div>' +
  '</div>';
}

function bindSongRows(host, items) {
  $$('[data-song]', host).forEach((row) => {
    const index = Number(row.dataset.song);
    const item = items[index];
    if (!item) return;
    const play = row.querySelector('[data-play]');
    const add = row.querySelector('[data-add]');
    const more = row.querySelector('[data-more]');
    // 单曲播放：插入到当前曲目之后并播放，不清空播放列表
    if (play) play.addEventListener('click', (event) => { event.stopPropagation(); enqueueAndPlay([item]); });
    if (add) add.addEventListener('click', (event) => { event.stopPropagation(); addToPlaylistFlow([item]); });
    if (more) more.addEventListener('click', (event) => {
      event.stopPropagation();
      const rect = more.getBoundingClientRect();
      contextMenu(rect.left - 160, rect.bottom + 6, [
        {label: '加入播放队列', icon: 'queue', onClick: () => enqueue([item])},
        {label: '加入歌单', icon: 'playlist', onClick: () => addToPlaylistFlow([item])}
      ]);
    });
    row.addEventListener('dblclick', () => enqueueAndPlay([item]));
  });
}

// ---------------------------------------------------------------- 发现 / 智能推荐
// 把推荐插件返回的扁平 item 转成播放引擎需要的规范 item
function recommendItemToPlayItem(it) {
  const qualities = (Array.isArray(it.qualities) && it.qualities.length) ? it.qualities
    : (it.quality ? [it.quality] : []);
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
    qualities: qualities,
    groupKey: '',
    songKey: '',
    sourceLabel: it.source_name || platformLabel(it.platform),
    hidden: !it.available
  };
}

// 宿主会把插件响应再包一层：顶端 code 来自宿主转发，真实插件结果在 data.result（= 插件原始的 data 字段）。
// 这里统一拆出来，省得每个调用点都手动剥两层。
function unwrapPlugin(res) {
  const top = res || {};
  const wrap = top.data || {};
  const result = (wrap && wrap.result !== undefined) ? wrap.result : wrap;
  const hasResult = result && typeof result === 'object' && !Array.isArray(result);
  let message = top.message || '';
  if (!hasResult && top.code === 0) message = '推荐插件未返回结果（可能无可用音源或登录失效）';
  return {ok: top.code === 0 && hasResult, code: top.code, message: message,
          data: hasResult ? result : {}};
}

export async function renderDiscover(root) {
  const PLUGIN = 'recommend';
  const readTaste = () => {
    try { return buildTasteProfile({ favoriteArtists: (state.settings && state.settings.favorite_artists) || [] }); }
    catch (error) { return {}; }
  };
  const ui = {
    mode: 'recommend_daily',
    keyword: '', artist: '', mood: '', seed: '', sources: '',
    loading: false, items: [], prefs: null,
    modes: [], moods: [], platforms: [], error: '', meta: null, profile: readTaste(),
    feedbackGiven: {}
  };
  // 先用内置元信息把页面画出来（不再等 modes / prefs 两个串行请求）
  ui.modes = [
    {id: 'recommend_daily', label: '每日推荐', icon: 'calendar', desc: '自动读取听歌报告里的常听歌手与曲风，叠加当天轮换的探索词。', needs_input: 'none'},
    {id: 'roam', label: '漫游', icon: 'globe', desc: '以新颖度优先的随机游走，越听越陌生又不全是噪音。', needs_input: 'none'},
    {id: 'explore', label: '探索', icon: 'compass', desc: '输入关键词 / 曲风 / 心情，跨音源聚合排序。', needs_input: 'keyword'},
    {id: 'similar', label: '相似推荐', icon: 'link', desc: '输入歌手或歌曲，找风格相近的曲目。', needs_input: 'artist'},
    {id: 'mood', label: '心情电台', icon: 'heart', desc: '选一种心情，自动编排契合情绪的音乐。', needs_input: 'mood'}
  ];
  const modeDef = (id) => ui.modes.find((m) => m.id === id) || {};
  const needsInput = (m) => !!(m && m.needs_input && m.needs_input !== 'none');

  paint();
  // 默认模式无需输入：立刻发起推荐，和后台的 modes / prefs 并行
  if (!needsInput(modeDef(ui.mode))) run();

  // 元信息 / 手动偏好后台补齐：不挡首屏、不挡推荐结果
  (async () => {
    try {
      const metaRes = await api('POST', '/music/request', {source: PLUGIN, op: 'modes'});
      const m = unwrapPlugin(metaRes);
      if (m.ok) {
        const nextModes = Array.isArray(m.data.modes) && m.data.modes.length ? m.data.modes : ui.modes;
        ui.moods = m.data.moods || [];
        ui.platforms = m.data.platforms || [];
        const changed = JSON.stringify(nextModes.map((x) => [x.id, x.desc])) !== JSON.stringify(ui.modes.map((x) => [x.id, x.desc]));
        ui.modes = nextModes;
        const activeTag = document.activeElement && document.activeElement.tagName;
        const typing = /INPUT|TEXTAREA/.test(activeTag || '') && root.contains(document.activeElement);
        if (changed && !typing) paint();
      }
    } catch (error) { /* 插件未连接时保留默认模式，run() 会给出错误提示 */ }
    try {
      const pg = await api('POST', '/music/request', {source: PLUGIN, op: 'preferences_get'});
      const pu = unwrapPlugin(pg);
      if (pu.ok) ui.prefs = pu.data;
    } catch (e) { /* 偏好可选 */ }
  })();

  function paint() {
    const tabs = ui.modes.map((m) =>
      '<button class="chip-btn' + (m.id === ui.mode ? ' active' : '') + '" data-mode="' + esc(m.id) + '">' +
      icon(m.icon || 'music', 15) + esc(m.label) + '</button>').join('');
    const md = modeDef(ui.mode);
    const controls = needsInput(md) ? controlPanel() :
      '<div class="discover-hint">' + icon('sparkles', 16) +
      '<span>' + esc(md.desc || '点击「生成推荐」开始') + '</span></div>';
    const summary = tasteSummary(ui.profile);
    const autoTaste = '<div class="discover-auto-taste">' + icon('sparkles', 14) +
      (summary.hasHistory
        ? '<span>已按听歌报告自动校准偏好：' + esc(summary.topArtists.slice(0, 4).join(' / ') || '你的曲库口味') +
          (summary.recentCount ? ' · 最近 ' + summary.recentCount + ' 首' : '') + '</span>'
        : '<span>还没有听歌记录，先按热门探索；多听几首后会自动从听歌报告校准偏好</span>') + '</div>';
    root.innerHTML =
      '<div class="discover">' +
        '<div class="discover-modes">' + tabs + '</div>' +
        '<div class="discover-controls">' + controls + autoTaste +
          '<div class="discover-actions">' +
            '<button class="btn primary" id="disc-run">' + icon('refresh', 16) +
              (ui.mode === 'recommend_daily' ? '生成今日推荐' : '生成推荐') + '</button>' +
            '<button class="btn ghost" id="disc-prefs">' + icon('sliders', 16) + '偏好</button>' +
          '</div>' +
        '</div>' +
        '<div class="discover-meta" id="disc-meta"></div>' +
        '<div class="track-list" id="disc-results"></div>' +
      '</div>';

    $$('.chip-btn[data-mode]', root).forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.mode === ui.mode) return;
      ui.mode = b.dataset.mode;
      ui.items = []; ui.meta = null; ui.error = '';
      paint();
      if (!needsInput(modeDef(ui.mode))) run();
    }));
    $$('.chip-btn[data-mood]', root).forEach((b) => b.addEventListener('click', () => {
      ui.mood = (ui.mood === b.dataset.mood) ? '' : b.dataset.mood;
      paint();
      if (ui.mode === 'mood' && ui.mood) run();
    }));
    $$('.chip-btn[data-src]', root).forEach((b) => b.addEventListener('click', () => {
      ui.sources = b.dataset.src;
      paint();
      if (ui.items.length) run();
    }));
    const runBtn = $('#disc-run', root);
    if (runBtn) runBtn.addEventListener('click', run);
    const prefsBtn = $('#disc-prefs', root);
    if (prefsBtn) prefsBtn.addEventListener('click', openPrefs);
    const kw = $('#disc-keyword', root);
    if (kw) {
      kw.addEventListener('input', () => { ui.keyword = kw.value; });
      kw.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    }
    const ar = $('#disc-artist', root);
    if (ar) {
      ar.addEventListener('input', () => { ui.artist = ar.value; });
      ar.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    }
    const sd = $('#disc-seed', root);
    if (sd) {
      sd.addEventListener('input', () => { ui.seed = sd.value; });
      sd.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    }
    paintResults();
  }

  function controlPanel() {
    let inner = '';
    if (ui.mode === 'explore') {
      inner = '<input class="text-input" id="disc-keyword" placeholder="关键词 / 曲风 / 歌手，如：周杰伦、电子、City Pop" value="' + esc(ui.keyword) + '" />' +
        (ui.moods.length ? moodRow() : '');
    } else if (ui.mode === 'similar') {
      inner = '<input class="text-input" id="disc-artist" placeholder="歌手名或歌曲名，如：周杰伦" value="' + esc(ui.artist) + '" />';
    } else if (ui.mode === 'mood') {
      inner = moodRow() + (ui.mood ? '' : '<span class="muted">选择一种心情后自动生成</span>');
    } else if (ui.mode === 'roam') {
      inner = '<input class="text-input" id="disc-seed" placeholder="可选：自定义随机种子（留空每 10 分钟自动轮换）" value="' + esc(ui.seed) + '" />';
    }
    const srcRow = '<div class="discover-sources"><span class="muted">音源</span>' +
      '<button class="chip-btn' + (ui.sources === '' ? ' active' : '') + '" data-src="">全部</button>' +
      ui.platforms.map((p) => '<button class="chip-btn' + (ui.sources === p ? ' active' : '') + '" data-src="' + esc(p) + '">' + esc(platformLabel(p)) + '</button>').join('') + '</div>';
    return '<div class="discover-control-panel">' + inner + srcRow + '</div>';
  }

  function moodRow() {
    return '<div class="discover-moodrow"><span class="muted">心情</span>' +
      ui.moods.map((mo) => '<button class="chip-btn' + (ui.mood === mo.id ? ' active' : '') + '" data-mood="' + esc(mo.id) + '">' + esc(mo.label) + '</button>').join('') + '</div>';
  }

  async function run() {
    if (ui.loading) return;
    // 兜底：直接从输入框同步一次，避免 input 事件未触发时拿到空值
    const kwEl = $('#disc-keyword', root);
    if (kwEl) ui.keyword = kwEl.value;
    const arEl = $('#disc-artist', root);
    if (arEl) ui.artist = arEl.value;
    const sdEl = $('#disc-seed', root);
    if (sdEl) ui.seed = sdEl.value;
    ui.loading = true; ui.error = '';
    paintResults();
    const op = ui.mode;
    const params = {};
    // 自动从听歌报告推导偏好随请求带上（无需用户填写；插件会与手动偏好合并）
    ui.profile = readTaste();
    params.profile = ui.profile;
    if (ui.sources) params.sources = ui.sources.split(',').map((s) => s.trim()).filter(Boolean);
    if (op === 'explore') { params.keyword = ui.keyword.trim(); if (ui.mood) params.mood = ui.mood; }
    else if (op === 'similar') { params.artist = ui.artist.trim(); }
    else if (op === 'mood') { params.mood = ui.mood; }
    else if (op === 'roam') { if (ui.seed.trim()) params.seed = ui.seed.trim(); }
    if (op === 'explore' && !params.keyword && !params.mood) {
      ui.loading = false;
      ui.error = '请输入关键词（曲风 / 歌手 / 歌曲），或选择一种心情';
      paintResults();
      toast(ui.error, 'error');
      return;
    }
    if (op === 'similar' && !params.artist) {
      ui.loading = false;
      ui.error = '请输入歌手名或歌曲名';
      paintResults();
      toast(ui.error, 'error');
      return;
    }
    if (op === 'mood' && !params.mood) {
      ui.loading = false;
      ui.error = '请先选择一种心情';
      paintResults();
      toast(ui.error, 'error');
      return;
    }
    let res;
    try {
      res = await api('POST', '/music/request', {source: PLUGIN, op: op, params: params});
    } catch (error) {
      ui.loading = false;
      ui.error = '请求推荐插件失败：' + (error && error.message ? error.message : error);
      paintResults();
      return;
    }
    ui.loading = false;
    const r = unwrapPlugin(res);
    if (!r.ok) {
      ui.error = r.message || errText(res) || '推荐失败';
      paintResults();
      return;
    }
    ui.items = safeArray(r.data && r.data.items);
    ui.meta = r.data || null;
    paintResults();
  }

  function paintResults() {
    const box = $('#disc-results', root);
    if (!box) return;
    if (ui.loading) { box.innerHTML = spinnerRow('正在跨音源聚合候选曲目…'); return; }
    if (ui.error) { box.innerHTML = emptyState('出错了', ui.error, 'warning'); return; }
    if (!ui.items.length) {
      box.innerHTML = emptyState('还没有推荐', '选好模式后点「生成推荐」。推荐会跨 ' +
        (ui.platforms.length || '多个') + ' 个音源聚合，并按你的偏好排序。', 'compass');
      return;
    }
    box.innerHTML = ui.items.map((it, idx) => rowMarkup(it, idx)).join('');
    wireRows(box);
    const metaEl = $('#disc-meta', root);
    if (metaEl) {
      const seeds = (ui.meta && ui.meta.seeds) || [];
      const note = (ui.meta && ui.meta.mode === 'mood' && ui.meta.meta && ui.meta.meta.mood_label) ? ('心情：' + ui.meta.meta.mood_label) : '';
      metaEl.innerHTML = seeds.length
        ? '<span class="muted">本次种子</span> ' + seeds.slice(0, 8).map((s) => '<span class="tag">' + esc(s) + '</span>').join('') + (note ? ' · ' + esc(note) : '')
        : '';
    }
  }

  function rowMarkup(it, idx) {
    const fb = ui.feedbackGiven[it.id];
    const actions =
      '<div class="track-actions">' +
        '<button class="icon-btn" data-play="' + idx + '" title="播放">' + icon('play', 17) + '</button>' +
        '<button class="icon-btn' + (fb === 'like' ? ' fav-on' : '') + '" data-like="' + idx + '" title="喜欢">' + icon('heart', 17) + '</button>' +
        '<button class="icon-btn' + (fb === 'dislike' ? ' fav-on' : '') + '" data-dislike="' + idx + '" title="不喜欢">' + icon('close', 17) + '</button>' +
        '<button class="icon-btn" data-add="' + idx + '" title="加入队列">' + icon('queue', 17) + '</button>' +
      '</div>';
    const dur = Number(it.duration || it.duration_seconds || 0) || 0;
    const qHtml = it.quality ? qualityBadge(it.quality) : '';
    return '<div class="track-row" data-idx="' + idx + '">' +
      '<div class="track-index">' + (idx + 1) + '</div>' +
      '<div class="track-cover">' + coverMarkup(it.pic) + '</div>' +
      '<div class="track-main">' +
        '<div class="track-title-line"><span class="track-name">' + esc(it.title || '(未知标题)') + '</span>' +
          (it.reason ? '<span class="track-reason">' + esc(it.reason) + '</span>' : '') + '</div>' +
        '<div class="track-sub"><span>' + esc(it.artist || '未知艺术家') + '</span>' +
          '<span class="sep">·</span><span>' + esc(it.source_name || platformLabel(it.platform)) + '</span>' +
          (qHtml ? '<span class="sep">·</span>' + qHtml : '') +
        '</div>' +
      '</div>' + actions +
      '<div class="track-duration">' + (dur ? fmtDuration(dur) : '--:--') + '</div>' +
    '</div>';
  }

  function wireRows(box) {
    $$('[data-play]', box).forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const it = ui.items[Number(b.dataset.play)];
      if (it) { enqueueAndPlay([recommendItemToPlayItem(it)]); sendFeedback('play', it); }
    }));
    $$('[data-add]', box).forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const it = ui.items[Number(b.dataset.add)];
      if (it) { enqueue([recommendItemToPlayItem(it)]); toast('已加入播放队列', 'ok'); }
    }));
    $$('[data-like]', box).forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const it = ui.items[Number(b.dataset.like)];
      if (!it) return;
      ui.feedbackGiven[it.id] = 'like';
      paintResults();
      await sendFeedback('like', it);
      toast('已标记喜欢，将更常推荐', 'ok');
    }));
    $$('[data-dislike]', box).forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const it = ui.items[Number(b.dataset.dislike)];
      if (!it) return;
      ui.feedbackGiven[it.id] = 'dislike';
      paintResults();
      await sendFeedback('dislike', it);
      toast('已标记不喜欢，会减少推荐', 'ok');
    }));
    $$('.track-row', box).forEach((row) => row.addEventListener('dblclick', () => {
      const it = ui.items[Number(row.dataset.idx)];
      if (it) { enqueueAndPlay([recommendItemToPlayItem(it)]); sendFeedback('play', it); }
    }));
  }

  async function sendFeedback(action, it) {
    try {
      await api('POST', '/music/request', {source: PLUGIN, op: 'feedback', params: {
        action: action,
        track: {platform: it.platform, item_id: it.id, title: it.title, artist: it.artist, artists: it.artists, sha: it.sha}
      }});
    } catch (e) { /* 反馈失败不影响播放 */ }
  }

  function openPrefs() {
    const p = ui.prefs || {};
    const fav = (p.favorite_artists || []).join(', ');
    const genres = (p.genres || []).join(', ');
    const excluded = new Set(p.excluded_platforms || []);
    const cfg = p.config || {};
    const taste = tasteSummary(ui.profile || readTaste());
    const autoSummary = taste.hasHistory
      ? (taste.topArtists.length ? taste.topArtists.join('、') : '已根据听歌记录生成') : '还没有听歌记录，先按热门探索';
    const srcChecks = ui.platforms.map((pl) =>
      '<label class="check"><input type="checkbox" data-excl="' + esc(pl) + '"' + (excluded.has(pl) ? ' checked' : '') + '/> ' + esc(platformLabel(pl)) + '</label>').join('');
    const body =
      '<div class="field"><div class="field-info"><strong>自动偏好（来自听歌报告）</strong><span>无需填写：常听歌手、最近播放与音源习惯会自动参与推荐</span></div>' +
        '<div class="field-control wide"><div class="discover-auto-chips">' +
          (taste.topArtists.length
            ? taste.topArtists.map((name) => '<span class="tag">' + esc(name) + '</span>').join('')
            : '<span class="tag">' + esc(autoSummary) + '</span>') + '</div></div></div>' +
      '<div class="field"><div class="field-info"><strong>补充收藏歌手（可选）</strong><span>仅作补充，不填也会自动从听歌报告学习</span></div>' +
        '<div class="field-control wide"><input class="text-input" id="pref-fav" value="' + esc(fav) + '" placeholder="留空即可，例：周杰伦, Taylor Swift" /></div></div>' +
      '<div class="field"><div class="field-info"><strong>补充偏好曲风（可选）</strong><span>可选，影响每日推荐的探索方向</span></div>' +
        '<div class="field-control wide"><input class="text-input" id="pref-genres" value="' + esc(genres) + '" placeholder="留空即可，例：流行, 摇滚, 民谣" /></div></div>' +
      '<div class="field"><div class="field-info"><strong>排除音源</strong><span>勾选的音源不会出现在推荐里</span></div>' +
        '<div class="field-control wide"><div class="field-grid">' + (srcChecks || '<span class="muted">暂无可用音源</span>') + '</div></div></div>' +
      '<div class="field"><div class="field-info"><strong>每日推荐条数</strong><span>10 - 60</span></div>' +
        '<div class="field-control"><input class="text-input" id="pref-limit" type="number" min="10" max="60" value="' + esc(String(cfg.daily_limit || 30)) + '" style="width:90px" /></div></div>' +
      '<div class="field"><div class="field-info"><strong>漫游 / 私人 FM 新颖度</strong><span>0 最熟悉 ~ 1 最新颖</span></div>' +
        '<div class="field-control"><input class="text-input" id="pref-disco" type="number" min="0" max="1" step="0.05" value="' + esc(String(cfg.discovery_ratio != null ? cfg.discovery_ratio : 0.5)) + '" style="width:90px" /></div></div>';
    const footer = '<button class="btn ghost" data-modal-close>取消</button><button class="btn primary" id="pref-save">保存</button>';
    openModal({title: '推荐偏好', body: body, footer: footer, wide: true, onMount: (box, close) => {
      $('#pref-save', box).addEventListener('click', async () => {
        const patch = {
          favorite_artists: $('#pref-fav', box).value.split(',').map((s) => s.trim()).filter(Boolean),
          genres: $('#pref-genres', box).value.split(',').map((s) => s.trim()).filter(Boolean),
          excluded_platforms: $$('[data-excl]', box).filter((c) => c.checked).map((c) => c.dataset.excl),
          config: {
            daily_limit: Math.max(10, Math.min(60, Number($('#pref-limit', box).value) || 30)),
            discovery_ratio: Math.max(0, Math.min(1, Number($('#pref-disco', box).value) || 0.5))
          }
        };
        const r = await api('POST', '/music/request', {source: PLUGIN, op: 'preferences_set', params: patch});
        const ru = unwrapPlugin(r);
        if (ru.ok) { ui.prefs = ru.data; toast('偏好已保存', 'ok'); }
        else toast(ru.message || errText(r) || '保存失败', 'error');
        close();
      });
    }});
  }
}

// 视图注册表（新增页面在此登记）
// ---------------------------------------------------------------- 格式转换（ffmpeg 功能插件）
// 界面本身是插件自带的 panel.html：它和宿主同源（/music/plugins/{id}/panel），
// 所以能直接调 /music/convert/*，也能读到宿主的主题变量。这里只负责挂一个整页 iframe。
export async function renderConvert(root) {
  root.innerHTML = spinnerRow('检查转换插件…');
  const result = await api('GET', '/music/plugins');
  const plugins = (result.code === 0 && result.data && result.data.plugins) || [];
  const tool = plugins.find((plugin) => plugin.type === 'function' &&
    safeArray(plugin.capabilities).indexOf('convert') >= 0);
  if (!tool) {
    root.innerHTML = emptyState('格式转换插件未安装',
      '把 plugins/ffmpeg 目录放进宿主加载的插件目录（--plugin-dir 或 <曲库>/plugins）后重启宿主即可。', 'sliders');
    return;
  }
  if (!tool.enabled) {
    root.innerHTML = emptyState('格式转换插件已禁用', '到「设置 → 插件」里启用「' + (tool.name || tool.id) + '」后回来。', 'sliders');
    return;
  }
  // 安卓壳里没有 Python 插件进程，转码需要 PC 端：与其让面板一直转圈，这里直接说清楚
  if (/Android/i.test(navigator.userAgent || '')) {
    root.innerHTML = emptyState('安卓端暂不支持格式转换',
      '转码依赖桌面端的 ffmpeg 插件；在 Windows / macOS / Linux 的桌面版里可用。', 'sliders');
    return;
  }
  root.innerHTML = '<div class="convert-frame">' +
    '<iframe id="convert-panel" src="/music/plugins/' + encodeURIComponent(tool.id) + '/panel"' +
    ' title="格式转换" loading="lazy"></iframe>' +
    '</div>';
}

// ---------------------------------------------------------------- 视图注册
export const VIEWS = {
  home: renderHome,
  recent: renderRecent,
  stats: renderStats,
  fm: renderFm,
  more: renderMore,
  plugin: renderPluginPage,
  library: renderLibrary,
  search: renderSearch,
  artists: renderArtists,
  artist: renderArtist,
  playlists: renderPlaylists,
  albums: renderAlbums,
  mv: renderMv,
  downloads: renderDownloads,
  import: renderImport,
  convert: renderConvert,
  discover: renderDiscover
};

// MARKER-TEST 1793424061
