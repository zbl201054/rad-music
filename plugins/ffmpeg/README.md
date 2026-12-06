# 格式转换插件（ffmpeg.tools）

Rad Music 的**外部进程功能插件**：把一个或多个本地曲目转成 MP3 / FLAC / WAV / M4A(AAC) / AAC / OGG / Opus / WMA / ALAC / AIFF，
支持码率、位深、采样率、声道、标签与封面复制、响度归一化、批量进度与取消。

宿主不替你转码：它只负责「找到插件 → 把曲目 sha 解析成绝对路径 → 转发 op」，真正的转码由本进程调用 ffmpeg 完成。
这样 ffmpeg 可以被随意替换（系统安装的、自带的、指定路径的），也不会把编码器塞进零依赖的服务端里。

## 目录

```
plugins/ffmpeg/
├─ plugin.json      清单（type=function, transport=http, endpoint=127.0.0.1:8852）
├─ main.py          插件进程：HTTP JSON-RPC + 转码 / 下载 / 进度
├─ panel.html       转换界面（宿主以同源 iframe 打开；也可直接访问 /panel 调试）
└─ bin/             自动下载的 ffmpeg / ffprobe（运行时生成，不入库）
```

## 启动

宿主会自动拉起（`command` 里的 `python main.py --port 8852`），也可以手动：

```bash
python plugins/ffmpeg/main.py --port 8852
python plugins/ffmpeg/main.py --check          # 自检：ffmpeg 是否可用、支持哪些格式
```

要求：Python 3.8+（只用标准库）、能执行 ffmpeg。

## ffmpeg 从哪来

按下面的顺序找，找到就用：

1. 插件配置里的 `ffmpeg_path`（设置面板 / `config.json`）
2. 插件目录的 `bin/ffmpeg`（自动下载的静态版）
3. 系统 `PATH` 里的 `ffmpeg`
4. Windows 常见安装位置（`%LOCALAPPDATA%\RadMusic\ffmpeg\bin`、`%ProgramFiles%\ffmpeg\bin`、scoop shims 等）

都没有时，面板会显示「还没有 ffmpeg」，点「下载 ffmpeg」即按内置镜像列表下载官方静态包并解压到 `bin/`：

| 平台 | 镜像顺序 |
| --- | --- |
| Windows | gyan.dev essentials → GitHub 反代(BtbN) → GitHub(BtbN) |
| Linux | johnvansickle 静态包 → GitHub 反代(BtbN) |
| macOS | evermeet.cx → GitHub 反代(BtbN) |

下载 / 解压进度通过 `status.install` 回传，面板只轮询状态即可。插件目录不可写（例如装在 `Program Files`）时，
自动解到 `%LOCALAPPDATA%\RadMusic\ffmpeg\bin` 并把路径写进配置。也可以随时自己装 ffmpeg，然后在设置里填路径。

> 下载走 Python 的 urllib：先直连，再退回系统代理（`HTTP_PROXY` / `HTTPS_PROXY`）。
> 两者都失败时，换下一个镜像；全部失败会把候选地址和最后一次错误带回来。

## op（HTTP JSON-RPC）

`POST /request  {"op": "...", "params": {...}}  →  {"code": 0, "data": {...}}`

| op | 说明 |
| --- | --- |
| `status` | ffmpeg 是否就绪（路径 / 版本 / 来源）、安装进度、当前批次与逐曲进度、最近日志 |
| `formats` | 可选输出格式（含默认码率 / 位深 / 采样率）、声道选项 |
| `install` | 开始自动下载 ffmpeg（后台线程）；`{mirror}` 可指定直链 |
| `convert` | 开始一批转码（后台线程） |
| `cancel` | 取消当前批次（终止正在运行的 ffmpeg，未开始的标记为跳过） |
| `settings` | 读取 / 保存默认值：`ffmpeg_path`、`download_mirror`、`out_dir`、`name_template` |

`convert` 参数（宿主 `/music/convert/start` 会把曲目 sha 换成绝对路径后转发）：

```json
{
  "tracks": [{"path": "D:/Music/a.flac", "title": "歌名", "artist": "歌手", "album": "专辑"}],
  "format": "mp3",
  "bitrate": 320,
  "bit_depth": 16,
  "sample_rate": 0,
  "channels": 0,
  "out_dir": "D:/Music/转换输出",
  "name_template": "{artist} - {title}",
  "overwrite": false,
  "copy_tags": true,
  "copy_cover": true,
  "normalize": false,
  "gain_db": 0
}
```

- 有损格式用 `bitrate`（kbps），无损格式用 `bit_depth`（WAV / FLAC / AIFF）；两者都会钳到该格式支持的取值。
- `sample_rate: 0` / `channels: 0` = 保持原样。
- `copy_cover` 只对 MP3 / M4A / FLAC / ALAC 生效，且源文件里要有内嵌封面（曲库封面单独存 `covers/`，不会被嵌进去）。
- `normalize` 用单遍 `loudnorm=I=-16:TP=-1.5:LRA=11`；`gain_db` 是额外的固定增益。
- 重名默认追加 ` (2)`、` (3)`；`overwrite: true` 直接覆盖。

## 输出与进度

- 每个任务在 `status.job.items[]` 里带 `state`（pending / running / done / failed / skipped）、`percent`、`size`、`error`。
- 进度来自 `ffmpeg -progress pipe:1`（`out_time_us` / `speed`），总时长用 ffprobe 读；机器上只有 ffmpeg 时退到解析
  `ffmpeg -i` 的 `Duration:`，所以「只下了 ffmpeg.exe」也能看到百分比。
- 转换串行执行（磁盘 IO 不是并行的收益点），取消是直接终止当前 ffmpeg 子进程，失败的曲子不阻断后面的曲子。

## 宿主侧接口

面板调的是宿主的 `/music/convert/*`，由宿主转发到本插件（`api/src/api.cpp: h_convert`）：

| 接口 | 作用 |
| --- | --- |
| `GET /music/convert/status` | 转发 `status` |
| `GET /music/convert/formats` | 转发 `formats` |
| `POST /music/convert/install` | 转发 `install` |
| `POST /music/convert/start` | 把 `tracks[].sha` 解析成本地文件路径后转发 `convert`；无本地文件的曲目进 `skipped` |
| `POST /music/convert/cancel` | 转发 `cancel` |
| `POST /music/convert/settings` | 转发 `settings` |
| `POST /music/convert/open-dir` | 在系统文件管理器里打开输出目录 |

## 安全边界

- 只监听 `127.0.0.1`，不对外网开放。
- 只处理宿主传来的绝对路径，不遍历目录、不主动扫描磁盘。
- 唯一出网行为是下载 ffmpeg（以及你自己填的直链）。
- 面板与宿主同源（`/music/plugins/ffmpeg.tools/panel`），不额外暴露跨域接口。
