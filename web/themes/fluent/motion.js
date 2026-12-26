// Rad Music - Fluent 2 动效令牌
// 数值逐项来自 @fluentui/tokens（packages/tokens/src/global/{durations,curves}.ts，2026-12-26 读取）
// Fluent 只使用 duration + curve，无弹簧；smooth 性格下原样使用。

export const FLUENT_DURATIONS_MS = Object.freeze({
  durationUltraFast: 50,
  durationFaster: 100,
  durationFast: 150,
  durationNormal: 200,
  durationGentle: 250,
  durationSlow: 300,
  durationSlower: 400,
  durationUltraSlow: 500,
});

export const FLUENT_CURVES = Object.freeze({
  curveAccelerateMax: Object.freeze({ cubic: [0.9, 0.1, 1, 0.2], css: 'cubic-bezier(0.9, 0.1, 1, 0.2)' }),
  curveAccelerateMid: Object.freeze({ cubic: [1, 0, 1, 1], css: 'cubic-bezier(1, 0, 1, 1)' }),
  curveAccelerateMin: Object.freeze({ cubic: [0.8, 0, 0.78, 1], css: 'cubic-bezier(0.8, 0, 0.78, 1)' }),
  curveDecelerateMax: Object.freeze({ cubic: [0.1, 0.9, 0.2, 1], css: 'cubic-bezier(0.1, 0.9, 0.2, 1)' }),
  curveDecelerateMid: Object.freeze({ cubic: [0, 0, 0, 1], css: 'cubic-bezier(0, 0, 0, 1)' }),
  curveDecelerateMin: Object.freeze({ cubic: [0.33, 0, 0.1, 1], css: 'cubic-bezier(0.33, 0, 0.1, 1)' }),
  curveEasyEaseMax: Object.freeze({ cubic: [0.8, 0, 0.2, 1], css: 'cubic-bezier(0.8, 0, 0.2, 1)' }),
  curveEasyEase: Object.freeze({ cubic: [0.33, 0, 0.67, 1], css: 'cubic-bezier(0.33, 0, 0.67, 1)' }),
  curveLinear: Object.freeze({ cubic: [0, 0, 1, 1], css: 'cubic-bezier(0, 0, 1, 1)' }),
});

/**
 * 语义映射（⚠️ 推断：Fluent 站点未给逐组件时长表，按官方 duration / curve 语义与
 * Windows Motion 用途表整理，见 docs/frontend-redesign-spec.md §5.3）。
 */
export const FLUENT_MAPPING = Object.freeze({
  press: Object.freeze({ duration: 'durationUltraFast', curve: 'curveEasyEase' }),
  hover: Object.freeze({ duration: 'durationFaster', curve: 'curveEasyEase' }),
  enterFlyout: Object.freeze({ duration: 'durationFast', curve: 'curveDecelerateMid' }),
  exitFlyout: Object.freeze({ duration: 'durationFaster', curve: 'curveAccelerateMid' }),
  enterDialog: Object.freeze({ duration: 'durationNormal', curve: 'curveDecelerateMid' }),
  exitDialog: Object.freeze({ duration: 'durationFast', curve: 'curveAccelerateMid' }),
  openDrawer: Object.freeze({ duration: 'durationGentle', curve: 'curveDecelerateMid' }),
  closeDrawer: Object.freeze({ duration: 'durationNormal', curve: 'curveAccelerateMid' }),
  topLevelFade: Object.freeze({ duration: 'durationNormal', curve: 'curveDecelerateMid' }),
  themeFade: Object.freeze({ duration: 'durationNormal', curve: 'curveEasyEase' }),
});

export function fluentTransition(semantic) {
  const entry = FLUENT_MAPPING[semantic];
  if (!entry) throw new RangeError(`unknown Fluent motion semantic: ${semantic}`);
  return Object.freeze({
    durationMs: FLUENT_DURATIONS_MS[entry.duration],
    curve: FLUENT_CURVES[entry.curve].css,
    cubic: FLUENT_CURVES[entry.curve].cubic,
  });
}

export default {
  id: 'fluent',
  durations: FLUENT_DURATIONS_MS,
  curves: FLUENT_CURVES,
  mapping: FLUENT_MAPPING,
  transition: fluentTransition,
};
