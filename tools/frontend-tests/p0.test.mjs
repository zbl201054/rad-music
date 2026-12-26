// Rad Music 前端 P0 单测：node --test tools/frontend-tests/p0.test.mjs
// 覆盖：三主题动效令牌、smooth/expressive 门禁、CSS linear()、形状能力探测、组件注册表、BackController 严格层级。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  stiffnessFromResponse, springFromResponse, normalizeSpring, smoothSpec, resolveSpring,
  allowsSpring, maxOvershoot, stepResponse, sampleSpring, toCssLinear, SMOOTH_TOKENS,
  resolveMotionCharacter,
} from '../../web/ui/motion.js';
import md3, { MD3_SCHEMES, md3SchemeFor } from '../../web/themes/md3/motion.js';
import miuix, { GLASS_MOTION, GLASS_MOTION_RAW, GLASS_TWEENS, RAIL_MORPH, railRowSpring, railHeightSpring, glassPressScale } from '../../web/themes/miuix/motion.js';
import fluent, { FLUENT_DURATIONS_MS, FLUENT_CURVES, fluentTransition } from '../../web/themes/fluent/motion.js';
import { detectShapeCapabilities, cornerShapeValue, SHAPE_TOKENS } from '../../web/ui/shape.js';
import {
  registerComponent, getComponent, hasComponent, listComponents, clearComponents, validateImplementation,
} from '../../web/ui/registry.js';
import BackController, { buildRouteChain, parentOf, isTopLevel } from '../../web/core/back.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)), `${a} ≈ ${b}`);

test('motion: spring 换算与 smooth 预设', () => {
  close(stiffnessFromResponse(0.4), (2 * Math.PI / 0.4) ** 2);
  const spec = springFromResponse(0.7, 0.4);
  close(spec.dampingRatio, 0.7);
  close(spec.stiffness, (2 * Math.PI / 0.4) ** 2);
  assert.equal(spec.mass, 1);
  const s = smoothSpec();
  assert.equal(s.dampingRatio, 1);
  close(s.stiffness, (2 * Math.PI / SMOOTH_TOKENS.response) ** 2);
  assert.ok(maxOvershoot(s) === 0);
  assert.throws(() => stiffnessFromResponse(0), RangeError);
  assert.throws(() => normalizeSpring({}), TypeError);
});

test('motion: 性格门禁与减少动态', () => {
  const expressiveSpring = { dampingRatio: 0.6, stiffness: 800 };
  assert.equal(allowsSpring({ character: 'smooth', reason: 'state' }), false);
  assert.equal(allowsSpring({ character: 'smooth', reason: 'gesture' }), true);
  assert.equal(allowsSpring({ character: 'smooth', reason: 'themeRequired' }), true);
  assert.equal(allowsSpring({ character: 'expressive', reason: 'state' }), true);
  assert.equal(allowsSpring({ character: 'smooth', reason: 'gesture', reduced: true }), false);

  const downgraded = resolveSpring(expressiveSpring, { character: 'smooth', reason: 'state' });
  assert.equal(downgraded.mode, 'smooth');
  assert.equal(downgraded.spec.dampingRatio, 1);
  assert.ok(maxOvershoot(downgraded.spec) === 0);

  const kept = resolveSpring(expressiveSpring, { character: 'smooth', reason: 'gesture' });
  close(kept.spec.stiffness, 800);
  assert.equal(kept.spec.dampingRatio, 0.6);

  const reduced = resolveSpring(expressiveSpring, { character: 'expressive', reason: 'gesture', reduced: true });
  assert.equal(reduced.useSpring, false);
  assert.equal(reduced.transitionMs, 120);
  assert.equal(resolveMotionCharacter({ setting: 'smooth', systemReduced: true }), 'reduced');
  assert.equal(resolveMotionCharacter({ setting: 'expressive' }), 'expressive');
  assert.equal(resolveMotionCharacter({ setting: 'bogus' }), 'reduced');
});

