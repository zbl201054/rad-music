// 听歌报告自动偏好单测：node --test tools/frontend-tests/taste.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveTasteProfile, tasteSummary, splitArtistNames } from '../../web/core/taste.js';

test('taste: 空报告返回空偏好且 has_history=false', () => {
  const p = deriveTasteProfile({}, [], []);
  assert.equal(p.has_history, false);
  assert.deepEqual(p.artists, []);
  assert.deepEqual(p.tracks, []);
  assert.deepEqual(p.recent_tracks, []);
  assert.deepEqual(p.heard, []);
  assert.deepEqual(p.source_weights, {});
  const s = tasteSummary(p);
  assert.equal(s.hasHistory, false);
});

test('taste: 常听歌手按 次数/时长 排序，并融合最近播放与收藏歌手', () => {
  const stats = {
    totalPlays: 5,
    totalSeconds: 900,
    artists: {
      '周杰伦': { plays: 3, seconds: 600 },
      'Taylor Swift': { plays: 2, seconds: 450 },
      '某小众': { plays: 1, seconds: 60 },
    },
    tracks: {
      a: { title: '晴天', artist: '周杰伦', platform: 'netease', plays: 3, seconds: 600 },
      b: { title: 'Love Story', artist: 'Taylor Swift', platform: 'netease', plays: 2, seconds: 450 },
    },
  };
  const recent = [
    { title: '新歌', artist: '陈奕迅 / 某小众', platform: 'bilibili' },
    { title: '晴天', artist: '周杰伦', platform: 'netease' },
  ];
  const p = deriveTasteProfile(stats, recent, [{ name: 'Alan Walker' }]);
  assert.equal(p.has_history, true);
  assert.equal(p.artists[0], '周杰伦');
  assert.ok(p.artists.includes('陈奕迅'), '最近播放的歌手要进入口味');
  assert.ok(p.artists.includes('Alan Walker'), '收藏歌手算弱信号');
  assert.ok(p.recent_artists.includes('陈奕迅'));
  assert.equal(p.tracks[0].title, '晴天');
  assert.equal(p.recent_tracks.length, 2);
  // heard 去重：晴天只记一次（周杰伦）
  const sunny = p.heard.filter((h) => h.title === '晴天');
  assert.equal(sunny.length, 1);
  assert.equal(sunny[0].artist, '周杰伦');
  // 音源偏好：网易云播放权重高，bilibili 只来自最近播放
  assert.ok(p.source_weights.netease > p.source_weights.bilibili);
  assert.ok(p.source_weights.netease <= 1.4 && p.source_weights.bilibili >= 0.6);
});

test('taste: 拆分歌手 feat./&/斜杠，兼容字符串收藏', () => {
  assert.deepEqual(splitArtistNames('A / B feat. C'), ['A', 'B', 'C']);
  const p = deriveTasteProfile({}, [], ['周杰伦, 方文山']);
  assert.deepEqual(p.artists, ['周杰伦', '方文山']);
  const s = tasteSummary(p);
  assert.deepEqual(s.topArtists, ['周杰伦', '方文山']);
});
