// Rad Music - 动效引擎（P0 核心，纯函数部分可在 Node 中单测）
//
// 设计依据：docs/frontend-redesign-spec.md §4.7 / §7.3
//  * 默认动效性格 smooth：临界阻尼（dampingRatio = 1.0），无回弹、形状优先。
//  * 弹簧只用于：直接操作（gesture）、主题强制（themeRequired，例如 Miuix 玻璃组件）与 expressive 性格。
//  * 透明度只允许 tween（线性），绝不使用弹簧。
//  * 本模块不做任何 DOM 依赖（除显式的浏览器守卫函数），便于单测。

export const TAU = Math.PI * 2;

/** 文档 §4.7.4 smooth 令牌 */
export const SMOOTH_TOKENS = Object.freeze({
  response: 0.42,
  enter: 320,
  exit: 220,
  press: 120,
  easing: 'cubic-bezier(0.32, 0.72, 0, 1)', // ⚠️ 非官方 Apple 令牌，作为不支持 linear()/弹簧时的工程近似
  keepEasing: 'cubic-bezier(0.25, 0, 0, 1)',
});

export const MOTION_CHARACTERS = Object.freeze(['smooth', 'expressive', 'reduced']);

/** Miuix 的 Folme 弹簧以 (damping, response) 表示，response 单位为秒。 */
export function stiffnessFromResponse(response, mass = 1) {
  if (!(Number.isFinite(response) && response > 0)) {
    throw new RangeError('spring response must be a positive number (seconds)');
  }
  if (!(Number.isFinite(mass) && mass > 0)) {
    throw new RangeError('spring mass must be positive');
  }
  return (TAU / response) ** 2 * mass;
}

/** 由 (damping, response) 转为 Compose / 本引擎使用的 (dampingRatio, stiffness) 规范形状。 */
export function springFromResponse(damping, response, mass = 1) {
  if (!(Number.isFinite(damping) && damping > 0)) {
    throw new RangeError('spring damping must be a positive number');
  }
  return Object.freeze({
    dampingRatio: damping,
    stiffness: stiffnessFromResponse(response, mass),
    mass,
  });
}

/** 规范化任意写法（Compose spring / response 形式）为 { dampingRatio, stiffness, mass }。 */
export function normalizeSpring(input) {
  if (!input || typeof input !== 'object') throw new TypeError('spring spec required');
  const mass = Number.isFinite(input.mass) && input.mass > 0 ? input.mass : 1;
  if (Number.isFinite(input.dampingRatio) && Number.isFinite(input.stiffness)) {
    return Object.freeze({ dampingRatio: input.dampingRatio, stiffness: input.stiffness, mass });
  }
  const damping = input.dampingRatio ?? input.damping;
  if (Number.isFinite(damping) && Number.isFinite(input.response)) {
    return springFromResponse(damping, input.response, mass);
  }
  throw new TypeError('spring spec needs (dampingRatio + stiffness) or (damping + response)');
}

/** 默认平滑性格：临界阻尼，无回弹。 */
export function smoothSpec(overrides = {}) {
  const response = Number.isFinite(overrides.response) ? overrides.response : SMOOTH_TOKENS.response;
  return Object.freeze({ dampingRatio: 1, stiffness: stiffnessFromResponse(response), mass: 1 });
}

/** 解析 apply 的 spring spec：smooth 态下非允许场景强制降级为 smoothSpec。 */
export function resolveSpring(input, { character = 'smooth', reason = 'state', reduced = false } = {}) {
  const spec = typeof input === 'string' ? null : normalizeSpring(input);
  if (reduced || character === 'reduced') {
    return { spec: smoothSpec({ response: 0.2 }), mode: 'reduced', useSpring: false, transitionMs: 120 };
  }
  if (allowsSpring({ character, reason })) {
    return { spec, mode: character, useSpring: true };
  }
  return { spec: smoothSpec(), mode: 'smooth', useSpring: true };
}

/** 契约门禁：只有 gesture / themeRequired / expressive 允许带过冲的弹簧。 */
export function allowsSpring({ character = 'smooth', reason = 'state', reduced = false } = {}) {
  if (reduced || character === 'reduced') return false;
  if (reason === 'gesture' || reason === 'themeRequired') return true;
  return character === 'expressive';
}

/** 理论最大过冲比例（0 = 无过冲）。仅对欠阻尼 ζ<1 有值。 */
export function maxOvershoot(spec) {
  const { dampingRatio: z } = normalizeSpring(spec);
  if (!(z > 0 && z < 1)) return 0;
  return Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z));
}

