// Rad Music - Miuix 玻璃动效令牌
// 数值逐项来自官方源码 compose-miuix-ui/miuix：
//   miuix-glass/.../GlassMotion.kt（2026-12-26 读取）
//   miuix-glass/.../GlassNavigationRail.kt / NavigationRailInteraction.kt
//   miuix-glass/.../GlassPress.kt
// 说明：源码以 Folme (damping, response 秒) 表示弹簧；stiffness = (2π / response)²。
// 文档：docs/frontend-redesign-spec.md §5.2 / §6.3.5。

import { springFromResponse } from '../../ui/motion.js';

/** GlassMotion.kt 原始 (damping, response) 表 */
export const GLASS_MOTION_RAW = Object.freeze({
  navIndicator: [0.7, 0.4],
  navIndicatorTrail: [0.75, 0.5],
  navDragFollow: [1.0, 0.15],
  navPressEnter: [1.0, 0.2],
  navPressExit: [0.95, 0.35],
  popupPressExit: [1.0, 0.15],
  navShowHide: [1.0, 0.3],
  default: [0.95, 0.35],
  secondaryPopupEnter: [0.95, 0.35],
  secondaryPopupExit: [0.95, 0.2],
  barExpand: [1.0, 0.3],
  barCollapse: [1.0, 0.15],
  barTrack: [1.0, 0.6],
  popupEnter: [0.8, 0.28],
  popupExit: [0.95, 0.2],
  dialogEnter: [0.95, 0.35],
  dialogExit: [0.95, 0.15],
  pressDown: [0.99, 0.15],
  pressUp: [0.99, 0.3],
  scaleIn: [0.6, 0.35],
  scaleOut: [0.75, 0.2],
  popupMorph: [0.82, 0.33],
  transformBoundsEnter: [0.8, 0.4],
  transformBoundsExit: [0.8, 0.28],
  transformCenterEnter: [0.8, 0.25],
  transformCenterExit: [0.8, 0.4],
  arcBoundsEnter: [0.8, 0.35],
  arcBoundsExit: [0.8, 0.22],
  arcPositionEnter: [0.8, 0.22],
  arcPositionExit: [0.8, 0.35],
});

/** 弹簧规范化表：dampingRatio / stiffness / mass */
export const GLASS_MOTION = Object.freeze(
  Object.fromEntries(
    Object.entries(GLASS_MOTION_RAW).map(([name, [damping, response]]) => [name, springFromResponse(damping, response)])
  )
);

/** 线性 / 曲线 tween（透明度绝不用弹簧） */
export const GLASS_TWEENS = Object.freeze({
  headerBandFadeMs: 100,      // Linear
  topBarButtonFloatMs: 350,   // Linear
  navContentMs: 150,          // cubic-bezier(0.33, 0, 0.67, 1)
  navContentEasing: 'cubic-bezier(0.33, 0, 0.67, 1)',
  fadeInMs: 80,
  fadeOutMs: 150,
  popupMorphFadeInMs: 200,
  popupMorphFadeOutMs: 150,
  popupMorphBlurMs: 200,
  transformMaterialMs: 80,
  transformMaterialDelayMs: 50,
  arcFadeInMs: 50,
  arcFadeOutMs: 200,
  arcBlurOutMs: 200,
});

/** 尺度 / 模糊 / 几何常量 */
export const GLASS_CONSTANTS = Object.freeze({
  pressInsetDp: 10,
  pressScaleMin: 0.9,
  navHideScale: 0.6,
  navHideBlurDp: 18,
  navShowDelayMs: 100,
  popupEnterScale: 0.2,
  popupExitScale: 0.5,
  transformBlurPx: 50,
  popupStartWidth: 0.15,
  popupStartRatio: 0.2,
  popupStartCornerDp: 4,
  popupMorphBlurPx: 40,
  arcStartWidth: 0.69,
  arcStartRatio: 0.2,
  arcExitBlurDp: 30,
  arcVisibleFraction: 0.1,
});

/** GlassPress.kt：按下缩放 = max((短边 - 10dp)/短边, 0.9) */
export function glassPressScale(shorterSidePx, density = 1) {
  if (!(shorterSidePx > 0)) return 1;
  return Math.max((shorterSidePx - GLASS_CONSTANTS.pressInsetDp * density) / shorterSidePx, GLASS_CONSTANTS.pressScaleMin);
}

// 导航侧栏形变（GlassNavigationRail.kt）
export const RAIL_MORPH = Object.freeze({
  durationMs: 300,
  easingCubic: Object.freeze([0.4, 0, 0.2, 1]),
  easingCss: 'cubic-bezier(0.4, 0, 0.2, 1)',
  rebound: Object.freeze({ dampingRatio: 0.8, stiffness: 200 }),
  iconEnterMs: 200,
  iconExitMs: 120,
  expandedTopHz: 26.75,
  collapsedTopHz: 21.5,
  rowDamping: 0.97,
  rowPositionAttenuation: 0.03,
  height: Object.freeze({
    expanded: Object.freeze({ dampingRatio: 0.83, stiffness: 220 }),
    collapsed: Object.freeze({ dampingRatio: 0.97, stiffness: 462.25 }),
  }),
  expandedWidthDp: 250,
  collapsedHeightDp: 44,
  collapsedTopDp: 4,
  marginDp: 12,
});

/** 行弹簧频率 = (展开 26.75 / 折叠 21.5) / (1 + 0.03·position)，stiffness = frequency² */
export function railRowSpring(position = 0, expanded = true) {
  const base = expanded ? RAIL_MORPH.expandedTopHz : RAIL_MORPH.collapsedTopHz;
  const frequency = base / (1 + RAIL_MORPH.rowPositionAttenuation * Math.max(0, position));
  return Object.freeze({ dampingRatio: RAIL_MORPH.rowDamping, stiffness: frequency * frequency, mass: 1 });
}

export function railHeightSpring(expanded = true) {
  return expanded ? RAIL_MORPH.height.expanded : RAIL_MORPH.height.collapsed;
}

/** 侧栏折叠态胶囊拖拽选择（与 GlassNavigationBar 相同的交互） */
export function glassSpring(name) {
  const spec = GLASS_MOTION[name];
  if (!spec) throw new RangeError(`unknown GlassMotion token: ${name}`);
  return spec;
}

export default {
  id: 'miuix',
  raw: GLASS_MOTION_RAW,
  springs: GLASS_MOTION,
  tweens: GLASS_TWEENS,
  constants: GLASS_CONSTANTS,
  rail: RAIL_MORPH,
  spring: glassSpring,
  railRowSpring,
  railHeightSpring,
  pressScale: glassPressScale,
};
