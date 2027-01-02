#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""radplugin SDK 离线自检：起一个假的宿主 pluginapi，跑通注册、DISPATCH、直接调用、兼容端点与退出。

运行：
    python plugins/_sdk/selftest.py
不联网、不依赖宿主，全部走 127.0.0.1 随机端口。
"""

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import radplugin  # noqa: E402

TOKEN = "selftest-token"


def http_json(method, url, payload=None, timeout=5):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    request = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


class MockHost:
    """最小假宿主：实现 /v1/register|ping|unregister|call。"""

    def __init__(self):
        host = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                pass

            def _send(self, payload):
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length > 0 else b"{}"
                body = json.loads(raw.decode("utf-8") or "{}")
                path = self.path.split("?")[0]
                if path == "/v1/register":
                    if body.get("token") != TOKEN:
                        return self._send({"code": 1051, "message": "token 无效"})
                    host.callback = body.get("callback", "")
                    host.pakagename = body.get("pakagename", "")
                    return self._send({"code": 0, "message": "ok", "data": {
                        "session": "sess-selftest",
                        "host_version": "9.9.9",
                        "api_version": "1",
                        "settings": {"qps": 7, "timeout_seconds": 23},
                        "permissions": ["notify"],
                        "pending_permissions": ["library_read"],
                        "permission_modes": {"notify": "always", "library_read": "ask"},
                        "permission_catalog": [],
                        "dirs": {"plugin": "C:/fake/plugin", "data": "C:/fake/data"},
                    }})
                if path == "/v1/ping":
                    return self._send({"code": 0, "message": "ok", "data": {"ok": True}})
                if path == "/v1/unregister":
                    host.unregistered = True
                    return self._send({"code": 0, "message": "ok", "data": {}})
                if path != "/v1/call":
                    self.send_response(404)
                    self.end_headers()
                    return
                host.calls.append(body)
                service = body.get("service")
                op = body.get("op")
                params = body.get("params") or {}
                if service == "GET" and op == "music" and params.get("action") == "status":
                    return self._send({"code": 0, "message": "ok",
                                       "data": {"state": "playing", "sha": "abc"}})
                if service == "PUSH" and params.get("type") == "log":
                    return self._send({"code": 0, "message": "ok", "data": {"accepted": True}})
                if service == "NOTICE":
                    if params.get("message") == "denied":
                        return self._send({"code": 1053, "message": "需要用户同意：提示",
                                           "data": {"permission": "notify", "requires_consent": True,
                                                    "label": "提示", "mode": "ask"}})
                    return self._send({"code": 0, "message": "ok", "data": {"shown": True}})
                if service == "ACCESS":
                    return self._send({"code": 0, "message": "ok",
                                       "data": {"permission": params.get("permission"),
                                                "granted": True, "mode": "always"}})
                return self._send({"code": 1052, "message": "pluginapi 会话已失效"})

        self.calls = []
        self.callback = ""
        self.pakagename = ""
        self.unregistered = False
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.port

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def dispatch(self, op, params=None, request_id="req-1"):
        """模拟宿主经 callback 发 DISPATCH。"""
        status, reply = http_json("POST", self.callback, {
            "api_version": "1", "id": request_id, "service": "DISPATCH",
            "session": "sess-selftest", "op": op, "params": params or {},
        })
        assert status == 200, status
        return reply


def check(name, condition, detail=""):
    if not condition:
        raise AssertionError("%s 失败 %s" % (name, detail))
    print("  ok  %s" % name)


def test_with_pluginapi():
    host = MockHost()
    os.environ["RAD_PLUGINAPI_URL"] = host.url
    os.environ["RAD_PLUGINAPI_TOKEN"] = TOKEN
    os.environ["RAD_PLUGIN_PAKAGENAME"] = "com.example.mock"
    logs = []
    sdk = radplugin.SDK(version="0.1.0", log=logs.append)

    @sdk.op("search")
    def search(p):
        return {"items": [{"id": p.get("keyword", "")}], "has_more": False}

    @sdk.op("get_url")
    def get_url(p):
        if not p.get("id"):
            raise radplugin.PluginApiError(1007, "缺少 id")
        return "https://cdn.example/song.mp3"

    @sdk.op("get_lyric")
    def get_lyric(p):
        return {"code": 1015, "message": "无歌词", "data": {"lyric": None}}

    @sdk.op("publish")
    def publish(p):
        # 插件内直接调用宿主：读状态 + 发提示
        status = radplugin.get("music", action="status")
        radplugin.notice("已发布 " + status["state"])
        return {"ok": True}

    @sdk.op("boom")
    def boom(p):
        raise ValueError("炸了")

    sdk.start(port=0)
    base = "http://127.0.0.1:%d" % sdk.server.server_address[1]
    check("注册成功且带 plugin_id", sdk.bridge is not None and host.pakagename == "com.example.mock")
    check("宿主设置已下发", sdk.setting("qps", 0) == 7 and radplugin.setting("qps", 0) == 7)
    check("attached / data_dir", radplugin.attached() and radplugin.data_dir() == "C:/fake/data")
    check("权限状态本地可查", radplugin.has_permission("notify") is True
          and radplugin.has_permission("library_read") is False)

    # 1) 旧端点 /health、/request
    status, health = http_json("GET", base + "/health")
    check("/health", status == 200 and health.get("ok") is True
          and "search" in health.get("ops", []) and health.get("plugin_id") == "com.example.mock")
    status, reply = http_json("POST", base + "/request", {"op": "search", "params": {"keyword": "晴天"}})
    check("/request 成功", status == 200 and reply["code"] == 0
          and reply["data"]["items"][0]["id"] == "晴天")
    status, reply = http_json("POST", base + "/request", {"op": "get_url", "params": {}})
    check("/request PluginApiError 透传", reply["code"] == 1007 and "缺少 id" in reply["message"])
    status, reply = http_json("POST", base + "/request", {"op": "boom", "params": {}})
    check("/request 未捕获异常 → 1011", reply["code"] == 1011)
    status, reply = http_json("POST", base + "/request", {"op": "no_such_op", "params": {}})
    check("/request 未注册 op → 1012", reply["code"] == 1012)
    status, reply = http_json("POST", base + "/request", {"op": "ping", "params": {}})
    check("/request ping", reply["code"] == 0 and reply["data"].get("ok") is True)
    status, reply = http_json("POST", base + "/request", {
        "op": "get_lyric", "params": {}})
    check("/request 旧式信封透传", reply["code"] == 1015 and reply["data"]["lyric"] is None)

    # 2) 宿主经 pluginapi callback 发 DISPATCH
    reply = host.dispatch("search", {"keyword": "x"}, request_id="req-42")
    check("DISPATCH 成功并回显 id", reply.get("id") == "req-42" and reply["code"] == 0
          and reply["data"]["items"][0]["id"] == "x", str(reply))
    reply = host.dispatch("get_url", {"id": "123"})
    check("DISPATCH data 可为字符串", reply["code"] == 0 and reply["data"] == "https://cdn.example/song.mp3")
    reply = host.dispatch("nope", {})
    check("DISPATCH 未注册 op → 1012", reply["code"] == 1012)

    # 3) 插件内部直接调用宿主
    result = sdk.dispatch("publish", {})
    check("op 内直接调宿主（GET + NOTICE）", result["code"] == 0 and result["data"] == {"ok": True}, str(result))
    check("宿主确实收到 GET", any(c.get("service") == "GET" and c.get("op") == "music" for c in host.calls))
    check("宿主确实收到 NOTICE", any(c.get("service") == "NOTICE" for c in host.calls))
    accepted = radplugin.log("hello")
    check("radplugin.log → PUSH log", accepted.get("accepted") is True)
    check("radplugin.call 返回 data",
          radplugin.call("GET", "music", {"action": "status"}).get("state") == "playing")
    try:
        radplugin.notice("denied")
        raise AssertionError("应当抛 PluginApiError")
    except radplugin.PluginApiError as error:
        check("1053 抛 PluginApiError 且带 data",
              error.code == 1053 and error.data.get("requires_consent") is True, str(error))
    try:
        radplugin.call("GET", "userdata", {"kind": "favorites"})
        raise AssertionError("应当抛 PluginApiError")
    except radplugin.PluginApiError as error:
        check("宿主错误码透传到 PluginApiError", error.code == 1052 and "失效" in error.message)
    permission = radplugin.request_permission("notify", "测试")
    check("request_permission", permission.get("granted") is True)
    try:
        radplugin.open("https://example.com")
        raise AssertionError("应当抛 PluginApiError")
    except radplugin.PluginApiError as error:
        check("open 失败也走 PluginApiError", error.code == 1052)
    unexpected = [line for line in logs if "异常" in line and "op boom" not in line]
    check("日志里没有意外异常", not unexpected, str(unexpected))

    # 4) 优雅退出（/shutdown）
    status, reply = http_json("POST", base + "/shutdown", {})
    check("/shutdown 应答", status == 200 and reply["code"] == 0)
    deadline = time.time() + 5
    while time.time() < deadline and not sdk._done.is_set():
        time.sleep(0.05)
    check("SDK 收到 shutdown 后停止", sdk._done.is_set() and sdk.bridge is None)
    deadline = time.time() + 5
    while time.time() < deadline and not host.unregistered:
        time.sleep(0.05)
    check("已向宿主 unregister", host.unregistered)
    check("停止后 attached 为 False 且 setting 回退默认值",
          not radplugin.attached() and radplugin.setting("qps", 6) == 6)
    sdk.stop()  # 幂等
    host.close()
    for key in ("RAD_PLUGINAPI_URL", "RAD_PLUGINAPI_TOKEN", "RAD_PLUGIN_PAKAGENAME"):
        os.environ.pop(key, None)


def test_legacy_only():
    sdk = radplugin.SDK("com.example.legacy", version="2.0.0", log=lambda _m: None)

    @sdk.op("echo")
    def echo(p):
        return {"echo": p.get("text", "")}

    # 既没有 pluginapi 又没有端口：给出明确错误，且之后还能正常 start
    try:
        sdk.start()
        raise AssertionError("应当报错")
    except RuntimeError as error:
        check("缺 pluginapi 与端口时明确报错", "端口" in str(error), str(error))

    sdk.start(port=0)
    base = "http://127.0.0.1:%d" % sdk.server.server_address[1]
    check("无 pluginapi 时仍能只跑旧 HTTP", not radplugin.attached())
    status, health = http_json("GET", base + "/health")
    check("旧模式 /health", status == 200 and health.get("version") == "2.0.0")
    status, reply = http_json("POST", base + "/request", {"op": "echo", "params": {"text": "hi"}})
    check("旧模式 /request", reply["code"] == 0 and reply["data"] == {"echo": "hi"})
    # 非 200 路径
    status, reply = http_json("GET", base + "/nope")
    check("未知路径 404", status == 404 and reply.get("code") == 1004, str(status))
    sdk.stop()
    check("旧模式 stop 幂等", True)
    sdk.stop()


def test_attach_compat():
    """验证旧插件那种自管 HTTP + 返回完整信封的接入方式不被破坏。"""
    host = MockHost()
    os.environ["RAD_PLUGINAPI_URL"] = host.url
    os.environ["RAD_PLUGINAPI_TOKEN"] = TOKEN

    def legacy_handle(payload):
        if payload.get("op") == "hello":
            return {"code": 0, "message": "ok", "data": {"hi": payload["params"].get("name")}}
        return {"code": 1004, "message": "not found"}

    bridge = radplugin.attach("com.example.legacy", legacy_handle, version="1.0.0")
    check("attach() 旧写法可用", bridge is not None and bridge.plugin_id == "com.example.legacy")
    reply = host.dispatch("hello", {"name": "rad"})
    check("旧 handler 信封原样返回", reply["code"] == 0 and reply["data"] == {"hi": "rad"})
    reply = host.dispatch("missing", {})
    check("旧 handler 错误信封透传", reply["code"] == 1004)
    bridge.stop()
    host.close()
    for key in ("RAD_PLUGINAPI_URL", "RAD_PLUGINAPI_TOKEN"):
        os.environ.pop(key, None)
    check("attach 失败（无环境变量）返回 None", radplugin.attach("x.y", legacy_handle) is None)


def main():
    print("== radplugin SDK 自检 ==")
    for test in (test_with_pluginapi, test_legacy_only, test_attach_compat):
        print("-", test.__name__)
        test()
    print("SDK SELFTEST OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