test('motion: 阶跃响应、CSS linear() 与过冲边界', () => {
  const smooth = smoothSpec();
  const res = stepResponse(smooth, { from: 0, to: 1 });
  assert.ok(res.settleTime > 0.2 && res.settleTime < 2, `settle=${res.settleTime}`);
  let max = -Infinity;
  for (let t = 0; t <= 3; t += 0.01) {
    const v = res.valueAt(t);
    assert.ok(v >= -1e-6 && v <= 1 + 1e-9, `smooth monotonic bound at ${t}: ${v}`);
    max = Math.max(max, v);
  }
  assert.ok(max <= 1 + 1e-9);

  // MD3 Standard spatial（damping 0.9）只允许极小过冲（≈0.15%）
  const std = stepResponse({ dampingRatio: 0.9, stiffness: 700 }, { from: 0, to: 1 });
  let stdMax = 0;
  for (let t = 0; t <= 4; t += 0.005) stdMax = Math.max(stdMax, std.valueAt(t));
  assert.ok(stdMax > 1 && stdMax < 1.004, `standard overshoot ${stdMax}`);

  // 透明度类（effects, damping=1）绝不过冲
  const fx = stepResponse(md3.spring('effects', 'fast', 'expressive'));
  assert.equal(maxOvershoot(md3.spring('effects', 'fast', 'expressive')), 0);
  for (let t = 0; t <= 1; t += 0.005) assert.ok(fx.valueAt(t) <= 1 + 1e-9);

  const css = toCssLinear(smooth);
  assert.match(css, /^linear\(0, /);
  assert.match(css, /, 1\)$/);
  const sampled = sampleSpring(smooth, { steps: 16 });
  assert.equal(sampled.points[0].progress, 0);
  assert.equal(sampled.points[sampled.points.length - 1].progress, 1);
});

test('md3: Expressive / Standard 两套 12 组弹簧与 legacy 转场', () => {
  for (const scheme of ['expressive', 'standard']) {
    for (const family of ['spatial', 'effects']) {
      for (const speed of ['fast', 'default', 'slow']) {
        const spec = MD3_SCHEMES[scheme][family][speed];
        assert.ok(Number.isFinite(spec.dampingRatio) && Number.isFinite(spec.stiffness));
        if (family === 'effects') assert.equal(spec.dampingRatio, 1, `${scheme}.${family}.${speed}`);
      }
    }
  }
  assert.deepEqual({ ...md3.spring('spatial', 'fast', 'expressive') }, { dampingRatio: 0.6, stiffness: 800 });
  assert.deepEqual({ ...md3.spring('spatial', 'slow', 'expressive') }, { dampingRatio: 0.8, stiffness: 200 });
  assert.deepEqual({ ...md3.spring('spatial', 'fast', 'smooth') }, { dampingRatio: 0.9, stiffness: 1400 });
  assert.deepEqual({ ...md3.spring('spatial', 'default', 'smooth') }, { dampingRatio: 0.9, stiffness: 700 });
  assert.deepEqual({ ...md3.spring('spatial', 'slow', 'smooth') }, { dampingRatio: 0.9, stiffness: 300 });
  assert.equal(md3SchemeFor('smooth'), MD3_SCHEMES.standard);
  assert.equal(md3SchemeFor('expressive'), MD3_SCHEMES.expressive);
  assert.equal(md3.durations['extra-long4'], 1000);
  assert.equal(md3.easing['emphasized'].css, null); // CSS 无对应值，需用 standard 兜底
  assert.equal(md3.transitions.exit.durationMs, 200);
});

