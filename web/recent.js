// Rad Music - 最近播放页面（#recent）
// 参考 Windows 媒体播放器的「最近使用的媒体」：封面卡片网格 + 标题 / 歌手 / 多久以前。
import { esc, toast, coverUrl } from './api.js';
import { icon } from './icons.js';
import {
  player, navigate, playQueue, confirmDialog,
} from './app.js';
import { readRecent, recentToPlayItem, clearRecent } from './core/play-stats.js';

function picUrl(pic) {
  if (!pic) return '';
  const raw = String(pic);
  return /^(https?:|data:|blob:)/i.test(raw) ? raw : coverUrl(raw);
}

function durationText(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  if (!total) return '';
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function relativeTime(ts) {
  const at = Number(ts) || 0;
  if (!at) return '';
  const now = Date.now();
  const diff = Math.max(0, now - at);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  const d = new Date(at);
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return '今天 ' + hh;
  const yest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const sameAsYest = d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate();
  if (sameAsYest) return '昨天 ' + hh;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh;
}

export async function renderRecent(root) {
  const draw = () => {
    const recent = readRecent();
    const queue = recent.map(recentToPlayItem).filter(Boolean);
    const head =
      '<div class="recent-head">' +
        '<div class="recent-head-copy">' +
          '<span class="recent-badge">' + icon('clock', 20) + '</span>' +
          '<div><h2>最近听过</h2>' +
          '<p>' + (recent.length ? ('共 ' + recent.length + ' 首 · 按最近播放时间倒序') : '你听过的歌会按时间出现在这里') + '</p></div>' +
        '</div>' +
        (recent.length
          ? '<div class="recent-actions">' +
              '<button class="btn primary" id="recent-play-all" type="button">' + icon('play', 16) + '播放全部</button>' +
              '<button class="btn ghost" id="recent-clear" type="button" title="清空最近播放记录">' + icon('trash', 16) + '清空记录</button>' +
            '</div>'
          : '') +
      '</div>';

    if (!recent.length) {
      root.innerHTML =
        '<div class="recent-page">' + head +
          '<div class="recent-empty">' +
            '<span class="recent-empty-art">' + icon('clock', 34) + '</span>' +
            '<strong>还没有最近播放</strong>' +
            '<p>去曲库或搜索随便听几首，它们会按时间排在这里，方便你接着听。</p>' +
            '<div class="recent-empty-actions">' +
              '<button class="btn primary" id="recent-go-library" type="button">' + icon('library', 16) + '去曲库</button>' +
              '<button class="btn ghost" id="recent-go-search" type="button">' + icon('search', 16) + '搜索歌曲</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      const goLib = root.querySelector('#recent-go-library');
      if (goLib) goLib.addEventListener('click', () => navigate('library'));
      const goSearch = root.querySelector('#recent-go-search');
      if (goSearch) goSearch.addEventListener('click', () => navigate('search'));
      return;
    }

    const cards = recent.map((it, i) => {
      const pic = picUrl(it.pic);
      const nowPlaying = player.current && it.key && (
        ([player.current.platform || '', player.current.itemId || '', player.current.sha || '', player.current.title || ''].join('|')) === it.key
      );
      return '<button class="recent-card' + (nowPlaying ? ' is-current' : '') + '" type="button" data-recent-index="' + i + '" title="' +
          esc(it.title + (it.artist ? ' - ' + it.artist : '')) + '">' +
        '<span class="recent-art">' +
          (pic
            ? '<img src="' + esc(pic) + '" alt="" loading="lazy" onerror="this.remove()" />'
            : '<span class="recent-art-fallback">' + icon('music', 34) + '</span>') +
          '<span class="recent-art-play">' + icon('play', 18) + '</span>' +
          (it.duration ? '<span class="recent-art-dur">' + durationText(it.duration) + '</span>' : '') +
        '</span>' +
        '<span class="recent-title">' + esc(it.title) + '</span>' +
        '<span class="recent-sub">' + esc(it.artist || '未知艺术家') + '</span>' +
        '<span class="recent-meta">' +
          (it.platform && it.platform !== 'local' ? '<em class="recent-source">' + esc(it.sourceLabel || it.platform) + '</em>' : '') +
          '<span>' + esc(relativeTime(it.playedAt)) + '</span>' +
        '</span>' +
      '</button>';
    }).join('');

    root.innerHTML =
      '<div class="recent-page">' + head +
        '<div class="recent-grid">' + cards + '</div>' +
        '<p class="recent-foot">' + icon('info', 14) + '记录只保存在这台设备上（最多保留最近 30 首），清空后不会影响你的曲库与歌单。</p>' +
      '</div>';

    root.querySelectorAll('[data-recent-index]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const index = Number(btn.dataset.recentIndex);
        if (!queue.length) return;
        playQueue(queue, Math.max(0, Math.min(queue.length - 1, index)));
      });
    });
    const playAll = root.querySelector('#recent-play-all');
    if (playAll) playAll.addEventListener('click', () => {
      if (!queue.length) { toast('还没有可播放的记录', 'info'); return; }
      playQueue(queue, 0);
      toast('开始播放最近播放（' + queue.length + ' 首）', 'ok');
    });
    const clearBtn = root.querySelector('#recent-clear');
    if (clearBtn) clearBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '清空最近播放？',
        message: '会移除这台设备上的全部最近播放记录（' + recent.length + ' 首），曲库和歌单不受影响。',
        okLabel: '清空',
        danger: true,
      });
      if (!ok) return;
      clearRecent();
      toast('已清空最近播放记录', 'ok');
      if (root.isConnected) draw();
    });
  };
  draw();
}

export default { renderRecent };
