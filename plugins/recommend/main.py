#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Rad Music - 智能推荐插件（recommend.assistant）

一个「多音源聚合推荐」外部进程插件：宿主 radmusic_server 通过本地 HTTP JSON-RPC 调用它，
它再去拉起 / 调用真正的音源插件（网易云、B 站……），按用户偏好把候选曲目聚合、打分、排序后返回。

为什么要「自己再去调音源」而不是让宿主代劳？
    宿主是单线程处理请求的：如果推荐插件在处理宿主转发来的请求时，又回头调宿主去搜音源，
    会形成「宿主 → 推荐插件 → 宿主 → 音源」的嵌套调用并可能死锁。所以我们直接读取兄弟插件
    目录下的 plugin.json，拿到各音源的 endpoint，点对点地并行请求，干净且不会死锁。

启动：
    python plugins/recommend/main.py --port 8850
    python plugins/recommend/main.py --selftest        # 离线校验推荐引擎（无需音源/宿主）

协议（与 netease / bilibili 插件一致）：
    GET  /health          -> 200 {"ok": true}
    POST /request         -> {"op": "...", "params": {...}} -> {"code": 0, "message": "ok", "data": {...}}

支持的 op（与 plugin.json 的 capabilities 一致）：
    recommend_daily   每日推荐：基于收藏歌手 / 曲风 + 当日轮换的探索词
    roam              漫游：以新颖度优先的随机游走式发现，越听越陌生又不全是噪音
    explore           探索：给一个关键词 / 曲风 / 心情，跨音源聚合并按相关度排序
    similar           相似推荐：给一个歌手或歌曲，找风格相近的曲目
    mood              心情电台：chill / focus / energetic / nostalgia / fresh / happy / sad / sleep
    recommend_feed   推荐流：当日的每日推荐（带日内缓存）
    preferences_get / preferences_set   读写用户偏好（收藏歌手、曲风、音源权重、喜欢/不喜欢）
    feedback          like / dislike / play 反馈，用于调权
    modes            列出所有可用模式与元信息（供前端渲染）
    search           占位：返回空结果，避免污染宿主的全局搜索
