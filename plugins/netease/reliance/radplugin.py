"""Rad Music 插件 SDK —— pluginapi 客户端（pluginapi.md 第 8 章）。

零第三方依赖（只用 Python 标准库），复制到插件 `reliance/radplugin.py` 即可使用。
两种用法任选：

一、新插件推荐：注册 op + 一行启动

    from reliance import radplugin

    sdk = radplugin.SDK("com.example.music", version="1.0.0")

    @sdk.op("search")
    def search(p):                       # 参数是一个 dict
        return {"items": [], "has_more": False}      # 直接 return data

    @sdk.op("get_url")
    def get_url(p):
        if not p.get("id"):
            raise radplugin.PluginApiError(1007, "缺少 id")
        return {"url": "https://..."}

    if __name__ == "__main__":
        sdk.run(port=8853)               # 不传 port 时自动读 --port

run() 会同时提供（兼容旧宿主与调试）：
    GET  /health                     → {"ok": true, "plugin_id": ..., "version": ..., "ops": [...]}
    POST /request、POST /dispatch     → {"op": "...", "params": {...}} → {"code","message","data"}
    POST /shutdown                   → 优雅退出
并在宿主通过 RAD_PLUGINAPI_URL / RAD_PLUGINAPI_TOKEN 拉起时自动注册 pluginapi。

二、已有独立进程的插件（如内置 netease / bilibili）：一行接入

    from reliance import radplugin
    bridge = radplugin.attach("com.radmusic.netease", handle_request, version=VERSION,
                              shutdown=lambda: server.shutdown(), log=log)

插件内部直接调用宿主（两种用法都可用，不必传 bridge / 不需要知道协议细节）：

    radplugin.notice("同步完成")                          # NOTICE，需要 notify 权限
    radplugin.log("调试信息")                             # 写宿主日志
    radplugin.push("player.command", {"command": "pause"})
    radplugin.open("https://example.com")
    radplugin.get("music", action="status")               # GET music，需要 library_read
    radplugin.get("lyrics", sha="...")
    qps = radplugin.setting("qps", 6)                     # 宿主设置值
    radplugin.request_permission("notify", "提示同步结果")

调用失败统一抛 PluginApiError(code, message, data)；宿主未启用 pluginapi 时 attach() 返回 None，
插件照旧用旧的 /request 协议运行，此时 attached() 为 False。
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.request import Request, urlopen

API_VERSION = "1"
SDK_VERSION = "2.0"
HEARTBEAT_SECONDS = 10
REGISTER_RETRIES = 5
REGISTER_RETRY_DELAY = 2.0

_current = None   # 最近一次成功 attach 的 Bridge；模块级直接调用都走它


class PluginApiError(RuntimeError):
    """pluginapi 调用失败：宿主/协议返回的 code、message、data。"""

    def __init__(self, code, message="", data=None):
        self.code = int(code)
        self.message = str(message or "pluginapi 请求失败")
        self.data = data if isinstance(data, dict) else {}
        super().__init__("[%d] %s" % (self.code, self.message))


def _default_log(message):
    try:
        sys.stderr.write("[radplugin] %s\n" % message)
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - 没有 stderr 也不能把插件带崩
        pass


def _post_json(url, payload, token=None, timeout=10):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(url, data=body, headers=headers, method="POST")
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _as_envelope(result):
    """把处理函数的返回值归一到 {"code","message","data"} 信封。

    - None → 成功空数据
    - 已带 code 的信封（只含 code/message/data）→ 原样保留
    - 其余（dict / list / 字符串…）→ 视为成功数据，自动包成 code=0
    """
    if result is None:
        return {"code": 0, "message": "ok", "data": {}}
    if (isinstance(result, dict) and isinstance(result.get("code"), int)
            and set(result).issubset({"code", "message", "data"})):
        code = result["code"]
        envelope = {"code": code,
                    "message": str(result.get("message") or ("ok" if code == 0 else "插件请求失败"))}
        if result.get("data") is not None:
            envelope["data"] = result["data"]
        return envelope
    return {"code": 0, "message": "ok", "data": result}


def _error_envelope(error):
    return {"code": error.code, "message": error.message, "data": error.data}


class _DispatchHandler(BaseHTTPRequestHandler):
    server_version = "RadPluginDispatch/1.0"
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, fmt, *args):  # 不往 stdout 打日志（宿主可能没有控制台）
        pass

    def _send(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.split("?")[0].rstrip("/") in ("/health", ""):
            self._send(200, {"ok": True, "api_version": API_VERSION,
                             "plugin_id": self.server.bridge.plugin_id})
        else:
            self._send(404, {"code": 1004, "message": "not found"})

    def do_POST(self):
        if self.path.split("?")[0].rstrip("/") != "/dispatch":
            self._send(404, {"code": 1004, "message": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            envelope = json.loads(raw.decode("utf-8"))
            if not isinstance(envelope, dict):
                raise ValueError("envelope is not an object")
        except Exception:  # noqa: BLE001 - 报文坏了也要回一个合法 envelope
            self._send(200, {"api_version": API_VERSION, "code": 1050,
                             "message": "dispatch 报文不是合法 JSON", "data": {}})
            return
        bridge = self.server.bridge
        request_id = envelope.get("id")
        bridge.last_dispatch = time.time()
        op = envelope.get("op") or ""
        params = envelope.get("params")
        if not isinstance(params, dict):
            params = {}
        if op == "shutdown":
            self._send(200, bridge._envelope(request_id, 0, "ok", {"stopping": True}))
            bridge.request_shutdown()
            return
        if op == "ping":
            self._send(200, bridge._envelope(request_id, 0, "ok", {"ok": True}))
            return
        result = bridge.invoke(op, params)
        self._send(200, bridge._envelope(request_id, result.get("code", 0),
                                        result.get("message", "ok"), result.get("data")))


class Bridge:
    def __init__(self, plugin_id, token, api_url, handle, version="1.0.0", shutdown=None, log=None):
        self.plugin_id = plugin_id
        self.token = token
        self.api_url = api_url.rstrip("/")
        self.handle = handle
        self.version = version
        self.shutdown_callback = shutdown
        self.log = log or (lambda message: None)
        self.session = None
        self.settings = {}
        self.permissions = []          # 已授权的权限（宿主不会替你申请）
        self.pending_permissions = []  # 尚未获得用户同意的权限
        self.permission_modes = {}     # permission -> always / session / denied / ask / undeclared
        self.permission_catalog = []
        self.dirs = {}
        self.last_dispatch = 0.0
        self._server = None
        self._thread = None
        self._heartbeat = None
        self._stopping = threading.Event()
        self._id_seq = 0
        self._id_lock = threading.Lock()

    # ---------------------------------------------------------------- 启动 / 停止
    def start(self):
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _DispatchHandler)
        self._server.daemon_threads = True
        self._server.bridge = self
        port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

        info = self._register(port)
        if info is None:
            self._close_server()
            return None
        self.session = info.get("session")
        self.settings = info.get("settings") or {}
        self.permissions = info.get("permissions") or []
        self.pending_permissions = info.get("pending_permissions") or []
        self.permission_modes = info.get("permission_modes") or {}
        self.permission_catalog = info.get("permission_catalog") or []
        self.dirs = info.get("dirs") or {}
        if self.pending_permissions:
            self.log("以下权限尚未获得用户同意，受限请求会返回 1053：%s"
                     % ", ".join(self.pending_permissions))
        self._heartbeat = threading.Thread(target=self._heartbeat_loop, daemon=True)
        self._heartbeat.start()
        self.log("pluginapi 已注册：session=%s" % self.session)
        return self

    def _register(self, port):
        payload = {
            "api_version": API_VERSION,
            "pakagename": self.plugin_id,
            "pid": os.getpid(),
            "callback": "http://127.0.0.1:%d/dispatch" % port,
            "runtime": {"language": "python", "version": "%d.%d" % sys.version_info[:2]},
            "token": self.token,
        }
        for attempt in range(REGISTER_RETRIES):
            try:
                reply = _post_json(self.api_url + "/v1/register", payload, timeout=10)
            except (URLError, OSError, ValueError) as error:
                self.log("pluginapi 注册失败（第 %d 次）：%r" % (attempt + 1, error))
                time.sleep(REGISTER_RETRY_DELAY)
                continue
            if int(reply.get("code", 0)) != 0:
                self.log("pluginapi 注册被拒：%s" % reply.get("message"))
                return None
            return reply.get("data") or {}
        return None

    def _close_server(self):
        if self._server is None:
            return
        try:
            self._server.shutdown()
        except Exception:  # noqa: BLE001 - 已经停了就别管
            pass
        try:
            self._server.server_close()
        except Exception:  # noqa: BLE001
            pass
        self._server = None

    def stop(self):
        global _current
        self._stopping.set()
        if _current is self:
            _current = None
        if self.session:
            try:
                _post_json(self.api_url + "/v1/unregister",
                           {"api_version": API_VERSION, "session": self.session},
                           token=self.token, timeout=3)
            except (URLError, OSError, ValueError):
                pass
            self.session = None
        self._close_server()

    def request_shutdown(self):
        self._stopping.set()
        if self.shutdown_callback is None:
            return

        def run():
            try:
                self.shutdown_callback()
            except Exception as error:  # noqa: BLE001
                self.log("shutdown 回调失败：%r" % (error,))

        threading.Thread(target=run, daemon=True).start()

    # ---------------------------------------------------------------- 心跳 / 调用
    def _heartbeat_loop(self):
        while not self._stopping.wait(HEARTBEAT_SECONDS):
            if not self.session:
                continue
            try:
                _post_json(self.api_url + "/v1/ping",
                           {"api_version": API_VERSION, "session": self.session},
                           token=self.token, timeout=5)
            except (URLError, OSError, ValueError) as error:
                self.log("pluginapi 心跳失败：%r" % (error,))

    def _next_id(self):
        with self._id_lock:
            self._id_seq += 1
            return "p-%d-%d" % (int(time.time() * 1000), self._id_seq)

    def permission_mode(self, permission):
        """always / session / denied / ask（未声明为 undeclared）。"""
        return self.permission_modes.get(permission, "ask")

    def has_permission(self, permission):
        return self.permission_mode(permission) in ("always", "session")

    def setting(self, key, default=None):
        """取宿主下发的设置值（settings.json → plugin_settings[pakagename]）。"""
        if isinstance(self.settings, dict):
            return self.settings.get(key, default)
        return default

    def request_permission(self, permission, reason=""):
        """向宿主查询权限；requires_consent=true 时需要用户去「设置 → 插件」里授权。"""
        params = {"permission": permission}
        if reason:
            params["reason"] = reason
        reply = self.call("ACCESS", "", params)
        data = (reply or {}).get("data") or {}
        self.permission_modes[permission] = data.get("mode", self.permission_mode(permission))
        if data.get("granted"):
            if permission not in self.permissions:
                self.permissions.append(permission)
        return data

    def call(self, service, op="", params=None, timeout=10):
        if not self.session:
            raise RuntimeError("pluginapi 会话未建立")
        payload = {
            "api_version": API_VERSION,
            "id": self._next_id(),
            "session": self.session,
            "service": service,
            "op": op,
            "params": params if isinstance(params, dict) else {},
        }
        reply = _post_json(self.api_url + "/v1/call", payload, token=self.token, timeout=timeout)
        if int((reply or {}).get("code", 0)) == 1053:
            data = (reply or {}).get("data") or {}
            if data.get("requires_consent"):
                label = data.get("label") or data.get("permission") or "受限服务"
                self.log("请求被权限拦截（%s）：请在「设置 → 插件 → 权限授权」里允许" % label)
            elif data.get("mode") == "denied":
                self.log("权限已被用户关闭：%s" % (data.get("label") or data.get("permission")))
        return reply

    def notice(self, message, level="info", title=None, timeout_ms=5000):
        params = {"level": level, "message": message, "timeout_ms": timeout_ms}
        if title:
            params["title"] = title
        return self.call("NOTICE", "", params)

    def open(self, url, target="browser"):
        return self.call("OPEN", "", {"url": url, "target": target})

    # ---------------------------------------------------------------- 内部
    def _envelope(self, request_id, code, message, data):
        envelope = {"api_version": API_VERSION, "code": int(code), "message": message}
        if request_id:
            envelope["id"] = request_id
        if data is not None:
            envelope["data"] = data
        return envelope

    def invoke(self, op, params):
        """执行宿主下发的 op，返回归一化后的信封。"""
        try:
            result = self.handle({"op": op, "params": params})
        except PluginApiError as error:
            return _error_envelope(error)
        except Exception as error:  # noqa: BLE001 - 插件自身异常不能拖垮进程
            self.log("DISPATCH %s 异常：%r" % (op, error))
            return {"code": 1011, "message": "插件内部错误: %s" % error, "data": {}}
        if isinstance(result, dict) and "code" in result:
            return result      # 旧插件的完整信封原样透传
        return _as_envelope(result)


# ---------------------------------------------------------------- 模块级直接调用
def current():
    """当前已接入的 Bridge；未接入（宿主没启用 pluginapi 或还没 attach）抛 RuntimeError。"""
    if _current is None:
        raise RuntimeError("pluginapi 未接入：先调用 radplugin.attach(...) 或 SDK.run()")
    return _current


def attached():
    """是否已接入 pluginapi（旧宿主 / 兼容模式下为 False）。"""
    return _current is not None


def call(service, op="", params=None, timeout=10):
    """调用宿主任意 pluginapi 服务，直接返回 data；失败抛 PluginApiError。"""
    reply = current().call(service, op, params, timeout=timeout)
    if not isinstance(reply, dict):
        raise PluginApiError(1050, "pluginapi 响应不是对象")
    code = int(reply.get("code", 0) or 0)
    if code != 0:
        raise PluginApiError(code, reply.get("message") or "", reply.get("data"))
    data = reply.get("data")
    return data if data is not None else {}


def get(kind, **params):
    """读取宿主数据：kind = music / lyrics / pics / userdata。

    get("music", action="status")
    get("music", sha="...")
    get("lyrics", sha="...")
    get("pics", sha="...")
    get("userdata", kind="favorites")
    """
    return call("GET", kind, params)


def push(kind, payload=None, idempotency_key=None):
    """向宿主推送数据：push("log", {...}) / push("player.command", {"command": "pause"}) 等。"""
    params = {"type": kind, "payload": payload if isinstance(payload, dict) else {}}
    if idempotency_key:
        params["idempotency_key"] = idempotency_key
    return call("PUSH", "", params)


def log(message, level="info"):
    """写宿主日志（PUSH log，无权限门槛）。"""
    return push("log", {"level": level, "message": str(message)})


def notice(message, level="info", title=None, timeout_ms=5000):
    """弹出宿主提示（NOTICE，需要在 plugindefine.json 声明 notify 权限）。"""
    params = {"level": level, "message": str(message), "timeout_ms": timeout_ms}
    if title:
        params["title"] = title
    return call("NOTICE", "", params)


def open_url(url, target="browser"):
    """用系统浏览器打开链接（OPEN，需要 open_url 权限）。"""
    return call("OPEN", "", {"url": url, "target": target})


# 更短的别名：radplugin.open("https://...")
open = open_url


def setting(key, default=None):
    """取宿主设置值；未接入 pluginapi 时返回 default（旧宿主兼容）。"""
    bridge = _current
    return bridge.setting(key, default) if bridge is not None else default


def has_permission(permission):
    """本地看该权限是否已授权（always / session）。"""
    bridge = _current
    return bridge.has_permission(permission) if bridge is not None else False


def request_permission(permission, reason=""):
    """向宿主查询/申请权限，返回 {granted, mode, requires_consent, ...}。"""
    return current().request_permission(permission, reason)


def data_dir():
    """宿主分配的可写数据目录（未接入时为 RAD_PLUGIN_DATA_DIR 或空串）。"""
    bridge = _current
    if bridge is not None and isinstance(bridge.dirs, dict) and bridge.dirs.get("data"):
        return bridge.dirs["data"]
    return os.environ.get("RAD_PLUGIN_DATA_DIR", "")


# ---------------------------------------------------------------- 新插件入口
def _default_handler(payload):
    return {"code": 1012, "message": "未实现的 op: %s" % (payload.get("op") or ""), "data": {}}


def _port_from_argv(argv=None):
    argv = sys.argv if argv is None else argv
    for index, item in enumerate(argv):
        if item == "--port" and index + 1 < len(argv):
            try:
                return int(argv[index + 1])
            except ValueError:
                return None
        if item.startswith("--port="):
            try:
                return int(item.split("=", 1)[1])
            except ValueError:
                return None
    return None


def _resolve_port(port):
    if port is None:
        port = _port_from_argv()
    if port is None:
        return None
    return int(port)


class _PluginHTTPHandler(BaseHTTPRequestHandler):
    """SDK 自带的最小 HTTP 端点：/health、/request、/dispatch、/shutdown（兼容旧宿主/调试）。"""

    server_version = "RadPluginSDK/" + SDK_VERSION
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, fmt, *args):
        pass

    def _send(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = self.path.split("?")[0].rstrip("/")
        sdk = self.server.sdk
        if path in ("/health", ""):
            self._send(200, {"ok": True, "plugin_id": sdk.plugin_id,
                             "version": sdk.version, "ops": sorted(sdk.ops),
                             "api_version": API_VERSION})
        elif path == "/version":
            self._send(200, {"version": sdk.version, "plugin_id": sdk.plugin_id})
        else:
            self._send(404, {"code": 1004, "message": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0].rstrip("/")
        sdk = self.server.sdk
        if path == "/shutdown":
            self._send(200, {"code": 0, "message": "shutting down", "data": {"stopping": True}})
            threading.Thread(target=sdk.stop, daemon=True).start()
            return
        if path not in ("/request", "/dispatch", ""):
            self._send(404, {"code": 1004, "message": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("payload is not an object")
        except Exception:  # noqa: BLE001
            self._send(200, {"code": 1050, "message": "请求不是合法 JSON", "data": {}})
            return
        op = str(payload.get("op") or "")
        params = payload.get("params")
        self._send(200, sdk.dispatch(op, params if isinstance(params, dict) else {}))


class SDK:
    """极简插件入口：用 @sdk.op("name") 注册能力，sdk.run() 启动。

    op 处理函数签名固定为 fn(params: dict)：
      * 成功：直接 return data（dict / list / 字符串都可；返回 None 视为空数据）
      * 失败：raise PluginApiError(code, message)，未捕获异常自动回 1011
      * 未注册的 op 自动回 1012，ping 自动回 {"ok": true}
    """

    def __init__(self, plugin_id=None, version="1.0.0", log=None):
        self.plugin_id = plugin_id or os.environ.get("RAD_PLUGIN_PAKAGENAME", "")
        self.version = version
        self.log = log or _default_log
        self.ops = {}
        self.bridge = None
        self.settings = {}
        self.server = None
        self._thread = None
        self._done = threading.Event()
        self._lock = threading.Lock()
        self._started = False
        self._stopped = False

    # ---------------------------------------------------------------- 注册 op
    def op(self, name):
        """装饰器：@sdk.op("search") 注册一个 op 处理函数。"""
        def decorator(fn):
            self.ops[name] = fn
            return fn
        return decorator

    def add_op(self, name, fn):
        """非装饰器写法：sdk.add_op("search", search)。"""
        self.ops[name] = fn
        return fn

    # ---------------------------------------------------------------- 读取宿主 / 本地状态
    @property
    def dirs(self):
        return self.bridge.dirs if self.bridge is not None else {}

    def setting(self, key, default=None):
        return self.settings.get(key, default) if isinstance(self.settings, dict) else default

    # ---------------------------------------------------------------- 分发
    def dispatch(self, op, params=None):
        """执行一个 op，返回 {"code","message","data"} 信封。"""
        params = params if isinstance(params, dict) else {}
        if op == "ping":
            return {"code": 0, "message": "ok", "data": {"ok": True}}
        fn = self.ops.get(op)
        if fn is None:
            return {"code": 1012, "message": "未实现的 op: %s" % op, "data": {}}
        try:
            result = fn(params)
        except PluginApiError as error:
            return _error_envelope(error)
        except Exception as error:  # noqa: BLE001 - 插件自身异常不能拖垮进程
            self.log("op %s 异常：%r" % (op, error))
            return {"code": 1011, "message": "插件内部错误: %s" % error, "data": {}}
        return _as_envelope(result)

    def _handle_payload(self, payload):
        op = str(payload.get("op") or "")
        params = payload.get("params")
        return self.dispatch(op, params if isinstance(params, dict) else {})

    # ---------------------------------------------------------------- 启动 / 停止
    def start(self, port=None, host="127.0.0.1"):
        """启动本地 HTTP（可选）+ 注册 pluginapi，不阻塞；返回 self。"""
        with self._lock:
            if self._stopped:
                raise RuntimeError("SDK 已停止，不能重复启动")
            if self._started:
                return self
            bind_port = _resolve_port(port)
            server = None
            if bind_port is not None:
                server = ThreadingHTTPServer((host, bind_port), _PluginHTTPHandler)
                server.daemon_threads = True
                server.sdk = self
                threading.Thread(target=server.serve_forever, daemon=True).start()
                self.server = server
            try:
                self.bridge = attach(self.plugin_id or None, self._handle_payload,
                                     version=self.version, shutdown=self.stop, log=self.log)
            except Exception:
                if server is not None:
                    server.server_close()
                    self.server = None
                raise
            if self.bridge is not None:
                self.settings = self.bridge.settings if isinstance(self.bridge.settings, dict) else {}
            if self.server is None and self.bridge is None:
                raise RuntimeError("既没有可用的 pluginapi（未由宿主拉起），也没有指定端口："
                                   "请用 sdk.run(port=8853)")
            self._started = True
        return self

    def run(self, port=None, host="127.0.0.1"):
        """启动并阻塞到退出（推荐入口）：Ctrl+C 或收到 shutdown 后优雅停止。返回退出码。"""
        self.start(port=port, host=host)
        try:
            while not self._done.wait(0.5):
                pass
        except KeyboardInterrupt:
            pass
        finally:
            self.stop()
        return 0

    def stop(self):
        """停止 HTTP 服务与 pluginapi 会话（可重复调用）。"""
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            server, self.server = self.server, None
            bridge, self.bridge = self.bridge, None
        self._done.set()
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        if bridge is not None:
            try:
                bridge.stop()
            except Exception:  # noqa: BLE001
                pass


def attach(plugin_id=None, handle=None, version="1.0.0", shutdown=None, log=None):
    """接入 pluginapi；宿主未启用 pluginapi（或注册失败）时返回 None，插件照旧跑。

    plugin_id 缺省取环境变量 RAD_PLUGIN_PAKAGENAME；handle 缺省时所有 DISPATCH op 回 1012
    （只调用宿主、不提供能力的插件可以只写 bridge = radplugin.attach()）。
    """
    global _current
    api_url = os.environ.get("RAD_PLUGINAPI_URL")
    token = os.environ.get("RAD_PLUGINAPI_TOKEN")
    if not api_url or not token:
        return None
    if not plugin_id:
        plugin_id = os.environ.get("RAD_PLUGIN_PAKAGENAME", "")
    if handle is None:
        handle = _default_handler
    bridge = Bridge(plugin_id, token, api_url, handle, version=version, shutdown=shutdown, log=log)
    try:
        started = bridge.start()
    except Exception as error:  # noqa: BLE001
        if log:
            log("pluginapi 接入失败：%r" % (error,))
        return None
    if started is not None:
        _current = started
    return started
