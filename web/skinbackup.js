// Rad Music - 皮肤自动备份（把自定义外观存成 .rsk 落到本机曲库目录）
//
// 为什么落到磁盘而不是 localStorage：一张壁纸就一两 MB，浏览器配额撑不住几份；
// 而且用户真正的诉求是「改崩了能找回来」，文件在 <曲库>/skins/ 下更符合直觉，
// 还能直接发给别人。
//
// 两件事分开做：
//   * 当前外观：每次改动落一份带时间戳的「自动备份-…rsk」，保留最近 12 份；
//   * 皮肤栏里的每一套皮肤：落一份固定的「皮肤-<名字>.rsk」（新内容覆盖旧文件）。
//     以前只备份「当前外观」，皮肤栏里另外 7 套从来没进过磁盘 —— 换设备恢复时只剩一套。
// 动态壁纸（视频 / GIF）本身也要进包：只记地址的话，换设备 / 曲库清理后就是 404。
import { API_BASE, api, toast } from './api.js';
import { normalizeAppearance, appearanceImage, backgroundKind, readLocalBg } from './appearance.js';
import { buildSkinFile, safeFileName } from './skinfile.js';
import { listSkins, skinFilePayload } from './skins.js';
import { revealInFolder } from './reveal.js';

const LAST_KEY = 'radmusic.backup.key';
const SKIN_KEYS = 'radmusic.backup.skins';
const AUTHOR_KEY = 'radmusic.skinAuthor';
const MEDIA_MAX_BYTES = 64 * 1024 * 1024;

let timer = null;
let pending = null;
let running = false;
let galleryTask = null;

export function getAuthor() {
  try {
    return localStorage.getItem(AUTHOR_KEY) || '';
  } catch (error) {
    return '';
  }
}

export function setAuthor(value) {
  try {
    const text = String(value || '').trim();
    if (text) localStorage.setItem(AUTHOR_KEY, text);
    else localStorage.removeItem(AUTHOR_KEY);
  } catch (error) {
    /* ignore */
  }
}

// 外观指纹：主题/明暗/所有外观字段 + 壁纸内容（用长度 + 尾段做粗指纹，够区分不同图）
function fingerprint(settings, imageDataUrl) {
  const ap = normalizeAppearance(settings.appearance);
  const bg = String(imageDataUrl || '');
  return [
    settings.theme || '',
    settings.color_scheme || '',
    JSON.stringify(ap),
    bg.length,
    bg.slice(-80)
  ].join('|');
}

function readSkinKeys() {
  try {
    const raw = localStorage.getItem(SKIN_KEYS);
    const value = raw ? JSON.parse(raw) : {};
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    return {};
  }
}

function writeSkinKeys(map) {
  try {
    localStorage.setItem(SKIN_KEYS, JSON.stringify(map));
  } catch (error) {
    /* 配额满：下次会重跑一遍，不影响正确性 */
  }
}

function skinFingerprint(skin) {
  return [
    skin.name || '',
    skin.author || '',
    skin.updated || 0,
    JSON.stringify(skin.appearance || {}),
    String(skin.wallpaper || '').length
  ].join('|');
}

function stampName() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return '自动备份-' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
    '-' + pad(now.getHours()) + pad(now.getMinutes()) + '.rsk';
}

function skinAppearance(ap, imageDataUrl) {
  return Object.assign({}, ap, {
    bg_image: imageDataUrl ? '' : ap.bg_image,
    bg_use_local: !!imageDataUrl
  });
}

/**
 * 把动态壁纸（视频 / GIF）本身取回来打进皮肤包。
 * @returns {Promise<{bytes?: Uint8Array, mime?: string, error?: string}|null>}
 */