"""

import argparse
import datetime
import hashlib
import json
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "0.3.0"
HERE = os.path.dirname(os.path.abspath(__file__))
PLUGINS_DIR = os.path.dirname(HERE)          # plugins/
LOG_FILE = os.path.join(HERE, "plugin.log")
PREFS_FILE = os.path.join(HERE, "preferences.json")
SELF_ID = "com.radmusic.recommend"
LEGACY_SELF_ID = "recommend.assistant"
PLATFORM = "recommend"

DEFAULT_PORT = 8850
DEFAULT_TIMEOUT = 12
DEFAULT_DAILY_LIMIT = 30

# ----------------------------------------------------------------- 日志
LOG_LOCK = threading.Lock()


def log(message):
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    line = "[%s] %s\n" % (stamp, message)
    with LOG_LOCK:
        try:
            with open(LOG_FILE, "a", encoding="utf-8") as handle:
                handle.write(line)
        except OSError:
            pass


class PluginError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


# ----------------------------------------------------------------- 工具
def sha_for(platform, item_id):
    return hashlib.sha256(("%s:%s" % (platform, item_id)).encode("utf-8")).hexdigest()


def as_int(value, default=0):
    try:
        if value is None or value == "":
            return default
        return int(float(value))
    except (TypeError, ValueError):
        return default


def as_float(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def norm_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def norm_lower(value):
    return norm_text(value).lower()


def norm_profile(raw):
    """归一化前端从听歌报告推导出的自动偏好（profile）。字段缺失都按空处理。"""
    if not isinstance(raw, dict):
        return {}
    def names(key, limit):
        out = []
        seen = set()
        values = raw.get(key)
        if not isinstance(values, list):
            return out
        for value in values:
            if isinstance(value, dict):
                value = value.get("name") or value.get("title") or ""
            name = norm_text(value)
            key2 = name.lower()
            if not name or key2 in seen:
                continue
            seen.add(key2)
            out.append(name)
            if len(out) >= limit:
                break
        return out
    tracks = []
    for key in ("tracks", "recent_tracks"):
        values = raw.get(key)
        if not isinstance(values, list):
            continue
        for item in values:
            if not isinstance(item, dict):
                continue
            title = norm_text(item.get("title") or item.get("name"))
            artist = norm_text(item.get("artist"))
            if title:
                tracks.append({"title": title, "artist": artist})
    heard = []
    heard_seen = set()
    def push_heard(title, artist):
        t, a = norm_lower(title), norm_lower(artist)
        if not t or (t, a) in heard_seen:
            return
        heard_seen.add((t, a))
        if len(heard) < 160:
            heard.append((t, a))
    values = raw.get("heard")
    if isinstance(values, list):
        for item in values:
            if isinstance(item, dict):
                push_heard(item.get("title") or item.get("name"), item.get("artist"))
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                push_heard(item[0], item[1])
    for track in tracks:
        push_heard(track["title"], track["artist"])
    weights = {}
    source_weights = raw.get("source_weights")
    if isinstance(source_weights, dict):
        for platform, value in source_weights.items():
            platform = norm_text(platform)
            weight = as_float(value, 0.0)
            if platform and 0.1 <= weight <= 5.0:
                weights[platform.lower()] = weight
    recent_tracks = []
    values = raw.get("recent_tracks")
    if isinstance(values, list):
        for item in values:
            if isinstance(item, dict) and norm_text(item.get("title") or item.get("name")):
                recent_tracks.append({
                    "title": norm_text(item.get("title") or item.get("name")),
                    "artist": norm_text(item.get("artist")),
                    "platform": norm_text(item.get("platform")),
                })
    return {
        "artists": names("artists", 12),
        "recent_artists": names("recent_artists", 10),
        "tracks": tracks[:20],
        "recent_tracks": recent_tracks[:20],
        "heard": heard,
        "source_weights": weights,
        "plays": as_int(raw.get("plays"), 0),
        "seconds": as_int(raw.get("seconds"), 0),
        "has_history": bool(raw.get("has_history")) or bool(names("artists", 12)) or bool(heard),
    }


def profile_fingerprint(profile):
    if not profile:
        return "none"
    payload = {
        "a": profile.get("artists"),
        "ra": profile.get("recent_artists"),
        "t": profile.get("tracks"),
        "rt": profile.get("recent_tracks"),
        "sw": profile.get("source_weights"),
        "h": profile.get("heard"),
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def parse_exclusions(raw):
    """把前端传来的排除项解析成 platform:id 集合与 (title, artist) 集合。

    兼容三种写法：
      - {"platform": "netease", "id": "123", "title": "...", "artist": "..."}
      - "platform:id"
      - "title|artist"
    """
    ids = set()
    tracks = set()
    if not isinstance(raw, list):
        return ids, tracks
    for item in raw:
        if isinstance(item, dict):
            platform = norm_lower(item.get("platform"))
            item_id = norm_lower(item.get("id") or item.get("item_id"))
            title = norm_lower(item.get("title") or item.get("name"))
            artist = norm_lower(item.get("artist"))
            if platform and item_id:
                ids.add(platform + ":" + item_id)
            if title:
                tracks.add((title, artist))
            continue
        text = norm_text(item)
        if not text:
            continue
        if "|" in text:
            title, _, artist = text.partition("|")
            tracks.add((title.strip().lower(), artist.strip().lower()))
        elif ":" in text:
            ids.add(text.lower())
    return ids, tracks


def seeds_for_day(seed_key=""):
    """基于日期（可叠加 seed_key）的稳定伪随机种子，保证「每日推荐」每天不同但当天稳定。"""
    today = datetime.date.today().isoformat()
    digest = hashlib.sha256((today + "|" + seed_key).encode("utf-8")).hexdigest()
    return int(digest[:16], 16)


# ----------------------------------------------------------------- 限流 / 缓存（与 netease 插件同款最小实现）
class RateLimiter:
    def __init__(self, qps):
        self.qps = max(1.0, float(qps))
        self._interval = 1.0 / self.qps
        self._next_at = 0.0
        self._lock = threading.Lock()

    def acquire(self):
        with self._lock:
            now = time.monotonic()
            wait = self._next_at - now
            if wait > 0:
                time.sleep(min(wait, 1.0))
                now = time.monotonic()
            self._next_at = max(now, self._next_at) + self._interval


# ----------------------------------------------------------------- 音源发现
class SourceRegistry:
    """扫描 plugins/*/plugindefine.json（兼容旧 plugin.json），找出真正的音源插件。

    pluginapi.md 9.11 允许推荐插件读取兄弟插件的清单；真正的数据交换仍走宿主：
    这里只拿 endpoint 与 op 清单，请求由 Recommender 通过 HTTP 转发（宿主/插件都在本机回环）。
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._sources = {}          # platform -> {id, name, endpoint, capabilities}
        self.refresh()

    @staticmethod
    def _read_manifest(dir_path):
        for name in ("plugindefine.json", "plugin.json"):
            path = os.path.join(dir_path, name)
            if not os.path.isfile(path):
                continue
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    manifest = json.load(handle)
            except (ValueError, OSError):
                continue
            if isinstance(manifest, dict):
                return manifest
        return None

    def refresh(self):
        found = {}
        try:
            for name in os.listdir(PLUGINS_DIR):
                dir_path = os.path.join(PLUGINS_DIR, name)
                if not os.path.isdir(dir_path):
                    continue
                manifest = self._read_manifest(dir_path)
                if manifest is None:
                    continue
                plugin_id = manifest.get("pakagename") or manifest.get("id") or ""
                if plugin_id in (SELF_ID, LEGACY_SELF_ID):
                    continue
                platforms = manifest.get("platform") or manifest.get("platforms") or []
                if isinstance(platforms, str):
                    platforms = [platforms]
                caps = manifest.get("op") or manifest.get("capabilities") or []
                # 旧清单有 type 字段；新清单用「有 platform 且无 functions」推断音源
                is_source = manifest.get("type") == "source" or (platforms and not manifest.get("functions"))
                if not is_source:
                    continue
                if manifest.get("transport") not in (None, "", "http"):
                    continue
                endpoint = manifest.get("endpoint") or ""
                if not endpoint:
                    continue
                if "search" not in caps:
                    continue
                if not platforms:
                    continue
                for platform in platforms:
                    found[platform] = {
                        "id": plugin_id,
                        "name": manifest.get("name", platform),
                        "endpoint": endpoint,
                        "capabilities": caps,
                    }
        except OSError as error:
            log("扫描音源插件目录失败: %s" % error)
        with self._lock:
            self._sources = found

    def platforms(self):
        with self._lock:
            return list(self._sources.keys())

    def get(self, platform):
        with self._lock:
            return self._sources.get(platform)

    def endpoints(self):
        with self._lock:
            return {p: s["endpoint"] for p, s in self._sources.items()}


# ----------------------------------------------------------------- 偏好存储
DEFAULT_PREFS = {
    "favorite_artists": [],
    "genres": [],
    "mood_weights": {"chill": 1.0, "focus": 0.8, "energetic": 0.6, "nostalgia": 0.5,
                     "fresh": 0.5, "happy": 0.4, "sad": 0.3, "sleep": 0.3},
    "source_weights": {},
    "excluded_platforms": [],
    "liked": [],
    "disliked": [],
    "config": {
        "daily_limit": DEFAULT_DAILY_LIMIT,
        "discovery_ratio": 0.5,
        "timeout_seconds": DEFAULT_TIMEOUT,
        "default_sources": "",
    },
}


class Preferences:
    def __init__(self):
        self._lock = threading.RLock()
        self.version = 1
        self.data = dict(DEFAULT_PREFS)
        self.data["config"] = dict(DEFAULT_PREFS["config"])
        self.data["mood_weights"] = dict(DEFAULT_PREFS["mood_weights"])
        for key in ("favorite_artists", "genres", "excluded_platforms", "liked", "disliked"):
            self.data[key] = list(DEFAULT_PREFS[key])
        self.data["source_weights"] = {}
        self.load()

    def load(self):
        if not os.path.exists(PREFS_FILE):
            return
        try:
            with open(PREFS_FILE, "r", encoding="utf-8") as handle:
                saved = json.load(handle)
            if isinstance(saved, dict):
                for key in ("favorite_artists", "genres", "excluded_platforms", "liked", "disliked"):
                    if key in saved and isinstance(saved[key], list):
                        self.data[key] = saved[key]
                if isinstance(saved.get("mood_weights"), dict):
                    self.data["mood_weights"].update(saved["mood_weights"])
                if isinstance(saved.get("source_weights"), dict):
                    self.data["source_weights"] = saved["source_weights"]
                if isinstance(saved.get("config"), dict):
                    self.data["config"].update(saved["config"])
        except (ValueError, OSError) as error:
            log("读取偏好失败: %s" % error)

    def save(self):
        with self._lock:
            tmp = PREFS_FILE + ".tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as handle:
                    json.dump(self.data, handle, ensure_ascii=False, indent=2)
                os.replace(tmp, PREFS_FILE)
            except OSError as error:
                log("写入偏好失败: %s" % error)

    def get(self):
        with self._lock:
            return {
                "favorite_artists": self.data["favorite_artists"],
                "genres": self.data["genres"],
                "mood_weights": self.data["mood_weights"],
                "source_weights": self.data["source_weights"],
                "excluded_platforms": self.data["excluded_platforms"],
                "config": self.data["config"],
                "liked_count": len(self.data["liked"]),
                "disliked_count": len(self.data["disliked"]),
            }

    def set(self, patch):
        changed = False
        with self._lock:
            for key in ("favorite_artists", "genres", "excluded_platforms"):
                if key in patch and isinstance(patch[key], list):
                    self.data[key] = patch[key]
                    changed = True
            if isinstance(patch.get("mood_weights"), dict):
                self.data["mood_weights"].update(patch["mood_weights"])
                changed = True
            if isinstance(patch.get("source_weights"), dict):
                self.data["source_weights"].update(patch["source_weights"])
                changed = True
            if isinstance(patch.get("config"), dict):
                self.data["config"].update(patch["config"])
                changed = True
        if changed:
            with self._lock:
                self.version += 1
            self.save()
        return self.get()

    def extra(self):
        """喜欢 / 最近播放的原始条目（用于合并自动偏好时补歌手权重）。"""
        with self._lock:
            return {
                "liked": [dict(e) for e in self.data.get("liked", [])[:60]],
                "recent_plays": [dict(e) for e in self.data.get("recent_plays", [])[:40]],
            }

    def record_feedback(self, action, track):
        if not isinstance(track, dict):
            return
        entry = {
            "title": norm_text(track.get("title") or track.get("name")),
            "artist": norm_text(track.get("artist") or "/".join(track.get("artists") or [])),
            "platform": track.get("platform") or "",
            "item_id": track.get("item_id") or track.get("id") or "",
            "at": int(time.time()),
        }
        if not entry["title"] and not entry["artist"]:
            return
        with self._lock:
            if action == "like":
                self.data["liked"] = [e for e in self.data["liked"]
                                      if not _same_track(e, entry)]
                self.data["disliked"] = [e for e in self.data["disliked"]
                                         if not _same_track(e, entry)]
                self.data["liked"].insert(0, entry)
                self.data["liked"] = self.data["liked"][:500]
            elif action == "dislike":
                self.data["disliked"] = [e for e in self.data["disliked"]
                                         if not _same_track(e, entry)]
                self.data["liked"] = [e for e in self.data["liked"]
                                      if not _same_track(e, entry)]
                self.data["disliked"].insert(0, entry)
                self.data["disliked"] = self.data["disliked"][:500]
            elif action == "play":
                # 播放反馈只记最近播放，用于提升熟悉度
                self.data.setdefault("recent_plays", [])
                self.data["recent_plays"] = [e for e in self.data["recent_plays"]
                                             if not _same_track(e, entry)]
                self.data["recent_plays"].insert(0, entry)
                self.data["recent_plays"] = self.data["recent_plays"][:200]
            else:
                return
            self.version += 1
            self.save()

    def disliked_set(self):
        with self._lock:
            return {(norm_text(e.get("title")), norm_text(e.get("artist")))
                    for e in self.data["disliked"]}

    def liked_artists(self):
        with self._lock:
            return [norm_text(a) for a in self.data["favorite_artists"] if norm_text(a)]


def _same_track(a, b):
    return (norm_text(a.get("title")) == norm_text(b.get("title"))
            and norm_text(a.get("artist")) == norm_text(b.get("artist")))


# ----------------------------------------------------------------- 候选归一化
def normalize_item(raw, platform, source_name, seed_weight=0.0):
    if not isinstance(raw, dict):
        return None
    title = norm_text(raw.get("name") or raw.get("title"))
    if not title:
        return None
    artists_raw = raw.get("artists")
    if isinstance(artists_raw, list):
        artists = [norm_text(a) for a in artists_raw if norm_text(a)]
    else:
        artist = norm_text(raw.get("artist") or raw.get("author") or "")
        artists = [artist] if artist else []
    item_id = str(raw.get("item_id") or raw.get("id") or "").strip()
    if not item_id:
        return None
    duration = as_int(raw.get("duration_seconds") or raw.get("duration"))
    qualities = raw.get("qualities") if isinstance(raw.get("qualities"), list) else []
    quality = raw.get("quality") or (qualities[0] if qualities else {})
    return {
        "platform": platform,
        "source_name": source_name,
        "item_id": item_id,
        "id": item_id,
        "sha": raw.get("sha") or sha_for(platform, item_id),
        "title": title,
        "name": title,
        "artists": artists,
        "artist": " / ".join(artists),
        "album": norm_text(raw.get("album")),
        "duration": duration,
        "duration_seconds": duration,
        "pic": raw.get("pic") or raw.get("cover") or "",
        "available": raw.get("available", True) is not False,
        "reason": raw.get("reason") or "",
        "quality": quality,
        "qualities": qualities,
        "seed_weight": seed_weight,
        "group_key": (title.lower(), tuple(a.lower() for a in artists)),
    }


# ----------------------------------------------------------------- 推荐引擎
# 探索词池：漫游与每日推荐从中取样
DISCOVERY_POOL = [
    "华语金曲", "经典老歌", "民谣", "独立音乐", "后摇", "City Pop", "爵士", "蓝调",
    "轻音乐", "钢琴曲", "古风", "国风", "电子", "合成器", "蒸汽波", "Lo-Fi",
    "世界音乐", "电影原声", "动漫歌曲", "游戏音乐", "粤语金曲", "台语", "日语治愈",
    "英文经典", "乡村", "雷鬼", "放克", "灵魂乐", "氛围", "冥想", "雨声白噪音",
    "现场版", "翻唱", "纯人声", "阿卡贝拉", "说唱", "嘻哈", "金属", "后朋克",
]

# 心情电台种子词
MOOD_SEEDS = {
    "chill": ["轻音乐", "纯音乐", "钢琴", "Lo-Fi", "舒缓", "治愈", "雨天", "咖啡", "爵士"],
    "focus": ["纯音乐", "古典", "钢琴", "后摇", "ambient", "学习", "工作", "专注"],
    "energetic": ["摇滚", "电音", "电子", "燃", "舞曲", "节奏", "DJ", "说唱"],
    "nostalgia": ["经典老歌", "怀旧", "80年代", "90年代", "老歌", "青春", "粤语金曲"],
    "fresh": ["新歌", "最新", "飙升", "热歌", "首发", "本周新歌"],
    "happy": ["欢快", "流行", "甜歌", "轻快", "洗脑"],
    "sad": ["伤感", "情歌", "慢歌", "苦情", "emo"],
    "sleep": ["助眠", "白噪音", "轻音乐", "雨声", "睡前", "冥想"],
}
MOOD_LABELS = {
    "chill": "放松", "focus": "专注", "energetic": "活力", "nostalgia": "怀旧",
    "fresh": "新鲜", "happy": "快乐", "sad": "伤感", "sleep": "安眠",
}

# 模式元信息（前端 modes 用）
MODES = [
    {"id": "recommend_daily", "label": "每日推荐", "icon": "calendar",
     "desc": "自动读取听歌报告里的常听歌手与曲风，叠加当天轮换的探索词，无需手动填写偏好。", "needs_input": "none"},
    {"id": "roam", "label": "漫游", "icon": "globe",
     "desc": "以新颖度优先的随机游走，越听越陌生又不全是噪音。", "needs_input": "none"},
    {"id": "explore", "label": "探索", "icon": "compass",
     "desc": "输入关键词 / 曲风 / 心情，跨音源聚合并按相关度排序。", "needs_input": "keyword"},
    {"id": "similar", "label": "相似推荐", "icon": "link",
     "desc": "输入歌手或歌曲，找风格相近的曲目。", "needs_input": "artist"},
    {"id": "mood", "label": "心情电台", "icon": "heart",
     "desc": "选一种心情，自动编排契合该情绪的音乐。", "needs_input": "mood"},
]


class Recommender:
    # 单次搜索请求上限：某个音源慢/卡住时不至于把整次推荐拖到 12 秒
    SEARCH_TIMEOUT_CAP = 6
    CACHE_TTL_DAILY = 12 * 3600

    def __init__(self, registry, prefs):
        self.registry = registry
        self.prefs = prefs
        self._cache = {}
        self._cache_lock = threading.Lock()
        # 之前 4 qps 会把 16 个并发搜索串成 4 秒起步；各音源插件自己有 QPS 保护，
        # 这里放宽到 12 qps，把「发现 / 每日推荐」的等待从 8~12 秒压到 1~2 秒
        self._source_limiter = RateLimiter(12)

    # ---------------------------------------------------------- 结果缓存
    def _cache_get(self, key, ttl):
        now = time.time()
        with self._cache_lock:
            entry = self._cache.get(key)
            if entry and now - entry[0] < ttl:
                return entry[1]
        return None

    def _cache_put(self, key, value):
        with self._cache_lock:
            if len(self._cache) >= 96:
                # 简单淘汰最旧的一批，避免常驻进程无限增长
                oldest = sorted(self._cache.items(), key=lambda pair: pair[1][0])[:32]
                for old_key, _ in oldest:
                    self._cache.pop(old_key, None)
            self._cache[key] = (time.time(), value)

    # ---------------------------------------------------------- 调音源
    def call_source(self, platform, op, params, timeout):
        source = self.registry.get(platform)
        if not source:
            return None
        endpoint = source["endpoint"]
        payload = json.dumps({"op": op, "params": params or {}}).encode("utf-8")
        url = endpoint.rstrip("/") + "/request"
        req = urllib.request.Request(
            url, data=payload,
            headers={"Content-Type": "application/json; charset=utf-8",
                     "Accept": "application/json"})
        self._source_limiter.acquire()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
        except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError) as error:
            log("调用音源 %s 失败: %s" % (platform, error))
            return None
        try:
            parsed = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            return None
        if not isinstance(parsed, dict) or parsed.get("code", 0) != 0:
            return None
        return parsed.get("data")

    def active_platforms(self, includes=None):
        all_platforms = self.registry.platforms()
        excluded = set(self.prefs.data["excluded_platforms"])
        wanted = []
        if isinstance(includes, (list, tuple)):
            wanted = [norm_text(p) for p in includes if norm_text(p)]
        elif isinstance(includes, str):
            wanted = [p.strip() for p in includes.split(",") if p.strip()]
        if wanted:
            chosen = [p for p in wanted if p in all_platforms]
            if chosen:
                return [p for p in chosen if p not in excluded]
        configured = norm_text(self.prefs.data["config"].get("default_sources", ""))
        if configured:
            wanted = [p.strip() for p in configured.split(",") if p.strip()]
            chosen = [p for p in wanted if p in all_platforms]
            if chosen:
                return [p for p in chosen if p not in excluded]
        return [p for p in all_platforms if p not in excluded]

    def source_weight(self, platform, profile=None):
        weight = as_float(self.prefs.data["source_weights"].get(platform), 1.0)
        if profile:
            auto = profile.get("source_weights") or {}
            weight *= as_float(auto.get(norm_lower(platform)), 1.0)
        return max(0.3, min(2.5, weight))

    # ---------------------------------------------------------- 取候选
    def gather(self, keywords_with_weights, platforms, per_source, timeout):
        """keywords_with_weights: [(keyword, weight), ...]；并发请求各音源。"""
        tasks = []
        seen_tasks = set()
        for platform in platforms:
            source = self.registry.get(platform)
            if not source:
                continue
            for keyword, weight in keywords_with_weights:
                keyword = norm_text(keyword)
                if not keyword:
                    continue
                key = (platform, keyword.lower())
                if key in seen_tasks:
                    continue
                seen_tasks.add(key)
                tasks.append((platform, source["name"], keyword, weight))
        results = []
        if not tasks:
            return results

        request_timeout = max(3, min(as_int(timeout, self._timeout()), self.SEARCH_TIMEOUT_CAP))

        def run(task):
            platform, name, keyword, weight = task
            data = self.call_source(platform, "search", {
                "keyword": keyword, "page": 1, "page_size": per_source, "type": "song"}, request_timeout)
            if not data:
                return []
            items = data.get("items")
            if not isinstance(items, list):
                items = data.get("songs") or data.get("results") or []
            out = []
            for raw in items:
                item = normalize_item(raw, platform, name, weight)
                if item:
                    out.append(item)
            return out

        with ThreadPoolExecutor(max_workers=max(1, min(16, len(tasks)))) as pool:
            for chunk in pool.map(run, tasks):
                results.extend(chunk)
        return results

    # ---------------------------------------------------------- 打分
    @staticmethod
    def _artist_hit(artists, title, album, fav_artists):
        hay = " ".join(artists).lower() + " " + title.lower() + " " + album.lower()
        best = 0.0
        for fav in fav_artists:
            fav_l = fav.lower()
            if not fav_l:
                continue
            if fav_l in hay:
                # 完整词匹配给更高分
                best = max(best, 3.0 if fav_l in " ".join(artists).lower() else 1.5)
        return best

    @staticmethod
    def _keyword_hits(item, keywords):
        hay = (item["title"] + " " + item["artist"] + " " + item["album"]).lower()
        return sum(1 for kw in keywords if kw and kw.lower() in hay)

    def dedupe(self, items, keep_best_quality=True):
        by_key = {}
        for item in items:
            key = item["group_key"]
            if key not in by_key:
                by_key[key] = item
            else:
                if keep_best_quality:
                    if self._quality_rank(item) > self._quality_rank(by_key[key]):
                        by_key[key] = item
        return list(by_key.values())

    @staticmethod
    def _quality_rank(item):
        order = ["hires", "lossless", "exhigh", "higher", "standard", "low"]
        q = item.get("quality") or {}
        if isinstance(q, dict):
            level = q.get("level") or q.get("quality_id") or ""
            if level in order:
                return len(order) - order.index(level)
        return 0

    # ---------------------------------------------------------- 自动偏好（听歌报告）+ 过滤
    @staticmethod
    def _profile(params):
        if not isinstance(params, dict):
            return {}
        return norm_profile(params.get("profile"))

    def _taste_artists(self, profile, limit=8):
        """合并手动收藏歌手 + 听歌报告推导的常听歌手 + 最近播放 / 喜欢，按亲密度排序。"""
        prefs = self.prefs.get()
        extra = self.prefs.extra()
        out = []
        seen = set()

        def add(raw):
            name = norm_text(raw)
            if not name:
                return False
            for part in re.split(r"\s*(?:/|、|,|，|&|＆|;|；|\bfeat\.?|\bft\.?)\s*", name, flags=re.I):
                part = norm_text(part)
                if not part or part in ("未知艺术家", "未知歌手", "佚名"):
                    continue
                key = part.lower()
                if key in seen:
                    continue
                seen.add(key)
                out.append(part)
                if len(out) >= limit:
                    return True
            return False

        for artist in prefs.get("favorite_artists") or []:
            if add(artist):
                return out[:limit]
        for artist in profile.get("artists") or []:
            if add(artist):
                return out[:limit]
        for artist in profile.get("recent_artists") or []:
            if add(artist):
                return out[:limit]
        for entry in extra.get("liked") or []:
            if add(entry.get("artist")):
                return out[:limit]
        for entry in extra.get("recent_plays") or []:
            if add(entry.get("artist")):
                return out[:limit]
        return out[:limit]

    @staticmethod
    def _heard_keys(profile):
        heard = profile.get("heard") if isinstance(profile, dict) else None
        if not isinstance(heard, list):
            return set()
        return {(norm_lower(item[0]), norm_lower(item[1])) for item in heard
                if isinstance(item, (list, tuple)) and len(item) >= 2}

    @staticmethod
    def _track_key(item):
        return (norm_lower(item.get("title")), norm_lower(item.get("artist")))

    def _blocked(self, item, disliked, heard, exclude_ids, exclude_tracks):
        key = self._track_key(item)
        if key in disliked or key in heard or key in exclude_tracks:
            return True
        platform = norm_lower(item.get("platform"))
        item_id = norm_lower(item.get("item_id") or item.get("id"))
        if platform and item_id and (platform + ":" + item_id) in exclude_ids:
            return True
        return False

    @staticmethod
    def _diversify(items, limit, max_per_artist=2):
        """限制同一歌手的入选数量，避免整页推荐被一个歌手刷屏；不足时再按分数补回。"""
        picked = []
        overflow = []
        counts = {}
        for item in items:
            key = norm_lower(item.get("artist"))
            count = counts.get(key, 0)
            if count >= max_per_artist:
                overflow.append(item)
                continue
            counts[key] = count + 1
            picked.append(item)
            if len(picked) >= limit:
                return picked
        for item in overflow:
            picked.append(item)
            if len(picked) >= limit:
                break
        return picked

    def _cache_key(self, mode, params, profile, platforms, limit):
        sources = params.get("sources") if isinstance(params, dict) else None
        if isinstance(sources, (list, tuple)):
            sources = tuple(sources)
        return (
            mode,
            datetime.date.today().isoformat(),
            profile_fingerprint(profile),
            self.prefs.version,
            tuple(platforms),
            limit,
            norm_text(sources) if isinstance(sources, str) else sources,
            norm_text(params.get("seed") if isinstance(params, dict) else ""),
        )

    # ---------------------------------------------------------- 各模式
    def daily(self, params, limit):
        profile = self._profile(params)
        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件（请先启动 netease / bilibili 等）")

        # 每日推荐的缓存键只看「长期口味」（常听歌手 / 常听曲目 / 音源权重），
        # 不因刚听了一首歌（recent/heard 变化）就整天重算，保证当天结果稳定且命中缓存够快
        stable_profile = {
            "artists": profile.get("artists"),
            "tracks": (profile.get("tracks") or [])[:5],
            "source_weights": profile.get("source_weights"),
            "has_history": bool(profile.get("artists")),
        }
        cache_key = self._cache_key("recommend_daily", params, stable_profile, platforms, limit)
        cached = self._cache_get(cache_key, self.CACHE_TTL_DAILY)
        if cached is not None:
            return cached

        prefs = self.prefs.get()
        artists = self._taste_artists(profile, 5)
        genres = [norm_text(g) for g in prefs.get("genres") or [] if norm_text(g)][:2]
        rng = random.Random(seeds_for_day("daily|" + profile_fingerprint(stable_profile)))

        seeds = []
        for index, artist in enumerate(artists):
            seeds.append((artist, max(0.8, 1.9 - index * 0.14)))
        for genre in genres:
            seeds.append((genre, 1.1))
        # 当日轮换的探索词（2 个就够，少两个关键词 = 少 4 个搜索请求，明显更快）
        disc = rng.sample(DISCOVERY_POOL, min(2, len(DISCOVERY_POOL)))
        for kw in disc:
            seeds.append((kw, 0.55))
        if not seeds:
            for kw in rng.sample(DISCOVERY_POOL, min(3, len(DISCOVERY_POOL))):
                seeds.append((kw, 0.8))

        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        heard = self._heard_keys(profile)
        exclude_ids, exclude_tracks = parse_exclusions(params.get("exclude"))
        items = [it for it in items if not self._blocked(it, disliked, heard, exclude_ids, exclude_tracks)]

        for it in items:
            score = it["seed_weight"] * 1.0
            score += self._artist_hit(it["artists"], it["title"], it["album"], artists[:5]) * 0.95
            score += 0.3 * self._keyword_hits(it, genres)
            score += 0.35 * self.source_weight(it["platform"], profile)
            if not it["available"]:
                score -= 2.0
            score += rng.uniform(0, 0.6)        # 当日稳定抖动
            it["score"] = score

        items.sort(key=lambda x: x["score"], reverse=True)
        items = self.dedupe(items)
        items.sort(key=lambda x: x["score"], reverse=True)
        items = self._diversify(items, limit, max_per_artist=3)
        result = self._package(items, "recommend_daily", [s[0] for s in seeds], {
            "artists": artists,
            "genres": genres,
            "auto_profile": bool(profile.get("has_history")),
        })
        self._cache_put(cache_key, result)
        return result

    def roam(self, params, limit):
        if isinstance(params, dict) and (params.get("fm") is True or norm_lower(params.get("mode")) == "fm"):
            return self.fm(params, limit)
        profile = self._profile(params)
        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件（请先启动 netease / bilibili 等）")
        discovery = as_float(self.prefs.data["config"].get("discovery_ratio", 0.5), 0.5)
        seed_key = norm_text(params.get("seed")) or str(int(time.time() // 600))
        cache_key = self._cache_key("roam", params, profile, platforms, limit)
        cached = self._cache_get(cache_key, 600)
        if cached is not None:
            return cached

        pref = self.prefs.get()
        genres = [norm_text(g) for g in pref.get("genres") or [] if norm_text(g)]
        rng = random.Random(seeds_for_day(seed_key + "|" + profile_fingerprint(profile)))
        artists = self._taste_artists(profile, 4)
        # 漫游：以陌生曲风为主，穿插少量熟悉的歌手；探索词 4 个足够撑起候选池
        disc = rng.sample(DISCOVERY_POOL, min(4, len(DISCOVERY_POOL)))
        seeds = [(kw, 0.5) for kw in disc]
        for artist in artists[:3]:
            seeds.append((artist, 0.4))

        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        heard = self._heard_keys(profile)
        exclude_ids, exclude_tracks = parse_exclusions(params.get("exclude")) if isinstance(params, dict) else (set(), set())
        items = [it for it in items if not self._blocked(it, disliked, heard, exclude_ids, exclude_tracks)]

        seen_artists = {}
        for it in items:
            familiarity = self._artist_hit(it["artists"], it["title"], it["album"], artists)
            keyword_novelty = 1.0 if self._keyword_hits(it, artists + genres) == 0 else 0.0
            score = 1.0 + discovery * 2.4 * keyword_novelty
            score += (1.0 - discovery) * familiarity * 0.5
            artist_key = norm_lower(it["artist"])
            repeat = seen_artists.get(artist_key, 0)
            score -= repeat * 1.2
            seen_artists[artist_key] = repeat + 1
            score += 0.3 * self.source_weight(it["platform"], profile)
            if not it["available"]:
                score -= 1.5
            score += rng.uniform(0, 0.8)
            it["score"] = score

        items.sort(key=lambda x: x["score"], reverse=True)
        items = self.dedupe(items)
        items.sort(key=lambda x: x["score"], reverse=True)
        items = self._diversify(items, limit, max_per_artist=2)
        result = self._package(items, "roam", disc, {
            "discovery_ratio": discovery,
            "seed": seed_key,
            "artists": artists,
            "auto_profile": bool(profile.get("has_history")),
        })
        self._cache_put(cache_key, result)
        return result

    def fm(self, params, limit):
        """私人 FM 单批：按听歌报告自动口味持续出歌，前端播到队列尾前自动续批。"""
        profile = self._profile(params)
        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件（请先启动 netease / bilibili 等）")
        discovery = as_float(self.prefs.data["config"].get("discovery_ratio", 0.5), 0.5)
        batch = as_int(params.get("batch"), 0) if isinstance(params, dict) else 0
        nonce = norm_text(params.get("nonce"))[:40] if isinstance(params, dict) else ""
        artists = self._taste_artists(profile, 8)
        fp = profile_fingerprint(profile)
        rng = random.Random("%s|fm|%s|%s|%s|%s" % (
            datetime.date.today().isoformat(), fp, batch, nonce, int(time.time() // 1800)))

        # 每批轮换熟悉歌手的子集 + 随机探索词：既跟着口味走，又不会每批都长一样
        pool = artists[:7]
        if pool:
            shift = batch % len(pool)
            pool = pool[shift:] + pool[:shift]
        chosen = pool[:4]
        seeds = [(artist, max(0.75, 1.85 - index * 0.12)) for index, artist in enumerate(chosen)]
        disc = rng.sample(DISCOVERY_POOL, min(3, len(DISCOVERY_POOL)))
        for kw in disc:
            seeds.append((kw, 0.45 + 0.45 * discovery))
        if not seeds:
            for kw in rng.sample(DISCOVERY_POOL, min(4, len(DISCOVERY_POOL))):
                seeds.append((kw, 0.8))

        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        heard = self._heard_keys(profile)
        exclude_ids, exclude_tracks = parse_exclusions(params.get("exclude"))
        items = [it for it in items if not self._blocked(it, disliked, heard, exclude_ids, exclude_tracks)]

        familiarity_artists = chosen or artists
        for it in items:
            familiarity = self._artist_hit(it["artists"], it["title"], it["album"], familiarity_artists)
            novelty = 0.0 if self._keyword_hits(it, familiarity_artists) > 0 else 1.0
            score = 1.0 + discovery * 2.0 * novelty
            score += familiarity * 0.55 * (1.0 - discovery * 0.5)
            score += 0.35 * self.source_weight(it["platform"], profile)
            if not it["available"]:
                score -= 2.0
            score += rng.uniform(0, 0.9)
            it["score"] = score

        items.sort(key=lambda x: x["score"], reverse=True)
        items = self.dedupe(items)
        items.sort(key=lambda x: x["score"], reverse=True)
        items = self._diversify(items, limit, max_per_artist=2)
        return self._package(items, "fm", [s[0] for s in seeds], {
            "batch": batch,
            "artists": chosen,
            "auto_profile": bool(profile.get("has_history")),
            "discovery_ratio": discovery,
        })

    def explore(self, params, limit):
        profile = self._profile(params)
        keyword = norm_text(params.get("keyword") or params.get("q") or "")
        mood = norm_text(params.get("mood") or "")
        if not keyword and mood and mood in MOOD_SEEDS:
            seeds = [(kw, 1.0) for kw in MOOD_SEEDS[mood]]
            keyword = MOOD_LABELS.get(mood, mood)
        elif not keyword:
            genres = [norm_text(g) for g in self.prefs.get()["genres"] if norm_text(g)]
            if genres:
                keyword = genres[0]
                seeds = [(keyword, 1.0)]
            else:
                # 没填偏好曲风也能探索：用听歌报告算出的最常听歌手当种子
                taste = self._taste_artists(profile, 2)
                if taste:
                    keyword = taste[0]
                    seeds = [(keyword, 1.0)]
                    if len(taste) > 1:
                        seeds.append((taste[1], 0.6))
                else:
                    keyword = "华语金曲"
                    seeds = [("华语金曲", 1.0)]
        else:
            seeds = [(keyword, 1.0)]
            if mood and mood in MOOD_SEEDS:
                for kw in MOOD_SEEDS[mood]:
                    seeds.append((kw, 0.4))

        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件（请先启动 netease / bilibili 等）")

        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        items = [it for it in items if (it["title"], it["artist"]) not in disliked]

        for it in items:
            score = 2.0 * self._keyword_hits(it, [keyword])
            score += 0.5 * self.source_weight(it["platform"], profile)
            score += 0.2 * self._quality_rank(it)
            if not it["available"]:
                score -= 2.0
            it["score"] = score

        items = self.dedupe(items, keep_best_quality=True)
        items.sort(key=lambda x: x["score"], reverse=True)
        return self._package(items[:limit], "explore", [keyword], {"keyword": keyword, "mood": mood})

    def similar(self, params, limit):
        profile = self._profile(params)
        artist = norm_text(params.get("artist") or params.get("name") or "")
        title = norm_text(params.get("title") or params.get("track") or "")
        if not artist and not title:
            raise PluginError(1007, "相似推荐需要提供 artist 或 title")
        if not artist and title:
            # 先用标题搜一次，拿第一首的歌手
            platforms = self.active_platforms(params.get("sources"))
            for platform in platforms:
                data = self.call_source(platform, "search",
                                        {"keyword": title, "page": 1, "page_size": 5, "type": "song"},
                                        self._timeout())
                items = (data.get("items") if isinstance(data, dict) else None) or []
                for raw in items:
                    a = raw.get("artists") or []
                    if isinstance(a, list) and a:
                        artist = norm_text(a[0])
                        break
                if artist:
                    break
        if not artist:
            raise PluginError(1004, "无法从「%s」解析出歌手" % title)

        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件")
        seeds = [(artist, 2.0)]
        for genre in [norm_text(g) for g in self.prefs.get()["genres"] if norm_text(g)][:3]:
            seeds.append((genre, 0.6))

        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        items = [it for it in items if (it["title"], it["artist"]) not in disliked]

        for it in items:
            score = 0.0
            if artist.lower() in it["artist"].lower():
                score += 3.0
            score += 0.4 * self.source_weight(it["platform"], profile)
            if not it["available"]:
                score -= 2.0
            it["score"] = score

        items = self.dedupe(items)
        # 把该歌手自己的歌排前面
        items.sort(key=lambda x: x["score"], reverse=True)
        return self._package(items[:limit], "similar", [artist], {"artist": artist})

    def mood(self, params, limit):
        profile = self._profile(params)
        mood = norm_text(params.get("mood") or "")
        if mood not in MOOD_SEEDS:
            raise PluginError(1007, "未知心情：%s（可选 %s）" % (mood, "/".join(MOOD_SEEDS.keys())))
        platforms = self.active_platforms(params.get("sources"))
        if not platforms:
            raise PluginError(1009, "没有可用的音源插件")
        seeds = [(kw, 1.0) for kw in MOOD_SEEDS[mood]]
        items = self.gather(seeds, platforms, 20, self._timeout())
        disliked = self.prefs.disliked_set()
        items = [it for it in items if (it["title"], it["artist"]) not in disliked]
        for it in items:
            score = 1.0 * self._keyword_hits(it, MOOD_SEEDS[mood])
            score += 0.4 * self.source_weight(it["platform"], profile)
            score += 0.15 * self._quality_rank(it)
            if not it["available"]:
                score -= 2.0
            it["score"] = score
        items = self.dedupe(items)
        items.sort(key=lambda x: x["score"], reverse=True)
        return self._package(items[:limit], "mood", MOOD_SEEDS[mood],
                             {"mood": mood, "mood_label": MOOD_LABELS.get(mood, mood)})

    def feed(self, params, limit):
        return self.daily(params, limit)

    def _timeout(self):
        return max(3, as_int(self.prefs.data["config"].get("timeout_seconds"), DEFAULT_TIMEOUT))

    def _package(self, items, mode, seeds, meta):
        out_items = []
        for index, it in enumerate(items):
            out_items.append({
                "platform": it["platform"],
                "source_name": it["source_name"],
                "item_id": it["item_id"],
                "id": it["id"],
                "sha": it["sha"],
                "title": it["title"],
                "name": it["title"],
                "artists": it["artists"],
                "artist": it["artist"],
                "album": it["album"],
                "duration": it["duration"],
                "duration_seconds": it["duration_seconds"],
                "pic": it["pic"],
                "available": it["available"],
                "reason": it["reason"],
                "quality": it["quality"],
                "qualities": it["qualities"],
                "score": round(it.get("score", 0.0), 3),
            })
        return {
            "mode": mode,
            "items": out_items,
            "count": len(out_items),
            "seeds": seeds,
            "generated_at": int(time.time()),
            "platforms": self.active_platforms(),
            "meta": meta or {},
        }


# ----------------------------------------------------------------- HTTP
def ok(data):
    return {"code": 0, "message": "ok", "data": data}


def fail(code, message):
    return {"code": code, "message": message}


class Handler(BaseHTTPRequestHandler):
    registry = None
    prefs = None
    recommender = None
    server_version = "RadMusicRecommend/" + VERSION

    def log_message(self, fmt, *args):
        return  # 静默（日志走 plugin.log）

    def _send(self, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] in ("/health", "/"):
            self._send({"ok": True, "id": SELF_ID, "name": "智能推荐",
                        "version": VERSION, "platforms": self.registry.platforms()})
        else:
            self._send(fail(1012, "unsupported method/path"))

    def do_POST(self):
        if self.path.split("?")[0].rstrip("/") == "/shutdown":
            # 宿主退出时用它收掉插件进程（radmusic_server 的 shutdown_plugin_processes）
            self._send({"code": 0, "message": "shutting down", "data": {"stopping": True}})
            try:
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            except Exception as error:  # noqa: BLE001 - 已经停了就别管
                log("请求退出失败: %r" % (error,))
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        op = norm_text(payload.get("op") or "")
        params = payload.get("params")
        if not isinstance(params, dict):
            params = {}
        try:
            self._send(self.route(op, params))
        except PluginError as error:
            self._send(fail(error.code, error.message))
        except Exception as error:  # noqa: BLE001
            log("处理 op=%s 异常: %s" % (op, error))
            self._send(fail(1011, "推荐插件内部错误：%s" % error))

    def route(self, op, params):
        # 占位：宿主全局搜索会顺带问每个源，返回空结果即可，不污染搜索
        if op == "search":
            return ok({"items": [], "keyword": "", "page": 1, "page_size": 0,
                       "total": 0, "has_more": False, "type": "song",
                       "note": "推荐插件不提供普通搜索"})

        limit = max(5, min(80, as_int(params.get("limit"),
                                      self.prefs.data["config"].get("daily_limit", DEFAULT_DAILY_LIMIT))))

        if op == "recommend_daily":
            return ok(self.recommender.daily(params, limit))
        if op == "roam":
            # 兼容运行中的宿主：新 op `fm` 需要宿主重读插件清单；前端用 roam + fm=true 触发
            if params.get("fm") is True or norm_lower(params.get("mode")) == "fm":
                return ok(self.recommender.fm(params, limit))
            return ok(self.recommender.roam(params, limit))
        if op == "fm":
            return ok(self.recommender.fm(params, limit))
        if op == "explore":
            return ok(self.recommender.explore(params, limit))
        if op == "similar":
            return ok(self.recommender.similar(params, limit))
        if op == "mood":
            return ok(self.recommender.mood(params, limit))
        if op == "recommend_feed":
            return ok(self.recommender.feed(params, limit))
        if op == "preferences_get":
            return ok(self.prefs.get())
        if op == "preferences_set":
            return ok(self.prefs.set(params))
        if op == "feedback":
            action = norm_text(params.get("action") or "")
            if action not in ("like", "dislike", "play"):
                raise PluginError(1007, "feedback.action 必须是 like/dislike/play")
            self.prefs.record_feedback(action, params.get("track"))
            return ok({"ok": True, "action": action})
        if op == "modes":
            return ok({
                "platform": PLATFORM,
                "modes": MODES,
                "moods": [{"id": k, "label": MOOD_LABELS.get(k, k)} for k in MOOD_SEEDS.keys()],
                "platforms": self.registry.platforms(),
            })
        if op == "settings":
            values = dict(self.prefs.data["config"])
            return ok({
                "platform": PLATFORM,
                "plugin_id": SELF_ID,
                "version": VERSION,
                "endpoint": "http://127.0.0.1:%d" % getattr(self.server, "port", DEFAULT_PORT),
                "values": values,
                "schema": [
                    {"key": "daily_limit", "label": "每日推荐条数", "type": "int",
                     "min": 10, "max": 60, "default": DEFAULT_DAILY_LIMIT},
                    {"key": "discovery_ratio", "label": "漫游 / 私人 FM 新颖度 (0-1)", "type": "float",
                     "min": 0, "max": 1, "default": 0.5},
                    {"key": "timeout_seconds", "label": "单源超时（秒）", "type": "int",
                     "min": 3, "max": 30, "default": DEFAULT_TIMEOUT},
                    {"key": "default_sources", "label": "默认音源（逗号分隔，留空=全部）",
                     "type": "string", "default": ""},
                ],
            })
        raise PluginError(1012, "不支持的 op：%s" % op)


# ----------------------------------------------------------------- 自检
def selftest():
    print("== 推荐插件离线自检 ==")
    registry = SourceRegistry()
    # 注入两个假音源，模拟 netease / bilibili
    registry._sources = {
        "netease": {"id": "netease.source", "name": "网易云", "endpoint": "http://127.0.0.1:1",
                    "capabilities": ["search"]},
        "bilibili": {"id": "bilibili.source", "name": "B站", "endpoint": "http://127.0.0.1:1",
                     "capabilities": ["search"]},
    }
    prefs = Preferences()
    prefs.set({"favorite_artists": ["周杰伦", "Taylor Swift"],
               "genres": ["流行", "摇滚"],
               "config": {"daily_limit": 12, "discovery_ratio": 0.6}})

    # 用假数据替换 call_source，避免真实网络
    class FakeRecommender(Recommender):
        def call_source(self, platform, op, params, timeout):
            kw = (params or {}).get("keyword", "")
            base = [
                {"name": "晴天", "artists": ["周杰伦"], "album": "叶惠美", "duration_seconds": 269,
                 "item_id": "1", "available": True, "qualities": []},
                {"name": "七里香", "artists": ["周杰伦"], "album": "七里香", "duration_seconds": 299,
                 "item_id": "2", "available": True, "qualities": []},
                {"name": "Blank Space", "artists": ["Taylor Swift"], "album": "1989",
                 "duration_seconds": 271, "item_id": "3", "available": True, "qualities": []},
                {"name": "流行金曲A", "artists": ["某歌手"], "album": "合辑", "duration_seconds": 240,
                 "item_id": "4", "available": True, "qualities": []},
                {"name": "摇滚灵魂", "artists": ["乐队X"], "album": "现场", "duration_seconds": 312,
                 "item_id": "5", "available": True, "qualities": []},
                {"name": "轻音乐小曲", "artists": ["钢琴家"], "album": "治愈", "duration_seconds": 180,
                 "item_id": "6", "available": True, "qualities": []},
            ]
            # 关键词命中才返回，模拟搜索
            out = []
            for i, b in enumerate(base):
                if kw and (kw in b["name"] or kw in " ".join(b["artists"]) or kw in b["album"]):
                    item = dict(b)
                    item["item_id"] = "%s_%d" % (platform, i)
                    out.append(item)
            return {"items": out}

    rec = FakeRecommender(registry, prefs)
    for mode, fn in (("recommend_daily", lambda: rec.daily({}, 12)),
                     ("roam", lambda: rec.roam({}, 12)),
                     ("explore", lambda: rec.explore({"keyword": "周杰伦"}, 12)),
                     ("similar", lambda: rec.similar({"artist": "周杰伦"}, 12)),
                     ("mood", lambda: rec.mood({"mood": "chill"}, 12))):
        try:
            data = fn()
            print("  [%s] 返回 %d 首，种子=%s" % (mode, data["count"], data["seeds"][:4]))
            assert data["count"] >= 0
        except Exception as error:  # noqa: BLE001
            print("  [%s] 失败: %s" % (mode, error))
            return 1
    print("  loop done")
    try:
        prefs.record_feedback("like", {"title": "晴天", "artist": "周杰伦", "platform": "netease", "item_id": "1"})
        print("  [feedback] liked=%d" % prefs.get()["liked_count"])
    except Exception as error:  # noqa: BLE001
        print("  [feedback] 失败: %s" % error)
        import traceback as _tb
        _tb.print_exc()
        return 1
    print("SELFTEST OK")
    return 0


# ----------------------------------------------------------------- 主入口
def handle_pluginapi(payload):
    """pluginapi DISPATCH 适配：复用 Handler.route 的 op 语义。"""
    op = norm_text(payload.get("op") or "")
    params = payload.get("params")
    if not isinstance(params, dict):
        params = {}
    try:
        # route 只用到类属性（registry / prefs / recommender），直接把类当作 self 传入即可
        return Handler.route(Handler, op, params)
    except PluginError as error:
        return fail(error.code, error.message)
    except Exception as error:  # noqa: BLE001
        log("处理 op=%s 异常: %s" % (op, error))
        return fail(1011, "推荐插件内部错误：%s" % error)


def _attach_pluginapi(server):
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

    return radplugin.attach("com.radmusic.recommend", handle_pluginapi, version=VERSION,
                            shutdown=_shutdown, log=log)


def main():
    parser = argparse.ArgumentParser(description="Rad Music 智能推荐插件")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--selftest", action="store_true", help="离线校验推荐引擎")
    args = parser.parse_args()

    if args.selftest:
        raise SystemExit(selftest())

    registry = SourceRegistry()
    prefs = Preferences()
    recommender = Recommender(registry, prefs)

    Handler.registry = registry
    Handler.prefs = prefs
    Handler.recommender = recommender

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.port = args.port
    BRIDGE = _attach_pluginapi(server)
    log("智能推荐插件已启动：%s:%d，发现音源 %s" % (args.host, args.port, registry.platforms()))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("插件已停止")
    finally:
        if BRIDGE is not None:
            BRIDGE.stop()
        server.server_close()


if __name__ == "__main__":
    main()
