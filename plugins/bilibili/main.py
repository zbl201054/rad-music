#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Rad Music - 哔哩哔哩（bilibili）播放源插件

这是一个「外部进程播放源插件」：宿主 radmusic_server 通过本地 HTTP JSON-RPC 调用它，
它再访问 bilibili 的 Web API，把视频翻译成 Rad Music 的模型（Readme 5.2 / 5.5）：
  · 听视频：一个视频 = 一首曲目，只取 DASH 音轨（不拉画面），可当音乐听
  · MV    ：一个视频 = 一条 MV，取混流 MP4（画面 + 声音）

启动（宿主会自动拉起，也可手动）：
    python plugins/bilibili/main.py --port 8849

协议：
    GET  /health                  → 200 {"ok": true, "version": "..."}
    POST /request                 → {"op": "...", "params": {...}} → {"code": 0, "data": {...}}
    GET  /media?u=&k=&e=&s=       → 媒体代理（带 Referer 回源 + Range 透传，bilibili 防盗链必需）
    GET  /login                   → Cookie 登录页（网页操作，写本机 cookie.txt）

支持的 op（与 plugin.json 的 capabilities 一致）：
    search        关键词搜索视频（作为「听视频」的曲目来源）
    get_song      视频元数据（可直接落 base.json）
    get_url       听视频：按音质返回 DASH 音轨地址（经本机代理）
    get_qualities 该视频可用的音频音质
    get_lyric     CC 字幕转 LRC（没有字幕时返回 1015，非致命）
    get_pic       封面
    get_playlist  收藏夹（fav:<id>）/ UP 主投稿（up:<mid>）/ 合集（season:<mid>:<season_id>）
    search_mv     搜索 MV（视频）
    get_mv        MV 播放地址（混流 MP4，带声音）
    check_login   当前登录态
    login_cookie  用 Cookie / SESSDATA 登录
    login_qr_start 扫码登录：生成二维码（返回 url + key，前端本地绘制）
    login_qr_check 扫码登录：按 key 轮询，成功后自动落盘 Cookie
    logout        退出登录（清除本机 Cookie）
    export_cookie 导出当前生效的 Cookie 明文（备份 / 迁移到其它设备）

登录（可选，用于 1080P+、大会员音质、收藏夹、UP 主投稿）：
    0) Rad Music 设置 → 插件 → 哔哩哔哩 → 扫码登录（B 站 App 扫一下即可）
    1) 环境变量   set RAD_BILIBILI_COOKIE="SESSDATA=...; bili_jct=..."
    2) cookie.txt 本目录下整行 Cookie 字符串
    3) config.json 里写 {"cookie": "..."}
    4) 浏览器打开 http://127.0.0.1:8849/login 直接粘贴
    Cookie 优先级：环境变量 > cookie.txt > config.json

为什么必须走 /media 代理：
    bilibili 的音视频 CDN 校验 Referer（缺 Referer 直接 403），并且返回
    Content-Type: application/octet-stream；浏览器的 <audio>/<video> 既改不了
    Referer，也认不出 MIME。所以插件在本地起一个只读代理，回源时补上 Referer 与 UA、
    透传 Range（拖动进度条必需），并把 Content-Type 纠正成 audio/mp4 / video/mp4。
"""

import argparse
import base64
import hashlib
import hmac
import html
import ipaddress
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1.4.1"

API = "https://api.bilibili.com"
PASSPORT = "https://passport.bilibili.com"   # 扫码登录（passport-login 二维码接口只在 passport 域）
REFERER = "https://www.bilibili.com/"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
HERE = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(HERE, "plugin.log")
COOKIE_FILE = os.path.join(HERE, "cookie.txt")
# 宿主托管账号模式（RAD_ACCOUNT_MODE=host）：凭据由宿主账户系统保存并经 params._host_account 下发，
# 插件不读写本地 cookie.txt，登录成功后把凭据放进 credential 字段回传宿主。
HOST_MANAGED = os.environ.get("RAD_ACCOUNT_MODE", "").strip().lower() == "host"
CONFIG_FILE = os.path.join(HERE, "config.json")

DEFAULT_PORT = 8849
PORT = DEFAULT_PORT            # /media 代理地址要用它拼绝对 URL
TIMEOUT = 20
RETRIES = 2
QPS = 5
PROXY_SECRET = secrets.token_hex(16)   # 每次进程启动重新生成：签名 URL 只在本进程有效
PROXY_TTL = 4 * 3600

# 歌单（收藏夹 / UP 投稿 / 合集）翻页参数：单页最多 20 / 50 / 100 条，
# 拉全量时按页循环；MAX_PLAYLIST_TRACKS 只是防御上限，避免接口异常 has_more 把循环卡死。
FAV_PAGE_SIZE = 20
MAX_PLAYLIST_TRACKS = 20000

# 音质定义：id 与宿主清单 plugin.json 的 quality_levels 一一对应（Readme 5.4）
QUALITY_SPECS = {
    "hires": {"label": "Hi-Res 无损", "level": "hires", "codec": "flac", "lossless": True,
              "bitrate": 1411, "sample_rate": 96000, "bit_depth": 24, "channels": 2},
    "dolby": {"label": "杜比全景声", "level": "high", "codec": "ec3", "lossless": False,
              "bitrate": 448, "sample_rate": 48000, "channels": 6},
    "a192": {"label": "192K", "level": "high", "codec": "aac", "lossless": False,
             "bitrate": 192, "sample_rate": 44100, "channels": 2},
    "a132": {"label": "132K", "level": "medium", "codec": "aac", "lossless": False,
             "bitrate": 132, "sample_rate": 44100, "channels": 2},
    "a64": {"label": "64K", "level": "low", "codec": "aac", "lossless": False,
            "bitrate": 64, "sample_rate": 44100, "channels": 2},
}
# 高 → 低
QUALITY_ORDER = ["hires", "dolby", "a192", "a132", "a64"]
QUALITY_RANK = {qid: len(QUALITY_ORDER) - index for index, qid in enumerate(QUALITY_ORDER)}

# bilibili DASH 音轨 id → 音质 id
AUDIO_QUALITY_BY_ID = {
    30251: "hires",   # Hi-Res 无损 FLAC（大会员）
    30250: "dolby",   # 杜比全景声（大会员）
    30280: "a192",    # 192K
    30232: "a132",    # 132K
    30216: "a64",     # 64K
}

# 宿主可能把归一化 level 或码率当音质传进来，统一映射到 quality_id
QUALITY_ALIASES = {
    "hires": "hires", "hi-res": "hires", "hi_res": "hires", "hi res": "hires",
    "lossless": "hires", "flac": "hires", "无损": "hires", "hires_lossless": "hires",
    "dolby": "dolby", "atmos": "dolby", "杜比": "dolby", "杜比全景声": "dolby",
    "a192": "a192", "192": "a192", "192k": "a192", "192000": "a192",
    "high": "a192", "exhigh": "a192", "320": "a192",
    "a132": "a132", "132": "a132", "132k": "a132", "132000": "a132", "medium": "a132",
    "a64": "a64", "64": "a64", "64k": "a64", "64000": "a64",
    "low": "a64", "standard": "a64",
}

# 视频清晰度（qn）：用于 MV 的显示规格
VIDEO_QN = {
    127: ("8K", 7680, 4320), 126: ("杜比视界", 3840, 2160), 125: ("HDR", 3840, 2160),
    120: ("4K", 3840, 2160), 116: ("1080P60", 1920, 1080), 112: ("1080P+", 1920, 1080),
    80: ("1080P", 1920, 1080), 74: ("720P60", 1280, 720), 64: ("720P", 1280, 720),
    32: ("480P", 852, 480), 16: ("360P", 640, 360), 6: ("240P", 426, 240),
}

# WBI 签名的字符重排表（bilibili 前端固定常量）
MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
    26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
    20, 34, 44, 52,
]

OP_ALIASES = {
    "song": "get_song", "info": "get_song", "detail": "get_song", "video": "get_song",
    "url": "get_url", "play_url": "get_url", "stream": "get_url", "audio": "get_url",
    "quality": "get_qualities", "qualities": "get_qualities",
    "lyric": "get_lyric", "subtitle": "get_lyric", "cc": "get_lyric",
    "pic": "get_pic", "cover": "get_pic",
    "playlist": "get_playlist", "fav": "get_playlist", "favorites": "get_playlist",
    "favlist": "get_playlist", "season": "get_playlist",
    "mv": "get_mv", "mv_search": "search_mv", "search_video": "search_mv",
    "artist": "get_artist", "artist_mvs": "get_artist_mvs", "fav_folders": "get_fav_folders",
    "user": "search_artist", "search_user": "search_artist", "up_home": "get_artist",
    "login": "check_login", "state": "check_login", "account": "check_login",
    "cookie": "login_cookie",
    "qrcode": "login_qr_start", "qr_start": "login_qr_start",
    "qr_check": "login_qr_check", "login_qr": "login_qr_check",
    "export_cookies": "export_cookie", "cookie_export": "export_cookie", "dump_cookie": "export_cookie",
    "settings": "settings_get",
    "scrobble": "report_play", "play_record": "report_play", "report": "report_play",
}


# ---------------------------------------------------------------- 基础工具
def log(message):
    """写插件日志（超过 4 MiB 轮转一份 .1）"""
    try:
        if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 4 * 1024 * 1024:
            try:
                os.replace(LOG_FILE, LOG_FILE + ".1")
            except OSError:
                pass
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            handle.write("[%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), message))
    except OSError:
        pass


def as_int(value, default=0):
    try:
        if value is None or value == "":
            return default
        return int(float(value))
    except (TypeError, ValueError):
        return default


def sha_for(item_key):
    return hashlib.sha256(("bilibili:" + str(item_key)).encode("utf-8")).hexdigest()


def mv_sha_for(item_key):
    # MV 与同名曲目 id 会撞车，加前缀区分（Readme 1.13 规则 1）
    return hashlib.sha256(("bilibili:mv:" + str(item_key)).encode("utf-8")).hexdigest()


def normalize_cover(url):
    """封面统一 https（bilibili 常返回 //i0.hdslb.com/... 协议相对地址）"""
    if not url:
        return ""
    text = str(url).strip()
    if text.startswith("//"):
        text = "https:" + text
    elif text.startswith("http://"):
        text = "https://" + text[len("http://"):]
    return text


def strip_tags(text):
    """去掉搜索结果的 <em class="keyword"> 高亮并还原 HTML 实体"""
    if not text:
        return ""
    cleaned = re.sub(r"<[^>]+>", "", str(text))
    return html.unescape(cleaned).strip()


def parse_duration(text):
    """bilibili 的 "3:54" / "845:22" / "1:02:03" → 秒"""
    if isinstance(text, (int, float)):
        return max(0, int(text))
    raw = str(text or "").strip()
    if not raw:
        return 0
    if raw.isdigit():
        return int(raw)
    total = 0
    for part in raw.split(":"):
        if not part.isdigit():
            return 0
        total = total * 60 + int(part)
    return total


def quality_json(quality_id, entry=None):
    """音质描述；entry 为 DASH 音轨原始条目时用真实规格覆盖声明值"""
    spec = QUALITY_SPECS.get(quality_id)
    if not spec:
        return {}
    data = dict(spec)
    data["id"] = quality_id
    data["quality_id"] = quality_id
    if isinstance(entry, dict):
        bandwidth = as_int(entry.get("bandwidth"))
        if bandwidth > 0:
            data["bitrate"] = max(1, int(round(bandwidth / 1000.0)))  # DASH 是 bps，宿主 bitrate 用 kbps
        codecs = str(entry.get("codecs") or entry.get("codec") or "").lower()
        if "flac" in codecs:
            data["codec"] = "flac"
        elif "ec-3" in codecs or "ec3" in codecs or "eac3" in codecs:
            data["codec"] = "ec3"
        elif "mp4a" in codecs or "aac" in codecs:
            data["codec"] = "aac"
        sample_rate = as_int(entry.get("sampleRate") or entry.get("sample_rate"))
        if sample_rate > 0:
            data["sample_rate"] = sample_rate
        bit_depth = as_int(entry.get("bitDepth") or entry.get("bit_depth"))
        if bit_depth > 0:
            data["bit_depth"] = bit_depth
    return data


def normalize_quality(value):
    """把宿主传来的音质（id / level / 码率 / 中文）归一化到 quality_id；无法识别返回 None"""
    text = str(value or "").strip().lower()
    if not text or text in ("auto", "best", "default", "0"):
        return None
    if text in QUALITY_SPECS:
        return text
    return QUALITY_ALIASES.get(text)


def pick_audio(audios, requested):
    """从高到低排列的音轨里挑一条：目标档不可用时降到「不高于目标」的最高档"""
    if not audios:
        return None
    wanted = normalize_quality(requested)
    if wanted is None:
        return audios[0]
    rank = QUALITY_RANK.get(wanted, 0)
    for audio in audios:
        if QUALITY_RANK.get(audio["quality_id"], 0) <= rank:
            return audio
    return audios[-1]