async function packMedia(appearance) {
  const ap = normalizeAppearance(appearance);
  const url = appearanceImage(ap);
  const kind = backgroundKind(url, ap.bg_media);
  if (kind !== 'video' && kind !== 'gif') return null;
  if (!url) return null;
  if (/^data:/i.test(url)) return {error: '壁纸存在本机 data 地址里，没有可打包的文件'};
  try {
    const response = await fetch(url, {cache: 'force-cache'});
    if (!response.ok) return {error: '取壁纸失败（HTTP ' + response.status + '）'};
    const blob = await response.blob();
    if (!blob.size) return {error: '壁纸文件是空的'};
    if (blob.size > MEDIA_MAX_BYTES) return {error: '壁纸超过 64 MB'};
    const mime = blob.type || (kind === 'video' ? 'video/mp4' : 'image/gif');
    return {bytes: new Uint8Array(await blob.arrayBuffer()), mime};
  } catch (error) {
    return {error: '取壁纸失败：' + String((error && error.message) || error)};
  }
}

async function uploadBackup(bytes, filename) {
  const result = await api('POST', '/music/skin/backup?filename=' + encodeURIComponent(filename), bytes);
  return result.code === 0 ? (result.data || {}) : {error: result.message || '备份失败'};
}

/**
 * 生成并上传一份「当前外观」的 .rsk 备份。
 * @returns {Promise<{ok: boolean, skipped?: boolean, name?: string, dir?: string, at?: number, error?: string}>}
 */
export async function backupNow(settings, {name = '', force = false} = {}) {
  // 皮肤栏的备份与「当前外观是否开启」无关：只存了皮肤、平时用主题的用户也要有分皮肤备份。
  scheduleGalleryBackup(false);
  if (!settings) return {ok: false, error: '设置还没加载好'};
  const ap = normalizeAppearance(settings.appearance);
  if (!ap.enabled) return {ok: false, skipped: true, error: '没有开启自定义外观，不需要备份'};
  const imageDataUrl = readLocalBg() || (/^data:/.test(ap.bg_image) ? ap.bg_image : '');
  const key = fingerprint(settings, imageDataUrl);
  if (!force) {
    try {
      if (localStorage.getItem(LAST_KEY) === key) return {ok: true, skipped: true};
    } catch (error) {
      /* ignore */
    }
  }
  const fileName = name || stampName();
  let bytes;
  try {
    // 动态壁纸必须打进包：只记 /music/wallpaper/xxx.mp4 的话，换设备后皮肤只剩配色
    const media = await packMedia(ap);
    bytes = await buildSkinFile({
      name: fileName.replace(/\.rsk$/i, ''),
      author: getAuthor(),
      theme: settings.theme || 'custom',
      colorScheme: settings.color_scheme || 'dark',
      appearance: skinAppearance(ap, imageDataUrl),
      imageDataUrl,
      mediaBytes: media && media.bytes ? media.bytes : null,
      mediaMime: media && media.mime ? media.mime : ''
    });
  } catch (error) {
    return {ok: false, error: String((error && error.message) || error)};
  }
  const saved = await uploadBackup(bytes, fileName);
  if (saved.error) return {ok: false, error: saved.error};
  try {
    localStorage.setItem(LAST_KEY, key);
  } catch (error) {
    /* ignore */
  }
  // 当前外观落盘后，顺带把皮肤栏里改过的皮肤各存一份
  scheduleGalleryBackup(false);
  return Object.assign({ok: true}, saved);
}

// 同一时间只跑一条皮肤栏备份：backupNow 会自动排一次，用户点「导出备份」时
// flushSkinsForBackup 又会 force 一次，重复并发上传同一套皮肤没有意义。
function scheduleGalleryBackup(force) {
  if (galleryTask) return galleryTask;
  galleryTask = backupGallerySkins({force}).catch(() => ({ok: false, count: 0, errors: []}))
    .finally(() => { galleryTask = null; });
  return galleryTask;
}

