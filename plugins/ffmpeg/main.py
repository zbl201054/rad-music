#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Rad Music - 格式转换插件（ffmpeg）

这是一个「外部进程功能插件」：宿主 radmusic_server 通过本地 HTTP JSON-RPC 驱动它，
面板（panel.html）由宿主以同源 iframe 提供，界面里的请求都打到宿主的 /music/convert/*，
宿主再把 op 转给本进程（曲目 sha → 绝对路径由宿主解析，本插件只认文件路径）。

设计要点：
  * 零第三方依赖：只用标准库（urllib / zipfile / tarfile / subprocess / threading）；
  * ffmpeg 自动安装：找不到 ffmpeg/ffprobe 时按内置镜像列表下载静态版并解到 bin/，
    下载 / 解压进度通过 status 的 install 字段回传，面板只轮询 status 即可；
  * 批量转码：单工作线程串行处理（磁盘 IO 不是并行的收益点），每首实时进度来自
    ffmpeg 的 `-progress pipe:1`（out_time_us / speed），取消是直接 terminate 当前进程；
  * 输出目录、文件命名模板、是否复制标签 / 封面、响度归一化都由参数控制。

协议：
    GET  /health   → 200 {"ok": true}
    GET  /panel    → 面板 HTML（宿主也有一份同源副本，这里方便直接调试）
    POST /request  → {"op": "...", "params": {...}} → {"code": 0, "data": {...}}
    POST /shutdown → 退出

支持的 op（与 plugin.json 的 capabilities 一致）：
    status    运行状态：ffmpeg 是否就绪、安装进度、当前批次进度
    formats   可选输出格式与默认参数
    install   开始自动下载 ffmpeg（后台线程）
    convert   开始一批转码（后台线程）：{tracks:[{path,title,artist,album}], format, ...}
    cancel    取消当前批次
    settings  读取 / 保存插件自身配置（ffmpeg_path / download_mirror / out_dir / name_template）
"""

import argparse
import collections
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = "1.1.0"
DEFAULT_PORT = 8852
CONFIG_FILE = os.path.join(HERE, "config.json")
DEFAULT_LOG = os.path.join(HERE, "plugin.log")

# ---------------------------------------------------------------- 错误码（与宿主 Readme 第 3 节一致）
ERR_REQUEST = 1011
ERR_NOT_FOUND = 1004
ERR_INVALID = 1007
ERR_UNSUPPORTED = 1025      # 不支持的格式
ERR_NO_SPACE = 1019
ERR_PLATFORM = 1001


class PluginError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def log(text):
    line = "[%s] %s" % (time.strftime("%H:%M:%S"), text)
    try:
        with open(DEFAULT_LOG, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    return line


# ---------------------------------------------------------------- 输出格式表
#
# 只列 ffmpeg 静态版里一定带的编码器（libmp3lame / flac / aac / libvorbis / libopus /
# alac / wmav2 / pcm_*），避免「选了格式但编码器缺失」这种只会在跑的时候才炸的问题。
FORMATS = [
    {
        "id": "mp3", "label": "MP3", "ext": "mp3", "kind": "lossy", "codec": "libmp3lame",
        "bitrates": [320, 256, 192, 160, 128, 96], "default_bitrate": 320,
        "sample_rates": [48000, 44100, 32000, 24000, 22050, 16000],
        "hint": "兼容性最好，320k 接近透明",
    },
    {
        "id": "m4a", "label": "M4A（AAC）", "ext": "m4a", "kind": "lossy", "codec": "aac",
        "bitrates": [320, 256, 192, 160, 128, 96], "default_bitrate": 256,
        "sample_rates": [48000, 44100, 32000, 24000, 22050],
        "hint": "苹果 / 安卓通用，同码率下优于 MP3",
    },
    {
        "id": "aac", "label": "AAC（裸流）", "ext": "aac", "kind": "lossy", "codec": "aac",
        "bitrates": [320, 256, 192, 128], "default_bitrate": 256,
        "sample_rates": [48000, 44100, 32000],
        "hint": "ADTS 裸流，常用于剪辑软件",
    },
    {
        "id": "ogg", "label": "OGG（Vorbis）", "ext": "ogg", "kind": "lossy", "codec": "libvorbis",
        "bitrates": [500, 400, 320, 256, 192, 128], "default_bitrate": 256,
        "sample_rates": [48000, 44100],
        "hint": "开源格式，中低码率表现好",
    },
    {
        "id": "opus", "label": "Opus", "ext": "opus", "kind": "lossy", "codec": "libopus",
        "bitrates": [256, 192, 160, 128, 96, 64, 48], "default_bitrate": 160,
        "sample_rates": [48000],
        "hint": "现代语音 / 音乐通吃，低码率王者",
    },
    {
        "id": "wma", "label": "WMA", "ext": "wma", "kind": "lossy", "codec": "wmav2",
        "bitrates": [192, 160, 128, 96, 64], "default_bitrate": 192,
        "sample_rates": [44100, 32000, 22050],
        "hint": "老设备 / 车机兼容",
    },
    {
        "id": "flac", "label": "FLAC（无损）", "ext": "flac", "kind": "lossless", "codec": "flac",
        "bit_depths": [16, 24], "default_bit_depth": 16,
        "sample_rates": [192000, 96000, 48000, 44100],
        "hint": "无损压缩，体积约为 WAV 的一半",
    },
    {
        "id": "wav", "label": "WAV（无损）", "ext": "wav", "kind": "lossless", "codec": "pcm_s16le",
        "bit_depths": [16, 24, 32], "default_bit_depth": 16,
        "sample_rates": [192000, 96000, 48000, 44100],
        "hint": "未压缩 PCM，编辑 / 母带用",
    },
    {
        "id": "alac", "label": "ALAC（无损）", "ext": "m4a", "kind": "lossless", "codec": "alac",
        "bit_depths": [16], "default_bit_depth": 16,
        "sample_rates": [96000, 48000, 44100],
        "hint": "苹果无损，iTunes / 苹果生态原生支持",
    },
    {
        "id": "aiff", "label": "AIFF（无损）", "ext": "aiff", "kind": "lossless", "codec": "pcm_s16be",
        "bit_depths": [16, 24], "default_bit_depth": 16,
        "sample_rates": [96000, 48000, 44100],
        "hint": "苹果系未压缩 PCM",
    },
]

FORMAT_MAP = {item["id"]: item for item in FORMATS}

# ---------------------------------------------------------------- ffmpeg 下载源
#
# 顺序即优先级：先官方静态构建（最快），再走 GitHub 反代（国内直连 GitHub 经常不通），
# 最后直连 GitHub。全部失败时错误信息会把候选地址列出来，用户可以在设置里填自定义直链。
MIRRORS = {
    "Windows": [
        "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
        "https://gh-proxy.com/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
        "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    ],
    "Linux": [
        "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
        "https://gh-proxy.com/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz",
    ],
    "Darwin": [
        "https://evermeet.cx/ffmpeg/getrelease/zip",
        "https://gh-proxy.com/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-macos-arm64-gpl.zip",
    ],
}


def platform_key():
    if sys.platform.startswith("win"):
        return "Windows"
    if sys.platform == "darwin":
        return "Darwin"
    return "Linux"


def exe_name(base):
    return base + ".exe" if platform_key() == "Windows" else base


# ---------------------------------------------------------------- 插件配置
def load_config():
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_config(values):
    try:
        with open(CONFIG_FILE, "w", encoding="utf-8") as handle:
            json.dump(values, handle, ensure_ascii=False, indent=2)
        return True
    except OSError as error:
        log("保存配置失败: %s" % error)
        return False


# ---------------------------------------------------------------- 工具函数
# 路径分隔符单独处理：歌手字段常见 "A / B"，直接替换成下划线会得到 "A _ B"，
# 变成逗号更接近各平台的显示习惯。其余非法字符统一压成下划线。
_SLASH = re.compile(r"[\\/]+")
_ILLEGAL = re.compile(r'[:*?"<>|\r\n\t]+')
_SPACES = re.compile(r"\s+")


def safe_filename(text, fallback="track"):
    name = _SLASH.sub(",", str(text or ""))
    name = _ILLEGAL.sub("_", name)
    name = _SPACES.sub(" ", name)
    name = re.sub(r"\s*,\s*", ", ", name).strip(" .,")
    if not name:
        name = fallback
    # Windows 全路径上限 260：给目录留 100 字符余量
    return name[:120]


def human_bytes(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return "0 B"
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return ("%.0f %s" % (value, unit)) if unit == "B" else ("%.1f %s" % (value, unit))
        value /= 1024.0
    return "%.1f GB" % value


def as_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def which_ffmpeg():
    """返回 (ffmpeg, ffprobe, source) 或 (None, None, "")"""
    config = load_config()
    explicit = str(config.get("ffmpeg_path") or "").strip()
    if explicit:
        candidate = explicit
        if os.path.isdir(candidate):
            candidate = os.path.join(candidate, exe_name("ffmpeg"))
        if os.path.isfile(candidate):
            probe = os.path.join(os.path.dirname(candidate), exe_name("ffprobe"))
            return candidate, (probe if os.path.isfile(probe) else None), "config"
    for name in ("ffmpeg",):
        local = os.path.join(HERE, "bin", exe_name(name))
        if os.path.isfile(local):
            probe = os.path.join(HERE, "bin", exe_name("ffprobe"))
            return local, (probe if os.path.isfile(probe) else None), "bundled"
    found = shutil.which("ffmpeg")
    if found:
        return found, shutil.which("ffprobe"), "system"
    # Windows 上常见的几处安装位置（winget / scoop / choco 的手动安装残留）
    if platform_key() == "Windows":
        for base in (
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "RadMusic", "ffmpeg", "bin"),
            os.path.join(os.environ.get("ProgramFiles", ""), "ffmpeg", "bin"),
            os.path.join(os.environ.get("ProgramFiles(x86)", ""), "ffmpeg", "bin"),
            os.path.join(os.environ.get("USERPROFILE", ""), "scoop", "shims"),
        ):
            candidate = os.path.join(base, "ffmpeg.exe")
            if os.path.isfile(candidate):
                probe = os.path.join(base, "ffprobe.exe")
                return candidate, (probe if os.path.isfile(probe) else None), "system"
    return None, None, ""


def ffmpeg_version(path):
    try:
        proc = subprocess.run([path, "-version"], capture_output=True, timeout=20,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        text = (proc.stdout or b"").decode("utf-8", "replace")
        first = text.splitlines()[0] if text else ""
        # "ffmpeg version 7.1-full_build-www.gyan.dev Copyright ..." → 7.1-full_build
        match = re.search(r"ffmpeg version ([^\s]+)", first)
        return match.group(1) if match else first[:60]
    except Exception:  # noqa: BLE001 - 版本读不到不影响转码
        return ""


def probe_streams(ffprobe, ffmpeg, path):
    """返回 (时长秒, 是否带封面/视频流, 第一条音频流采样率 Hz，取不到为 0)。

    优先 ffprobe；只装了 ffmpeg（静态包常见只带 ffmpeg.exe）时退到解析
    `ffmpeg -i` 的 stderr —— 少一个依赖也能给出进度、封面与采样率判断。
    """
    no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if ffprobe:
        duration = 0.0
        has_video = False
        rate = 0
        try:
            proc = subprocess.run(
                [ffprobe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", path],
                capture_output=True, timeout=20, creationflags=no_window)
            text = (proc.stdout or b"").decode("utf-8", "replace").strip()
            duration = float(text) if text else 0.0
        except Exception:  # noqa: BLE001
            duration = 0.0
        try:
            proc = subprocess.run(
                [ffprobe, "-v", "error", "-select_streams", "v", "-show_entries",
                 "stream=codec_type", "-of", "csv=p=0", path],
                capture_output=True, timeout=20, creationflags=no_window)
            has_video = bool((proc.stdout or b"").strip())
        except Exception:  # noqa: BLE001
            has_video = False
        try:
            proc = subprocess.run(
                [ffprobe, "-v", "error", "-select_streams", "a:0", "-show_entries",
                 "stream=sample_rate", "-of", "csv=p=0", path],
                capture_output=True, timeout=20, creationflags=no_window)
            text = (proc.stdout or b"").decode("utf-8", "replace").strip()
            rate = as_int(text.splitlines()[0] if text else "", 0)
        except Exception:  # noqa: BLE001
            rate = 0
        return duration, has_video, rate
    if ffmpeg:
        try:
            proc = subprocess.run([ffmpeg, "-hide_banner", "-i", path],
                                  capture_output=True, timeout=25, creationflags=no_window)
            text = (proc.stderr or b"").decode("utf-8", "replace")
            match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
            duration = 0.0
            if match:
                duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
            has_video = any("Stream #" in line and "Video:" in line for line in text.splitlines())
            rate_match = re.search(r"Stream #.*?:.*?Audio:.*?,\s*(\d+)\s*Hz", text)
            rate = as_int(rate_match.group(1), 0) if rate_match else 0
            return duration, has_video, rate
        except Exception:  # noqa: BLE001
            return 0.0, False, 0
    return 0.0, False, 0


def probe_duration(ffprobe, path, ffmpeg=None):
    return probe_streams(ffprobe, ffmpeg, path)[0]


def has_cover(path, ffprobe, ffmpeg=None):
    return probe_streams(ffprobe, ffmpeg, path)[1]


# ---------------------------------------------------------------- 插件主体
class Converter(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.cfg = load_config()
        self.logs = collections.deque(maxlen=200)
        self.job = {
            "running": False, "cancelled": False, "total": 0, "done": 0, "failed": 0,
            "started_at": 0.0, "finished_at": 0.0, "items": [], "current": None,
            "out_dir": "", "format": "",
        }
        self.install = {
            "running": False, "percent": 0.0, "received": 0, "total": 0,
            "message": "", "error": "", "mirror": "", "finished_at": 0.0,
        }
        self.cancel_flag = False
        self.proc = None          # 当前 ffmpeg 子进程（取消时 terminate）
        self.worker = None
        self.install_worker = None
        self._version_for = None  # 已探测过版本的 ffmpeg 路径（避免每秒起子进程）
        self._version_text = ""

    # ------------------------------------------------------------ 状态
    def status(self):
        with self.lock:
            ffmpeg, ffprobe, source = which_ffmpeg()
            # 版本探测要起一个子进程（几十毫秒），面板每秒钟轮询一次，缓存一下
            if ffmpeg != self._version_for:
                self._version_for = ffmpeg
                self._version_text = ffmpeg_version(ffmpeg) if ffmpeg else ""
            version = self._version_text
            data = {
                "version": VERSION,
                "ffmpeg": {
                    "available": bool(ffmpeg),
                    "path": ffmpeg or "",
                    "probe": ffprobe or "",
                    "source": source,
                    "version": version,
                    "bin_dir": os.path.join(HERE, "bin"),
                },
                "install": dict(self.install),
                "job": {
                    "running": self.job["running"],
                    "cancelled": self.job["cancelled"],
                    "total": self.job["total"],
                    "done": self.job["done"],
                    "failed": self.job["failed"],
                    "started_at": self.job["started_at"],
                    "finished_at": self.job["finished_at"],
                    "format": self.job["format"],
                    "out_dir": self.job["out_dir"],
                    "current": dict(self.job["current"]) if self.job["current"] else None,
                    "items": [dict(item) for item in self.job["items"]],
                },
                "log": list(self.logs)[-60:],
                "config": {
                    "ffmpeg_path": self.cfg.get("ffmpeg_path", ""),
                    "download_mirror": self.cfg.get("download_mirror", ""),
                    "out_dir": self.cfg.get("out_dir", ""),
                    "name_template": self.cfg.get("name_template", "{artist} - {title}"),
                },
            }
            return data

    def formats(self):
        ffmpeg, _, source = which_ffmpeg()
        return {
            "formats": FORMATS,
            "sample_rates": [192000, 96000, 88200, 48000, 44100, 32000, 24000, 22050, 16000, 8000],
            "channels": [{"value": 0, "label": "保持原样"}, {"value": 1, "label": "单声道"},
                         {"value": 2, "label": "立体声"}],
            "ffmpeg": {"available": bool(ffmpeg), "source": source},
            "platform": platform_key(),
        }

    def settings(self, params):
        if params and isinstance(params.get("values"), dict):
            values = params["values"]
            for key in ("ffmpeg_path", "download_mirror", "out_dir", "name_template"):
                if key in values:
                    self.cfg[key] = str(values.get(key) or "").strip()
            save_config(self.cfg)
            return {"saved": True, "values": dict(self.cfg)}
        if params and isinstance(params.get("patch"), dict):
            for key, value in params["patch"].items():
                if key in ("ffmpeg_path", "download_mirror", "out_dir", "name_template"):
                    self.cfg[key] = str(value or "").strip()
            save_config(self.cfg)
            return {"saved": True, "values": dict(self.cfg)}
        return {"values": dict(self.cfg)}

    # ------------------------------------------------------------ ffmpeg 自动安装
    def start_install(self, params):
        with self.lock:
            if self.install["running"]:
                return {"started": False, "message": "已经在下载中"}
            self.install.update({"running": True, "percent": 0.0, "received": 0, "total": 0,
                                 "message": "准备下载…", "error": "", "mirror": "",
                                 "finished_at": 0.0})
        mirror = str((params or {}).get("mirror") or self.cfg.get("download_mirror") or "").strip()
        self.install_worker = threading.Thread(target=self._install_worker, args=(mirror,), daemon=True)
        self.install_worker.start()
        return {"started": True, "message": "已开始下载 ffmpeg"}

    def _install_set(self, **kwargs):
        with self.lock:
            self.install.update(kwargs)

    def _install_fail(self, message):
        log("ffmpeg 安装失败: " + message)
        self._install_set(running=False, error=message, message="安装失败", finished_at=time.time())

    def _install_worker(self, mirror):
        try:
            candidates = [mirror] if mirror else list(MIRRORS.get(platform_key(), []))
            if not candidates:
                self._install_fail("当前平台没有内置下载源，请在设置里填 ffmpeg 直链")
                return
            target_dir = os.path.join(HERE, "bin")
            try:
                os.makedirs(target_dir, exist_ok=True)
            except OSError as error:
                # 插件目录只读（装到 Program Files 的情况）→ 退到用户目录
                base = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                                    "RadMusic", "ffmpeg", "bin")
                os.makedirs(base, exist_ok=True)
                target_dir = base
                log("插件目录不可写，改到 %s" % base)

            archive = os.path.join(target_dir, "_download.tmp")
            last_error = ""
            for url in candidates:
                self._install_set(mirror=url, message="连接下载源…", percent=0.0, received=0, total=0)
                try:
                    self._download(url, archive)
                    break
                except Exception as error:  # noqa: BLE001 - 换下一个镜像
                    last_error = "%s：%s" % (short_url(url), error)
                    log("下载失败 " + last_error)
            else:
                self._install_fail("所有下载源都失败（%s）。可在设置里填自定义直链。"
                                   % (last_error or "网络不通"))
                return

            self._install_set(message="解压中…", percent=100.0)
            try:
                self._extract(archive, target_dir)
            finally:
                try:
                    os.remove(archive)
                except OSError:
                    pass

            ffmpeg, ffprobe, source = which_ffmpeg()
            if not ffmpeg or source != "bundled":
                # 插件目录不可写时解到了用户目录，此时必须把路径记进配置，否则下次找不到
                bundled = os.path.join(target_dir, exe_name("ffmpeg"))
                if os.path.isfile(bundled):
                    self.cfg["ffmpeg_path"] = bundled
                    save_config(self.cfg)
                    ffmpeg, ffprobe, source = bundled, None, "config"
            if not ffmpeg:
                self._install_fail("解压后没有找到 ffmpeg 可执行文件（下载源内容异常）")
                return
            version = ffmpeg_version(ffmpeg)
            log("ffmpeg 安装完成：%s（%s）" % (os.path.basename(ffmpeg), version or "版本未知"))
            self._install_set(running=False, error="", percent=100.0,
                              message="安装完成 %s" % (version or ""), finished_at=time.time())
        except Exception as error:  # noqa: BLE001 - 任何异常都要落到 install.error，否则面板一直转圈
            self._install_fail(str(error))

    def _download(self, url, target):
        request = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) RadMusic-ffmpeg/1.0",
            "Accept": "*/*",
        })
        # 先直连、再走系统代理：有些机器上的 HTTP_PROXY 是给抓包 / 内网用的哑代理
        #（连外网直接 502），直连反而通；反过来在需要代理的环境里第二次尝试能命中。
        openers = [urllib.request.build_opener(urllib.request.ProxyHandler({})),
                   urllib.request.build_opener()]
        last_error = None
        for opener in openers:
            received = 0
            try:
                with opener.open(request, timeout=30) as response:
                    total = as_int(response.headers.get("Content-Length"), 0)
                    started = time.time()
                    with open(target, "wb") as handle:
                        while True:
                            chunk = response.read(256 * 1024)
                            if not chunk:
                                break
                            handle.write(chunk)
                            received += len(chunk)
                            speed = received / max(0.001, time.time() - started)
                            percent = (received * 100.0 / total) if total else 0.0
                            self._install_set(
                                received=received, total=total, percent=round(percent, 1),
                                message="下载中 %s / %s（%s/s）" % (
                                    human_bytes(received), human_bytes(total) if total else "?",
                                    human_bytes(speed)))
                if received < 1024:
                    raise RuntimeError("下载内容过小（%d 字节）" % received)
                return
            except Exception as error:  # noqa: BLE001 - 换下一种连接方式
                last_error = error
                log("下载尝试失败（%s）：%s" % ("直连" if opener is openers[0] else "系统代理", error))
        raise last_error or RuntimeError("下载失败")

    def _extract(self, archive, target_dir):
        with open(archive, "rb") as handle:
            magic = handle.read(4)
        wanted = {exe_name("ffmpeg").lower(), exe_name("ffprobe").lower()}
        copied = []
        if magic[:2] == b"PK":
            with zipfile.ZipFile(archive) as bundle:
                for info in bundle.infolist():
                    base = os.path.basename(info.filename).lower()
                    if base not in wanted:
                        continue
                    dest = os.path.join(target_dir, os.path.basename(info.filename))
                    with bundle.open(info) as src, open(dest, "wb") as out:
                        shutil.copyfileobj(src, out, 1024 * 1024)
                    copied.append(dest)
        else:
            mode = "r:xz" if (magic[:6] == b"\xfd7zXZ\x00" or magic[:4] == b"\xfd7zX") else "r:gz"
            with tarfile.open(archive, mode) as bundle:
                for member in bundle.getmembers():
                    base = os.path.basename(member.name).lower()
                    if base not in wanted or not member.isfile():
                        continue
                    source = bundle.extractfile(member)
                    if source is None:
                        continue
                    dest = os.path.join(target_dir, os.path.basename(member.name))
                    with source, open(dest, "wb") as out:
                        shutil.copyfileobj(source, out, 1024 * 1024)
                    copied.append(dest)
        if not copied:
            raise RuntimeError("压缩包里没有 ffmpeg / ffprobe")
        if platform_key() != "Windows":
            for path in copied:
                try:
                    os.chmod(path, 0o755)
                except OSError:
                    pass
        log("解压完成：%s" % ", ".join(os.path.basename(p) for p in copied))

    # ------------------------------------------------------------ 转码
    def start_convert(self, params):
        tracks = params.get("tracks") if isinstance(params, dict) else None
        if not isinstance(tracks, list) or not tracks:
            raise PluginError(ERR_INVALID, "缺少 tracks（要转换的曲目列表）")
        fmt = FORMAT_MAP.get(str(params.get("format") or "mp3").lower())
        if fmt is None:
            raise PluginError(ERR_UNSUPPORTED, "不支持的输出格式: %s" % params.get("format"))
        ffmpeg, ffprobe, _ = which_ffmpeg()
        if not ffmpeg:
            raise PluginError(ERR_PLATFORM, "还没有可用的 ffmpeg，请先点「下载 ffmpeg」或在设置里指定路径")

        with self.lock:
            if self.job["running"]:
                raise PluginError(ERR_REQUEST, "上一批转换还没结束，请等待完成或先取消")

        options = self._normalise_options(params, fmt)
        out_dir = options["out_dir"]
        try:
            os.makedirs(out_dir, exist_ok=True)
        except OSError as error:
            raise PluginError(ERR_INVALID, "输出目录不可用：%s" % error)

        items = []
        for index, track in enumerate(tracks):
            path = str((track or {}).get("path") or "")
            if not path or not os.path.isfile(path):
                items.append({
                    "index": index, "title": str((track or {}).get("title") or os.path.basename(path)),
                    "state": "failed", "percent": 0, "error": "文件不存在",
                    "source": path, "out": "",
                })
                continue
            duration, has_video, src_rate = probe_streams(ffprobe, path, ffmpeg)
            items.append({
                "index": index, "title": str(track.get("title") or os.path.basename(path)),
                "artist": str(track.get("artist") or ""), "album": str(track.get("album") or ""),
                "state": "pending", "percent": 0, "error": "", "source": path, "out": "",
                "duration": round(duration, 2),
                "cover": has_video,
                "rate": as_int(src_rate, 0),
            })
        # 每条任务的字段一次建全：status() 在别的线程里 copy 这些 dict，
        # 后台再往同一个 dict 里塞新键就有「dictionary changed size during iteration」的风险。
        for entry in items:
            entry.setdefault("percent", 0)
            entry.setdefault("error", "")
            entry.setdefault("out", "")
            entry.setdefault("size", 0)
            entry.setdefault("seconds", 0)
            entry.setdefault("duration", 0.0)
            entry.setdefault("cover", False)
            entry.setdefault("rate", 0)
        with self.lock:
            self.job = {
                "running": True, "cancelled": False,
                "total": len(items), "done": 0,
                "failed": sum(1 for item in items if item["state"] == "failed"),
                "started_at": time.time(), "finished_at": 0.0,
                "items": items, "current": None,
                "out_dir": out_dir, "format": fmt["id"],
            }
            self.cancel_flag = False
        self.worker = threading.Thread(target=self._convert_worker,
                                       args=(ffmpeg, ffprobe, options, fmt, items), daemon=True)
        self.worker.start()
        return {
            "started": True, "total": len(items), "out_dir": out_dir,
            "format": fmt["id"], "label": fmt["label"],
            "skipped": [item["title"] for item in items if item["state"] == "failed"],
        }

    def _normalise_options(self, params, fmt):
        bitrate = as_int(params.get("bitrate"), 0)
        if fmt["kind"] == "lossy":
            allowed = fmt.get("bitrates") or [192]
            if bitrate not in allowed:
                bitrate = fmt.get("default_bitrate") or allowed[0]
        else:
            bitrate = 0
        depth = as_int(params.get("bit_depth"), 0)
        if fmt["kind"] == "lossless":
            allowed = fmt.get("bit_depths") or [16]
            if depth not in allowed:
                depth = fmt.get("default_bit_depth") or allowed[0]
        sample_rate = as_int(params.get("sample_rate"), 0)
        if sample_rate < 0:
            sample_rate = 0
        channels = as_int(params.get("channels"), 0)
        if channels not in (0, 1, 2):
            channels = 0

        out_dir = str(params.get("out_dir") or self.cfg.get("out_dir") or "").strip()
        if not out_dir:
            # 插件不知道曲库根目录，这里只给一个通用兜底；面板会带上 <曲库>/exports/convert
            out_dir = os.path.join(os.path.expanduser("~"), "Music", "RadMusic 转换")
        out_dir = os.path.abspath(out_dir)

        template = str(params.get("name_template") or self.cfg.get("name_template")
                       or "{artist} - {title}")
        return {
            "out_dir": out_dir,
            "template": template,
            "bitrate": bitrate,
            "bit_depth": depth,
            "sample_rate": sample_rate,
            "channels": channels,
            "overwrite": bool(params.get("overwrite", False)),
            "copy_tags": bool(params.get("copy_tags", True)),
            "copy_cover": bool(params.get("copy_cover", True)),
            "normalize": bool(params.get("normalize", False)),
            "gain_db": float(params.get("gain_db") or 0.0),
            "verify": bool(params.get("verify", False)),
            "format": fmt,
        }

    def cancel(self):
        with self.lock:
            running = self.job["running"]
            self.cancel_flag = True
            self.job["cancelled"] = True
            proc = self.proc
        if proc is not None:
            try:
                proc.terminate()
            except OSError:
                pass
        return {"cancelled": True, "was_running": running}

    def _convert_worker(self, ffmpeg, ffprobe, options, fmt, items):
        try:
            for item in items:
                if self.cancel_flag:
                    if item["state"] == "pending":
                        item["state"] = "skipped"
                    continue
                if item["state"] != "pending":
                    continue
                self._convert_one(ffmpeg, ffprobe, options, fmt, item)
                with self.lock:
                    if item["state"] == "done":
                        self.job["done"] += 1
                    elif item["state"] == "failed":
                        self.job["failed"] += 1
        finally:
            with self.lock:
                self.job["running"] = False
                self.job["current"] = None
                self.job["finished_at"] = time.time()
                if self.cancel_flag:
                    self.job["cancelled"] = True
            self.proc = None
            log("批次结束：成功 %d / 失败 %d" % (self.job["done"], self.job["failed"]))

    def _convert_one(self, ffmpeg, ffprobe, options, fmt, item):
        source = item["source"]
        with self.lock:
            item["state"] = "running"
            item["percent"] = 0
            self.job["current"] = {
                "index": item["index"], "title": item["title"], "percent": 0,
                "speed": "", "elapsed": 0, "eta": 0, "out": "",
            }
        try:
            out_path = self._out_path(options, fmt, item)
            item["out"] = out_path
            args = self._build_args(ffmpeg, ffprobe, options, fmt, source, item, out_path)
            log("ffmpeg %s → %s" % (os.path.basename(source), os.path.basename(out_path)))
            started = time.time()
            duration = float(item.get("duration") or 0.0)
            proc = subprocess.Popen(
                args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            with self.lock:
                self.proc = proc
            # stderr 单独用线程抽干：只读 stdout 的话，ffmpeg 的错误输出一多就会把管道写满卡死
            stderr_tail = collections.deque(maxlen=20)

            def pump_stderr():
                try:
                    for raw in iter(proc.stderr.readline, b""):
                        text = raw.decode("utf-8", "replace").strip()
                        if text:
                            stderr_tail.append(text)
                except Exception:  # noqa: BLE001 - 进程被取消时会先关管道
                    pass
            threading.Thread(target=pump_stderr, daemon=True).start()
            try:
                for raw in iter(proc.stdout.readline, b""):
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
                        # ffmpeg 的 out_time_ms 实际也是微秒（历史遗留命名），两种都按微秒读
                        try:
                            seconds = int(line.split("=", 1)[1]) / 1_000_000.0
                        except ValueError:
                            continue
                        percent = min(99.5, seconds * 100.0 / duration) if duration > 0 else 0
                        elapsed = time.time() - started
                        eta = 0
                        if percent > 1 and elapsed > 0:
                            eta = max(0, elapsed * (100 - percent) / percent)
                        with self.lock:
                            item["percent"] = round(percent, 1)
                            if self.job["current"]:
                                self.job["current"].update({
                                    "percent": round(percent, 1),
                                    "elapsed": round(elapsed, 1),
                                    "eta": round(eta, 0),
                                })
                    elif line.startswith("speed="):
                        speed = line.split("=", 1)[1].strip()
                        with self.lock:
                            if self.job["current"]:
                                self.job["current"]["speed"] = speed
                    elif line.startswith("progress=end"):
                        # 只记一笔，不 break：提前关掉读端会让还在收尾的 ffmpeg
                        # 写 stdout 时拿到 EPIPE（Windows 上表现为退出码 5、且没有任何 stderr）
                        with self.lock:
                            item["percent"] = 100
                            if self.job["current"]:
                                self.job["current"]["percent"] = 100
                        continue
                    if self.cancel_flag:
                        try:
                            proc.terminate()
                        except OSError:
                            pass
                        break
            finally:
                proc.wait()
                with self.lock:
                    self.proc = None
                time.sleep(0.05)   # 给 stderr 抽干线程一点收尾时间
            if self.cancel_flag:
                item["state"] = "skipped"
                try:
                    if os.path.isfile(out_path) and os.path.getsize(out_path) < 4096:
                        os.remove(out_path)
                except OSError:
                    pass
                return
            if proc.returncode != 0 or not os.path.isfile(out_path) or os.path.getsize(out_path) == 0:
                item["state"] = "failed"
                item["error"] = ("；".join(list(stderr_tail)[-3:]) if stderr_tail else
                                 "ffmpeg 退出码 %s（没有错误输出）" % proc.returncode)[:300]
                item["percent"] = 0
                log("转换失败 %s：退出码 %s，stderr=%s" % (os.path.basename(source), proc.returncode,
                                                     " | ".join(list(stderr_tail)[-5:]) or "(空)"))
                return
            item["state"] = "done"
            item["percent"] = 100
            item["size"] = os.path.getsize(out_path)
            item["seconds"] = round(time.time() - started, 1)
            log("完成 %s（%s，%ss）" % (os.path.basename(out_path), human_bytes(item["size"]),
                                        item["seconds"]))
        except Exception as error:  # noqa: BLE001
            item["state"] = "failed"
            item["error"] = str(error)[:300]
            log("转换异常 %s：%s" % (os.path.basename(source), error))

    def _out_path(self, options, fmt, item):
        ext = fmt["ext"]
        values = {
            "artist": item.get("artist") or "未知艺术家",
            "title": item.get("title") or "未命名",
            "album": item.get("album") or "",
            "index": "%02d" % (int(item.get("index", 0)) + 1),
            "format": fmt["id"],
        }
        template = options["template"]
        try:
            name = template.format(**values)
        except (KeyError, ValueError, IndexError):
            name = "%s - %s" % (values["artist"], values["title"])
        name = safe_filename(name)
        path = os.path.join(options["out_dir"], "%s.%s" % (name, ext))
        if options["overwrite"]:
            return path
        # 不覆盖：重名追加 (2)、(3)…
        suffix = 2
        while os.path.exists(path):
            path = os.path.join(options["out_dir"], "%s (%d).%s" % (name, suffix, ext))
            suffix += 1
        return path

    def _build_args(self, ffmpeg, ffprobe, options, fmt, source, item, out_path):
        args = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "warning",
                "-i", source, "-progress", "pipe:1", "-nostats"]

        cover = options["copy_cover"] and fmt["id"] in ("mp3", "m4a", "flac", "alac") \
            and bool(item.get("cover"))
        if cover:
            args += ["-map", "0:a:0", "-map", "0:v:0?", "-c:v", "copy", "-disposition:v:0", "attached_pic"]
        else:
            args += ["-map", "0:a:0", "-vn"]

        if options["copy_tags"]:
            args += ["-map_metadata", "0"]
            tags = [("title", item.get("title")), ("artist", item.get("artist")),
                    ("album", item.get("album"))]
            for key, value in tags:
                if value:
                    args += ["-metadata", "%s=%s" % (key, str(value))]
        else:
            args += ["-map_metadata", "-1"]

        # 响度归一化 / 手动增益：放在编码器之前，作为音频滤镜链
        filters = []
        if options["normalize"]:
            filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
        if abs(options["gain_db"]) > 0.01:
            filters.append("volume=%.2fdB" % options["gain_db"])
        if filters:
            args += ["-af", ",".join(filters)]

        if options["sample_rate"]:
            args += ["-ar", str(options["sample_rate"])]
        if options["channels"]:
            args += ["-ac", str(options["channels"])]

        # Hi-Res 降采样兜底：libvorbis 的码率模式（-b:a）和 wmav2 在采样率 >48kHz 时
        # encoder setup failed（-22 Invalid argument，ffmpeg 并不会自动重采样）。
        # aac / libmp3lame / libopus 会声明支持范围让 ffmpeg 自动插入 aresample，无需处理。
        max_rate = {"libvorbis": 48000, "wmav2": 48000}.get(fmt["codec"])
        if max_rate:
            rate = options["sample_rate"] or as_int(item.get("rate"), 0)
            if rate > max_rate:
                args += ["-ar", str(max_rate)]

        codec = fmt["codec"]
        if fmt["id"] == "wav" or fmt["id"] == "aiff":
            depth = options["bit_depth"]
            if fmt["id"] == "wav":
                codec = {16: "pcm_s16le", 24: "pcm_s24le", 32: "pcm_s32le"}.get(depth, "pcm_s16le")
            else:
                codec = {16: "pcm_s16be", 24: "pcm_s24be"}.get(depth, "pcm_s16be")
            args += ["-c:a", codec]
        elif fmt["id"] == "flac":
            args += ["-c:a", "flac", "-compression_level", "5"]
            if options["bit_depth"] == 24:
                args += ["-sample_fmt", "s32"]
            else:
                args += ["-sample_fmt", "s16"]
        elif fmt["id"] == "alac":
            args += ["-c:a", "alac", "-movflags", "+faststart"]
        elif fmt["id"] == "m4a":
            args += ["-c:a", "aac", "-b:a", "%dk" % options["bitrate"], "-movflags", "+faststart"]
        elif fmt["id"] == "aac":
            args += ["-c:a", "aac", "-b:a", "%dk" % options["bitrate"], "-f", "adts"]
        elif fmt["id"] == "mp3":
            args += ["-c:a", "libmp3lame", "-b:a", "%dk" % options["bitrate"], "-id3v2_version", "3"]
        elif fmt["id"] == "ogg":
            args += ["-c:a", "libvorbis", "-b:a", "%dk" % options["bitrate"]]
        elif fmt["id"] == "opus":
            args += ["-c:a", "libopus", "-b:a", "%dk" % options["bitrate"], "-vbr", "on"]
        elif fmt["id"] == "wma":
            args += ["-c:a", "wmav2", "-b:a", "%dk" % options["bitrate"]]
        else:
            args += ["-c:a", codec]

        args += [out_path]
        return args


