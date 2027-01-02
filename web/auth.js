// Rad Music - 启动登录门（本地账户）
// 默认启动后要求注册账户并设定密码：首次运行显示注册页（首个账户成为所有者），
// 之后每次启动 / 宿主重启后显示登录页；登录成功后令牌写入 localStorage 并刷新进入应用。
import { api, esc, errText, setAccountToken, clearAccountToken, getAccountToken } from './api.js';
import { icon } from './icons.js';

let statusCache = null;
let gateBusy = false;

export function getAccountStatus() { return statusCache; }

function removeGate() {
  const existing = document.getElementById('auth-gate');
  if (existing) existing.remove();
  document.body.classList.remove('auth-locked');
}

function showOobe(status) {
  removeGate();
  document.body.classList.add('auth-locked');
  const gate = document.createElement('div');
  gate.id = 'auth-gate';
  gate.className = 'auth-gate';
  gate.innerHTML =
    '<div class="auth-card oobe-card">' +
      '<div class="auth-brand">' +
        '<div class="auth-logo">' + icon('music', 28) + '</div>' +
        '<div><strong>Rad Music</strong><span>欢迎使用 · 首次设置</span></div>' +
      '</div>' +
      '<h2>欢迎使用 Rad Music</h2>' +
      '<p class="auth-desc">只需三步即可开始使用：</p>' +
      '<div class="oobe-steps">' +
        '<div class="oobe-step"><span class="oobe-step-num">1</span>' +
          '<div class="oobe-step-text"><strong>创建所有者账户</strong>' +
          '<span>设置用户名和密码，账户只保存在本机</span></div>' +
          icon('user', 20) + '</div>' +
        '<div class="oobe-step"><span class="oobe-step-num">2</span>' +
          '<div class="oobe-step-text"><strong>登录音源账号</strong>' +
          '<span>在插件里绑定网易云 / B 站等账号，凭据加密保存</span></div>' +
          icon('key', 20) + '</div>' +
        '<div class="oobe-step"><span class="oobe-step-num">3</span>' +
          '<div class="oobe-step-text"><strong>开始听歌</strong>' +
          '<span>搜索、下载、管理你的曲库，登录状态会自动保留</span></div>' +
          icon('music', 20) + '</div>' +
      '</div>' +
      '<button type="button" class="btn primary auth-submit" id="oobe-start">开始设置</button>' +
      '<p class="auth-foot">' + icon('shield', 14) +
        ' 数据与凭据只保存在本机宿主数据目录，不会上传到第三方</p>' +
    '</div>';
  document.body.appendChild(gate);
  gate.querySelector('#oobe-start').addEventListener('click', () => {
    showGate('register', status, '', true);
  });
}