/**
 * 皮肤栏 → 每套皮肤一份 .rsk（固定文件名，新内容覆盖旧文件）。
 * 只处理自上次备份后 updated / 内容变过的条目；force 时全部重做。
 * @returns {Promise<{ok: boolean, count: number, errors: string[]}>}
 */
export async function backupGallerySkins({force = false} = {}) {
  const skins = listSkins();
  if (!skins.length) return {ok: true, count: 0, errors: []};
  const known = readSkinKeys();
  const errors = [];
  let count = 0;
  for (const skin of skins) {
    const signature = skinFingerprint(skin);
    if (!force && known[skin.id] === signature) continue;
    try {
      const payload = skinFilePayload(skin);
      const media = await packMedia(payload.appearance);
      const bytes = await buildSkinFile(Object.assign({}, payload, {
        name: skin.name,
        author: skin.author || getAuthor(),
        coverDataUrl: skin.thumb || payload.imageDataUrl,
        mediaBytes: media && media.bytes ? media.bytes : null,
        mediaMime: media && media.mime ? media.mime : ''
      }));
      const filename = '皮肤-' + safeFileName(skin.name) + '.rsk';
      const saved = await uploadBackup(bytes, filename);
      if (saved.error) {
        errors.push(skin.name + '：' + saved.error);
        continue;
      }
      known[skin.id] = signature;
      writeSkinKeys(known);
      ++count;
    } catch (error) {
      errors.push(skin.name + '：' + String((error && error.message) || error));
    }
  }
  return {ok: errors.length === 0, count, errors};
}

/**
 * 导出「数据备份」前调用：把皮肤栏与当前外观都落到 <曲库>/skins/，
 * 服务端的 skins 类别才有东西可打包（皮肤本体在 localStorage，服务端看不到）。
 * @returns {Promise<{count: number, errors: string[]}>}
 */
export async function flushSkinsForBackup(settings) {
  const errors = [];
  let count = 0;
  // 先起皮肤栏备份（force），backupNow 里的自动排队会复用同一个任务，避免重复上传
  const galleryPromise = scheduleGalleryBackup(true);
  if (settings) {
    const saved = await backupNow(settings, {force: true});
    if (saved.ok) ++count;
    else if (saved.error) errors.push('当前外观：' + saved.error);
  }
  const gallery = await galleryPromise;
  count += gallery.count;
  errors.push(...gallery.errors);
  return {count, errors};
}

// 外观变了就排一次备份（默认 6 秒后），拖动滑块期间的中间状态不会各存一份
export function queueAutoBackup(settings, delay = 6000) {
  if (!settings) return;
  pending = settings;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const snapshot = pending;
    pending = null;
    if (running || !snapshot) return;
    running = true;
    backupNow(snapshot).catch(() => {}).finally(() => { running = false; });
  }, delay);
}

export function cancelAutoBackup() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  pending = null;
}

export async function listBackups() {
  const result = await api('GET', '/music/skin/backups');
  if (result.code !== 0) return {ok: false, items: [], error: result.message || '读取备份列表失败'};
  const data = result.data || {};
  return {ok: true, items: Array.isArray(data.items) ? data.items : [], dir: data.dir || '', keep: Number(data.keep) || 0};
}

export async function readBackup(name) {
  const response = await fetch(API_BASE + '/music/skin/backup?name=' + encodeURIComponent(name));
  if (!response.ok) throw new Error('读取备份失败（HTTP ' + response.status + '）');
  return new Uint8Array(await response.arrayBuffer());
}

export async function deleteBackup(name) {
  const result = await api('POST', '/music/skin/backups', {action: 'delete', name});
  return result.code === 0;
}

export async function openBackupFolder() {
  const list = await listBackups();
  if (!list.ok) {
    toast(list.error || '读取备份列表失败', 'error');
    return false;
  }
  if (!list.dir) {
    toast('备份目录还没生成', 'error');
    return false;
  }
  return revealInFolder(list.dir, '已打开备份目录');
}