test('miuix: GlassMotion 关键数值与源代码一致', () => {
  assert.equal(Object.keys(GLASS_MOTION_RAW).length, 30);
  assert.equal(Object.keys(GLASS_MOTION).length, 30);
  const check = (name, damping, response) => {
    const raw = GLASS_MOTION_RAW[name];
    assert.deepEqual(raw, [damping, response], name);
    const spec = GLASS_MOTION[name];
    close(spec.dampingRatio, damping);
    close(spec.stiffness, (2 * Math.PI / response) ** 2);
  };
  check('navIndicator', 0.7, 0.4);
  check('navIndicatorTrail', 0.75, 0.5);
  check('navDragFollow', 1.0, 0.15);
  check('popupEnter', 0.8, 0.28);
  check('popupExit', 0.95, 0.2);
  check('dialogEnter', 0.95, 0.35);
  check('dialogExit', 0.95, 0.15);
  check('popupMorph', 0.82, 0.33);
  check('transformBoundsEnter', 0.8, 0.4);
  check('arcPositionEnter', 0.8, 0.22);
  check('pressDown', 0.99, 0.15);

  assert.equal(GLASS_TWEENS.fadeInMs, 80);
  assert.equal(GLASS_TWEENS.fadeOutMs, 150);
  assert.equal(GLASS_TWEENS.navContentMs, 150);
  assert.equal(miuix.constants.navHideScale, 0.6);
  assert.equal(miuix.constants.navHideBlurDp, 18);
  assert.equal(miuix.constants.navShowDelayMs, 100);
  assert.equal(miuix.constants.popupEnterScale, 0.2);
  assert.equal(miuix.constants.popupExitScale, 0.5);
  assert.equal(miuix.constants.transformBlurPx, 50);

  close(glassPressScale(100, 1), 0.9);   // 低于最小比例 → 钳到 0.9
  close(glassPressScale(200, 1), 0.95);  // (200-10)/200
  close(glassPressScale(44, 1), 0.9);

  // 侧栏形变（GlassNavigationRail.kt）
  assert.equal(RAIL_MORPH.durationMs, 300);
  assert.equal(RAIL_MORPH.easingCss, 'cubic-bezier(0.4, 0, 0.2, 1)');
  close(railRowSpring(0, true).stiffness, 26.75 ** 2);
  close(railRowSpring(1, true).stiffness, (26.75 / 1.03) ** 2);
  close(railRowSpring(0, false).stiffness, 21.5 ** 2);
  close(railRowSpring(2, false).stiffness, (21.5 / (1 + 0.03 * 2)) ** 2);
  assert.equal(railRowSpring(3, true).dampingRatio, 0.97);
  assert.deepEqual({ ...railHeightSpring(true) }, { dampingRatio: 0.83, stiffness: 220 });
  assert.deepEqual({ ...railHeightSpring(false) }, { dampingRatio: 0.97, stiffness: 462.25 });
  assert.deepEqual({ ...RAIL_MORPH.rebound }, { dampingRatio: 0.8, stiffness: 200 });
  assert.throws(() => glassSpringMissing(), RangeError);
  function glassSpringMissing() { miuix.spring('nope'); }
});

test('fluent: 8 个时长 / 9 条曲线逐值一致', () => {
  assert.deepEqual({ ...FLUENT_DURATIONS_MS }, {
    durationUltraFast: 50, durationFaster: 100, durationFast: 150, durationNormal: 200,
    durationGentle: 250, durationSlow: 300, durationSlower: 400, durationUltraSlow: 500,
  });
  assert.equal(Object.keys(FLUENT_CURVES).length, 9);
  assert.equal(FLUENT_CURVES.curveAccelerateMax.css, 'cubic-bezier(0.9, 0.1, 1, 0.2)');
  assert.equal(FLUENT_CURVES.curveDecelerateMid.css, 'cubic-bezier(0, 0, 0, 1)');
  assert.equal(FLUENT_CURVES.curveEasyEase.css, 'cubic-bezier(0.33, 0, 0.67, 1)');
  assert.equal(FLUENT_CURVES.curveAccelerateMin.css, 'cubic-bezier(0.8, 0, 0.78, 1)');
  const enter = fluentTransition('enterDialog');
  assert.equal(enter.durationMs, 200);
  assert.equal(enter.curve, 'cubic-bezier(0, 0, 0, 1)');
  assert.equal(fluent.transition('press').durationMs, 50);
  // Fluent 完全没有弹簧
  assert.equal('spatial' in fluent, false);
});

