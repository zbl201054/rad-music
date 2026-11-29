// Rad Music - 「在文件管理器里显示」的统一入口（前端侧）
//
// 真正唤出资源管理器的是服务端（POST /music/open-folder），失败有两种：
//   * 路径不存在、下载任务还没落盘 —— 服务端给的提示已经很明确
//   * 程序被 Windows 降权到低完整性（Low IL）—— 系统根本不允许它开资源管理器
// 第二种最容易被忽略：ShellExecute 可能返回「成功」而窗口永不出现，前端照着
// code 弹「已打开」，用户看到的就是「点了没反应」。所以失败一律弹窗说明，
// 并把文件位置摆出来、允许一键复制。
import { api, esc, errText, toast } from './api.js';

// 写剪贴板：WebView2 里 navigator.clipboard 偶尔不可用（焦点/权限），退回到旧办法
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    // 走兜底
  }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.style.position = 'fixed';
    helper.style.top = '-1000px';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand('copy');
    helper.remove();
    return ok;
  } catch (error) {
    return false;
  }
}

async function showFailure(result, fallbackPath) {
  const data = result.data || {};
  const path = data.path || (typeof fallbackPath === 'string' ? fallbackPath : '') || '';
  const folder = data.folder || path;
  const low = !!data.low_integrity;
  const body =
    '<p class="note" style="margin:0 0 12px">Windows 没能打开资源管理器：<strong>' + esc(errText(result)) + '</strong></p>' +
    (path
      ? '<div class="field-grid" style="grid-template-columns:1fr"><label><span class="note">文件位置</span>' +
        '<input type="text" readonly value="' + esc(path) + '" /></label></div>'
      : '') +
    (low
      ? '<p class="note" style="margin-top:10px">程序正以「低权限（Low 完整性）」运行 —— 通常是安装目录带了 Low 完整性标签。' +
        'Windows 不允许这样的进程唤出资源管理器，Edge 下载面板里的「打开文件夹」也是同一个原因被拦下的。</p>' +
        '<p class="note">临时办法：点「复制路径」，粘贴到资源管理器地址栏。<br>' +
        '彻底修复：在普通 PowerShell 里执行 <code>icacls "程序目录\\radmusic_desktop.exe" /setintegritylevel Medium</code>，再重启 Rad Music。</p>'
      : '') +
    (folder && folder !== path
      ? '<p class="note" style="margin-top:10px;color:var(--text-dim)">所在目录：' + esc(folder) + '</p>'
      : '');
  // 动态取 app.js：它在启动时就已经加载过，这里只是取个函数引用，
  // 顺便避免 reveal.js → app.js → skinbackup.js → reveal.js 的静态循环依赖
  const { openModal } = await import('./app.js');
  openModal({
    title: '打不开文件夹',
    body,
    footer:
      (path ? '<button class="btn" data-copy>复制路径</button>' : '') +
      '<button class="btn ghost" data-modal-close>关闭</button>',
    onMount: (box, close) => {
      const copy = box.querySelector('[data-copy]');
      if (copy) copy.addEventListener('click', async () => {
        const ok = await copyText(path);
        toast(ok ? '已复制路径' : '复制失败，请手动选中上面的路径', ok ? 'ok' : 'error');
        if (ok) close();
      });
    }
  });
}

// target：路径字符串，或请求体对象（{sha} / {task_id} / {} 打开下载目录）
// opened：成功时的提示语
export async function revealInFolder(target, opened = '已打开所在文件夹') {
  const body = typeof target === 'string' ? {path: target} : (target || {});
  const result = await api('POST', '/music/open-folder', body);
  if (result.code === 0) {
    toast(opened, 'ok');
    return true;
  }
  await showFailure(result, target);
  return false;
}
