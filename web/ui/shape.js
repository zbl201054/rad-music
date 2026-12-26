// Rad Music - 形状过渡工具（P0：能力探测 + 基础形状令牌；DOM 变换函数在 P1/P3 逐步补齐）
// 设计依据：docs/frontend-redesign-spec.md §4.7.3
//  * corner-shape / superellipse 属于渐进增强（Chrome / Edge 139+），不支持时回退普通圆角。
//  * 所有形状过渡只改 transform / opacity / clip-path / 圆角，不逐帧改尺寸布局。

export const SHAPE_TOKENS = Object.freeze({
  // 文档 §4.7.4
  smoothEasing: 'cubic-bezier(0.32, 0.72, 0, 1)',
  enterMs: 320,
  exitMs: 220,
  pressMs: 120,
  // Miuix 连续圆角：GlassDefaults.Smoothing = 1f
  miuixContinuous: Object.freeze({ cornerShape: 'squircle', superellipse: 2 }),
  // 圆角插值范围（用于按压 / 抽屉 / 卡片展开）
  pressScale: 0.97,
});

/** 运行时能力探测；env 可注入以便单测。 */
export function detectShapeCapabilities(env = globalThis) {
  const css = env && env.CSS && typeof env.CSS.supports === 'function' ? env.CSS.supports.bind(env.CSS) : null;
  const doc = env && env.document;
  const has = (prop, value) => {
    try {
      return !!(css && css(prop, value));
    } catch {
      return false;
    }
  };
  return Object.freeze({
    cornerShape: has('corner-shape', 'squircle'),
    superellipse: has('corner-shape', 'superellipse(2)'),
    borderShape: has('border-shape', 'inset(0 round 8px)'),
    shapeFunction: has('clip-path', 'shape(from 0 0, line to 100% 100%)'),
    linearEasing: has('transition-timing-function', 'linear(0, 0.5 50%, 1)'),
    viewTransitions: !!(doc && typeof doc.startViewTransition === 'function'),
    backdropFilter: has('backdrop-filter', 'blur(1px)') || has('-webkit-backdrop-filter', 'blur(1px)'),
    containerQueries: has('container-type', 'inline-size'),
  });
}

/** 生成 corner-shape 声明值：开启且支持时用超椭圆，否则回退空字符串（普通圆角）。 */
export function cornerShapeValue({ enabled = true, k = 2, capabilities } = {}) {
  const caps = capabilities || (typeof globalThis !== 'undefined' ? detectShapeCapabilities() : { cornerShape: false });
  if (!enabled || !caps.cornerShape) return '';
  // squircle 等价于 superellipse(2)，自定义 k 时用 superellipse(k)
  return k === 2 ? 'squircle' : `superellipse(${k})`;
}

/** 在浏览器中给元素开关连续圆角（无 DOM 环境时为空操作）。 */
export function applyCornerShape(el, { enabled = true, k = 2 } = {}) {
  if (!el || !el.style) return false;
  const value = cornerShapeValue({ enabled, k });
  if (el.style.cornerShape !== undefined) el.style.cornerShape = value;
  else if (value) el.style.setProperty('corner-shape', value);
  else el.style.removeProperty('corner-shape');
  return !!value;
}

/**
 * 供 P1/P3 使用的占位签名：FLIP 容器形变（morphRect）。
 * 当前版本只做环境守卫并返回说明；真实动画实现随外壳 / 主页组件一起落地。
 */
export function morphRect() {
  if (typeof document === 'undefined') return null;
  throw new Error('shape.morphRect is scheduled for P1/P3; see docs/frontend-redesign-spec.md §4.7.3');
}
