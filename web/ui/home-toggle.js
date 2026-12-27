// 主页布局切换（规整 / 表现力）的 Dock 风格滑动指示块
// 指示块绝对定位在按钮下方，只做 transform + width/height 动画，颜色沿用原 .active 背景色。
let resizeBound = false;

function prefersReducedMotion() {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  try {
    return typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (error) { return false; }
}

function ensureIndicator(toggle) {
  if (!toggle) return null;
  let ind = toggle.querySelector(':scope > .home-layout-indicator');
  if (!ind) {
    ind = document.createElement('span');
    ind.className = 'home-layout-indicator';
    ind.setAttribute('aria-hidden', 'true');
    toggle.insertBefore(ind, toggle.firstChild);
  }
  return ind;
}

function measureTarget(toggle, button) {
  const tr = toggle.getBoundingClientRect();
  const br = button.getBoundingClientRect();
  return {
    x: br.left - tr.left - toggle.clientLeft,
    y: br.top - tr.top - toggle.clientTop,
    width: br.width,
    height: br.height,
  };
}

function measureCurrent(toggle, ind) {
  const tr = toggle.getBoundingClientRect();
  const ir = ind.getBoundingClientRect();
  return {
    x: ir.left - tr.left - toggle.clientLeft,
    y: ir.top - tr.top - toggle.clientTop,
    width: ir.width,
    height: ir.height,
  };
}

function applyRect(ind, rect) {
  ind.style.transform = 'translate3d(' + rect.x + 'px,' + rect.y + 'px,0)';
  ind.style.width = Math.max(0, rect.width) + 'px';
  ind.style.height = Math.max(0, rect.height) + 'px';
  ind.style.opacity = '1';
  ind.dataset.ready = '1';
  ind._rect = rect;
}

function buttonsOf(toggle) {
  return Array.from(toggle.querySelectorAll('[data-home-layout-btn]'));
}

/** 同步 active / aria-pressed 与指示块到当前布局（无动画，用于首次绘制与窗口缩放） */
export function paintHomeLayoutIndicator(toggle, layout = '') {
  if (!toggle) return null;
  const buttons = buttonsOf(toggle);
  const target = buttons.find((b) => (layout ? b.dataset.homeLayoutBtn === layout : b.classList.contains('active')))
    || buttons.find((b) => b.classList.contains('active'));
  buttons.forEach((b) => b.setAttribute('aria-pressed', b === target ? 'true' : 'false'));
  if (!target) return null;
  const ind = ensureIndicator(toggle);
  if (ind.getAnimations) ind.getAnimations().forEach((anim) => anim.cancel());
  const rect = measureTarget(toggle, target);
  applyRect(ind, rect);
  return rect;
}

/**
 * 点击另一项时：立刻切换 active 文案并让指示块平滑滑到目标按钮，
 * 返回在动画结束（或降级为瞬间落位）后 resolve 的 Promise。
 */
export function slideHomeLayoutToggle(toggle, nextLayout) {
  if (!toggle) return Promise.resolve();
  const buttons = buttonsOf(toggle);
  const target = buttons.find((b) => b.dataset.homeLayoutBtn === nextLayout);
  if (!target) return Promise.resolve();
  buttons.forEach((b) => {
    const active = b === target;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const ind = ensureIndicator(toggle);
  const to = measureTarget(toggle, target);
  if (ind.getAnimations) ind.getAnimations().forEach((anim) => anim.cancel());
  if (ind.dataset.ready !== '1' || prefersReducedMotion() || typeof ind.animate !== 'function') {
    applyRect(ind, to);
    return Promise.resolve();
  }
  const from = ind._rect || measureCurrent(toggle, ind);
  applyRect(ind, from);
  const anim = ind.animate([
    {
      transform: 'translate3d(' + from.x + 'px,' + from.y + 'px,0)',
      width: Math.max(0, from.width) + 'px',
      height: Math.max(0, from.height) + 'px',
    },
    {
      transform: 'translate3d(' + to.x + 'px,' + to.y + 'px,0)',
      width: Math.max(0, to.width) + 'px',
      height: Math.max(0, to.height) + 'px',
    },
  ], { duration: 200, easing: 'cubic-bezier(.3, 1.22, .36, 1)', fill: 'none' });
  let finished;
  if (anim.finished && typeof anim.finished.then === 'function') {
    finished = anim.finished.catch(() => { /* 被取消也照常继续 */ });
  } else {
    finished = new Promise((resolve) => {
      anim.onfinish = resolve;
      anim.oncancel = resolve;
    });
  }
  return finished.then(() => {
    if (toggle.isConnected) applyRect(ind, to);
    else ind._rect = to;
  });
}

/**
 * 切换布局内容时用 View Transitions 对 .home-page 做一次淡出上移 / 淡入上浮：
 * 顶部、侧栏、播放栏不参与重影；不支持或减少动效时直接执行 mutator。
 */
export function runHomeLayoutTransition(mutator) {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || typeof mutator !== 'function') return Promise.resolve();
  if (prefersReducedMotion() || typeof doc.startViewTransition !== 'function') {
    try { return Promise.resolve(mutator()); } catch (error) { return Promise.resolve(); }
  }
  const root = doc.documentElement;
  root.classList.add('home-layout-transition');
  let vt;
  try {
    vt = doc.startViewTransition(async () => { await mutator(); });
  } catch (error) {
    root.classList.remove('home-layout-transition');
    try { return Promise.resolve(mutator()); } catch (inner) { return Promise.resolve(); }
  }
  const cleanup = () => root.classList.remove('home-layout-transition');
  return vt.finished.catch(() => {}).then(cleanup);
}

/** 窗口缩放 / 旋屏时重新对齐（无动画）；字体加载完后也补一次 */
export function bindHomeLayoutResize() {
  if (typeof window === 'undefined' || resizeBound) return;
  resizeBound = true;
  window.addEventListener('resize', () => {
    document.querySelectorAll('.home-layout-toggle').forEach((toggle) => paintHomeLayoutIndicator(toggle));
  });
  try {
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(() => {
        document.querySelectorAll('.home-layout-toggle').forEach((toggle) => paintHomeLayoutIndicator(toggle));
      });
    }
  } catch (error) { /* 字体接口不可用忽略 */ }
}

export default { paintHomeLayoutIndicator, slideHomeLayoutToggle, runHomeLayoutTransition, bindHomeLayoutResize };