test('shape: 能力探测与环境注入', () => {
  const caps = detectShapeCapabilities({
    CSS: { supports: (prop, value) => ['corner-shape', 'transition-timing-function', 'backdrop-filter'].includes(prop) },
    document: { startViewTransition() {} },
  });
  assert.equal(caps.cornerShape, true);
  assert.equal(caps.linearEasing, true);
  assert.equal(caps.viewTransitions, true);
  assert.equal(caps.backdropFilter, true);
  assert.equal(caps.containerQueries, false);

  const none = detectShapeCapabilities({});
  assert.equal(none.cornerShape, false);
  assert.equal(none.viewTransitions, false);

  assert.equal(cornerShapeValue({ enabled: true, capabilities: { cornerShape: true } }), 'squircle');
  assert.equal(cornerShapeValue({ enabled: true, k: 2.5, capabilities: { cornerShape: true } }), 'superellipse(2.5)');
  assert.equal(cornerShapeValue({ enabled: false, capabilities: { cornerShape: true } }), '');
  assert.equal(cornerShapeValue({ enabled: true, capabilities: { cornerShape: false } }), '');
  assert.equal(SHAPE_TOKENS.miuixContinuous.superellipse, 2);
});

test('registry: 组件契约注册与实现校验', () => {
  clearComponents();
  try {
    assert.throws(() => registerComponent('Bad ID', { parts: [] }), TypeError);
    const contract = registerComponent('player.bar', {
      parts: ['root', 'cover', 'meta', 'transport', 'progress', 'actions'],
      variants: ['glass', 'tonal', 'solid'],
      slots: { 'actions.start': {}, 'actions.end': {} },
      tokens: ['--rad-player-bg'],
    });
    assert.ok(hasComponent('player.bar'));
    assert.equal(getComponent('player.bar'), contract);
    assert.equal(listComponents().includes('player.bar'), true);
    assert.throws(() => registerComponent('player.bar', { parts: [] }), /already registered/);
    registerComponent('player.bar', { parts: ['root'] }, { replace: true });
    assert.equal(getComponent('player.bar').parts.length, 1);

    registerComponent('dialog', { parts: ['root', 'scrim', 'panel', 'title', 'actions'] });
    const ok = validateImplementation('dialog', { parts: ['root', 'scrim', 'panel', 'title', 'actions', 'extra'] });
    assert.deepEqual(ok, { ok: true, missing: [] });
    const bad = validateImplementation('dialog', { parts: ['root', 'panel'] });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.missing, ['scrim', 'title', 'actions']);
    assert.equal(validateImplementation('missing', { parts: [] }).ok, false);
  } finally {
    clearComponents();
  }
});

test('back: 层级表、深链祖先链与一级 tab 重置', () => {
  assert.equal(parentOf('home'), null);
  assert.deepEqual(parentOf('library'), { route: 'home', params: {} });
  assert.deepEqual(parentOf('playlists'), { route: 'library', params: {} });
  assert.deepEqual(parentOf('playlist'), { route: 'playlists', params: {} });
  assert.deepEqual(parentOf('album'), { route: 'albums', params: {} });
  assert.deepEqual(parentOf('artist'), { route: 'artists', params: {} });
  assert.deepEqual(parentOf('settings', { id: 'plugins', sub: 'p1' }), { route: 'settings', params: { id: 'plugins' } });
  assert.deepEqual(parentOf('settings', { id: 'plugins' }), { route: 'settings', params: {} });
  assert.deepEqual(parentOf('settings', { id: 'appearance' }), { route: 'settings', params: {} });
  assert.deepEqual(parentOf('convert'), { route: 'settings', params: {} });

  assert.equal(isTopLevel('library'), true);
  assert.equal(isTopLevel('settings', { id: 'appearance' }), false);

  const chain = buildRouteChain('playlist', { id: 'p1' });
  assert.deepEqual(chain.map((e) => e.route), ['home', 'library', 'playlists', 'playlist']);
  assert.equal(chain[chain.length - 1].params.id, 'p1');

  const deep = buildRouteChain('settings', { id: 'plugins', sub: 'old.red' });
  assert.deepEqual(deep.map((e) => e.route), ['home', 'settings', 'settings', 'settings']);
  assert.deepEqual(deep.map((e) => e.params), [{}, {}, { id: 'plugins' }, { id: 'plugins', sub: 'old.red' }]);

  const bc = new BackController();
  assert.equal(bc.canGoBack(), false);
  assert.deepEqual(bc.requestBack(), { handled: false, blocked: false, type: 'root', via: 'back' });

  bc.pushRoute('library');
  assert.deepEqual(bc.routes().map((e) => e.route), ['home', 'library']);
  bc.pushRoute('playlists');
  bc.pushRoute('playlist', { id: 'p1' });
  assert.deepEqual(bc.routes().map((e) => e.route), ['home', 'library', 'playlists', 'playlist']);
  // 一级 tab 切换重置（不保留旧详情）
  bc.pushRoute('search');
  assert.deepEqual(bc.routes().map((e) => e.route), ['home', 'search']);
  bc.pushRoute('home');
  assert.deepEqual(bc.routes().map((e) => e.route), ['home']);
  // 深链直接进详情
  bc.reset('playlist', { id: 'p2' });
  assert.deepEqual(bc.routes().map((e) => e.route), ['home', 'library', 'playlists', 'playlist']);
  assert.equal(bc.requestBack().handled, true);
  assert.deepEqual(bc.currentRoute, { route: 'playlists', params: {} });
  assert.equal(bc.replaceTop('playlists', { filter: 'fav' }).params.filter, 'fav');
  assert.equal(bc.routes().length, 3);
});