function showGate(mode, status, initialError, skipOobe) {
  removeGate();
  document.body.classList.add('auth-locked');
  const register = mode === 'register';
  const gate = document.createElement('div');
  gate.id = 'auth-gate';
  gate.className = 'auth-gate';
  gate.innerHTML =
    '<div class="auth-card">' +
      '<div class="auth-brand">' +
        '<div class="auth-logo">' + icon('music', 28) + '</div>' +
        '<div><strong>Rad Music</strong><span>' +
          (register ? '首次启动 · 创建本地账户' : '本地账户登录') +
        '</span></div>' +
      '</div>' +
      '<h2>' + (register ? '注册账户并设置密码' : '欢迎回来') + '</h2>' +
      '<p class="auth-desc">' + (register
        ? '本地账户保存在宿主，插件账号与曲库权限都归属到本地账户。首个注册的账户是所有者，可统一管理所有账户。登录状态会保留在本机，之后打开应用无需重复登录。'
        : '请输入本地账户的用户名和密码。登录状态会保留在本机（30 天内有效），重启应用后通常无需重新登录。') + '</p>' +
      '<form id="auth-form" autocomplete="off">' +
        '<label class="auth-field"><span>用户名</span>' +
          '<input id="auth-username" type="text" name="username" autocomplete="username" ' +
            'placeholder="2-48 个字符，不含空白" required /></label>' +
        (register
          ? '<label class="auth-field"><span>显示名称（可选）</span>' +
              '<input id="auth-display" type="text" name="display" autocomplete="nickname" placeholder="例如：小明" /></label>'
          : '') +
        '<label class="auth-field"><span>' + (register ? '设置密码（至少 6 位）' : '密码') + '</span>' +
          '<input id="auth-password" type="password" name="password" autocomplete="' +
            (register ? 'new-password' : 'current-password') + '" ' +
            (register ? 'placeholder="至少 6 个字符" minlength="6" ' : '') + 'required /></label>' +
        (register
          ? '<label class="auth-field"><span>确认密码</span>' +
              '<input id="auth-password2" type="password" autocomplete="new-password" placeholder="再输入一次密码" required /></label>'
          : '') +
        '<div class="auth-error" id="auth-error"' + (initialError ? '' : ' hidden') + '>' + esc(initialError || '') + '</div>' +
        '<button type="submit" class="btn primary auth-submit" id="auth-submit">' +
          (register ? '注册并进入' : '登录') + '</button>' +
      '</form>' +
      '<p class="auth-foot">' + icon('shield', 14) + ' 账户与凭据只保存在本机宿主数据目录，不会上传到第三方</p>' +
    '</div>';
  document.body.appendChild(gate);

  const form = gate.querySelector('#auth-form');
  const errorBox = gate.querySelector('#auth-error');
  const submit = gate.querySelector('#auth-submit');
  const say = (text) => {
    if (!text) { errorBox.hidden = true; errorBox.textContent = ''; return; }
    errorBox.hidden = false;
    errorBox.textContent = text;
  };
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (gateBusy) return;
    const username = String(gate.querySelector('#auth-username').value || '').trim();
    const password = String(gate.querySelector('#auth-password').value || '');
    if (username.length < 2) { say('用户名至少 2 个字符'); return; }
    if (password.length < 6) { say(register ? '密码至少 6 位' : '请输入密码'); return; }
    let body = {username, password};
    if (register) {
      const display = String(gate.querySelector('#auth-display').value || '').trim();
      const password2 = String(gate.querySelector('#auth-password2').value || '');
      if (password !== password2) { say('两次输入的密码不一致'); return; }
      if (display) body.display_name = display;
    }
    gateBusy = true;
    submit.disabled = true;
    submit.textContent = register ? '正在创建账户…' : '正在登录…';
    say('');
    const path = register ? '/music/accounts/register' : '/music/accounts/login';
    const resp = await api('POST', path, body, {skipAuthEvent: true});
    gateBusy = false;
    submit.disabled = false;
    submit.textContent = register ? '注册并进入' : '登录';
    if (resp && resp.code === 0 && resp.data && resp.data.token) {
      setAccountToken(resp.data.token);
      if (register) {
        // 首次注册成功：给一个「一切就绪」的收尾画面再进入应用（OOBE 的最后一步）
        removeGate();
        document.body.classList.add('auth-locked');
        const done = document.createElement('div');
        done.id = 'auth-gate';
        done.className = 'auth-gate';
        done.innerHTML =
          '<div class="auth-card oobe-card oobe-done">' +
            '<div class="oobe-check">' + icon('check', 30) + '</div>' +
            '<h2>一切就绪</h2>' +
            '<p class="auth-desc">账户已创建，正在进入 Rad Music…</p>' +
          '</div>';
        document.body.appendChild(done);
        setTimeout(() => location.reload(), 1200);
        return;
      }
      location.reload();
      return;
    }
    say(errText(resp || {code: 1011, message: '请求失败'}));
  });
}

// 应用启动时调用：已登录 / 未启用登录锁返回 true；否则展示登录/注册门并返回 false
export async function ensureAuthenticated() {
  const resp = await api('GET', '/music/accounts/status', null, {skipAuthEvent: true});
  if (!resp || resp.code !== 0) {
    statusCache = null;
    showGate('login', null, '无法连接服务：' + errText(resp || {code: 1011, message: '未知错误'}));
    return false;
  }
  statusCache = resp.data || {};
  if (statusCache.authenticated) {
    document.body.classList.remove('auth-locked');
    return true;
  }
  // 令牌已失效（如会话过期）：清掉旧令牌，避免反复带无效请求头
  if (getAccountToken()) clearAccountToken();
  // 首次启动（还没有任何账户）：先展示 OOBE 欢迎引导，「开始设置」再进注册表单
  if (!statusCache.initialized) {
    showOobe(statusCache);
    return false;
  }
  showGate('login', statusCache);
  return false;
}

// 会话在运行中失效（宿主重启 / 会话被清理）：弹出登录门
if (typeof window !== 'undefined') {
  window.addEventListener('radmusic:unauthorized', (event) => {
    if (document.body.classList.contains('auth-locked')) return;
    clearAccountToken();
    const detail = event && event.detail ? event.detail : {};
    showGate('login', null, detail.message || '会话已过期，请重新登录');
  });
}

export async function logoutLocalAccount() {
  try { await api('POST', '/music/accounts/logout', {}, {skipAuthEvent: true}); } catch (error) { /* 忽略 */ }
  clearAccountToken();
  location.reload();
}