def short_url(url):
    try:
        from urllib.parse import urlparse
        parsed = urlparse(url)
        return (parsed.hostname or url)[:60]
    except Exception:  # noqa: BLE001
        return url[:60]


# ---------------------------------------------------------------- HTTP 服务
class Handler(BaseHTTPRequestHandler):
    server_version = "RadMusicFFmpeg/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003 - 静音 BaseHTTPRequestHandler 的访问日志
        pass

    def _send(self, code, payload, content_type="application/json; charset=utf-8"):
        if isinstance(payload, (dict, list)):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        elif isinstance(payload, str):
            body = payload.encode("utf-8")
        else:
            body = payload or b""
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):  # noqa: N802 - 允许面板跨源预检（宿主同源访问时用不到，直接调试时会）
        self._send(204, b"")

    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path in ("/health", "/healthz"):
            self._send(200, {"ok": True, "version": VERSION})
            return
        if path in ("/panel", "/", "/index.html"):
            file = os.path.join(HERE, "panel.html")
            if os.path.isfile(file):
                with open(file, "r", encoding="utf-8") as handle:
                    self._send(200, handle.read(), "text/html; charset=utf-8")
            else:
                self._send(404, {"code": ERR_NOT_FOUND, "message": "panel.html 不存在"})
            return
        self._send(404, {"code": ERR_NOT_FOUND, "message": "未知路径: " + path})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        length = as_int(self.headers.get("Content-Length"), 0)
        raw = self.rfile.read(length) if length > 0 else b""
        if path == "/shutdown":
            self._send(200, {"code": 0, "data": {"stopping": True}})
            threading.Thread(target=stop_server, daemon=True).start()
            return
        if path != "/request":
            self._send(404, {"code": ERR_NOT_FOUND, "message": "未知路径: " + path})
            return
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            self._send(400, {"code": ERR_INVALID, "message": "请求不是合法 JSON"})
            return
        op = str(payload.get("op") or "")
        params = payload.get("params")
        if not isinstance(params, dict):
            params = {}
        try:
            data = dispatch(op, params)
            self._send(200, {"code": 0, "data": data})
        except PluginError as error:
            self._send(200, {"code": error.code, "message": error.message})
        except Exception as error:  # noqa: BLE001 - 任何未捕获异常都要变成业务错误码
            log("处理 %s 异常：%s" % (op, error))
            self._send(200, {"code": ERR_REQUEST, "message": "%s" % error})