/**
 * 阻尼弹簧阶跃响应，闭式解（目标值 from→to，初速度单位：每秒走过的 from 比例）。
 * 返回采样函数 f(t) 与估算整定时间 settleTime。
 */
export function stepResponse(spec, { from = 0, to = 1, initialVelocity = 0 } = {}) {
  const { dampingRatio: z, stiffness, mass } = normalizeSpring(spec);
  const w0 = Math.sqrt(stiffness / mass);
  const delta = to - from;
  // 用相对目标的偏移 u(t) = value(t) - to 求解：u(0) = -delta，u'(0) = initialVelocity，u(∞) = 0。
  let fn;
  if (Math.abs(z - 1) < 1e-6) {
    // 临界阻尼：u(t) = (A + B t) e^{-w0 t}
    const A = -delta;
    const B = initialVelocity - w0 * delta;
    fn = (t) => to + (A + B * t) * Math.exp(-w0 * t);
  } else if (z < 1) {
    const wd = w0 * Math.sqrt(1 - z * z);
    const A = -delta;
    const B = (initialVelocity - z * w0 * delta) / wd;
    fn = (t) => to + Math.exp(-z * w0 * t) * (A * Math.cos(wd * t) + B * Math.sin(wd * t));
  } else {
    const s = w0 * Math.sqrt(z * z - 1);
    const r1 = -z * w0 + s;
    const r2 = -z * w0 - s;
    const c2 = (initialVelocity + r1 * delta) / (r2 - r1);
    const c1 = -delta - c2;
    fn = (t) => to + c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
  }
  const settleTime = estimateSettleTime(spec, fn, to);
  return { valueAt: (t) => fn(Math.max(0, t)), settleTime };
}

function estimateSettleTime(spec, fn, target) {
  const { dampingRatio: z, stiffness, mass } = normalizeSpring(spec);
  const w0 = Math.sqrt(stiffness / mass);
  let t = 0;
  const maxT = 10;
  const dt = 1 / 120;
  let lastOutside = 0;
  while (t < maxT) {
    t += dt;
    if (Math.abs(fn(t) - target) > 0.001 * Math.max(1, Math.abs(target))) lastOutside = t;
    if (t - lastOutside > 0.08 && t > 0.05) break;
  }
  // 欠阻尼时至少等到过冲回来
  if (z < 1) {
    const wd = w0 * Math.sqrt(1 - z * z);
    const peak = Math.PI / wd;
    if (t < peak * 1.5) t = peak * 1.5;
  }
  return Math.max(0.001, Math.min(maxT, t));
}

/** 采样为数组，供 WAAPI / CSS linear() 生成。 */
export function sampleSpring(spec, options = {}) {
  const { from = 0, to = 1, initialVelocity = 0, duration, steps = 0, epsilon = 0.001 } = options;
  const res = stepResponse(spec, { from, to, initialVelocity });
  const total = duration ?? res.settleTime;
  const n = steps > 0 ? steps : Math.max(8, Math.round(total * 60));
  const points = [];
  for (let i = 0; i <= n; i++) {
    const t = (total * i) / n;
    points.push({ t, progress: i === n ? 1 : (res.valueAt(t) - from) / (to - from) });
  }
  return { duration: total, points };
}

function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return '0';
  return String(Number(value.toFixed(digits)));
}

/** 生成 CSS linear(...) 缓动函数（用于非手势的声明式过渡）。 */
export function toCssLinear(spec, options = {}) {
  const { points } = sampleSpring(spec, { from: 0, to: 1, ...options });
  const last = points.length - 1;
  const parts = points.map((p, i) => {
    if (i === 0) return '0';
    if (i === last) return '1';
    const ms = Math.round(p.t * 1000);
    return `${formatNumber(p.progress)} ${(p.t * 100).toFixed(2)}%`;
  });
  void last;
  return `linear(${parts.join(', ')})`;
}

/** 时间线工具：在 start 之后延迟，给动效引擎 / 测试使用。 */
export function tweenSpec(durationMs, easing = 'linear') {
  return Object.freeze({ type: 'tween', durationMs: Math.max(0, Number(durationMs) || 0), easing });
}

/** 读取环境减少动态偏好（浏览器守卫；Node 上恒为 false）。 */
export function prefersReducedMotion() {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** 由「性格 + 设置 + 系统」决定最终 data-motion 值。 */
export function resolveMotionCharacter({ setting = 'smooth', systemReduced = false } = {}) {
  if (systemReduced || setting === 'reduced' || !MOTION_CHARACTERS.includes(setting)) {
    return 'reduced';
  }
  return setting;
}
