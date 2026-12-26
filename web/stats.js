// Rad Music - 听歌统计页面（#stats）
// 数据来自本机 localStorage 的实际播放记录（web/core/play-stats.js），不上传服务器。
import { esc, toast, coverUrl } from './api.js';
import { icon } from './icons.js';
import { navigate, playQueue, confirmDialog } from './app.js';
import {
  summarizeListenStats, clearListenStats, statTrackToPlayItem,
} from './core/play-stats.js';

function picUrl(pic) {
  if (!pic) return '';
  const raw = String(pic);
  return /^(https?:|data:|blob:)/i.test(raw) ? raw : coverUrl(raw);
}

function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return total + ' 秒';
  const mins = Math.floor(total / 60);
  if (mins < 60) return mins + ' 分钟';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
}

function durationHtml(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return '<strong>' + total + '</strong><em>秒</em>';
  const mins = Math.floor(total / 60);
  if (mins < 60) return '<strong>' + mins + '</strong><em>分钟</em>';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return '<strong>' + h + '</strong><em>小时</em>' + (m ? ' <strong>' + m + '</strong><em>分</em>' : '');
}

function barTopLabel(seconds) {
  if (!(seconds > 0)) return '';
  if (seconds < 60) return Math.max(1, Math.round(seconds)) + 's';
  const mins = seconds / 60;
  return mins >= 60 ? (mins / 60).toFixed(1) + 'h' : Math.round(mins) + 'm';
}