CONVERTER = Converter()
SERVER = None


def dispatch(op, params):
    if op == "status":
        return CONVERTER.status()
    if op == "formats":
        return CONVERTER.formats()
    if op == "install":
        return CONVERTER.start_install(params)
    if op == "convert":
        return CONVERTER.start_convert(params)
    if op == "cancel":
        return CONVERTER.cancel()
    if op == "settings":
        return CONVERTER.settings(params)
    raise PluginError(ERR_UNSUPPORTED, "不支持的 op: %s" % op)


def stop_server():
    time.sleep(0.05)
    if SERVER is not None:
        SERVER.shutdown()
    os._exit(0)


def _attach_pluginapi(server):
    """接入 pluginapi（pluginapi.md 8.x）：DISPATCH → dispatch(op, params)。"""
    try:
        from reliance import radplugin
    except Exception as error:  # noqa: BLE001
        log("pluginapi SDK 不可用：%r" % (error,))
        return None

    def handle(payload):
        op = str(payload.get("op") or "")
        params = payload.get("params")
        if not isinstance(params, dict):
            params = {}
        try:
            return {"code": 0, "message": "ok", "data": dispatch(op, params)}
        except PluginError as error:
            return {"code": error.code, "message": error.message}
        except Exception as error:  # noqa: BLE001
            log("处理 %s 异常：%s" % (op, error))
            return {"code": ERR_REQUEST, "message": "%s" % error}

    def _shutdown():
        try:
            server.shutdown()
        except Exception:  # noqa: BLE001
            pass

    return radplugin.attach("com.radmusic.ffmpeg", handle, version=VERSION,
                            shutdown=_shutdown, log=log)


def main():
    parser = argparse.ArgumentParser(description="Rad Music 格式转换插件")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--check", action="store_true", help="自检：打印 ffmpeg 状态后退出")
    args = parser.parse_args()

    if args.check:
        ffmpeg, ffprobe, source = which_ffmpeg()
        print("ffmpeg: %s（%s，来源 %s）" % (ffmpeg or "未安装", ffmpeg_version(ffmpeg) if ffmpeg else "-",
                                            source or "-"))
        print("ffprobe: %s" % (ffprobe or "未安装"))
        print("输出格式: %s" % ", ".join(item["id"] for item in FORMATS))
        return

    global SERVER
    SERVER = ThreadingHTTPServer((args.host, args.port), Handler)
    SERVER.daemon_threads = True
    BRIDGE = _attach_pluginapi(SERVER)
    log("插件启动 v%s：http://%s:%d" % (VERSION, args.host, args.port))
    try:
        SERVER.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass
    finally:
        if BRIDGE is not None:
            BRIDGE.stop()
        SERVER.server_close()


if __name__ == "__main__":
    main()
