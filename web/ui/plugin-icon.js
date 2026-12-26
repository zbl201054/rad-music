// Rad Music - 插件侧边栏图标渲染（数据来自 nav-model 的 icon 描述符）
// 解析顺序：svg-inline（已消毒）→ svg-url（取回消毒着色）→ img → 默认主题图标 plugin。
import { icon as hostIcon } from '../icons.js';
import { sanitizeSvgMarkup, DEFAULT_PLUGIN_ICON } from '../core/nav-model.js';

function defaultMarkup(size) {
  return hostIcon(DEFAULT_PLUGIN_ICON, size);
}

function escapeAttr(value) {
  return String(value == null ? '' : value).replace(/[&"<>]/g, (ch) => (
    { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[ch]
  ));
}

/** 生成图标容器 HTML；DOM 插入后需调用 hydratePluginIcons(root) 处理异步 / 失败回退。 */
export function pluginIconMarkup(descriptor, size = 19) {
  const desc = descriptor || { kind: 'default', icon: DEFAULT_PLUGIN_ICON };
  const box = (inner) => '<span class="plugin-nav-icon" aria-hidden="true" style="width:' + size + 'px;height:' + size + 'px">' + inner + '</span>';
  if (desc.kind === 'svg-inline' && desc.svg) {
    const safe = sanitizeSvgMarkup(desc.svg);
    if (safe) return box('<span class="plugin-nav-svg">' + safe + '</span>');
    return box(defaultMarkup(size));
  }
  if (desc.kind === 'img' && desc.src) {
    return box('<img src="' + escapeAttr(desc.src) + '" alt="" decoding="async" data-plugin-icon-img="1" />');
  }
  if (desc.kind === 'svg-url' && desc.src) {
    return box('<img src="' + escapeAttr(desc.src) + '" alt="" decoding="async" data-plugin-icon-img="1" data-plugin-svg-url="' + escapeAttr(desc.src) + '" />');
  }
  return box(defaultMarkup(size));
}

/** 处理加载失败回退默认图标 + svg-url 取回消毒内联着色。 */
export function hydratePluginIcons(root) {
  if (!root) return;
  const swapDefault = (img) => {
    const holder = img && img.parentElement;
    if (!holder || holder.dataset.fallbackDone === '1') return;
    holder.dataset.fallbackDone = '1';
    holder.innerHTML = defaultMarkup(19);
  };
  root.querySelectorAll('img[data-plugin-icon-img]').forEach((img) => {
    if (img.dataset.iconBound === '1') return;
    img.dataset.iconBound = '1';
    img.addEventListener('error', () => swapDefault(img));
    const svgUrl = img.getAttribute('data-plugin-svg-url');
    if (!svgUrl) return;
    fetch(svgUrl, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error('icon fetch failed'))))
      .then((text) => {
        const safe = sanitizeSvgMarkup(text);
        if (!safe) throw new Error('invalid svg');
        const holder = img.parentElement;
        if (!holder) return;
        holder.innerHTML = '<span class="plugin-nav-svg">' + safe + '</span>';
      })
      .catch(() => swapDefault(img));
  });
}

export default { pluginIconMarkup, hydratePluginIcons };
