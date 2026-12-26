// Day / Night 切换按钮（移植自 github.com/Xiumuzaidiao/Day-night-toggle-button 1.0）
// 180×70 的「太阳/月亮 + 云 + 星星」圆形拨动开关，用于设置 → 外观 → 明暗模式。
// 这里负责生成 DOM、状态切换（data-night）、星星闪烁与云朵漂浮定时器，以及键盘 / 无障碍。

function reducedMotion() {
  if (typeof document === 'undefined') return false;
  const html = document.documentElement;
  if (html && html.dataset && html.dataset.motion === 'reduced') return true;
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function puffsHtml(count = 6) {
  let out = '';
  for (let i = 0; i < count; i++) out += '<div class="dnt-puff"></div>';
  return out;
}

function starsHtml() {
  const sizes = ['big', 'big', 'medium', 'medium', 'medium', 'small', 'small', 'small', 'small', 'small', 'small'];
  return sizes.map((size) =>
    '<div class="dnt-star ' + size + '">' +
      '<div class="dnt-star-part"></div><div class="dnt-star-part"></div>' +
      '<div class="dnt-star-part"></div><div class="dnt-star-part"></div>' +
    '</div>').join('');
}

function toggleMarkup() {
  return '<div class="dnt-scale">' +
    '<div class="dnt" role="switch" aria-checked="false" aria-label="切换深色 / 浅色模式" tabindex="0" data-night="0">' +
      '<div class="dnt-aura a1"></div><div class="dnt-aura a2"></div><div class="dnt-aura a3"></div>' +
      '<div class="dnt-btn">' +
        '<div class="dnt-moon"></div><div class="dnt-moon"></div><div class="dnt-moon"></div>' +
      '</div>' +
      '<div class="dnt-cloud">' + puffsHtml() + '</div>' +
      '<div class="dnt-cloud-ghost">' + puffsHtml() + '</div>' +
      '<div class="dnt-stars">' + starsHtml() + '</div>' +
    '</div>' +
  '</div>';
}

/**
 * 在 host 里挂载明暗切换按钮。
 * @param {HTMLElement} host 容器
 * @param {object} opts
 * @param {boolean} [opts.dark] 当前是否深色（夜间）状态
 * @param {boolean} [opts.disabled] 是否禁用（例如自定义外观接管明暗时）
 * @param {(dark: boolean) => void} [opts.onChange]
 * @returns {{ setDark: (dark: boolean) => void, destroy: () => void }}
 */
export function mountDayNightToggle(host, { dark = true, disabled = false, onChange = null, label = '' } = {}) {
  if (!host) return { setDark() {}, destroy() {} };
  host.innerHTML = toggleMarkup();
  const root = host.querySelector('.dnt');
  const timers = new Set();
  const intervals = new Set();
  let destroyed = false;

  if (label) root.setAttribute('aria-label', label);
  root.classList.toggle('is-disabled', !!disabled);
  root.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  root.setAttribute('tabindex', disabled ? '-1' : '0');

  function apply(nextDark) {
    root.dataset.night = nextDark ? '1' : '0';
    root.setAttribute('aria-checked', nextDark ? 'true' : 'false');
  }
  apply(!!dark);

  function later(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!destroyed) fn();
    }, ms);
    timers.add(id);
    return id;
  }

  // 点击切换：原版的 0.5s 点击冷却（冷却期内不触发悬停微移）
  function toggle() {
    if (disabled || destroyed) return;
    const next = root.dataset.night !== '1';
    root.classList.add('is-clicked');
    later(() => root.classList.remove('is-clicked'), 300);
    apply(next);
    if (typeof onChange === 'function') {
      try { onChange(next); } catch (error) { /* 调用方的保存异常不影响切换动画 */ }
    }
  }

  const onClick = (event) => { event.preventDefault(); toggle(); };
  const onKeyDown = (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    toggle();
  };
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKeyDown);

  // 星星轮流闪烁（原版节奏：0.5s 缩放 + 2s 间隔，顺序随机）
  const stars = Array.from(root.querySelectorAll('.dnt-star'));
  for (let i = stars.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [stars[i], stars[j]] = [stars[j], stars[i]];
  }
  function twinkleRound() {
    if (destroyed || !root.isConnected) return;
    if (reducedMotion()) { later(twinkleRound, 2000); return; }
    stars.forEach((star, index) => {
      later(() => {
        if (!star.isConnected) return;
        star.classList.add('twinkle');
        later(() => star.classList.remove('twinkle'), 300);
      }, index * 1900);
    });
    later(twinkleRound, stars.length * 1900 + 1400);
  }
  if (stars.length) later(twinkleRound, 400);

  // 云朵每秒钟随机向 ±2px 漂浮（CSS 过渡 6s 抹平移动）
  const puffs = Array.from(root.querySelectorAll('.dnt-puff'));
  const cloudTimer = setInterval(() => {
    if (destroyed || !root.isConnected) { clearInterval(cloudTimer); intervals.delete(cloudTimer); return; }
    if (reducedMotion()) return;
    puffs.forEach((puff) => {
      const dx = Math.random() < 0.5 ? '2px' : '-2px';
      const dy = Math.random() < 0.5 ? '2px' : '-2px';
      puff.style.transform = 'translate(' + dx + ', ' + dy + ')';
    });
  }, 900);
  intervals.add(cloudTimer);

  return {
    setDark(nextDark) { apply(!!nextDark); },
    destroy() {
      destroyed = true;
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      timers.forEach((id) => clearTimeout(id));
      timers.clear();
      intervals.forEach((id) => clearInterval(id));
      intervals.clear();
    },
  };
}

export default { mountDayNightToggle };