def parse_item_id(raw):
    """视频标识 → (bvid, aid, 分P)；支持 BV 号 / av 号 / 数字 aid / 视频链接"""
    text = str(raw or "").strip()
    if not text:
        raise PluginError(1007, "缺少参数 id（视频标识：BV 号 / av 号 / 视频链接）")

    page = 1
    match = re.search(r"[?&#]p=(\d+)", text)
    if match:
        page = max(1, as_int(match.group(1), 1))
    else:
        match = re.search(r":p(\d+)$", text, re.IGNORECASE)
        if match:
            page = max(1, as_int(match.group(1), 1))

    body = re.split(r"[?&#]", text)[0].strip().rstrip("/")
    match = re.search(r"bv([0-9a-zA-Z]{10})", body, re.IGNORECASE)
    if match:
        return "BV" + match.group(1), None, page
    match = re.search(r"av(\d+)", body, re.IGNORECASE)
    if match:
        return None, int(match.group(1)), page
    if body.isdigit():
        return None, int(body), page
    raise PluginError(1007, "无法识别的视频标识: %s（支持 BV 号 / av 号 / 视频链接）" % raw)


def item_key_of(bvid, page):
    return bvid if page <= 1 else "%s?p=%d" % (bvid, page)


def mask_cookie(text):
    """日志/接口里脱敏 Cookie，只留 SESSDATA 前 6 位"""
    match = re.search(r"SESSDATA=([^;]+)", text or "")
    if not match:
        return "(未配置)"
    value = match.group(1)
    return "SESSDATA=%s…" % value[:6]


# 扫码登录成功后要落盘的字段（bilibili 只在这几条 Set-Cookie 里给登录凭据）
LOGIN_COOKIE_NAMES = ("SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid")


def _join_cookie_pairs(pairs):
    """按名字去重拼成 Cookie 头（同名只保留第一次出现的值）"""
    seen = set()
    parts = []
    for name, value in pairs:
        name = name.strip()
        if not name or name in seen:
            continue
        seen.add(name)
        parts.append("%s=%s" % (name, value.strip()))
    return "; ".join(parts)


def cookies_from_headers(headers):
    """从响应头里拼出登录 Cookie：poll 成功时 Set-Cookie 带 SESSDATA 等"""
    try:
        raw_list = headers.get_all("Set-Cookie") or []
    except (AttributeError, TypeError):
        raw_list = []
    pairs = []
    for raw in raw_list:
        pair = str(raw).split(";", 1)[0]
        if "=" not in pair:
            continue
        name, _, value = pair.partition("=")
        pairs.append((name, value))
    return _join_cookie_pairs(pairs)


def cookies_from_query(url):
    """兜底：扫码成功时 data.url 的查询串里也带 SESSDATA（保留原始编码，不解码）"""
    query = urllib.parse.urlparse(str(url or "")).query
    if not query:
        return ""
    pairs = []
    for chunk in query.split("&"):
        name, _, value = chunk.partition("=")
        if name in LOGIN_COOKIE_NAMES and value:
            pairs.append((name, value))
    return _join_cookie_pairs(pairs)


# ---------------------------------------------------------------- 异常与基础设施
class PluginError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class TtlCache:
    def __init__(self, max_entries=1024):
        self._data = {}
        self._lock = threading.Lock()
        self._max = max_entries

    def get(self, key):
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return None
            expires, value = entry
            if expires < time.time():
                self._data.pop(key, None)
                return None
            return value

    def set(self, key, value, ttl):
        with self._lock:
            if len(self._data) >= self._max:
                # 简单清理：先丢已过期的，再丢最早写入的
                now = time.time()
                for old in [k for k, v in self._data.items() if v[0] < now][:64]:
                    self._data.pop(old, None)
                if len(self._data) >= self._max:
                    self._data.pop(next(iter(self._data)), None)
            self._data[key] = (time.time() + ttl, value)

    def invalidate(self, prefix=""):
        with self._lock:
            for key in [k for k in self._data if k.startswith(prefix)]:
                self._data.pop(key, None)


class RateLimiter:
    def __init__(self, qps):
        self.qps = qps
        self._interval = 1.0 / qps if qps > 0 else 0.0
        self._next = 0.0
        self._lock = threading.Lock()

    def acquire(self):
        if self._interval <= 0:
            return
        with self._lock:
            now = time.time()
            if now < self._next:
                time.sleep(min(1.0, self._next - now))
                now = self._next
            self._next = now + self._interval


