import test from 'node:test';
import assert from 'node:assert/strict';

// localStorage 模拟：在 import 之前挂到 globalThis.window
const memory = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); },
    removeItem: (key) => { memory.delete(key); },
    clear: () => memory.clear(),
  },
};

const ps = await import('../../web/core/play-stats.js');

const track = {
  platform: 'netease', itemId: '1001', sha: '', title: '刀马旦', artist: '李玟 / 周杰伦',
  duration: 203, pic: '/cover/1.jpg', quality: 'hires', sourceLabel: '网易云',
};
const localTrack = {
  platform: 'local', itemId: '', sha: 'abc', title: '本地歌曲', artist: '未知艺术家',
  duration: 180, pic: '', sourceLabel: '本地',
};
const D = (y, m, d) => new Date(y, m - 1, d, 20, 0, 0);

test('listen-stats: 空数据与单曲/歌手/音源累计', () => {
  memory.clear();
  const fresh = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(fresh.hasData, false);
  assert.equal(fresh.totalSeconds, 0);
  assert.equal(fresh.last7.length, 7);
  assert.equal(fresh.last7[6].isToday, true);

  ps.notePlayStarted(track, D(2026, 12, 26));
  ps.noteListenDelta(30, track, D(2026, 12, 26));
  ps.noteListenDelta(45, track, D(2026, 12, 26));
  ps.notePlayStarted(localTrack, D(2026, 12, 25));
  ps.noteListenDelta(50, localTrack, D(2026, 12, 25));

  const s = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(s.hasData, true);
  assert.equal(s.totalSeconds, 125);
  assert.equal(s.totalPlays, 2);
  assert.equal(s.seconds, 125);            // 同一周（12-21 周一）
  assert.equal(s.plays, 2);
  assert.equal(s.todaySeconds, 75);
  assert.equal(s.todayPlays, 1);
  assert.equal(s.days[5], 75);             // 周六 index 5
  assert.equal(s.days[4], 50);             // 周五 index 4
  assert.equal(s.history['2026-12-26'].plays, 1);
  assert.equal(s.last7[6].seconds, 75);
  assert.equal(s.last7[5].seconds, 50);
  assert.equal(s.activeDays7, 2);
  assert.equal(s.streakDays, 2);

  // 排行按热度（plays*90 + seconds）
  assert.equal(s.topTracks.length, 2);
  assert.equal(s.topTracks[0].title, '刀马旦');
  assert.equal(s.topTracks[0].plays, 1);
  assert.equal(s.topTracks[0].seconds, 75);
  assert.equal(s.topTracks[1].title, '本地歌曲');
  assert.equal(s.topTracks[1].seconds, 50);

  // 联合歌手拆分：李玟 / 周杰伦 都记 1 次 75 秒
  const names = s.topArtists.map((a) => a.name);
  assert.ok(names.includes('李玟') && names.includes('周杰伦'));
  assert.equal(s.topArtists.find((a) => a.name === '李玟').seconds, 75);
  assert.equal(names.includes('未知艺术家'), false);

  // 音源分布
  const netease = s.sources.find((x) => x.label === '网易云');
  assert.equal(netease.seconds, 75);
  assert.ok(Math.abs(netease.share - 75 / 125) < 1e-9);
  assert.ok(s.sources.find((x) => x.label === '本地'));

  // 非法时长（<=0 / >60）被忽略
  ps.noteListenDelta(0, track, D(2026, 12, 26));
  ps.noteListenDelta(61, track, D(2026, 12, 26));
  assert.equal(ps.summarizeListenStats(D(2026, 12, 26)).totalSeconds, 125);
});

test('listen-stats: 周切换重置本周字段但保留累计 / 历史', () => {
  memory.clear();
  // 12-20 是周日，属于 12-14 那一周
  ps.notePlayStarted(track, D(2026, 12, 20));
  ps.noteListenDelta(40, track, D(2026, 12, 20));
  // 12-26 查看（12-21 那一周）
  const s = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(s.seconds, 0);
  assert.equal(s.plays, 0);
  assert.deepEqual(s.days, [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(s.totalSeconds, 40);
  assert.equal(s.totalPlays, 1);
  assert.equal(s.history['2026-12-20'].seconds, 40);
  assert.ok(s.monthSeconds >= 40); // 近 30 天包含 12-20
  // 本周再听
  ps.noteListenDelta(20, localTrack, D(2026, 12, 26));
  const s2 = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(s2.seconds, 20);
  assert.equal(s2.totalSeconds, 60);
});

test('listen-stats: 旧版仅周字段的数据可迁移', () => {
  memory.clear();
  memory.set('radmusic.listenStats', JSON.stringify({
    week: '2026-12-21', seconds: 120, plays: 3, days: [60, 60, 0, 0, 0, 0, 0],
  }));
  const raw = ps.readListenStats(D(2026, 12, 26));
  assert.equal(raw.totalSeconds, 120);
  assert.equal(raw.totalPlays, 3);
  assert.equal(raw.seconds, 120);
  assert.equal(raw.history['2026-12-21'].seconds, 60);
  assert.equal(raw.history['2026-12-22'].seconds, 60);

  const s = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(s.hasData, true);
  assert.equal(s.todaySeconds, 0);

  // 旧数据读取后继续写入变成 v2 结构
  ps.noteListenDelta(15, track, D(2026, 12, 26));
  const stored = JSON.parse(memory.get('radmusic.listenStats'));
  assert.equal(stored.v, 2);
  assert.equal(stored.totalSeconds, 135);
  assert.equal(stored.tracks[Object.keys(stored.tracks)[0]].seconds, 15);
});

test('listen-stats: 清空统计 / 最近播放互不影响 / 排行可播放转换', () => {
  memory.clear();
  ps.noteTrackStart(track, D(2026, 12, 26));
  ps.notePlayStarted(track, D(2026, 12, 26));
  ps.noteListenDelta(30, track, D(2026, 12, 26));

  const recent = ps.readRecent();
  assert.equal(recent.length, 1);
  assert.equal(ps.recentToPlayItem(recent[0]).title, '刀马旦');

  ps.clearListenStats(D(2026, 12, 26));
  const s = ps.summarizeListenStats(D(2026, 12, 26));
  assert.equal(s.hasData, false);
  assert.equal(ps.readRecent().length, 1, '清空统计不影响最近播放');

  ps.notePlayStarted(track, D(2026, 12, 26));
  const top = ps.summarizeListenStats(D(2026, 12, 26)).topTracks[0];
  const item = ps.statTrackToPlayItem(top);
  assert.equal(item.platform, 'netease');
  assert.equal(item.itemId, '1001');
  assert.equal(item.title, '刀马旦');
  assert.equal(item.sourceLabel, '网易云');
  assert.equal(ps.statTrackToPlayItem({ title: '无标识歌曲', platform: 'local', itemId: '', sha: '' }), null);
  assert.equal(ps.statTrackToPlayItem(null), null);
});
