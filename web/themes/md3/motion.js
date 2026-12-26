// Rad Music - Material 3 动效令牌（依据 Android-MD3-Knowledge-base / m3.material.io，核验 2026-11-16）
//  * Expressive / Standard 两套官方 MotionScheme 的 12 组 (dampingRatio, stiffness)。
//  * smooth 性格默认使用 Standard；expressive 性格使用 Expressive。
//  * 页面转场仍使用官方 legacy easing + duration 表（M3 标注为尚未迁移到弹簧）。

const effects = Object.freeze({
  fast: Object.freeze({ dampingRatio: 1.0, stiffness: 3800 }),
  default: Object.freeze({ dampingRatio: 1.0, stiffness: 1600 }),
  slow: Object.freeze({ dampingRatio: 1.0, stiffness: 800 }),
});

export const MD3_SCHEMES = Object.freeze({
  expressive: Object.freeze({
    spatial: Object.freeze({
      fast: Object.freeze({ dampingRatio: 0.6, stiffness: 800 }),
      default: Object.freeze({ dampingRatio: 0.8, stiffness: 380 }),
      slow: Object.freeze({ dampingRatio: 0.8, stiffness: 200 }),
    }),
    effects,
    // 官方 Web 等效曲线（只为不支持弹簧 / linear() 的浏览器兜底）
    webCurves: Object.freeze({
      'spatial.fast': Object.freeze({ cubic: [0.42, 1.67, 0.21, 0.9], durationMs: 350 }),
      'spatial.default': Object.freeze({ cubic: [0.38, 1.21, 0.22, 1.0], durationMs: 500 }),
      'spatial.slow': Object.freeze({ cubic: [0.39, 1.29, 0.35, 0.98], durationMs: 650 }),
      'effects.fast': Object.freeze({ cubic: [0.31, 0.94, 0.34, 1.0], durationMs: 150 }),
      'effects.default': Object.freeze({ cubic: [0.34, 0.8, 0.34, 1.0], durationMs: 200 }),
      'effects.slow': Object.freeze({ cubic: [0.34, 0.88, 0.34, 1.0], durationMs: 300 }),
    }),
  }),
  standard: Object.freeze({
    spatial: Object.freeze({
      fast: Object.freeze({ dampingRatio: 0.9, stiffness: 1400 }),
      default: Object.freeze({ dampingRatio: 0.9, stiffness: 700 }),
      slow: Object.freeze({ dampingRatio: 0.9, stiffness: 300 }),
    }),
    effects,
    webCurves: Object.freeze({
      'spatial.fast': Object.freeze({ cubic: [0.27, 1.06, 0.18, 1.0], durationMs: 350 }),
      'spatial.default': Object.freeze({ cubic: [0.27, 1.06, 0.18, 1.0], durationMs: 500 }),
      'spatial.slow': Object.freeze({ cubic: [0.27, 1.06, 0.18, 1.0], durationMs: 750 }),
      'effects.fast': Object.freeze({ cubic: [0.31, 0.94, 0.34, 1.0], durationMs: 150 }),
      'effects.default': Object.freeze({ cubic: [0.34, 0.8, 0.34, 1.0], durationMs: 200 }),
      'effects.slow': Object.freeze({ cubic: [0.34, 0.88, 0.34, 1.0], durationMs: 300 }),
    }),
  }),
});

// 旧 easing + duration（M3 页面转场仍在使用）
export const MD3_EASING = Object.freeze({
  emphasized: Object.freeze({ android: 'pathInterpolator(M 0,0 C 0.05,0 0.133333,0.06 0.166666,0.4 C 0.208333,0.82 0.25,1 1,1)', css: null }),
  'emphasized.decelerate': Object.freeze({ cubic: [0.05, 0.7, 0.1, 1.0], css: 'cubic-bezier(0.05, 0.7, 0.1, 1.0)' }),
  'emphasized.accelerate': Object.freeze({ cubic: [0.3, 0, 0.8, 0.15], css: 'cubic-bezier(0.3, 0.0, 0.8, 0.15)' }),
  standard: Object.freeze({ cubic: [0.2, 0, 0, 1.0], css: 'cubic-bezier(0.2, 0.0, 0, 1.0)' }),
  'standard.decelerate': Object.freeze({ cubic: [0, 0, 0, 1.0], css: 'cubic-bezier(0, 0, 0, 1)' }),
  'standard.accelerate': Object.freeze({ cubic: [0.3, 0, 1, 1.0], css: 'cubic-bezier(0.3, 0, 1, 1)' }),
});

export const MD3_DURATION_MS = Object.freeze({
  short1: 50, short2: 100, short3: 150, short4: 200,
  medium1: 250, medium2: 300, medium3: 350, medium4: 400,
  long1: 450, long2: 500, long3: 550, long4: 600,
  'extra-long1': 700, 'extra-long2': 800, 'extra-long3': 900, 'extra-long4': 1000,
});

/** 按动效性格选择 scheme：smooth → standard，expressive → expressive。 */
export function md3SchemeFor(character = 'smooth') {
  return character === 'expressive' ? MD3_SCHEMES.expressive : MD3_SCHEMES.standard;
}

/** 取某一语义弹簧：family = spatial|effects，speed = fast|default|slow。 */
export function md3Spring(family, speed = 'default', character = 'smooth') {
  const scheme = md3SchemeFor(character);
  const spec = scheme[family] && scheme[family][speed];
  if (!spec) throw new RangeError(`unknown MD3 spring: ${family}.${speed}`);
  return spec;
}

/** M3 顶部级切换用纯淡入淡出；普通进入 400ms、退出 200ms。 */
export const MD3_TRANSITION = Object.freeze({
  topLevel: Object.freeze({ durationMs: 200, easing: 'standard' }),
  enter: Object.freeze({ durationMs: 400, easing: 'emphasized.decelerate' }),
  exit: Object.freeze({ durationMs: 200, easing: 'emphasized.accelerate' }),
});

export default {
  id: 'md3',
  schemes: MD3_SCHEMES,
  easing: MD3_EASING,
  durations: MD3_DURATION_MS,
  transitions: MD3_TRANSITION,
  schemeFor: md3SchemeFor,
  spring: md3Spring,
};
