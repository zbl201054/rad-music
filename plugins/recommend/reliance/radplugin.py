"""Rad Music 插件 SDK —— pluginapi 客户端（pluginapi.md 第 8 章）。

插件进程启动时由宿主通过环境变量下发：
    RAD_PLUGINAPI_URL / RAD_PLUGINAPI_TOKEN / RAD_PLUGIN_PAKAGENAME / RAD_PLUGIN_DIR /
    RAD_PLUGIN_DATA_DIR / RAD_PLUGIN_LOG_DIR / RAD_HOST_VERSION / RAD_PLUGIN_API_VERSION

用法（插件 main.py 里接一行）：

    from reliance import radplugin
    bridge = radplugin.attach(
        plugin_id="com.radmusic.example",
        version=VERSION,
        handle=handle_request,                     # handle({"op":..., "params":{...}}) -> {"code","message","data"}
        shutdown=lambda: threading.Thread(target=server.shutdown, daemon=True).start(),
    )

宿主 → 插件的 DISPATCH 走本模块起的独立回环 HTTP 服务（随机端口，注册时把 callback 报给宿主），
插件原来的 /request 端点继续保留，这样旧宿主（以及面板里的直接 fetch）仍然能用。
任何一步失败都不影响插件本体：attach() 返回 None，插件按旧协议继续跑。
"""

from __future__ import annotations

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.request import Request, urlopen

API_VERSION = "1"
HEARTBEAT_SECONDS = 10
REGISTER_RETRIES = 5
REGISTER_RETRY_DELAY = 2.0


def _post_json(url, payload, token=None, timeout=10):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(url, data=body, headers=headers, method="POST")
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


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
            "runtime": {"language": "python", "version": "%d.%d" % __import__("sys").version_info[:2]},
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
        self._stopping.set()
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

    def permission_mode(self, permission):
        """always / session / denied / ask（未声明为 undeclared）。"""
        return self.permission_modes.get(permission, "ask")

    def has_permission(self, permission):
        return self.permission_mode(permission) in ("always", "session")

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

    def call(self, service, op, params=None, timeout=10):
        if not self.session:
            raise RuntimeError("pluginapi 会话未建立")
        payload = {
            "api_version": API_VERSION,
            "id": "p-%d" % (int(time.time() * 1000) % 1000000),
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
        try:
            result = self.handle({"op": op, "params": params})
        except Exception as error:  # noqa: BLE001 - 插件自身异常不能拖垮进程
            self.log("DISPATCH %s 异常：%r" % (op, error))
            return {"code": 1011, "message": "插件内部错误: %s" % error, "data": {}}
        if not isinstance(result, dict):
            return {"code": 1050, "message": "插件返回非对象（op=%s）" % op, "data": {}}
        return result


def attach(plugin_id, handle, version="1.0.0", shutdown=None, log=None):
    """接入 pluginapi；宿主未启用 pluginapi（或注册失败）时返回 None，插件照旧跑。"""
    api_url = os.environ.get("RAD_PLUGINAPI_URL")
    token = os.environ.get("RAD_PLUGINAPI_TOKEN")
    if not api_url or not token:
        return None
    bridge = Bridge(plugin_id, token, api_url, handle, version=version, shutdown=shutdown, log=log)
    try:
        return bridge.start()
    except Exception as error:  # noqa: BLE001
        if log:
            log("pluginapi 接入失败：%r" % (error,))
        return None
