// 启动依赖检测（插件所需的 Python 3 运行时）
// 打开应用时先让宿主检测依赖是否安装（GET /music/dependencies），缺失 / 安装失败时
// 回调 onMissing(status)，由界面弹出「是否自动下载依赖」对话框并把插件启动暂缓。
// 安卓用的内置 Java 音源插件不依赖 Python，宿主会回 required=false，不会弹窗。
import { api } from '../api.js';

export async function fetchDependencies() {
  try {
    const result = await api('GET', '/music/dependencies', null, {timeoutMs: 8000});
    if (result && result.code === 0 && result.data) return result.data;
  } catch (error) { /* 老版本服务端没有该接口：当作无需提示 */ }
  return null;
}

export async function installDependency(url = '') {
  try {
    const body = url ? {url} : {};
    const result = await api('POST', '/music/dependencies/install', body, {timeoutMs: 15000});
    return result || null;
  } catch (error) {
    return {code: -1, message: String(error && error.message || error || '请求失败')};
  }
}

export async function cancelDependencyInstall() {
  try {
    const result = await api('POST', '/music/dependencies/cancel', {}, {timeoutMs: 15000});
    return result || null;
  } catch (error) {
    return {code: -1, message: String(error && error.message || error || '请求失败')};
  }
}

export async function recheckDependencies() {
  try {
    const result = await api('POST', '/music/dependencies/recheck', {}, {timeoutMs: 20000});
    return result || null;
  } catch (error) {
    return {code: -1, message: String(error && error.message || error || '请求失败')};
  }
}

const STARTUP_DELAY_MS = 700;   // 等首屏渲染完再检测，避免和启动请求抢主线程
let started = false;

// 应用启动后检测一次：缺失时把状态交给 onMissing（回调里决定弹窗 / 重新检测）
export function configureDependencyWatch({onMissing} = {}) {
  if (started) return;
  started = true;
  setTimeout(async () => {
    const data = await fetchDependencies();
    if (!data || data.ready) return;
    if (typeof onMissing === 'function') {
      try { onMissing(data); } catch (error) { /* 忽略 */ }
    }
  }, STARTUP_DELAY_MS);
}