test('back: 浮层 LIFO、嵌套弹窗、不可关闭层与完整返回脚本', () => {
  const events = [];
  const bc = new BackController({ onChange: (snap, meta) => events.push(meta.type) });
  bc.pushRoute('library');
  bc.pushRoute('playlists');
  bc.pushRoute('playlist', { id: 'p1' });
  const dismissed = [];
  bc.pushLayer({ id: 'queue', kind: 'sheet', onDismiss: ({ via, layer }) => dismissed.push(`${layer.id}:${via}`) });
  bc.pushLayer({ id: 'add-playlist', kind: 'dialog', onDismiss: ({ layer }) => dismissed.push(layer.id) });
  bc.pushLayer({ id: 'confirm', kind: 'dialog', onDismiss: ({ layer }) => dismissed.push(layer.id) });
  assert.equal(bc.canGoBack(), true);
  assert.equal(bc.peekLayer().id, 'confirm');

  // 依次：确认框 → 加入歌单框 → 队列抽屉
  for (const id of ['confirm', 'add-playlist', 'queue']) {
    const r = bc.requestBack({ via: 'back' });
    assert.equal(r.handled, true);
    assert.equal(r.type, 'layer');
    assert.equal(r.layer.id, id);
  }
  assert.deepEqual(dismissed, ['confirm', 'add-playlist', 'queue:back']);
  assert.equal(bc.layers.length, 0);

  // 依次：歌单详情 → 歌单列表 → 曲库 → 主页 → root
  assert.deepEqual(bc.requestBack().to, { route: 'playlists', params: {} });
  assert.deepEqual(bc.requestBack().to, { route: 'library', params: {} });
  assert.deepEqual(bc.requestBack().to, { route: 'home', params: {} });
  const root = bc.requestBack();
  assert.deepEqual(root, { handled: false, blocked: false, type: 'root', via: 'back' });

  // 不可关闭（保存中）的层阻止返回
  bc.pushLayer({ id: 'saving', dismissible: false });
  const blocked = bc.requestBack();
  assert.equal(blocked.handled, false);
  assert.equal(blocked.blocked, true);
  assert.equal(bc.peekLayer().id, 'saving');
  assert.equal(bc.removeLayer('saving'), true);
  assert.equal(bc.canGoBack(), false);

  // 重复 id 拒绝；removeLayer 可清理任意层
  bc.pushLayer({ id: 'a' });
  assert.throws(() => bc.pushLayer({ id: 'a' }), /already open/);
  bc.pushLayer({ id: 'b' });
  assert.equal(bc.removeLayer('a'), true);
  assert.equal(bc.peekLayer().id, 'b');

  assert.ok(events.includes('push-layer'));
  assert.ok(events.includes('dismiss-layer'));
  assert.ok(events.includes('route-back'));
});