export async function renderStats(root) {
  const draw = () => {
    const s = summarizeListenStats();
    const head =
      '<div class="stats-head">' +
        '<div class="stats-head-copy">' +
          '<span class="stats-badge">' + icon('equalizer', 20) + '</span>' +
          '<div><h2>听歌报告</h2>' +
          '<p>按本机实际播放时长统计 · 仅保存在这台设备上</p></div>' +
        '</div>' +
        (s.hasData
          ? '<div class="stats-actions">' +
              '<button class="btn ghost" id="stats-clear" type="button" title="清空本机听歌统计">' + icon('trash', 16) + '清空统计</button>' +
            '</div>'
          : '') +
      '</div>';

    if (!s.hasData) {
      root.innerHTML =
        '<div class="stats-page">' + head +
          '<div class="stats-empty">' +
            '<span class="stats-empty-art">' + icon('equalizer', 34) + '</span>' +
            '<strong>还没有听歌统计</strong>' +
            '<p>听几首歌之后，这里会记录你的听歌时长、最近 7 天趋势、最常听的歌曲与歌手。</p>' +
            '<div class="stats-empty-actions">' +
              '<button class="btn primary" id="stats-go-library" type="button">' + icon('library', 16) + '去曲库听歌</button>' +
              '<button class="btn ghost" id="stats-go-home" type="button">' + icon('home', 16) + '回主页</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      const goLib = root.querySelector('#stats-go-library');
      if (goLib) goLib.addEventListener('click', () => navigate('library'));
      const goHome = root.querySelector('#stats-go-home');
      if (goHome) goHome.addEventListener('click', () => navigate('home'));
      return;
    }

    // ---- 概览四卡
    const kpis = [
      { label: '今日', seconds: s.todaySeconds, plays: s.todayPlays, icon: 'sun' },
      { label: '本周', seconds: s.seconds, plays: s.plays, icon: 'calendar' },
      { label: '近 30 天', seconds: s.monthSeconds, plays: 0, icon: 'clock' },
      { label: '累计', seconds: s.totalSeconds, plays: s.totalPlays, icon: 'star' },
    ];
    const overview = '<div class="stats-overview">' + kpis.map((k) =>
      '<div class="stats-kpi">' +
        '<span class="stats-kpi-top"><span class="stats-kpi-ico">' + icon(k.icon, 15) + '</span>' + esc(k.label) + '</span>' +
        '<span class="stats-kpi-value">' + durationHtml(k.seconds) + '</span>' +
        '<span class="stats-kpi-sub">' + (k.label === '近 30 天'
          ? ('日均 ' + fmtDuration((k.seconds || 0) / 30))
          : ('播放 ' + esc(k.plays) + ' 次')) + '</span>' +
      '</div>').join('') + '</div>';

    // ---- 最近 7 天柱状图
    const max7 = Math.max(1, ...s.last7.map((d) => d.seconds));
    const bars7 = s.last7.map((d) => {
      const pct = d.seconds > 0 ? Math.max(5, Math.round((d.seconds / max7) * 100)) : 0;
      const title = (d.month + '月' + d.day + '日 周' + d.weekday) + ' · ' + fmtDuration(d.seconds) + ' · 播放 ' + d.plays + ' 次';
      return '<div class="stats-bar-col' + (d.isToday ? ' today' : '') + '" title="' + esc(title) + '">' +
        '<span class="stats-bar-val">' + esc(barTopLabel(d.seconds)) + '</span>' +
        '<span class="stats-bar-track"><i class="stats-bar-fill' + (d.seconds > 0 ? '' : ' is-zero') + '" style="height:' + pct + '%"></i></span>' +
        '<span class="stats-bar-label">' + esc(d.label) + '</span>' +
      '</div>';
    }).join('');

    const max30 = Math.max(1, ...s.last30.map((d) => d.seconds));
    const mini30 = s.last30.map((d) => {
      const pct = d.seconds > 0 ? Math.max(8, Math.round((d.seconds / max30) * 100)) : 0;
      const title = d.month + '月' + d.day + '日 · ' + fmtDuration(d.seconds);
      return '<i class="stats-mini-bar' + (d.seconds > 0 ? '' : ' is-zero') + '" style="height:' + pct + '%" title="' + esc(title) + '"></i>';
    }).join('');

    const chartPanel =
      '<section class="stats-panel stats-chart-panel" aria-label="最近 7 天听歌时长">' +
        '<div class="stats-panel-head">' +
          '<h3>最近 7 天</h3>' +
          '<span class="stats-panel-meta">活跃 ' + esc(s.activeDays7) + ' / 7 天 · 连续 ' + esc(s.streakDays) + ' 天</span>' +
        '</div>' +
        '<div class="stats-bars" role="img" aria-label="最近 7 天每天听歌时长柱状图">' + bars7 + '</div>' +
        '<div class="stats-mini">' +
          '<span class="stats-mini-label">近 30 天</span>' +
          '<div class="stats-mini-bars" role="img" aria-label="近 30 天听歌时长">' + mini30 + '</div>' +
          '<span class="stats-mini-total">' + esc(fmtDuration(s.monthSeconds)) + '</span>' +
        '</div>' +
      '</section>';

    // ---- 最常听单曲
    const topQueue = [];
    const topQueueIndex = new Map();
    s.topTracks.forEach((track, index) => {
      const item = statTrackToPlayItem(track);
      if (item) { topQueueIndex.set(index, topQueue.length); topQueue.push(item); }
    });
    const trackRows = s.topTracks.slice(0, 8).map((track, index) => {
      const playable = topQueueIndex.has(index);
      const pic = picUrl(track.pic);
      const title = track.title;
      return '<button class="stats-track' + (playable ? '' : ' is-static') + '" type="button" data-stat-track="' + index + '"' +
          (playable ? ' title="播放 ' + esc(title) + '"' : ' disabled') + '>' +
        '<span class="stats-rank' + (index < 3 ? ' top' : '') + '">' + (index + 1) + '</span>' +
        '<span class="stats-track-art">' +
          (pic ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />' : icon('music', 20)) +
        '</span>' +
        '<span class="stats-track-copy"><strong>' + esc(title) + '</strong><span>' + esc(track.artist || '未知艺术家') + '</span></span>' +
        '<span class="stats-track-meta">' + esc(track.plays) + ' 次 · ' + esc(fmtDuration(track.seconds)) + '</span>' +
        (playable ? '<span class="stats-track-play">' + icon('play', 14) + '</span>' : '') +
      '</button>';
    }).join('');
    const tracksPanel =
      '<section class="stats-panel stats-tracks-panel" aria-label="最常听的歌曲">' +
        '<div class="stats-panel-head"><h3>最常听</h3><span class="stats-panel-meta">按播放次数与时长的综合热度</span></div>' +
        '<div class="stats-track-list">' + (trackRows || '<p class="stats-panel-empty">还没有可统计的曲目</p>') + '</div>' +
      '</section>';

    // ---- 常听歌手
    const maxArtist = Math.max(1, ...s.topArtists.map((a) => a.seconds));
    const artistsRows = s.topArtists.slice(0, 6).map((artist, index) => {
      const pct = Math.max(6, Math.round((artist.seconds / maxArtist) * 100));
      return '<div class="stats-artist-row">' +
        '<span class="stats-rank' + (index < 3 ? ' top' : '') + '">' + (index + 1) + '</span>' +
        '<span class="stats-artist-copy"><strong>' + esc(artist.name) + '</strong>' +
          '<span class="stats-artist-sub">' + esc(artist.plays) + ' 次 · ' + esc(fmtDuration(artist.seconds)) + '</span>' +
          '<span class="stats-artist-bar"><i style="width:' + pct + '%"></i></span>' +
        '</span>' +
      '</div>';
    }).join('');
    const artistsPanel =
      '<section class="stats-panel" aria-label="常听歌手">' +
        '<div class="stats-panel-head"><h3>常听歌手</h3><span class="stats-panel-meta">Top ' + Math.min(6, s.topArtists.length) + '</span></div>' +
        (artistsRows ? '<div class="stats-artist-list">' + artistsRows + '</div>' : '<p class="stats-panel-empty">还没有歌手记录</p>') +
      '</section>';

    // ---- 音源分布
    const sourceRows = s.sources.map((source) => {
      const pct = Math.round(source.share * 100);
      return '<div class="stats-source-row">' +
        '<span class="stats-source-copy"><strong>' + esc(source.label) + '</strong>' +
          '<span>' + esc(fmtDuration(source.seconds)) + ' · ' + pct + '%</span></span>' +
        '<span class="stats-source-bar"><i style="width:' + Math.max(3, pct) + '%"></i></span>' +
      '</div>';
    }).join('');
    const sourcesPanel =
      '<section class="stats-panel" aria-label="音源分布">' +
        '<div class="stats-panel-head"><h3>音源分布</h3><span class="stats-panel-meta">按听歌时长</span></div>' +
        (sourceRows ? '<div class="stats-source-list">' + sourceRows + '</div>' : '<p class="stats-panel-empty">还没有音源记录</p>') +
      '</section>';

    root.innerHTML =
      '<div class="stats-page">' + head + overview +
        '<div class="stats-cols">' +
          '<div class="stats-col-main">' + chartPanel + tracksPanel + '</div>' +
          '<div class="stats-col-side">' + artistsPanel + sourcesPanel + '</div>' +
        '</div>' +
        '<p class="stats-foot">' + icon('info', 14) + '统计按本机实际播放的秒数累积（暂停 / 切歌后未播放的时间不计）；清理浏览器或应用数据、清空统计后不可恢复。</p>' +
      '</div>';

    // 绑定
    root.querySelectorAll('[data-stat-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const index = Number(btn.dataset.statTrack);
        if (!topQueueIndex.has(index) || !topQueue.length) return;
        playQueue(topQueue, topQueueIndex.get(index));
        toast('开始播放最常听排行', 'ok');
      });
    });
    const clearBtn = root.querySelector('#stats-clear');
    if (clearBtn) clearBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '清空听歌统计？',
        message: '会清空这台设备上的听歌时长、播放次数、常听排行与每日曲线；最近播放列表不受影响。',
        okLabel: '清空统计',
        danger: true,
      });
      if (!ok) return;
      clearListenStats();
      toast('已清空听歌统计', 'ok');
      if (root.isConnected) draw();
    });
  };
  draw();
}

export default { renderStats };