class CookieStore:
    """Cookie 持久化：环境变量 > cookie.txt > config.json"""

    def __init__(self, config):
        self.text = ""
        self.source = ""
        self._config = config or {}
        self.load()

    def load(self):
        if HOST_MANAGED:
            self.text, self.source = "", "宿主账户"
            return
        env = str(os.environ.get("RAD_BILIBILI_COOKIE") or "").strip()
        if env:
            self.text, self.source = env, "环境变量"
            return
        try:
            with open(COOKIE_FILE, "r", encoding="utf-8", errors="replace") as handle:
                text = handle.read().strip()
            if text:
                self.text, self.source = text, "cookie.txt"
                return
        except OSError:
            pass
        configured = str((self._config or {}).get("cookie") or "").strip()
        if configured:
            self.text, self.source = configured, "config.json"
        else:
            self.text, self.source = "", ""

    def save(self, text):
        text = str(text or "").strip()
        if HOST_MANAGED:
            self.text = text
            self.source = "宿主账户"
            return
        with open(COOKIE_FILE, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
        self.text = text
        self.source = "cookie.txt"

    def clear(self):
        self.text = ""
        self.source = "宿主账户" if HOST_MANAGED else ""
        if HOST_MANAGED:
            return
        try:
            if os.path.exists(COOKIE_FILE):
                os.remove(COOKIE_FILE)
        except OSError:
            pass

    def has_sessdata(self):
        return "SESSDATA=" in (self.text or "")

    def sessdata(self):
        match = re.search(r"SESSDATA=([^;]+)", self.text or "")
        return match.group(1) if match else ""

    def csrf(self):
        match = re.search(r"bili_jct=([^;]+)", self.text or "")
        return match.group(1) if match else ""


# ---------------------------------------------------------------- bilibili 客户端
class WbiSigner:
    """bilibili WBI 签名：nav 接口拿 img_key/sub_key → 重排取 32 位 mixin key → md5 拼 w_rid"""

    def __init__(self, client):
        self._client = client
        self._mixin = ""
        self._stamp = 0.0
        self._lock = threading.Lock()

    def invalidate(self):
        with self._lock:
            self._mixin = ""
            self._stamp = 0.0

    def _key(self):
        with self._lock:
            if self._mixin and time.time() - self._stamp < 900:
                return self._mixin
        data = self._client.http("/x/web-interface/nav", action="获取签名密钥", tolerate=(-101,))
        images = data.get("wbi_img") or {}
        img = str(images.get("img_url") or "").rsplit("/", 1)[-1].split(".")[0]
        sub = str(images.get("sub_url") or "").rsplit("/", 1)[-1].split(".")[0]
        if not img or not sub:
            raise PluginError(1011, "bilibili 未返回签名密钥（wbi_img 为空）")
        origin = img + sub
        mixin = "".join(origin[index] for index in MIXIN_KEY_ENC_TAB if index < len(origin))[:32]
        with self._lock:
            self._mixin = mixin
            self._stamp = time.time()
        return mixin

    def sign(self, params):
        payload = {}
        for key, value in (params or {}).items():
            if value is None:
                continue
            payload[str(key)] = value if isinstance(value, str) else str(value)
        payload["wts"] = str(int(time.time()))
        query = urllib.parse.urlencode(sorted(payload.items()))
        query = "".join(char for char in query if char not in "!'()*")
        return query + "&w_rid=" + hashlib.md5((query + self._key()).encode("utf-8")).hexdigest()


class BiliClient:
    def __init__(self, cookies):
        self.cookies = cookies
        self.cache = TtlCache()
        self.limiter = RateLimiter(QPS)
        self.wbi = WbiSigner(self)
        self._buvid = ""
        self._buvid_lock = threading.Lock()
        # 暴露给设置面板（不含 cookie，cookie 由专用 op 管理）
        self.config = {
            "qps": QPS,
            "timeout_seconds": TIMEOUT,
            "retries": RETRIES,
        }

    # -------------------------------------------------- HTTP
    def _headers(self, referer=REFERER, extra=None):
        headers = {
            "User-Agent": USER_AGENT,
            "Referer": referer,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9",
        }
        cookie = self.cookie_header()
        if cookie:
            headers["Cookie"] = cookie
        if extra:
            headers.update(extra)
        return headers

    def cookie_header(self):
        parts = []
        if self._buvid:
            parts.append(self._buvid)
        if self.cookies.text:
            parts.append(self.cookies.text)
        return "; ".join(parts)

    def ensure_buvid(self):
        """没有登录 Cookie 时补一个 buvid3/buvid4，降低被风控的概率"""
        if self._buvid or self.cookies.has_sessdata():
            return
        with self._buvid_lock:
            if self._buvid:
                return
            try:
                data = self.http("/x/frontend/finger/spi", action="获取设备标识")
                b3 = str(data.get("b_3") or "")
                b4 = str(data.get("b_4") or "")
                if b3:
                    self._buvid = "buvid3=%s" % b3 + ("; buvid4=%s" % b4 if b4 else "")
            except PluginError as error:
                log("获取 buvid 失败：%s" % error.message)

    def http(self, path, params=None, action="请求", sign=False, tolerate=(), data=None, referer=REFERER):
        """GET bilibili API；返回 data 字段。业务码非 0 抛 PluginError（tolerate 里的码放行）"""
        base = path if re.match(r"^https?://", path) else API + path
        last_error = None
        for attempt in range(RETRIES + 1):
            url = base
            if params:
                query = self.wbi.sign(params) if sign else urllib.parse.urlencode(params)
                url += ("&" if "?" in url else "?") + query
            self.limiter.acquire()
            try:
                request = urllib.request.Request(url, data=data, headers=self._headers(referer=referer))
                with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                    body = response.read()
            except urllib.error.HTTPError as error:
                body = b""
                try:
                    body = error.read()
                except Exception:  # noqa: BLE001 - 读取错误体失败不影响主流程
                    pass
                if error.code == 412:
                    raise PluginError(1014, "%s被 bilibili 风控拦截（412），请稍后重试或配置登录 Cookie" % action)
                if error.code == 404:
                    raise PluginError(1004, "%s失败：资源不存在（404）" % action)
                if error.code in (429, 500, 502, 503, 504) and attempt < RETRIES:
                    last_error = error
                    time.sleep(0.6 * (attempt + 1))
                    continue
                raise PluginError(1011, "%s失败：HTTP %d %s" % (
                    action, error.code, body[:120].decode("utf-8", "replace")))
            except (urllib.error.URLError, OSError, ValueError) as error:
                last_error = error
                if attempt < RETRIES:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                raise PluginError(1011, "%s失败：无法访问 bilibili（%s）" % (action, error))

            try:
                payload = json.loads(body.decode("utf-8", "replace") or "{}")
            except ValueError:
                raise PluginError(1011, "%s失败：返回的不是合法 JSON（可能被风控或需要登录）" % action)
            code = as_int(payload.get("code"), 0)
            if code == 0 or code in tolerate:
                return payload.get("data") or {}
            # 签名失效（-403）时刷新 mixin key 重签一次
            if code == -403 and sign and attempt == 0:
                self.wbi.invalidate()
                continue
            if code in (-799, -509) and attempt < RETRIES:
                last_error = PluginError(1014, "请求过于频繁（%d）" % code)
                time.sleep(0.8 * (attempt + 1))
                continue
            raise self._business_error(code, action)
        raise PluginError(1014, "请求失败：%s" % (last_error or "重试次数用尽"))

    @staticmethod
    def _business_error(code, action):
        messages = {
            -101: "该内容需要登录 bilibili（可在插件登录页粘贴 Cookie）",
            -400: "请求参数错误",
            -403: "访问权限不足（可能需要登录或签名失效）",
            -404: "视频不存在或已失效",
            -352: "触发 bilibili 风控（-352），请稍后重试或配置登录 Cookie",
            -799: "请求过于频繁（-799），请稍后重试",
            87007: "该清晰度需要大会员",
            87008: "该清晰度需要大会员",
            -10403: "该视频存在地区限制，当前网络无法播放",
            62002: "稿件不可见",
            62003: "稿件审核中",
            62004: "稿件审核中",
        }
        text = messages.get(code)
        if text is None:
            text = "bilibili 返回错误码 %d" % code
        if code in (-101, 87007, 87008, -10403):
            return PluginError(1021, text)
        if code in (-404, 62002, 62003, 62004):
            return PluginError(1004, text)
        if code == -400:
            return PluginError(1007, "视频标识不合法或请求参数错误")
        if code in (-352, -799, -509):
            return PluginError(1014, text)
        return PluginError(1011, "%s（%s）" % (text, action))

    # -------------------------------------------------- 账号
    def nav(self):
        data = self.http("/x/web-interface/nav", action="检查登录态", tolerate=(-101,))
        return data

    def account_state(self, refresh=False):
        if not refresh:
            cached = self.cache.get("account")
            if cached is not None:
                return cached
        data = self.nav()
        vip = as_int(data.get("vipStatus"), 0)
        state = {
            "logged_in": bool(data.get("isLogin")),
            "uname": data.get("uname") or "",
            "mid": data.get("mid") or "",
            "face": normalize_cover(data.get("face")),
            "level": as_int((data.get("level_info") or {}).get("current_level")),
            "vip": vip == 1,
            "vip_label": {0: "普通用户", 1: "大会员", 2: "年度大会员"}.get(as_int(data.get("vipType")), "普通用户"),
            "cookie_configured": bool(self.cookies.text),
            "cookie_masked": mask_cookie(self.cookies.text),
            "cookie_source": self.cookies.source,
            "money": as_int(data.get("money")),
        }
        self.cache.set("account", state, 60)
        return state

    def apply_host_account(self, cookie):
        """宿主下发的插件账户凭据：切到宿主托管模式并替换内存 Cookie"""
        global HOST_MANAGED
        HOST_MANAGED = True
        text = str(cookie or "").strip()
        if text != (self.cookies.text or ""):
            self.cookies.text = text
            self.cookies.source = "宿主账户"
            self.cache.invalidate()
            self._buvid = ""
            try:
                self.wbi.invalidate()
            except Exception:
                pass

    def login_with_cookie(self, text):
        text = str(text or "").strip()
        if not text:
            raise PluginError(1007, "Cookie 不能为空（至少需要 SESSDATA）")
        # 允许只粘贴 SESSDATA 的值
        if "=" not in text:
            text = "SESSDATA=" + text
        text = re.sub(r"\s+", " ", text).strip().strip(";")
        if "SESSDATA=" not in text:
            raise PluginError(1007, "Cookie 里没有 SESSDATA，无法登录（可只粘贴 SESSDATA 的值）")
        previous = self.cookies.text
        self.cookies.text = text
        self.cache.invalidate("account")
        self._buvid = ""
        try:
            state = self.account_state(refresh=True)
        except PluginError:
            self.cookies.text = previous
            self.cache.invalidate("account")
            raise
        if not state["logged_in"]:
            self.cookies.text = previous
            self.cache.invalidate("account")
            raise PluginError(1003, "Cookie 无效或已过期（nav 返回未登录）")
        self.cookies.save(text)
        self.cache.invalidate()
        log("登录成功：%s（uid=%s，%s）" % (state["uname"], state["mid"], state["vip_label"]))
        return state

    # -------------------------------------------------- 扫码登录
    # bilibili 官方 passport 二维码：generate 拿 url + qrcode_key，
    # 再按 key 轮询 poll；轮询成功时登录凭据在 Set-Cookie 里（SESSDATA / bili_jct / DedeUserID）。
    def qr_start(self):
        """生成登录二维码：url 交给前端本地绘制，key 用于轮询"""
        data = self.http(PASSPORT + "/x/passport-login/web/qrcode/generate", action="生成登录二维码")
        url = str(data.get("url") or "")
        key = str(data.get("qrcode_key") or "")
        if not url or not key:
            raise PluginError(1011, "bilibili 未返回二维码内容")
        log("已生成扫码登录二维码（key=%s…）" % key[:8])
        return {
            "platform": "bilibili",
            "url": url,
            "qr_url": url,
            "key": key,
            "status": "waiting",
            "expires_in": 180,
            "hint": "用哔哩哔哩 App 扫码，并在手机上点确认",
        }

    def qr_check(self, key):
        """轮询扫码结果：waiting / scanned / expired / success"""
        key = str(key or "").strip()
        if not key:
            raise PluginError(1007, "缺少二维码 key，请重新生成二维码")
        url = PASSPORT + "/x/passport-login/web/qrcode/poll?" + urllib.parse.urlencode({"qrcode_key": key})
        self.limiter.acquire()
        try:
            request = urllib.request.Request(url, headers=self._headers())
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = response.read()
                headers = response.headers
        except urllib.error.HTTPError as error:
            if error.code == 412:
                raise PluginError(1014, "查询扫码状态被 bilibili 风控拦截（412），请稍后重试")
            raise PluginError(1011, "查询扫码状态失败：HTTP %d" % error.code)
        except (urllib.error.URLError, OSError, ValueError) as error:
            raise PluginError(1011, "查询扫码状态失败：无法访问 bilibili（%s）" % error)

        try:
            payload = json.loads(body.decode("utf-8", "replace") or "{}")
        except ValueError:
            raise PluginError(1011, "扫码状态返回的不是合法 JSON（可能被风控）")
        top = as_int(payload.get("code"), 0)
        if top != 0:
            raise PluginError(1011, "查询扫码状态失败：%s" % (
                payload.get("message") or ("code %d" % top)))
        data = payload.get("data") or {}
        state = as_int(data.get("code"), -1)

        out = {"platform": "bilibili", "key": key}
        if state == 86101:
            out.update(status="waiting", hint="等待扫码")
            return out
        if state == 86090:
            out.update(status="scanned", hint="已扫码，请在手机上确认登录")
            return out
        if state == 86038:
            out.update(status="expired", hint="二维码已过期，请刷新")
            return out

        cookies = cookies_from_headers(headers)
        if "SESSDATA=" not in cookies:
            cookies = cookies_from_query(data.get("url", ""))
        # 部分节点返回 0 却不给 Cookie，另一些返回 -1 但 Set-Cookie 齐全，两种都按成功处理
        if state != 0 and not (state == -1 and "SESSDATA=" in cookies):
            raise PluginError(1011, "未知扫码状态 %d" % state)
        if "SESSDATA=" not in cookies:
            raise PluginError(1011, "扫码成功但没拿到登录 Cookie，请改用粘贴 Cookie 登录")

        self.cookies.save(cookies)
        self.cache.invalidate()
        self._buvid = ""
        self.wbi.invalidate()
        try:
            login = dict(self.account_state(refresh=True))
        except PluginError as error:
            log("扫码登录后校验账号失败：%s" % error.message)
            login = {"logged_in": False, "uname": "", "mid": ""}
        login["platform"] = "bilibili"
        logged_in = bool(login.get("logged_in"))
        if logged_in:
            log("扫码登录成功：%s（uid=%s）" % (login.get("uname") or "-", login.get("mid") or "-"))
        out.update(
            status="success",
            login=login,
            hint="登录成功" if logged_in else "Cookie 已保存，但账号校验未通过（可能被风控，稍后再试）",
        )
        return out

    def logout(self):
        self.cookies.clear()
        self.cache.invalidate()
        self._buvid = ""
        log("已退出登录")
        return {"logged_in": False, "cookie_configured": False}

    def export_cookie(self):
        """导出当前生效的 Cookie 明文（用于备份 / 迁移到其它设备 / 反馈问题）"""
        text = str(self.cookies.text or "").strip()
        names = []
        for chunk in text.replace("\n", ";").split(";"):
            if "=" not in chunk:
                continue
            name = chunk.split("=", 1)[0].strip()
            if name and name not in names:
                names.append(name)
        state = self.cache.get("account") or {}
        return {
            "platform": "bilibili",
            "cookie": text,
            "cookie_present": bool(text),
            "cookie_names": names,
            "cookie_count": len(names),
            "cookie_masked": mask_cookie(text),
            "cookie_source": "宿主账户" if HOST_MANAGED else (self.cookies.source or "运行时内存"),
            "cookie_file": COOKIE_FILE,
            "logged_in": bool(state.get("logged_in")),
            "nickname": state.get("uname") or "",
            "user_id": state.get("mid") or "",
            "exported_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "filename": "bilibili-cookie-%s.txt" % time.strftime("%Y%m%d-%H%M"),
        }

    # -------------------------------------------------- 视频
    def video(self, raw_id, force=False):
        bvid, aid, page = parse_item_id(raw_id)
        cache_key = "view:%s:%s:%d" % (bvid or "", aid or "", page)
        if not force:
            cached = self.cache.get(cache_key)
            if cached is not None:
                return cached

        params = {"bvid": bvid} if bvid else {"aid": aid}
        data = self.http("/x/web-interface/view", params, action="获取视频信息")
        if not data or not data.get("bvid"):
            raise PluginError(1004, "视频不存在: %s" % raw_id)

        pages = data.get("pages") or []
        index = min(max(page, 1), len(pages)) - 1 if pages else 0
        part = pages[index] if pages and index < len(pages) else {}
        cid = part.get("cid") or data.get("cid")
        if not cid:
            raise PluginError(1004, "视频缺少 cid，无法取播放地址: %s" % raw_id)

        canonical = item_key_of(data["bvid"], index + 1)
        title = strip_tags(data.get("title") or "")
        part_title = strip_tags(part.get("part") or "")
        if len(pages) > 1 and part_title and part_title not in title:
            display = "%s - P%d %s" % (title, index + 1, part_title)
        else:
            display = title
        owner = data.get("owner") or {}
        state = as_int(data.get("state"), 0)
        video = {
            "bvid": data["bvid"],
            "aid": as_int(data.get("aid")),
            "cid": as_int(cid),
            "item_id": canonical,
            "page": index + 1,
            "page_count": len(pages),
            "part_title": part_title,
            "title": title,
            "display_title": display,
            "author": strip_tags(owner.get("name") or ""),
            "mid": as_int(owner.get("mid")),
            "pic": normalize_cover(data.get("pic")),
            "duration": as_int(part.get("duration") or data.get("duration")),
            "pubdate": as_int(data.get("pubdate")),
            "desc": data.get("desc") or "",
            "tname": data.get("tname_v2") or data.get("tname") or "",
            "state": state,
            "is_ugc_pay": as_int((data.get("rights") or {}).get("ugc_pay")),
            "stat": data.get("stat") or {},
            "dimension": data.get("dimension") or {},
            "available": state == 0,
            "reason": "" if state == 0 else "稿件当前不可见（state=%d）" % state,
        }
        self.cache.set(cache_key, video, 600)
        return video

    def post_form(self, path, form, action="请求", timeout=8):
        """POST application/x-www-form-urlencoded；返回解析后的 JSON（不做重试，上报类用）"""
        url = path if re.match(r"^https?://", path) else API + path
        body = urllib.parse.urlencode(form).encode("utf-8")
        headers = self._headers(extra={"Content-Type": "application/x-www-form-urlencoded; charset=utf-8"})
        request = urllib.request.Request(url, data=body, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read()
        except urllib.error.HTTPError as error:
            raw = b""
            try:
                raw = error.read() or b""
            except Exception:  # noqa: BLE001 - 读不到错误体不影响返回
                raw = b""
            payload = None
            try:
                payload = json.loads(raw.decode("utf-8", "replace") or "{}")
            except ValueError:
                payload = None
            if isinstance(payload, dict):
                return payload
            return {"code": -1, "message": "HTTP %d" % error.code}
        except (urllib.error.URLError, OSError, ValueError) as error:
            return {"code": -1, "message": str(error)}
        try:
            payload = json.loads(raw.decode("utf-8", "replace") or "{}")
        except ValueError:
            return {"code": -1, "message": "返回不是合法 JSON"}
        return payload if isinstance(payload, dict) else {"code": -1, "message": "返回格式异常"}

    def report_play(self, video, progress=0):
        """向 bilibili 历史记录上报观看进度（/x/v2/history/report，需 SESSDATA + csrf）"""
        if not self.cookies.has_sessdata():
            return {"platform": "bilibili", "id": video.get("item_id", ""),
                    "uploaded": False, "reason": "未登录哔哩哔哩"}
        csrf = self.cookies.csrf()
        if not csrf:
            return {"platform": "bilibili", "id": video.get("item_id", ""),
                    "uploaded": False, "reason": "登录 Cookie 缺少 bili_jct（csrf）"}
        try:
            seconds = max(0, int(round(float(progress or 0))))
        except (TypeError, ValueError):
            seconds = 0
        form = {
            "aid": str(video.get("aid") or ""),
            "cid": str(video.get("cid") or ""),
            "progress": str(seconds),
            "platform": "android",
            "csrf": csrf,
        }
        reply = self.post_form("/x/v2/history/report", form, action="上报播放记录")
        code = as_int(reply.get("code"), -1)
        uploaded = code == 0
        if uploaded:
            log("听歌记录上报成功 id=%s progress=%s" % (video.get("item_id", ""), seconds))
        else:
            log("听歌记录上报失败 id=%s code=%s %s" % (
                video.get("item_id", ""), code, reply.get("message") or ""))
        data = {
            "platform": "bilibili",
            "id": video.get("item_id", ""),
            "uploaded": uploaded,
            "code": code,
            "progress": seconds,
        }
        if not uploaded:
            data["reason"] = str(reply.get("message") or ("code=%s" % code))
        return data

    def playurl(self, video, fnval=4048, qn=0):
        """取播放地址；优先 WBI 端点，失败退回旧端点"""
        cache_key = "playurl:%s:%d:%d:%d" % (video["bvid"], video["cid"], fnval, qn)
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached
        params = {"bvid": video["bvid"], "cid": video["cid"], "fnval": fnval, "fnver": 0, "fourk": 1}
        if qn:
            params["qn"] = qn
        try:
            self.ensure_buvid()
            data = self.http("/x/player/wbi/playurl", params, action="获取播放地址", sign=True)
        except PluginError as error:
            if error.code not in (1011, 1014):
                raise
            data = self.http("/x/player/playurl", params, action="获取播放地址")
        if not data:
            raise PluginError(1021, "bilibili 没有返回播放地址")
        self.cache.set(cache_key, data, 60)
        return data

    def dash_audios(self, video):
        """DASH 音轨列表（按音质从高到低）"""
        data = self.playurl(video, fnval=4048)
        dash = data.get("dash") or {}
        entries = []
        for entry in (dash.get("audio") or []):
            if isinstance(entry, dict):
                entries.append(entry)
        # Hi-Res（30251）与杜比（30250）不在 dash.audio 里，B 站单独放在
        # dash.flac.audio / dash.dolby.audio；只读 dash.audio 会永远拿不到这两档。
        for group_key in ("flac", "dolby"):
            group = dash.get(group_key)
            inner = group.get("audio") if isinstance(group, dict) else group
            if isinstance(inner, dict):
                entries.append(inner)
            elif isinstance(inner, list):
                entries.extend(item for item in inner if isinstance(item, dict))
        audios = []
        seen = set()
        for entry in entries:
            url = entry.get("baseUrl") or entry.get("base_url") or ""
            if not url:
                backups = entry.get("backupUrl") or entry.get("backup_url") or []
                url = backups[0] if backups else ""
            if not url:
                continue
            audio_id = as_int(entry.get("id"))
            quality_id = AUDIO_QUALITY_BY_ID.get(audio_id)
            if not quality_id:
                bandwidth = as_int(entry.get("bandwidth"))
                if bandwidth >= 180000:
                    quality_id = "a192"
                elif bandwidth >= 90000:
                    quality_id = "a132"
                else:
                    quality_id = "a64"
            if quality_id in seen:
                continue
            seen.add(quality_id)
            audios.append({
                "id": audio_id,
                "quality_id": quality_id,
                "bandwidth": as_int(entry.get("bandwidth")),
                "codecs": entry.get("codecs") or "",
                "mime": entry.get("mimeType") or "audio/mp4",
                "url": url,
                "raw": entry,
            })
        audios.sort(key=lambda item: QUALITY_RANK.get(item["quality_id"], 0), reverse=True)
        return audios

    def dash_locked(self, video):
        """视频声明了 Hi-Res / 杜比音轨，但当前账号拿不到地址 → [(quality_id, 原因)]

        B 站的 dash.flac.display / dash.dolby.type 表示「该视频有这一档」，
        audio 为 null 说明当前 cookie 没有权限（通常是大会员）或该档无地址。
        """
        try:
            data = self.playurl(video, fnval=4048)
        except PluginError:
            return []
        dash = data.get("dash") or {}
        if not dash:
            return []
        try:
            vip = bool(self.account_state().get("vip"))
        except PluginError:
            vip = False
        hint = "" if vip else "，需要大会员"
        locked = []
        flac = dash.get("flac") if isinstance(dash.get("flac"), dict) else {}
        if flac and flac.get("display") and not flac.get("audio"):
            locked.append(("hires", "该视频有 Hi-Res 无损音轨" + hint))
        dolby = dash.get("dolby") if isinstance(dash.get("dolby"), dict) else {}
        if dolby and as_int(dolby.get("type")) > 0 and not dolby.get("audio"):
            locked.append(("dolby", "该视频有杜比全景声音轨" + hint))
        return locked

    def quality_items(self, video):
        """完整音质声明：可播的带真实规格在前，无权限的 available=False 在后"""
        try:
            audios = self.dash_audios(video)
        except PluginError as error:
            if error.code in (1004, 1021):
                return [], False, error.message
            audios = []
        items = [quality_json(audio["quality_id"], audio.get("raw")) for audio in audios]
        have = {item.get("quality_id") for item in items}
        if audios:
            for quality_id, why in self.dash_locked(video):
                if quality_id in have:
                    continue
                locked = quality_json(quality_id)
                locked["available"] = False
                locked["reason"] = why
                items.append(locked)
                have.add(quality_id)
        if not items:
            # 网络异常等兜底：声明保守档位，避免菜单空掉
            items = [quality_json(quality_id) for quality_id in ("a192", "a132", "a64")]
        for item in items:
            item.setdefault("available", True)
        return items, bool(audios), ""

    def qualities_of(self, video):
        """(音质列表, 是否可播放, 不可用原因)；网络异常时降级为声明音质"""
        try:
            audios = self.dash_audios(video)
            if audios:
                return [audio["quality_id"] for audio in audios], True, ""
            return ["a192", "a132", "a64"], True, ""
        except PluginError as error:
            if error.code in (1004, 1021):
                return [], False, error.message
            return ["a192", "a132", "a64"], True, error.message

    # -------------------------------------------------- 搜索
    def search_videos(self, keyword, page, page_size):
        page = max(1, as_int(page, 1))
        page_size = min(50, max(1, as_int(page_size, 20)))
        self.ensure_buvid()
        data = self.http(
            "/x/web-interface/wbi/search/type",
            {"search_type": "video", "keyword": keyword, "page": page, "page_size": page_size},
            action="搜索视频",
            sign=True,
        )
        raw_items = data.get("result") or []
        items = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            bvid = str(raw.get("bvid") or "").strip()
            if not bvid.startswith("BV"):
                continue  # 课堂 / 专栏等非视频结果直接跳过
            items.append(self.search_item_from_bili(raw, bvid))
        return {
            "items": items,
            "keyword": keyword,
            "page": page,
            "page_size": page_size,
            "total": as_int(data.get("numResults"), len(items)),
            "has_more": page < as_int(data.get("numPages"), 0),
        }

    def search_item_from_bili(self, raw, bvid):
        duration = parse_duration(raw.get("duration"))
        title = strip_tags(raw.get("title") or "")
        author = strip_tags(raw.get("author") or "")
        pic = normalize_cover(raw.get("pic") or "")
        return {
            "platform": "bilibili",
            "id": bvid,
            "item_id": bvid,
            "sha": sha_for(bvid),
            "name": title,
            "title": title,
            "artists": [author] if author else [],
            "artist": author,
            "author": author,
            "album": "",
            "duration_seconds": duration,
            "pic": pic,
            "cover": pic,
            "available": True,
            "reason": "",
            "artist_id": as_int(raw.get("mid")),
            "aid": as_int(raw.get("aid")),
            "pubdate": as_int(raw.get("pubdate")),
            "description": strip_tags(raw.get("description") or ""),
            "quality": quality_json("a192"),
            "qualities": [quality_json("a192"), quality_json("a132"), quality_json("a64")],
        }

    # -------------------------------------------------- 搜索 UP 主 / 读取资料
    def search_users(self, keyword, page, page_size):
        page = max(1, as_int(page, 1))
        page_size = min(30, max(1, as_int(page_size, 10)))
        self.ensure_buvid()
        data = self.http(
            "/x/web-interface/wbi/search/type",
            {"search_type": "bili_user", "keyword": keyword, "page": page, "page_size": page_size},
            action="搜索 UP 主",
            sign=True,
        )
        raw_items = data.get("result") or []
        artists = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            mid = as_int(raw.get("mid"))
            if not mid:
                continue
            name = strip_tags(raw.get("uname") or "")
            if not name:
                continue
            pic = normalize_cover(raw.get("upic") or raw.get("cover") or raw.get("face") or "")
            artists.append({
                "id": str(mid),
                "name": name,
                "avatar": pic,
                "pic": pic,
                "alias": [],
                "fans": as_int(raw.get("fans")),
                "videos": as_int(raw.get("videos")),
                "sign": strip_tags(raw.get("usign") or ""),
                "platform": "bilibili",
            })
        return {
            "artists": artists,
            "keyword": keyword,
            "page": page,
            "page_size": page_size,
            "total": as_int(data.get("numResults"), len(artists)),
        }

    def acc_info(self, mid):
        """UP 主主页资料：昵称、头像、签名、粉丝数、投稿数等（用于歌手页 / UP 主页）

        space/wbi/acc/info 是最全的接口，但未登录 / 冷启动时很容易被 -352 风控；
        这种情况下退到 web-interface/card，字段少一些但主页至少能打开。
        """
        self.ensure_buvid()
        try:
            data = self.http("/x/space/wbi/acc/info", {"mid": as_int(mid)}, action="读取 UP 主资料", sign=True)
        except PluginError as error:
            if error.code not in (1014, 1011):
                raise
            log("UP %s 资料接口被风控，改用 web-interface/card 兜底：%s" % (mid, error.message))
            return self.card_info(mid)
        card = data.get("card") or {}
        if not card.get("name"):
            return self.card_info(mid)
        level_info = card.get("level_info") if isinstance(card.get("level_info"), dict) else {}
        vip = card.get("vip") if isinstance(card.get("vip"), dict) else {}
        return {
            "mid": as_int(card.get("mid") or mid),
            "name": strip_tags(card.get("name") or ""),
            "avatar": normalize_cover(card.get("face") or ""),
            "sign": strip_tags(card.get("sign") or ""),
            "fans": as_int(card.get("fans")),
            "attention": as_int(card.get("attention")),
            "videos": as_int(card.get("archive_count")),
            "level": as_int(level_info.get("current_level")) if level_info else as_int(card.get("level")),
            "vip_type": as_int(vip.get("vipType")) if vip else 0,
        }

    def card_info(self, mid):
        """UP 主资料兜底接口（web-interface/card）：昵称 / 头像 / 签名 / 粉丝 / 投稿数"""
        data = self.http("/x/web-interface/card", {"mid": as_int(mid), "photo": "false"},
                         action="读取 UP 主资料")
        card = data.get("card") or {}
        if not card.get("name"):
            raise PluginError(1007, "UP 主不存在或不可见（mid=%s）" % mid)
        return {
            "mid": as_int(card.get("mid") or mid),
            "name": strip_tags(card.get("name") or ""),
            "avatar": normalize_cover(card.get("face") or ""),
            "sign": strip_tags(card.get("sign") or ""),
            "fans": as_int(card.get("fans")) or as_int(data.get("follower")),
            "attention": as_int(card.get("attention")),
            "videos": as_int(data.get("archive_count")) or as_int(card.get("archive_count")),
            "level": as_int(card.get("level")),
            "vip_type": 0,
        }

    # -------------------------------------------------- 媒体代理
    def proxy_url(self, upstream, kind, ttl=PROXY_TTL):
        expires = int(time.time()) + ttl
        payload = "%s\n%s\n%d" % (upstream, kind, expires)
        signature = hmac.new(PROXY_SECRET.encode("utf-8"), payload.encode("utf-8"),
                             hashlib.sha256).hexdigest()[:32]
        encoded = base64.urlsafe_b64encode(upstream.encode("utf-8")).decode("ascii").rstrip("=")
        return "http://127.0.0.1:%d/media?u=%s&k=%s&e=%d&s=%s" % (
            PORT, encoded, kind, expires, signature)

    # -------------------------------------------------- 字幕 → 歌词
    def lyric(self, video):
        try:
            data = self.http("/x/player/wbi/v2",
                             {"bvid": video["bvid"], "cid": video["cid"]},
                             action="获取字幕", sign=True)
        except PluginError:
            data = self.http("/x/player/v2",
                             {"bvid": video["bvid"], "cid": video["cid"]},
                             action="获取字幕")
        subtitles = ((data.get("subtitle") or {}).get("subtitles") or [])
        if not subtitles:
            raise PluginError(1015, "该视频没有 CC 字幕")
        chosen = None
        for wanted in ("zh-CN", "zh-Hans", "ai-zh", "zh-Hant"):
            for entry in subtitles:
                if str(entry.get("lan") or "") == wanted and entry.get("subtitle_url"):
                    chosen = entry
                    break
            if chosen:
                break
        if chosen is None:
            for entry in subtitles:
                if entry.get("subtitle_url"):
                    chosen = entry
                    break
        if chosen is None:
            raise PluginError(1015, "该视频没有可用字幕")
        url = normalize_cover(chosen.get("subtitle_url") or "")
        try:
            request = urllib.request.Request(url, headers=self._headers(referer=REFERER))
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = json.loads(response.read().decode("utf-8", "replace"))
        except Exception as error:  # noqa: BLE001 - 字幕失败不阻断播放
            raise PluginError(1015, "字幕下载失败：%s" % error)
        lyric = subtitle_to_lyric(body, chosen.get("lan") or "", chosen.get("lan_doc") or "")
        if not lyric["lines"]:
            raise PluginError(1015, "字幕内容为空")
        return lyric


def subtitle_to_lyric(body, lan="", lan_doc=""):
    """bilibili CC 字幕 JSON（body[].from/to/content）→ Rad Music 的歌词结构"""
    lines = []
    for entry in (body.get("body") or []):
        if not isinstance(entry, dict):
            continue
        text = strip_tags(entry.get("content") or "")
        if not text:
            continue
        lines.append({"time_ms": int(float(entry.get("from") or 0) * 1000), "text": text})
    lines.sort(key=lambda item: item["time_ms"])
    return {
        "source": "bilibili",
        "format": "lrc",
        "timed": True,
        "offset_ms": 0,
        "lan": lan,
        "lan_doc": lan_doc,
        "lines": lines,
        "lrc": lines_to_lrc(lines),
    }


def lines_to_lrc(lines):
    def stamp(milliseconds):
        total = max(0, milliseconds)
        minutes, remainder = divmod(total, 60000)
        seconds, millis = divmod(remainder, 1000)
        return "[%02d:%02d.%02d]" % (minutes, seconds, millis // 10)

    return "\n".join(stamp(line["time_ms"]) + line["text"] for line in lines)


# ---------------------------------------------------------------- 业务：模型转换与 op 实现
CLIENT = None  # 在 main() 里装配
SERVER_HOST = "127.0.0.1"
SERVER_PORT = DEFAULT_PORT


def song_base(video):
    items, playable, reason = CLIENT.quality_items(video)
    best = next((item for item in items if item.get("available")), items[0] if items else {})
    return {
        "platform": "bilibili",
        "version": "1.0.0",
        "location": "",
        "sha": sha_for(video["item_id"]),
        "name": video["display_title"],
        "author": video["author"],
        "pic": video["pic"],
        "secret": 0,
        # 宿主 BaseInfo::from_json 读 duration（秒）；duration_seconds 兼容其它调用方
        "duration": video["duration"],
        "duration_seconds": video["duration"],
        "track_no": video["page"],
        "quality": best or {},
        "qualities": items,
        "album": video["tname"],
        "item_id": video["item_id"],
        "bvid": video["bvid"],
        "aid": video["aid"],
        "cid": video["cid"],
        "page": video["page"],
        "page_count": video["page_count"],
        "pubdate": video["pubdate"],
        "artist_id": video.get("mid") or "",
        "available": playable and video["available"],
        "reason": reason or video["reason"],
    }


def track_item(video):
    """歌单条目（Readme 1.11 / 1.12）：宿主要 duration（秒）"""
    return {
        "platform": "bilibili",
        "item_id": video["item_id"],
        "sha": sha_for(video["item_id"]),
        "name": video["display_title"],
        "author": video["author"],
        "album": video["tname"],
        "duration": video["duration"],
        "duration_seconds": video["duration"],
        "pic": video["pic"],
        "artist_id": video.get("mid") or "",
        "available": video["available"],
        "reason": video["reason"],
        "quality": quality_json("a192"),
        "qualities": [quality_json("a192"), quality_json("a132"), quality_json("a64")],
        "group_key": "",
    }


def mv_item(video):
    return {
        "platform": "bilibili",
        "id": video["item_id"],
        "item_id": video["item_id"],
        "sha": mv_sha_for(video["item_id"]),
        "title": video["display_title"],
        "name": video["display_title"],
        "artist": video["author"],
        "author": video["author"],
        "album": video["tname"],
        "pic": video["pic"],
        "cover": video["pic"],
        "duration": video["duration"],
        "duration_seconds": video["duration"],
        "bvid": video["bvid"],
        "cid": video["cid"],
        "artist_id": video.get("mid") or "",
        "width": as_int(video["dimension"].get("width")),
        "height": as_int(video["dimension"].get("height")),
        "available": video["available"],
        "reason": video["reason"],
    }


def resolve_video(item_id):
    video = CLIENT.video(item_id)
    if not video["available"]:
        raise PluginError(1004, video["reason"] or "视频不可用")
    return video


def op_search(params):
    keyword = str(params.get("keyword") or params.get("q") or "").strip()
    if not keyword:
        raise PluginError(1007, "搜索关键字不能为空")
    return CLIENT.search_videos(keyword, params.get("page"), params.get("page_size"))


def op_get_song(params):
    return song_base(CLIENT.video(params.get("id") or params.get("item_id")))


def op_get_url(params):
    video = resolve_video(params.get("id") or params.get("item_id"))
    requested = params.get("quality") or params.get("level") or params.get("quality_id")
    try:
        audios = CLIENT.dash_audios(video)
    except PluginError as error:
        if error.code in (1004, 1021):
            raise
        audios = []

    if audios:
        audio = pick_audio(audios, requested)
        if audio is None:
            raise PluginError(1021, "该视频没有可用音轨")
        wanted = normalize_quality(requested)
        note = ""
        if wanted and wanted != audio["quality_id"]:
            locked = dict(CLIENT.dash_locked(video))
            want_label = QUALITY_SPECS.get(wanted, {}).get("label", wanted)
            got_label = QUALITY_SPECS.get(audio["quality_id"], {}).get("label", audio["quality_id"])
            note = "「%s」不可用（%s），已使用「%s」" % (
                want_label, locked.get(wanted, "该视频没有这一档音轨"), got_label)
        proxied = CLIENT.proxy_url(audio["url"], "audio")
        return {
            "url": proxied,
            "location": proxied,
            "quality": quality_json(audio["quality_id"], audio.get("raw")),
            "quality_id": audio["quality_id"],
            "requested_quality": normalize_quality(requested) or "auto",
            "note": note,
            "mime": "audio/mp4",
            "codec": audio["codecs"],
            "bandwidth": audio["bandwidth"],
            "audio_only": True,
            "duration": video["duration"],
            "duration_seconds": video["duration"],
            "bvid": video["bvid"],
            "cid": video["cid"],
            "page": video["page"],
        }

    # 老视频可能只有混流 MP4（DASH 里没有音轨）：退回 durl，浏览器 <audio> 同样能放出声
    data = CLIENT.playurl(video, fnval=1)
    durl = data.get("durl") or []
    if not durl:
        raise PluginError(1021, "该视频没有可用的音轨地址")
    url = durl[0].get("url") or ((durl[0].get("backup_url") or [""])[0])
    if not url:
        raise PluginError(1021, "该视频没有可用的音轨地址")
    proxied = CLIENT.proxy_url(url, "video")
    return {
        "url": proxied,
        "location": proxied,
        "quality": quality_json("a64"),
        "quality_id": "a64",
        "audio_only": False,
        "note": "该视频只有混流 MP4，已退回整段音视频",
        "duration": video["duration"],
        "duration_seconds": video["duration"],
        "bvid": video["bvid"],
        "cid": video["cid"],
    }


def op_get_qualities(params):
    video = CLIENT.video(params.get("id") or params.get("item_id"))
    items, playable, reason = CLIENT.quality_items(video)
    state = CLIENT.account_state()
    playable_ids = [item["quality_id"] for item in items if item.get("available")]
    return {
        "id": video["item_id"],
        "platform": "bilibili",
        "qualities": items,
        "available": playable and video["available"],
        "reason": reason or video["reason"],
        "max_quality": playable_ids[0] if playable_ids else "",
        # 视频支持但当前账号拿不到地址的音质（通常需要大会员），前端可置灰提示
        "locked": [item for item in items if not item.get("available")],
        "logged_in": state["logged_in"],
        "vip": state["vip"],
        "vip_label": state["vip_label"],
        "bvid": video["bvid"],
        "cid": video["cid"],
    }


def op_get_lyric(params):
    video = CLIENT.video(params.get("id") or params.get("item_id"))
    return CLIENT.lyric(video)


def op_get_pic(params):
    video = CLIENT.video(params.get("id") or params.get("item_id"))
    return {"platform": "bilibili", "id": video["item_id"], "pic": video["pic"], "url": video["pic"]}


def op_search_mv(params):
    keyword = str(params.get("keyword") or params.get("q") or "").strip()
    if not keyword:
        raise PluginError(1007, "搜索关键字不能为空")
    result = CLIENT.search_videos(keyword, params.get("page"), params.get("page_size"))
    mvs = []
    for item in result["items"]:
        mvs.append({
            "platform": "bilibili",
            "id": item["id"],
            "item_id": item["item_id"],
            "sha": mv_sha_for(item["item_id"]),
            "title": item["title"],
            "name": item["title"],
            "artist": item["author"],
            "author": item["author"],
            "cover": item["pic"],
            "pic": item["pic"],
            "duration": item["duration_seconds"],
            "duration_seconds": item["duration_seconds"],
            "bvid": item["id"],
            "play_count": 0,
        })
    return {
        "mvs": mvs,
        "items": mvs,
        "total": result["total"],
        "keyword": keyword,
        "page": result["page"],
        "page_size": result["page_size"],
    }


def op_get_mv(params):
    video = resolve_video(params.get("id") or params.get("item_id"))
    base = CLIENT.playurl(video, fnval=1)
    if not (base.get("durl") or []):
        raise PluginError(1021, "该视频没有可用的混流 MP4（仅有 DASH），暂时无法作为 MV 播放")

    accept = [as_int(value) for value in (base.get("accept_quality") or [])]
    usable = [value for value in accept if value in VIDEO_QN]
    requested = as_int(params.get("qn") or params.get("quality"), 0)
    target = max(usable) if usable else as_int(base.get("quality"), 16)
    if requested in VIDEO_QN and (not usable or requested <= max(usable)):
        target = requested
    data = base
    if target and target != as_int(base.get("quality"), 0):
        try:
            data = CLIENT.playurl(video, fnval=1, qn=target)
        except PluginError:
            data = base
    durl = data.get("durl") or []
    if not durl:
        durl = base.get("durl") or []
    url = durl[0].get("url") or ((durl[0].get("backup_url") or [""])[0])
    if not url:
        raise PluginError(1021, "bilibili 没有返回 MV 播放地址")
    if len(durl) > 1:
        log("MV %s 返回了 %d 个分片，只播放第一段" % (video["item_id"], len(durl)))
    proxied = CLIENT.proxy_url(url, "video")

    qn = as_int(data.get("quality"), target)
    label, width, height = VIDEO_QN.get(qn, ("", 0, 0))
    resolutions = []
    for value in sorted(set(usable), reverse=True):
        item_label, item_width, item_height = VIDEO_QN[value]
        resolutions.append({"qn": value, "label": item_label,
                            "width": item_width, "height": item_height})
    return {
        "platform": "bilibili",
        "id": video["item_id"],
        "item_id": video["item_id"],
        "sha": mv_sha_for(video["item_id"]),
        "title": video["display_title"],
        "artist": video["author"],
        "album": video["tname"],
        "pic": video["pic"],
        "cover": video["pic"],
        "url": proxied,
        "location": proxied,
        "quality": {"id": str(qn), "label": label},
        "width": width,
        "height": height,
        "resolution": label,
        "duration": video["duration"],
        "duration_seconds": video["duration"],
        "bvid": video["bvid"],
        "cid": video["cid"],
        "page": video["page"],
        "publish_time": video["pubdate"],
        "resolutions": resolutions,
    }


def op_get_playlist(params):
    raw = str(params.get("id") or params.get("item_id") or "").strip()
    # limit 只是「最多取多少首」的可选上限：宿主导入歌单时不传，这里默认 0 = 全量。
    # 以前默认 50 且 max 100，收藏夹 / 合集 / UP 投稿超过一页就被截断（用户看到的就是「歌单只有 N 首」）。
    limit = max(0, as_int(params.get("limit"), 0))
    if not raw:
        raise PluginError(1007, "缺少歌单标识（fav:<收藏夹id> / up:<UP主mid> / season:<mid>:<season_id>）")
    lowered = raw.lower()
    if lowered.startswith("fav:"):
        return fav_list(raw.split(":", 1)[1], limit)
    if lowered.startswith("up:") or lowered.startswith("mid:"):
        return up_videos(raw.split(":", 1)[1], limit)
    if lowered.startswith("season:"):
        parts = raw.split(":")[1:]
        return season_list(parts, limit)
    if raw.isdigit():
        return fav_list(raw, limit)
    raise PluginError(1007, "无法识别的歌单标识: %s（用 fav:<收藏夹id> / up:<mid> / season:<mid>:<season_id>）" % raw)


def op_search_artist(params):
    keyword = str(params.get("keyword") or params.get("q") or "").strip()
    if not keyword:
        raise PluginError(1007, "搜索关键字不能为空")
    return CLIENT.search_users(keyword, params.get("page"), params.get("page_size"))


def op_get_artist(params):
    """UP 主主页：资料 + 投稿列表（映射到歌手页的 profile + hot_songs，支持翻页取全量）"""
    mid = str(params.get("id") or params.get("item_id") or "").strip()
    if not mid.isdigit():
        raise PluginError(1007, "缺少 UP 主 mid（用 platform:id 形式，id 为数字 mid）")
    info = CLIENT.acc_info(mid)
    offset = max(0, as_int(params.get("song_offset"), 0))
    limit = as_int(params.get("song_limit"), 50)
    if limit <= 0:
        limit = 50
    limit = min(200, limit)
    order = str(params.get("song_order") or "hot").strip().lower()
    sort = "pubdate" if order == "time" else "click"
    hot = []
    total = 0
    failed = False
    listing = None
    try:
        listing = up_videos(mid, limit, offset, sort)
    except PluginError as error:
        if sort == "click":
            # 按播放量排序偶尔会被接口拒绝：退回按投稿时间
            try:
                listing = up_videos(mid, limit, offset, "pubdate")
            except PluginError as again:
                failed = True
                log("UP %s 投稿列表获取失败（资料页仍展示）：%s" % (mid, again.message))
        else:
            failed = True
            log("UP %s 投稿列表获取失败（资料页仍展示）：%s" % (mid, error.message))
    if listing:
        total = as_int(listing.get("total"), 0)
        for video in listing.get("tracks") or []:
            hot.append({
                "platform": "bilibili",
                "item_id": video["item_id"],
                "id": video["item_id"],
                "sha": video["sha"],
                "name": video["name"],
                "author": video["author"],
                "album": "",
                "duration_seconds": as_int(video["duration"]),
                "duration": as_int(video["duration"]),
                "pic": video["pic"],
                "artist_id": mid,
                "bvid": video["item_id"],
                "available": True,
                "reason": "",
                "quality": quality_json("a192"),
                "qualities": [quality_json("a192"), quality_json("a132"), quality_json("a64")],
            })
    if total <= 0 and not failed:
        total = offset + len(hot)
    if total <= 0 and info.get("videos"):
        total = as_int(info.get("videos"), 0)
    return {
        "platform": "bilibili",
        "source_id": "bilibili:%s" % mid,
        "id": mid,
        "mid": mid,
        "name": info["name"],
        "avatar": info["avatar"],
        "pic": info["avatar"],
        "alias": [],
        "brief_desc": info["sign"],
        "album_count": 0,
        "music_count": info["videos"],
        "mv_count": info["videos"],
        "fans": info["fans"],
        "videos": info["videos"],
        "hot_songs": hot,
        "hot_songs_total": total,
        "hot_songs_offset": offset,
        "hot_songs_limit": limit,
        "song_order": "time" if sort == "pubdate" else "hot",
        "has_more": (offset + len(hot) < total) if total > 0 else (len(hot) >= limit),
    }


def op_get_artist_mvs(params):
    """UP 主投稿即 MV（bilibili 视频天然带画面），映射到歌手页 MV 标签"""
    mid = str(params.get("id") or params.get("item_id") or "").strip()
    if not mid.isdigit():
        raise PluginError(1007, "缺少 UP 主 mid")
    listing = up_videos(mid, 30)
    mvs = []
    for video in listing.get("tracks") or []:
        mvs.append({
            "platform": "bilibili",
            "id": video["item_id"],
            "item_id": video["item_id"],
            "sha": mv_sha_for(video["item_id"]),
            "title": video["name"],
            "name": video["name"],
            "artist": video["author"],
            "author": video["author"],
            "album": "",
            "pic": video["pic"],
            "cover": video["pic"],
            "artist_id": mid,
            "duration": as_int(video["duration"]),
            "duration_seconds": as_int(video["duration"]),
            "bvid": video["item_id"],
            "play_count": 0,
        })
    return {"mvs": mvs, "items": mvs, "total": len(mvs), "keyword": "", "page": 1, "page_size": 30}


def op_get_fav_folders(params):
    """收藏夹列表：传 mid 读该 UP 主公开收藏夹；不传则读「我的收藏夹」（需登录）"""
    mid = str(params.get("mid") or params.get("id") or "").strip()
    return fav_folders(mid if mid.isdigit() else None)


def fav_list(media_id, limit=0):
    state = CLIENT.account_state()
    if not state["logged_in"]:
        raise PluginError(1021, "收藏夹需要登录 bilibili（可在插件登录页粘贴 Cookie）")
    # 收藏夹接口单页最多 20 条（ps>20 会被云风控打回），必须翻页拉全量；
    # 上限只是防御，避免异常 has_more 把循环卡死。
    cap = limit if limit and limit > 0 else MAX_PLAYLIST_TRACKS
    tracks = []
    seen = set()
    info = {}
    page = 1
    while len(tracks) < cap and page <= 1000:
        data = CLIENT.http("/x/v3/fav/resource/list",
                           {"media_id": as_int(media_id), "ps": FAV_PAGE_SIZE, "pn": page,
                            "platform": "web", "order": 0, "type": 0, "tid": 0, "keyword": ""},
                           action="读取收藏夹")
        if page == 1:
            info = data.get("info") or {}
        medias = data.get("medias") or []
        if not medias:
            break
        for media in medias:
            if not isinstance(media, dict):
                continue
            bvid = str(media.get("bvid") or "")
            if not bvid.startswith("BV") or as_int(media.get("type"), 2) != 2:
                continue
            if bvid in seen:
                continue
            seen.add(bvid)
            tracks.append({
                "platform": "bilibili",
                "item_id": bvid,
                "sha": sha_for(bvid),
                "name": strip_tags(media.get("title") or ""),
                "author": strip_tags((media.get("upper") or {}).get("name") or ""),
                "duration": as_int(media.get("duration")),
                "group_key": "",
            })
        if not data.get("has_more"):
            break
        page += 1
    if limit and limit > 0:
        tracks = tracks[:limit]
    return {
        "platform": "bilibili",
        "id": "fav:%s" % media_id,
        "name": strip_tags(info.get("title") or ("收藏夹 " + str(media_id))),
        "total": as_int(info.get("media_count"), len(tracks)),
        "tracks": tracks,
    }


def up_videos(mid, limit=0, offset=0, order="pubdate"):
    start = max(0, as_int(offset, 0))
    limit = max(0, as_int(limit, 0))
    cap = (start + limit) if limit > 0 else MAX_PLAYLIST_TRACKS
    sort = order if order in ("pubdate", "click", "stow") else "pubdate"

    def fetch(page):
        params = {"mid": as_int(mid), "ps": 50, "pn": page, "order": sort}
        try:
            return CLIENT.http("/x/space/wbi/arc/search", params, action="读取 UP 主投稿", sign=True)
        except PluginError as error:
            if error.code != 1014:
                raise
            # wbi 版被风控时换非签名版再试一次（两者限流策略不同，经常一个被拦另一个还能用）
            log("UP %s 投稿接口被风控，改用非 wbi 接口兜底：%s" % (mid, error.message))
            try:
                return CLIENT.http("/x/space/arc/search", params, action="读取 UP 主投稿")
            except PluginError:
                raise PluginError(1014, "读取 UP 主投稿被风控（bilibili 对未登录访问投稿列表限制较严），"
                                        "请先登录，或改用收藏夹 / 合集")

    tracks = []
    seen = set()
    total = 0
    page = 1
    while len(tracks) < cap and page <= 400:
        data = fetch(page)
        listing = ((data.get("list") or {}).get("vlist") or [])
        total = as_int((data.get("page") or {}).get("count"), total)
        if not listing:
            break
        for entry in listing:
            bvid = str(entry.get("bvid") or "")
            if not bvid.startswith("BV") or bvid in seen:
                continue
            seen.add(bvid)
            tracks.append({
                "platform": "bilibili",
                "item_id": bvid,
                "sha": sha_for(bvid),
                "name": strip_tags(entry.get("title") or ""),
                "author": strip_tags(entry.get("author") or ""),
                "pic": normalize_cover(entry.get("pic") or ""),
                "duration": parse_duration(entry.get("length")),
                "group_key": "",
            })
            if len(tracks) >= cap:
                break
        if total and len(tracks) >= total:
            break
        page += 1
    all_total = max(total, len(tracks))
    if start:
        tracks = tracks[start:]
    if limit > 0:
        tracks = tracks[:limit]
    return {
        "platform": "bilibili",
        "id": "up:%s" % mid,
        "name": "UP 主 %s 的投稿" % mid,
        "total": all_total,
        "tracks": tracks,
    }


def season_list(parts, limit=0):
    if len(parts) < 2:
        raise PluginError(1007, "合集需要 season:<mid>:<season_id>（mid 为 UP 主 id）")
    mid, season_id = as_int(parts[0]), as_int(parts[1])
    cap = limit if limit and limit > 0 else MAX_PLAYLIST_TRACKS
    tracks = []
    seen = set()
    meta = {}
    page = 1
    while len(tracks) < cap and page <= 400:
        data = CLIENT.http("/x/polymer/web-space/seasons_archives_list",
                           {"mid": mid, "season_id": season_id, "page_num": page, "page_size": 100},
                           action="读取合集")
        archives = data.get("archives") or []
        if page == 1:
            meta = data.get("meta") or {}
        if not archives:
            break
        for entry in archives:
            bvid = str(entry.get("bvid") or "")
            if not bvid.startswith("BV") or bvid in seen:
                continue
            seen.add(bvid)
            tracks.append({
                "platform": "bilibili",
                "item_id": bvid,
                "sha": sha_for(bvid),
                "name": strip_tags(entry.get("title") or ""),
                "author": strip_tags((meta.get("name") or "")),
                "duration": as_int(entry.get("duration")),
                "group_key": "",
            })
        total = as_int(meta.get("total"), 0)
        if total and len(tracks) >= total:
            break
        if len(archives) < 100:
            break
        page += 1
    if limit and limit > 0:
        tracks = tracks[:limit]
    return {
        "platform": "bilibili",
        "id": "season:%d:%d" % (mid, season_id),
        "name": strip_tags(meta.get("title") or ("合集 " + str(season_id))),
        "total": as_int(meta.get("total"), len(tracks)),
        "tracks": tracks,
    }


def fav_folders(mid=None):
    """收藏夹列表：传 mid 读取该 UP 主公开收藏夹；不传则读取「我的收藏夹」（需登录）"""
    if mid and str(mid).isdigit():
        try:
            data = CLIENT.http("/x/v3/fav/folder/space/list",
                               {"mid": as_int(mid), "rid": 0, "type": 21, "page_num": 1, "page_size": 20},
                               action="读取 UP 收藏夹")
        except PluginError as error:
            return {"owner": str(mid), "folders": [], "error": error.message}
        listing = data.get("list") or (data.get("data") or {}).get("list") or []
        folders = []
        for entry in listing:
            if not isinstance(entry, dict):
                continue
            folders.append({
                "id": str(as_int(entry.get("id"))),
                "title": strip_tags(entry.get("title") or ""),
                "count": as_int(entry.get("media_count")),
                "cover": normalize_cover(entry.get("cover") or ""),
            })
        return {"owner": str(mid), "folders": folders}
    state = CLIENT.account_state()
    if not state["logged_in"]:
        raise PluginError(1021, "查看我的收藏夹需要登录 bilibili（可在插件登录页粘贴 Cookie）")
    data = CLIENT.http("/x/v3/fav/folder/created/list", {}, action="读取我的收藏夹")
    listing = data.get("list") or []
    folders = []
    for entry in listing:
        if not isinstance(entry, dict):
            continue
        folders.append({
            "id": str(as_int(entry.get("id"))),
            "title": strip_tags(entry.get("title") or ""),
            "count": as_int(entry.get("media_count")),
            "cover": normalize_cover(entry.get("cover") or ""),
        })
    return {"owner": "self", "folders": folders}


def op_check_login(params):
    state = CLIENT.account_state(refresh=bool(params.get("refresh")))
    data = dict(state)
    data["platform"] = "bilibili"
    data["logged_in"] = state["logged_in"]
    return data


def op_login_cookie(params):
    state = CLIENT.login_with_cookie(params.get("cookie") or params.get("sessdata") or "")
    data = dict(state)
    data["platform"] = "bilibili"
    return data


def op_login_qr_start(params):
    """扫码登录第一步：返回二维码内容与轮询 key"""
    return CLIENT.qr_start()


def op_login_qr_check(params):
    """扫码登录第二步：按 key 轮询，成功后自动落盘 Cookie"""
    return CLIENT.qr_check(params.get("key") or params.get("qrcode_key") or params.get("unikey") or "")


def op_logout(params):
    data = CLIENT.logout()
    data["platform"] = "bilibili"
    return data


def op_export_cookie(params):
    """导出当前生效的 Cookie 明文，供设置面板复制 / 保存为 .txt"""
    return CLIENT.export_cookie()


def op_settings_get(params):
    """设置面板：返回登录态 + 插件配置 + 版本号（只读，配置通过启动参数覆盖）"""
    state = CLIENT.account_state(refresh=bool(params.get("refresh")))
    config = CLIENT.config
    return {
        "platform": "bilibili",
        "plugin_id": "bilibili.source",
        "version": VERSION,
        "endpoint": "http://%s:%d" % (SERVER_HOST, SERVER_PORT),
        "login": {
            "logged_in": state.get("logged_in", False),
            "nickname": state.get("uname", ""),
            "user_id": state.get("mid", ""),
            "vip": state.get("vip", False),
            "vip_label": state.get("vip_label", ""),
            "cookie_present": state.get("cookie_configured", False),
            "cookie_masked": state.get("cookie_masked", ""),
            "qr_login": True,
        },
        "login_page": "/login",
        "settings_page": "/settings",
        "cookie_file": COOKIE_FILE,
        "config_file": CONFIG_FILE,
        "values": config,
        "schema": [
            {"key": "qps", "label": "限流 QPS", "type": "int", "min": 1, "max": 30,
             "default": config.get("qps", QPS), "hint": "每秒最多发出多少请求"},
            {"key": "timeout_seconds", "label": "请求超时（秒）", "type": "int", "min": 3, "max": 60,
             "default": config.get("timeout_seconds", TIMEOUT)},
            {"key": "retries", "label": "网络重试次数", "type": "int", "min": 0, "max": 5,
             "default": config.get("retries", RETRIES)},
        ],
    }


def op_report_play(params):
    raw = str(params.get("id") or params.get("item_id") or "").strip()
    if not raw:
        raise PluginError(1007, "缺少曲目 id")
    video = CLIENT.video(raw)
    seconds = params.get("seconds")
    if seconds is None:
        seconds = params.get("time")
    if seconds is None:
        seconds = params.get("progress", params.get("duration", 0))
    phase = str(params.get("phase") or "full").strip().lower()
    try:
        value = float(seconds or 0)
    except (TypeError, ValueError):
        value = 0.0
    progress = max(1, int(round(value))) if phase in ("start", "full") else max(1, int(round(value)))
    result = CLIENT.report_play(video, progress)
    result["phase"] = phase
    return result


HANDLERS = {
    "search": op_search,
    "get_song": op_get_song,
    "get_url": op_get_url,
    "get_qualities": op_get_qualities,
    "get_lyric": op_get_lyric,
    "get_pic": op_get_pic,
    "search_mv": op_search_mv,
    "get_mv": op_get_mv,
    "get_playlist": op_get_playlist,
    "search_artist": op_search_artist,
    "get_artist": op_get_artist,
    "get_artist_mvs": op_get_artist_mvs,
    "get_fav_folders": op_get_fav_folders,
    "check_login": op_check_login,
    "login_cookie": op_login_cookie,
    "login_qr_start": op_login_qr_start,
    "login_qr_check": op_login_qr_check,
    "logout": op_logout,
    "export_cookie": op_export_cookie,
    "settings_get": op_settings_get,
    "report_play": op_report_play,
}


def ok(data):
    return {"code": 0, "message": "ok", "data": data}


def fail(code, message):
    return {"code": code, "message": message}


def handle_request(payload):
    action = str(payload.get("op") or "").strip().lower()
    op = OP_ALIASES.get(action, action)
    params = payload.get("params") or {}
    if not isinstance(params, dict):
        params = {}
    host_account = params.get("_host_account")
    if not isinstance(host_account, dict):
        host_account = payload.get("_host_account")
    if isinstance(host_account, dict) and CLIENT is not None:
        CLIENT.apply_host_account(host_account.get("cookie") or "")
    item_id = str(params.get("id") or params.get("item_id") or payload.get("id") or "").strip()
    if item_id and not params.get("id"):
        params = dict(params, id=item_id)
    started = time.time()
    try:
        handler = HANDLERS.get(op)
        if handler is None:
            raise PluginError(1012, "不支持的操作: %s" % (action or "(空)"))
        data = handler(params)
        if HOST_MANAGED and isinstance(data, dict) and action in ("login_cookie", "login_qr_check", "login_phone"):
            logged = data.get("status") == "success" or data.get("logged_in") is True
            if logged and CLIENT is not None and CLIENT.cookies.has_sessdata():
                data = dict(data)
                data["credential"] = CLIENT.cookies.text
        return ok(data)
    except PluginError as error:
        log("op=%s 失败（%s）: %s" % (action or "-", error.code, error.message))
        return fail(error.code, error.message)
    except (urllib.error.URLError, OSError, ValueError) as error:
        log("op=%s 异常: %r" % (action or "-", error))
        return fail(1011, "访问 bilibili 失败: %s" % error)
    finally:
        elapsed = (time.time() - started) * 1000.0
        if elapsed > 2000:
            log("op=%s 耗时 %.0f ms" % (action or "-", elapsed))


# ---------------------------------------------------------------- 媒体代理
def proxy_allowed(host):
    """只代理公网 http(s) 地址，拒绝回环/内网，防止被当成 SSRF 跳板"""
    if not host:
        return False
    lowered = host.lower().strip(".")
    if lowered == "localhost" or lowered.endswith(".local") or lowered.endswith(".internal"):
        return False
    try:
        address = ipaddress.ip_address(lowered)
    except ValueError:
        address = None
    if address is not None:
        return not (address.is_private or address.is_loopback or address.is_link_local
                    or address.is_reserved or address.is_multicast)
    return True


def content_type_for(url, kind):
    path = urllib.parse.urlparse(url).path.lower()
    if path.endswith(".mp4"):
        return "video/mp4"
    if kind == "audio":
        return "audio/flac" if path.endswith(".flac") else "audio/mp4"
    if kind == "video":
        return "video/mp4"
    if path.endswith((".jpg", ".jpeg")):
        return "image/jpeg"
    if path.endswith(".png"):
        return "image/png"
    return "application/octet-stream"


# ---------------------------------------------------------------- HTTP 服务
class Handler(BaseHTTPRequestHandler):
    server_version = "RadBili/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 关掉 stderr 噪音，只记错误到 plugin.log
        return

    # -------------------------------------------------- 基础响应
    def _json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _html(self, text, status=200):
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = as_int(self.headers.get("Content-Length"), 0)
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        try:
            payload = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            return {}
        return payload if isinstance(payload, dict) else {}

    # -------------------------------------------------- 路由
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        if path == "/health":
            self._json({"ok": True, "version": VERSION, "platform": "bilibili",
                        "port": PORT, "logged_in": bool(CLIENT.cookies.text)})
        elif path == "/media":
            self._media(urllib.parse.parse_qs(parsed.query), head=False)
        elif path == "/login":
            self._html(LOGIN_PAGE)
        elif path == "/settings":
            self._html(SETTINGS_PAGE)
        elif path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self._json({"code": 1007, "message": "未知路径: %s" % parsed.path}, status=404)

    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.rstrip("/") == "/media":
            self._media(urllib.parse.parse_qs(parsed.query), head=True)
        else:
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        # 宿主退出时用它收掉插件进程（radmusic_server 的 shutdown_plugin_processes）
        if path == "/shutdown":
            self._json({"code": 0, "message": "shutting down", "data": {"stopping": True}})
            try:
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            except Exception as error:  # noqa: BLE001 - 已经停了就别管
                log("请求退出失败: %r" % (error,))
            return
        if path == "/request":
            payload = self._read_json()
            self._json(handle_request(payload))
            return
        if path == "/login/api/state":
            try:
                state = CLIENT.account_state(refresh=True)
                self._json({"code": 0, "data": state})
            except PluginError as error:
                self._json({"code": error.code, "message": error.message})
            return
        if path == "/login/api/cookie":
            payload = self._read_json()
            try:
                state = CLIENT.login_with_cookie(payload.get("cookie") or payload.get("sessdata") or "")
                self._json({"code": 0, "data": state})
            except PluginError as error:
                self._json({"code": error.code, "message": error.message})
            return
        if path == "/login/api/logout":
            self._json({"code": 0, "data": CLIENT.logout()})
            return
        self._json({"code": 1007, "message": "未知路径: %s" % parsed.path}, status=404)

    # -------------------------------------------------- 媒体代理
    def _media(self, query, head=False):
        encoded = (query.get("u") or [""])[0]
        kind = (query.get("k") or ["audio"])[0]
        expires = as_int((query.get("e") or ["0"])[0])
        signature = (query.get("s") or [""])[0]
        try:
            padded = encoded + "=" * (-len(encoded) % 4)
            upstream = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            self._plain(400, "媒体地址参数不合法")
            return

        parsed = urllib.parse.urlparse(upstream)
        if parsed.scheme not in ("http", "https") or not proxy_allowed(parsed.hostname):
            self._plain(403, "拒绝代理该地址")
            return
        if expires < int(time.time()):
            self._plain(410, "媒体地址已过期，请重新加载曲目")
            return
        expected = hmac.new(PROXY_SECRET.encode("utf-8"),
                            ("%s\n%s\n%d" % (upstream, kind, expires)).encode("utf-8"),
                            hashlib.sha256).hexdigest()[:32]
        if not hmac.compare_digest(expected, signature):
            self._plain(403, "媒体地址签名不匹配")
            return

        headers = {
            "User-Agent": USER_AGENT,
            "Referer": REFERER,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        range_header = self.headers.get("Range") or ""
        if range_header:
            headers["Range"] = range_header
        match = re.match(r"bytes=(\d+)-(\d*)", range_header)
        range_start = as_int(match.group(1), 0) if match else 0
        range_end = as_int(match.group(2), -1) if (match and match.group(2)) else -1
        if range_end >= 0 and range_end < range_start:
            range_end = -1

        response = None
        for attempt in range(2):
            try:
                response = urllib.request.urlopen(urllib.request.Request(upstream, headers=headers), timeout=40)
                break
            except urllib.error.HTTPError as error:
                log("media 回源失败 HTTP %s（%s）" % (error.code, parsed.netloc))
                self._plain(502 if error.code >= 500 else error.code,
                            "bilibili 回源失败：HTTP %d（地址可能已过期，请重新加载）" % error.code)
                return
            except (urllib.error.URLError, OSError) as error:
                if attempt == 0:
                    time.sleep(0.4)
                    continue
                log("media 回源异常：%r" % (error,))
                self._plain(502, "bilibili 回源异常：%s" % error)
                return

        length = response.headers.get("Content-Length")
        budget = as_int(length, 0)
        self.send_response(getattr(response, "status", 200))
        self.send_header("Content-Type", content_type_for(upstream, kind))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "public, max-age=600")
        if length:
            self.send_header("Content-Length", length)
        else:
            self.send_header("Connection", "close")
            self.close_connection = True
        content_range = response.headers.get("Content-Range")
        if content_range:
            self.send_header("Content-Range", content_range)
        self.end_headers()
        if head:
            try:
                response.close()
            except Exception:  # noqa: BLE001
                pass
            return

        # bilibili 的 PCDN 边缘节点偶尔会在传输中途卡住：用 Range 从断点续传，
        # 保证 Content-Length 承诺的字节数一定发完，浏览器端只是「慢一点」而不会报错。
        sent = 0
        resumes = 0
        current = response
        while True:
            try:
                while True:
                    want = 128 * 1024
                    if budget:
                        left = budget - sent
                        if left <= 0:
                            break
                        want = min(want, left)
                    chunk = current.read(want)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    sent += len(chunk)
                break
            except (BrokenPipeError, ConnectionResetError):
                break  # 浏览器拖动进度条会主动断开，属正常
            except (TimeoutError, socket.timeout, OSError, ValueError) as error:
                try:
                    current.close()
                except Exception:  # noqa: BLE001
                    pass
                if budget and sent >= budget:
                    break
                if resumes >= 2:
                    log("media 续传放弃（已传 %d/%s 字节）：%r" % (sent, budget, error))
                    break
                resumes += 1
                resume_at = range_start + sent
                log("media 传输中断（已传 %d/%s 字节），从 %d 续传（第 %d 次）"
                    % (sent, budget, resume_at, resumes))
                retry_headers = dict(headers)
                retry_headers["Range"] = "bytes=%d-%s" % (resume_at, "" if range_end < 0 else range_end)
                try:
                    current = urllib.request.urlopen(
                        urllib.request.Request(upstream, headers=retry_headers), timeout=40)
                except (urllib.error.URLError, OSError) as retry_error:
                    log("media 续传回源失败：%r" % (retry_error,))
                    break
        try:
            current.close()
        except Exception:  # noqa: BLE001
            pass

    def _plain(self, status, message):
        body = json.dumps({"code": status, "message": message}, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass


# ---------------------------------------------------------------- 登录页
LOGIN_PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>哔哩哔哩登录 · Rad Music</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --line:#e3e6eb; --text:#1b1d21; --muted:#6b7280;
          --accent:#fb7299; --ok:#12805c; --warn:#b45309; --err:#d81e06;
          --shadow:0 1px 2px rgba(16,24,40,.06),0 8px 24px rgba(16,24,40,.06); }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  .wrap { max-width:720px; margin:0 auto; padding:40px 20px 64px; }
  header h1 { margin:0 0 6px; font-size:22px; }
  header p { margin:0; color:var(--muted); font-size:13px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px;
          padding:18px; box-shadow:var(--shadow); margin-top:16px; }
  .card h2 { margin:0 0 12px; font-size:15px; font-weight:600; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:6px 0; }
  .row + .row { border-top:1px dashed var(--line); }
  .row span { color:var(--muted); font-size:13px; }
  .row b { font-weight:600; font-size:13px; }
  code { font-family:ui-monospace,Consolas,monospace; font-size:12px; background:#f1f3f5;
         padding:2px 6px; border-radius:6px; word-break:break-all; }
  textarea { width:100%; min-height:96px; resize:vertical; font:inherit; font-size:12.5px;
             padding:10px 12px; border:1px solid var(--line); border-radius:10px;
             font-family:ui-monospace,Consolas,monospace; background:#fbfcfd; color:var(--text); }
  textarea:focus { outline:2px solid rgba(251,114,153,.25); border-color:var(--accent); }
  .btn { appearance:none; border:1px solid transparent; background:var(--accent); color:#fff;
         font:inherit; font-size:13px; padding:8px 16px; border-radius:10px; cursor:pointer; }
  .btn:disabled { opacity:.55; cursor:default; }
  .btn.ghost { background:#fff; color:var(--text); border-color:var(--line); }
  .btn.ghost:hover { background:#f4f5f7; }
  .actions { display:flex; gap:8px; margin-top:12px; flex-wrap:wrap; align-items:center; }
  .hint { color:var(--muted); font-size:12.5px; margin:10px 0 0; }
  .hint a { color:var(--accent); text-decoration:none; }
  .state { min-height:20px; font-size:13px; color:var(--muted); }
  .state.ok { color:var(--ok); } .state.err { color:var(--err); } .state.warn { color:var(--warn); }
  .foot { margin-top:22px; color:var(--muted); font-size:12px; text-align:center; }
  ol { margin:8px 0 0; padding-left:20px; color:var(--muted); font-size:13px; }
  ol b { color:var(--text); font-weight:600; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>哔哩哔哩登录</h1>
    <p>登录后可解锁 1080P+ / 大会员音质，并使用收藏夹与 UP 主投稿。凭据只写入本机插件目录的 <code>cookie.txt</code>。</p>
  </header>

  <section class="card">
    <h2>当前登录态</h2>
    <div class="row"><span>账号</span><b id="who">读取中…</b></div>
    <div class="row"><span>UID</span><b id="mid">—</b></div>
    <div class="row"><span>会员</span><b id="vip">—</b></div>
    <div class="row"><span>Cookie</span><code id="ck">—</code></div>
    <div class="actions">
      <button class="btn ghost" id="refresh">刷新</button>
      <button class="btn ghost" id="logout">退出登录</button>
      <span class="state" id="msg"></span>
    </div>
  </section>

  <section class="card">
    <h2>用 Cookie 登录</h2>
    <ol>
      <li>浏览器打开 <a href="https://www.bilibili.com" target="_blank" rel="noopener">bilibili.com</a> 并确认已登录</li>
      <li>按 <b>F12</b> → <b>Application / 应用</b> → <b>Cookies</b> → <code>https://www.bilibili.com</code></li>
      <li>复制 <b>SESSDATA</b> 的值（可只粘贴这一串），或复制整行 Cookie 粘贴到下面</li>
    </ol>
    <textarea id="cookie" placeholder="SESSDATA=xxxxxxxx%2Cxxxxxxxxxx%2Cxxxxx%2C*xxxxxxxx"></textarea>
    <div class="actions">
      <button class="btn" id="save">保存并验证</button>
      <span class="hint">Cookie 等同于账号密码，请勿分享给他人。</span>
    </div>
    <p class="hint">也可以直接用环境变量 <code>RAD_BILIBILI_COOKIE</code> 或本目录的 <code>cookie.txt</code> 配置。</p>
  </section>

  <div class="foot">Rad Music · 哔哩哔哩插件 <span id="ver"></span></div>
</div>
<script>
const $ = (id) => document.getElementById(id);
function say(text, kind) { const el = $('msg'); el.textContent = text || ''; el.className = 'state' + (kind ? ' ' + kind : ''); }
async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return response.json();
}
function render(state) {
  if (!state) return;
  $('who').textContent = state.logged_in ? (state.uname || '已登录') : '未登录';
  $('mid').textContent = state.mid ? String(state.mid) : '—';
  $('vip').textContent = state.logged_in ? (state.vip_label || '普通用户') : '—';
  $('ck').textContent = state.cookie_configured ? (state.cookie_masked || '已配置') : '未配置';
}
async function refresh() {
  say('读取中…');
  const data = await post('/login/api/state');
  if (data.code === 0) { render(data.data); say(''); }
  else say(data.message || '读取失败', 'err');
}
$('refresh').addEventListener('click', refresh);
$('save').addEventListener('click', async () => {
  const value = $('cookie').value.trim();
  if (!value) { say('请先粘贴 Cookie 或 SESSDATA', 'warn'); return; }
  $('save').disabled = true; say('验证中…');
  const data = await post('/login/api/cookie', { cookie: value });
  $('save').disabled = false;
  if (data.code === 0) { render(data.data); $('cookie').value = ''; say('登录成功', 'ok'); }
  else say(data.message || '登录失败', 'err');
});
$('logout').addEventListener('click', async () => {
  const data = await post('/login/api/logout');
  render({ logged_in: false, cookie_configured: false });
  say(data.code === 0 ? '已退出登录' : '退出失败', data.code === 0 ? 'ok' : 'err');
});
fetch('/health').then((r) => r.json()).then((info) => { $('ver').textContent = 'v' + (info.version || ''); }).catch(() => {});
refresh();
</script>
</body>
</html>
"""


# ---------------------------------------------------------------- 设置页
SETTINGS_PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>哔哩哔哩插件设置 · Rad Music</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --line:#e3e6eb; --text:#1b1d21; --muted:#6b7280;
          --accent:#fb7299; --ok:#12805c; --warn:#b45309;
          --shadow:0 1px 2px rgba(16,24,40,.06),0 8px 24px rgba(16,24,40,.06); }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  .wrap { max-width:760px; margin:0 auto; padding:32px 20px 56px; }
  header { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  header h1 { margin:0 0 6px; font-size:22px; }
  header p { margin:0; color:var(--muted); font-size:13px; }
  .badge {
    display:inline-block; font-size:11.5px; padding:2px 10px; border-radius:999px;
    border:1px solid var(--line); color:var(--muted); background:#fff;
  }
  .grid { display:grid; grid-template-columns:1fr; gap:16px; margin-top:22px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px;
          padding:18px 20px; box-shadow:var(--shadow); }
  .card h2 { margin:0 0 12px; font-size:15px; font-weight:600; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:6px 0; }
  .row + .row { border-top:1px dashed var(--line); }
  .row span { color:var(--muted); font-size:13px; }
  .row b { font-weight:600; font-size:13px; }
  .row code { font-family:ui-monospace,Consolas,monospace; font-size:12px; background:#f1f3f5;
              padding:2px 6px; border-radius:6px; word-break:break-all; }
  .btn { appearance:none; border:1px solid transparent; background:var(--accent); color:#fff;
         font:inherit; font-size:13px; padding:7px 14px; border-radius:10px; cursor:pointer; }
  .btn.ghost { background:#fff; color:var(--text); border-color:var(--line); }
  .btn:disabled { opacity:.55; cursor:default; }
  .actions { display:flex; gap:8px; flex-wrap:wrap; }
  .field { display:flex; align-items:center; justify-content:space-between; padding:8px 0; gap:10px; }
  .field + .field { border-top:1px dashed var(--line); }
  .field-info { display:flex; flex-direction:column; gap:2px; }
  .field-info small { color:var(--muted); font-size:12px; }
  .field-control input { font:inherit; padding:6px 10px; border:1px solid var(--line); border-radius:8px;
                         width:120px; text-align:right; }
  .state { margin-top:8px; font-size:12.5px; color:var(--muted); min-height:18px; }
  .state.ok { color:var(--ok); } .state.warn { color:var(--warn); } .state.err { color:#d81e06; }
  .foot { margin-top:22px; color:var(--muted); font-size:12px; text-align:center; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>哔哩哔哩插件设置 <span class="badge" id="plugin-version">plugin</span></h1>
      <p>登录后可解锁 1080P+、大会员音质、收藏夹与 UP 主投稿；凭据只写入本机插件目录的 <code>cookie.txt</code>。</p>
    </div>
    <div class="actions">
      <a class="btn ghost" href="/login">Cookie 登录页</a>
    </div>
  </header>

  <div class="grid">
    <section class="card">
      <h2>登录与账号</h2>
      <div class="row"><span>账号</span><b id="who">读取中…</b></div>
      <div class="row"><span>会员</span><b id="vip">—</b></div>
      <div class="row"><span>Cookie</span><code id="ck">—</code></div>
      <div class="row"><span>Endpoint</span><code id="ep">—</code></div>
      <div class="actions" style="margin-top:10px">
        <button class="btn ghost" id="refresh">刷新登录态</button>
        <button class="btn ghost" id="logout">退出登录</button>
      </div>
      <div class="state" id="login-state"></div>
    </section>

    <section class="card">
      <h2>插件行为</h2>
      <div id="settings-fields">
        <div class="state">加载中…</div>
      </div>
      <div class="actions" style="margin-top:12px">
        <button class="btn" id="save">保存</button>
        <button class="btn ghost" id="reload">重新读取</button>
      </div>
      <div class="state" id="settings-state"></div>
    </section>

    <section class="card">
      <h2>版本与诊断</h2>
      <div class="row"><span>插件版本</span><b id="ver">—</b></div>
      <div class="row"><span>Endpoint</span><code id="endpoint">—</code></div>
      <div class="row"><span>Cookie 文件</span><code id="cookie-file">—</code></div>
      <div class="row"><span>配置文件</span><code id="config-file">—</code></div>
      <div class="actions" style="margin-top:10px">
        <a class="btn ghost" href="/health" target="_blank" rel="noopener">/health</a>
      </div>
    </section>
  </div>

  <p class="foot">Rad Music · 哔哩哔哩插件 · 修改后需要重新启动插件进程才会在客户端生效</p>
</div>

<script>
const $ = (id) => document.getElementById(id);

function setState(el, text, kind) {
  if (!el) return;
  el.textContent = text || '';
  el.className = 'state' + (kind ? ' ' + kind : '');
}

async function call(op, params) {
  const response = await fetch('/request', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({op: op, params: params || {}})
  });
  return await response.json().catch(() => ({code: -1, message: '响应不是 JSON'}));
}

let SCHEMA = [];
let VALUES = {};

function renderFields() {
  const host = $('settings-fields');
  if (!SCHEMA.length) {
    host.innerHTML = '<div class="state">没有可配置项</div>';
    return;
  }
  host.innerHTML = SCHEMA.map((field) => {
    const value = VALUES[field.key];
    const safe = (value === undefined || value === null) ? '' : String(value);
    return '<div class="field">' +
      '<div class="field-info"><strong>' + (field.label || field.key) + '</strong>' +
      (field.hint ? '<small>' + field.hint + '</small>' : '') + '</div>' +
      '<div class="field-control"><input id="f-' + field.key + '" type="number" ' +
      (field.min !== undefined ? 'min="' + field.min + '" ' : '') +
      (field.max !== undefined ? 'max="' + field.max + '" ' : '') +
      'value="' + safe + '" /></div>' +
      '</div>';
  }).join('');
}

async function loadAll() {
  const result = await call('settings');
  if (result.code !== 0) {
    setState($('login-state'), '加载设置失败：' + (result.message || result.code), 'err');
    return;
  }
  const data = result.data || {};
  const login = data.login || {};
  if (login.logged_in) {
    $('who').textContent = (login.nickname || '已登录') + (login.user_id ? '（uid ' + login.user_id + '）' : '');
    $('vip').textContent = login.vip ? ('大会员已开通' + (login.vip_label ? '·' + login.vip_label : '')) : '未开通（仅标准画质）';
  } else {
    $('who').textContent = '未登录';
    $('vip').textContent = '—';
  }
  $('ck').textContent = login.cookie_present ? '已配置 SESSDATA' : '未配置';
  $('ep').textContent = data.endpoint || '—';
  $('ver').textContent = 'v' + (data.version || '?');
  $('endpoint').textContent = data.endpoint || '—';
  $('cookie-file').textContent = data.cookie_file || '—';
  $('config-file').textContent = data.config_file || '—';
  $('logout').disabled = !login.logged_in;

  SCHEMA = Array.isArray(data.schema) ? data.schema : [];
  VALUES = Object.assign({}, data.values || {});
  for (const field of SCHEMA) {
    if (!(field.key in VALUES) && field.default !== undefined) VALUES[field.key] = field.default;
  }
  renderFields();
}

async function refreshStatus() {
  const result = await call('check_login', {refresh: true});
  if (result.code !== 0) {
    setState($('login-state'), '刷新失败：' + (result.message || result.code), 'err');
    return;
  }
  setState($('login-state'), '登录态已刷新', 'ok');
  loadAll();
}

async function logout() {
  const result = await call('logout');
  if (result.code !== 0) { setState($('login-state'), result.message || '退出失败', 'err'); return; }
  setState($('login-state'), '已退出登录', 'ok');
  loadAll();
}

async function saveSettings() {
  const next = {};
  for (const field of SCHEMA) {
    const input = $('f-' + field.key);
    if (!input) continue;
    let value = parseFloat(input.value);
    if (Number.isNaN(value)) value = field.default;
    if (field.min !== undefined && value < field.min) value = field.min;
    if (field.max !== undefined && value > field.max) value = field.max;
    next[field.key] = value;
  }
  VALUES = next;
  setState($('settings-state'),
    '设置已记录，下次启动插件生效（修改 config.json / 启动参数后请重启 Rad Music 服务或插件进程）', 'ok');
}

$('refresh').addEventListener('click', refreshStatus);
$('logout').addEventListener('click', logout);
$('save').addEventListener('click', saveSettings);
$('reload').addEventListener('click', loadAll);

fetch('/health').then((r) => r.json()).then((data) => {
  $('plugin-version').textContent = 'v' + (data.version || '?');
}).catch(() => {});

loadAll();
</script>
</body>
</html>
"""


# ---------------------------------------------------------------- 配置与入口
def load_config():
    config = {"cookie": "", "qps": QPS, "timeout": TIMEOUT, "retries": RETRIES}
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as handle:
            parsed = json.load(handle)
        if isinstance(parsed, dict):
            config.update(parsed)
    except (OSError, ValueError):
        pass
    return config


def _attach_pluginapi(server):
    """接入 pluginapi（pluginapi.md 8.x）；失败时退回旧的 /request 协议。"""
    try:
        from reliance import radplugin
    except Exception as error:  # noqa: BLE001
        log("pluginapi SDK 不可用：%r" % (error,))
        return None

    def _shutdown():
        try:
            server.shutdown()
        except Exception:  # noqa: BLE001
            pass

    bridge = radplugin.attach("com.radmusic.bilibili", handle_request, version=VERSION,
                              shutdown=_shutdown, log=log)
    if bridge is not None and isinstance(bridge.settings, dict):
        global QPS, TIMEOUT, RETRIES
        cfg = bridge.settings
        QPS = max(1, as_int(cfg.get("qps"), QPS))
        TIMEOUT = max(3, as_int(cfg.get("timeout_seconds"), TIMEOUT))
        RETRIES = max(0, as_int(cfg.get("retries"), RETRIES))
        CLIENT.limiter.qps = QPS
        CLIENT.config = {"qps": QPS, "timeout_seconds": TIMEOUT, "retries": RETRIES}
        log("已应用宿主设置：qps=%d timeout=%d retries=%d" % (QPS, TIMEOUT, RETRIES))
    return bridge


def main():
    global CLIENT, PORT, QPS, TIMEOUT, RETRIES, SERVER_HOST, SERVER_PORT
    parser = argparse.ArgumentParser(description="Rad Music - 哔哩哔哩播放源插件")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="本地 HTTP 端口（默认 8849）")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认仅本机）")
    parser.add_argument("--qps", type=int, default=0, help="覆盖 config.json 的每秒请求上限")
    parser.add_argument("--timeout", type=int, default=0, help="覆盖 config.json 的网络超时（秒）")
    args = parser.parse_args()

    config = load_config()
    PORT = args.port
    QPS = args.qps or as_int(config.get("qps"), QPS)
    TIMEOUT = args.timeout or as_int(config.get("timeout"), TIMEOUT)
    RETRIES = max(0, as_int(config.get("retries"), RETRIES))
    SERVER_HOST = args.host
    SERVER_PORT = PORT

    cookies = CookieStore(config)
    CLIENT = BiliClient(cookies)
    CLIENT.config = {"qps": QPS, "timeout_seconds": TIMEOUT, "retries": RETRIES}
    if cookies.text:
        CLIENT.ensure_buvid()

    try:
        server = ThreadingHTTPServer((args.host, PORT), Handler)
    except OSError as error:
        log("端口 %d 绑定失败：%s" % (PORT, error))
        sys.stderr.write("端口 %d 已被占用（可能已有一个插件实例在运行）：%s\n" % (PORT, error))
        return 1
    server.daemon_threads = True
    bridge = _attach_pluginapi(server)

    log("插件启动 v%s：http://%s:%d（登录态：%s，QPS：%d）" % (
        VERSION, args.host, PORT, "有" if cookies.has_sessdata() else "无", QPS))
    sys.stdout.write("Rad Music 哔哩哔哩插件 v%s 已启动：http://%s:%d（登录页 /login）\n"
                     % (VERSION, args.host, PORT))
    sys.stdout.flush()
    try:
        server.serve_forever(0.5)
    except KeyboardInterrupt:
        sys.stdout.write("\n已停止\n")
    finally:
        if bridge is not None:
            bridge.stop()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
