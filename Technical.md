# Rad Music 技术文档

> 安装与首次运行请先看 [Readme.md](Readme.md)。本页只保留架构、接口、数据格式、插件、测试、已知限制与完整更新日志。

[← 返回安装说明](Readme.md)

---

## 中文技术说明

一套可自托管的「本地 + 在线」音乐库：**C++17 后端（零第三方依赖）** + **无框架静态 Web UI** + **外部进程音源插件**。

后端负责曲目元数据、缓存、加载/播放状态、歌词、下载、导入、歌单/专辑/MV、日志与 HTTP API；前端是一个由后端直接托管的静态页面，用浏览器原生 `<audio>` 播放；在线音源通过「播放源插件」接入，仓库内已带网易云音乐、哔哩哔哩与智能推荐三个插件。

> 当前状态：API 标准已推进到 **v0.22**（见 [`api/Readme.md` 版本兼容表](api/Readme.md#6-版本与兼容性补充)），应用版本见 [Releases](https://github.com/zbl201054/rad-music/releases)；`dev` / `canary` 是预发布频道，需要在设置页「版本」里手动切换。安装与首次运行请看 [Readme.md](Readme.md)，本文只讲实现细节。

### 目录

- [功能特性](#功能特性)
- [架构](#架构)
- [目录结构](#目录结构)
- [从源码构建与运行细节](#从源码构建与运行细节)
- [HTTP API](#http-api)
- [各客户端怎么更新](#各客户端怎么更新)
- [数据目录](#数据目录)
- [多语言](#多语言)
- [插件机制](#插件机制)
- [测试](#测试)
- [已知限制](#已知限制)
- [常见问题](#常见问题)
- [文档](#文档)
- [规模](#规模)
- [更新日志](#更新日志)
- [English technical notes](#english)

### 功能特性

| 模块 | 能力 |
| --- | --- |
| 曲库 | 多音源曲目统一展示，同曲折叠；按音源、音质、标题/歌手/专辑/时长筛选与排序；一键播放全部 |
| 搜索 | 跨多个音源并发搜索，±3 秒时长容差折叠同一首歌；可按音源、最低音质、时长区间、仅可播放过滤，支持分页 |
| 播放 | 浏览器 HTML5 `<audio>` + HTTP Range（可拖动进度）；自动/手动选音质；播放队列、上一首/下一首、音量 |
| 歌词 | 标准/增强 LRC、翻译、罗马音三轨同步，播放页与播放条双处高亮；在线歌词可回退到插件 |
| 歌单 / 专辑 | 引用式存储（只存曲目引用，不复制音频），保序、幂等去重、原子写；支持批量加入与编辑 |
| MV | 与曲目同构的 `mv/<sha>/` 目录，`sha` 与 `(platform, item_id)` 双唯一，支持搜索与播放地址解析 |
| 下载 | 任务队列、同曲同质去重、校验后落盘 `tracks/` 并入索引（网络取流需宿主注入，见「已知限制」） |
| 导入 | 扫描本地音乐，解析 ID3v2 / FLAC / MP4 / APE / WAV / Ogg 标签与音频参数，失败回退文件名；冲突检测、dry-run 报告 |
| 转换 | 批量把本地曲目转成 MP3 / FLAC / WAV / M4A / AAC / OGG / Opus / WMA / ALAC / AIFF：码率、位深、采样率、声道、标签与封面、响度归一化；实时进度与取消（由 `ffmpeg` 插件调用 ffmpeg 完成，缺 ffmpeg 时自动下载） |
| 缓存 | meta/audio/stream/lyric/cover/tmp 分层统计，分层限额、LRU 淘汰、按条目重建，清理不碰用户数据 |
| 调音 | 10 段 EQ、前置增益、预设保存；浏览器 Web Audio 实时处理，桌面与安卓同一套链路 |
| 智能推荐 | 每日推荐、漫游（发现）、探索、相似歌曲、心情电台、推荐流、偏好与反馈（由 `recommend` 插件提供） |
| 系统集成 | Windows SMTC（任务栏 / 音量浮层 / 锁屏的曲目信息、封面、上一首/播放/下一首、进度拖动）；安卓 MediaSession + MediaStyle 媒体通知（小米 HyperOS 自动上超级岛）+ **桌面小部件**（封面圆角图、曲目信息、上一首/播放暂停/下一首，连接电脑时同样可用）；运行日志分级分类、文件轮转与内存环形缓冲 |
| 局域网开放 | 独立可配置监听端口（默认 8766，`/lan/v1` 专用，`/music` 管理接口在该端口拒绝）；局域网账号注册 / 登录 / 访客访问；每账号访问范围（元数据查询 / 文件下载 / 歌词 / 封面 / 插件白名单）；曲目元数据查询与文件流式下载（Range）；远程插件调用；当前连接设备、登录记录、插件访问记录、下载记录与运行日志；客户端侧连接其它客户端并下载曲目入本机曲库；**UDP 8767 自动发现**局域网主机并在主机开放访客时自动连接；手机连接电脑后**听歌统计自动互相同步**（按设备分桶幂等合并） |
| 账号系统 | 本地账户（首次启动引导注册，首个账户为所有者 owner，可创建 member / admin 子账户）+ 登录门（未登录时业务接口返回 `1051`，可开关）；会话本机不过期、远程 30 天活跃窗口，管理员可指定固定失效日期或强制下线；插件账号统一宿主托管（加密存储、多账号、私有 / 共享访问权、调用时注入凭据）；曲库归属与共享（未授权账户访问曲库类接口返回 `1053`） |
| 运行依赖 | 插件所需 Python 3 自动探测（系统安装 / 受管目录 `<root>/deps/python`），缺失时弹窗引导一键下载官方 embeddable 包（多镜像分片下载、自动解压校验，无需管理员权限），装好自动拉起插件；设置 → 插件有「运行依赖」状态卡 |
| 设置 | 6 套主题 × 深浅色、播放器圆角/紧凑模式、默认音质、折叠/隐藏不可用、插件启停、缓存、日志、API 文档 |
| 多语言 | 中文（简体/繁体）、英语（英国/美国）、中文（萌猫语）五套内置语言包，设置页一键切换；语言包是 `.rlan`（JSON：中文原文 → 译文），可导入导出、可继承、可用替换规则整句改造；未收录的文案自动回落中文 |
| 更新 | 设置页「版本」从 **GitHub / Gitee** 双源拉取版本号与发布历史（下载源可切换，仓库地址在页面最下方「仓库配置」里可改），支持 `release` / `dev` / `canary` 频道检查；**可选择任意版本安装**（含低于当前版本的降级回退、同版本重装）；多线程分段下载本平台安装包（线程数可调 1–16）。桌面端走 **安装包**（`*-win64-desktop-setup.exe`，显示安装向导后自动重启，外壳与服务端一起换），其余平台走归档解压覆盖；数据与设置不受影响 |

### 架构

```mermaid
flowchart LR
  B["浏览器 web/<br/>原生 JS + ES Module"] -->|"HTTP JSON / Range"| S["radmusic_server<br/>HTTP/1.1 + 静态文件"]
  S --> A["ApiDispatcher<br/>{code, message, data}"]
  A --> E["核心模块<br/>引擎 / 元数据 / 缓存 / 下载 / 导入 / 歌单 / MV / 日志"]
  A --> R["PluginRegistry"]
  R -->|"HTTP JSON-RPC :8848"| N["netease.source<br/>Python 标准库"]
  R -->|"HTTP JSON-RPC :8849"| V["bilibili.source<br/>Python 标准库"]
  R -->|"HTTP JSON-RPC :8850"| C["recommend.assistant<br/>Python 标准库"]
  R -->|"HTTP JSON-RPC :8852"| F["ffmpeg.tools<br/>批量转码 / 自动装 ffmpeg"]
  N --> W["平台 Web API"]
  V --> W
  C --> W
  E --> D[("曲库目录<br/>radmusic-data/")]
```

三层职责：

1. **核心库**（`api/include/radmusic/`、`api/src/`）：纯 C++17，自带 JSON、SHA-256、MD5、HMAC、PBKDF2、Base64、AES-256-GCM，不链接任何第三方库。可直接链接进桌面播放器，也可经 HTTP 暴露。
2. **HTTP 服务端**（`api/tools/radmusic_server.cpp`）：把各模块接线为可执行程序，自带 WinSock/POSIX 传输层与静态文件服务，同时负责扫描、拉起并代理音源插件。
3. **Web UI**（`web/`）：无构建步骤、无框架。`app.js` 负责外壳/播放器/路由，`views.js` 负责页面，`settings.js` 负责设置，`api.js` 负责请求与格式化，`styles.css` 使用 MD3 变量。

### 目录结构

```text
Rad music/
├─ api/
│  ├─ Readme.md              # API 标准（数据模型、接口、错误码、插件标准）
│  ├─ IMPLEMENTATION.md      # C++ 实现说明（章节映射、测试、兼容性）
│  ├─ CMakeLists.txt         # CMake 构建（可选）
│  ├─ Makefile               # MSYS2/MinGW 便捷构建（Windows 实测）
│  ├─ include/radmusic/*.hpp # 头文件：错误码、JSON、加密、音质、模型、存储、插件、歌词、引擎…
│  ├─ src/*.cpp              # 对应实现
│  ├─ tests/                 # 零依赖测试框架 + 测试文件
│  ├─ tools/radmusic_server.cpp  # HTTP 服务端入口
│  ├─ build/                 # 构建产物（radmusic_server / radmusic_server.exe）
│  └─ radmusic-data/         # 开发用曲库数据（可换成任意目录）
├─ web/                      # 静态前端（index.html / app.js / views.js / settings.js / api.js / i18n.js / styles.css）
│  └─ langs/                 # 内置语言包 *.rlan（.rlan 就是 JSON，可直接编辑）
├─ desktop/                  # 桌面端原生窗口壳（Win32 + WebView2，复用 web/ 与服务端）
├─ android/                  # 安卓端（WebView 壳 + NDK 交叉编译的 arm64 服务端 → APK）
├─ tools/i18n/               # 语言包维护脚本：抽词表 → 填译文 → 编译 .rlan
└─ plugins/
   ├─ netease/               # 网易云音乐播放源插件（main.py + plugin.json + README.md）
   ├─ bilibili/              # 哔哩哔哩播放源插件（main.py + plugin.json + README.md）
   ├─ recommend/             # 智能推荐插件（每日推荐 / 漫游 / 相似 / 心情电台，main.py + plugin.json + README.md）
   └─ equalizer/             # 调音面板插件（panel.html + plugin.json，无 Python 进程）
```

### 从源码构建与运行细节

预编译包的安装步骤见 [Readme.md](Readme.md#安装)。这里保留从源码构建、运行参数与联调用法。

#### 依赖

- **编译器**：支持 C++17 的 g++ / clang++ / MSVC（Windows 上推荐 MSYS2 MinGW-w64，实测 g++ 16.1.0）
- **构建工具**：`mingw32-make`（Windows）或 `make`；也可用 CMake ≥ 3.16
- **Python 3**：音源插件与格式转换插件需要，且只用标准库（网易云默认端口 8848，B 站 8849，智能推荐 8850，格式转换 8852）。启动时自动探测（`python` / `python3` / `py -3` / 受管目录 `<数据根>/deps/python`）；缺失时弹窗可一键下载官方 embeddable 包（多镜像分片下载，解压校验后放到 `<数据根>/deps/python`，无需管理员权限、不用改 PATH），装好自动继续拉起插件
- **ffmpeg**：格式转换用；没装的话插件会自己下载静态版到 `plugins/ffmpeg/bin/`（也可以指定已有路径）
- 可选：`curl` 用于命令行调试接口

> 不想自己编译？从 [Releases](https://github.com/zbl201054/rad-music/releases) 下载对应平台的预编译包（Windows x64 / Linux x86_64 / macOS arm64 + x86_64），解压即用。

#### 编译

```bash
cd api

# 方式一：Makefile（Windows / MSYS2）
mingw32-make server     # 只编译服务端
mingw32-make            # 服务端 + 测试

# 方式二：CMake
cmake -S . -B build-cmake && cmake --build build-cmake
```

Windows 上 HTTP 传输层需要链接 `ws2_32`，Makefile 与 CMakeLists 已处理。改过 `.hpp` 后若出现随机崩溃，请先 `mingw32-make clean`（旧的 `.o` 与新的类布局混链会导致堆损坏）。

#### 运行

```bash
# 在仓库根目录
api/build/radmusic_server --root api/radmusic-data --web web --port 8765
```

```bash
# Windows 路径写法
api\build\radmusic_server.exe --root api\radmusic-data --web web --port 8765
```

打开 <http://127.0.0.1:8765/> 即可使用。`--web` 省略时会在 `web`、`../web`、`../../web` 中自动探测含 `index.html` 的目录。

#### 独立程序（不依赖浏览器）

仓库里还带了两端的「不依赖浏览器」外壳，服务端与前端完全复用上面这套，没有第二套 UI：

| 端 | 构建 | 产物 | 说明 |
| --- | --- | --- | --- |
| 桌面（Windows） | `desktop/build_desktop.sh` | `dist/desktop/radmusic_desktop.exe` | Win32 + WebView2 原生窗口。双击即用：自动拉起同目录的 `radmusic_server.exe`、等端口就绪后用内嵌内核打开界面；关窗时通过 `POST /music/shutdown` 优雅关闭自己拉起的服务；重复双击只激活已有窗口；若 8765 已有服务在跑则直接复用、退出时不动它。外壳本体约 1 MB |
| 安卓 | `android/build_apk.sh` | `dist/android/radmusic-<版本>-arm64.apk` | 独立 APK，约 3.4 MB。C++ 服务端用 NDK 交叉编译成 arm64 可执行文件随包分发，WebView 加载 `127.0.0.1:8765`。**一体两用**：本机播放手机里的音乐，或连接局域网里电脑上的 Rad Music 使用全部在线音源。详见 [`android/README.md`](android/README.md) |

> 改 `web/` 或 `api/` 之后，两端重新打包即同步；两端都不改后端接口与目录结构。
> 安卓本机模式把三个 Python 插件换成了内置 Java 实现（`PluginBridge`：8848 网易云 / 8849 哔哩哔哩 / 8850 推荐），随 APK 一起分发，不需要 Python；连接电脑端时则复用电脑上的插件与 Cookie。

没有音源、只想看界面和链路是否正常：

```bash
api/build/radmusic_server --demo --root api/radmusic-data --web web
```

`--demo` 注册一个内置演示播放源（合成曲目、无网络依赖），可用于联调搜索、折叠、音质与歌词。

> **关于插件目录**：从仓库根目录运行时，服务端会自动扫描 `plugins/`（以及向上两级的 `plugins`）与 `<root>/plugins/` 下的 `plugin.json`，无需额外参数。若把可执行文件复制到其它目录（例如本地盘的 `%LOCALAPPDATA%\RadMusic\`）再运行，自动扫描会失效，此时必须用 `--plugin-dir` 显式指向插件目录：`--plugin-dir "G:\Rad music\plugins"`（路径按你的实际位置填写）。

#### 接入音源

1. 启动服务后，服务端会扫描 `plugins/*/plugin.json`，并按清单里的 `command` 自动拉起插件（可用 `--no-plugin-autostart` 关闭）。启动时会先探测 Python 3 运行时（系统安装的 `python` / `python3` / `py -3` 或 `<数据根>/deps/python`）；都没有时先不拉起这些插件，界面弹窗提示一键下载官方 embeddable 包，装好后自动继续拉起。
2. 在「设置 → 音源」查看各音源是否就绪，点「刷新音源信息」重新探活。
3. 网易云登录（可选，用于提升音质与解锁 VIP 曲目）：浏览器打开 <http://127.0.0.1:8848/login>，用手机 App 扫码确认，凭据会写入 `plugins/netease/cookie.txt`。
4. 回到「搜索」页输入关键词即可跨源搜索；本地文件走「导入」页扫描入库。

#### 命令行参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--root <dir>` | `radmusic-data` | 曲库根目录（数据、缓存、日志、插件清单都在这里） |
| `--host <ip>` | `127.0.0.1` | 监听地址；没有鉴权，不要直接绑 `0.0.0.0` |
| `--port <n>` | `8765` | HTTP 端口，同时提供页面与 API |
| `--web <dir>` | 自动探测 | 静态页面目录 |
| `--demo` | 关 | 注册内置演示播放源 |
| `--plugin-dir <dir>` | — | 额外的插件目录，可重复（异地运行时必须显式指定） |
| `--no-plugin-autostart` | 关 | 不自动拉起插件进程 |
| `--io-timeout <ms>` | `5000` | 连接读写超时 |
| `--log-level <lvl>` | `info` | `trace/debug/info/warn/error/off` |
| `--log-file <path>` | `<root>/logs/radmusic.log` | 日志文件（8 MiB 轮转） |
| `--no-log-console` | 关 | 不向控制台输出日志 |
| `--lan-port <n>` | 配置文件（默认 8766） | 本次运行启用并在该端口监听局域网接口（不写入配置文件） |
| `--lan-host <ip>` | 配置文件（`0.0.0.0`） | 本次运行覆盖局域网监听地址（IPv4） |
| `--no-lan` | 关 | 本次运行关闭局域网监听（即使配置里已启用） |

### HTTP API

所有业务接口返回统一结构，HTTP 状态码只表示传输层结果：

```json
{ "code": 0, "message": "ok", "data": {} }
```

`code = 0` 成功；`1001–1032` 为业务错误（平台错误、base 冲突、音质未定义、歌单不存在等），完整列表见 [`api/Readme.md` 第 3 节](api/Readme.md#3-错误码补充)。

| 接口组 | 方法与路径 | 说明 |
| --- | --- | --- |
| 加载 | `POST /music/load` | 按 `sha` / `platform+id` 加载曲目；`base.json` 缺失先重建，`secret=1` 走解密 |
| 播放 | `POST /music/start\|pause\|resume\|stop\|seek`、`GET /music/status` | 播放控制与状态机 |
| 音频流 | `GET /music/audio/{sha}` | 发送音频文件，支持 `Range`（206） |
| 元数据 | `GET /music/info`、`POST /music/verify` | 当前曲目元数据 / 校验解密口令 |
| 曲库 | `GET /music/library` | 列出已入库曲目（可按 `platform` 过滤） |
| 曲库 | `DELETE /music/library/{sha}` | 从曲库移除：`delete_file=false` 只删记录（默认 `true`，连带删除 `tracks/<sha>/` 下的音频）；`all=true` 连同同一首歌的其它音质版本；歌单 / 专辑引用与失效的下载任务一并清理 |
| 搜索 | `GET\|POST /music/search` | 多源聚合搜索、折叠、筛选、分页 |
| 搜索补海报 | `POST /music/search/covers` | 给搜索结果里没有封面的曲目补一张：插件 `get_pic` / 给定 `url` → 下载到 `covers/`，返回相对路径；本地条目按歌名 + 歌手联网匹配（只读） |
| 多源请求 | `POST /music/request` | 统一路由到具备对应能力的播放源插件 |
| 歌词 | `GET /music/lyric` | 归一化歌词（原文/翻译/罗马音） |
| 音质 | `GET /music/quality` | 各音源声明的音质定义与曲目可用音质 |
| 缓存 | `GET\|POST /music/cache*` | 统计、清理、重建、限额配置 |
| 下载 | `POST\|GET\|DELETE /music/download` | 任务创建/查询/暂停/取消 |
| 打开所在文件夹 | `POST /music/open-folder`（别名 `POST /music/download/{id}/open-folder`） | 在系统文件管理器中定位文件：body 三选一 `task_id` / `sha` / `path`，都不给则打开曲库 `tracks/` 目录 |
| 导入 | `POST\|GET /music/import*` | 扫描、开始、状态、取消、冲突报告 |
| 调音 | `GET\|POST /music/eq`、`/music/dsp/*` | EQ 参数与预设 |
| 歌单 | `GET\|POST /music/playlist*` | 列表、创建、增删曲目、批量加入 |
| 专辑 | `GET\|POST /music/album*` | 同上，另有从曲库批量选取与元信息编辑 |
| MV | `GET\|POST /music/mv*` | 搜索、详情、加入与播放地址 |
| 日志 | `GET /music/logs`、`POST /music/logs/level` | 读取内存日志、运行时改级别 |
| 插件 | `GET\|POST /music/plugins*` | 列出、注册、启停插件 |
| 运行依赖 | `GET /music/dependencies`、`POST /music/dependencies/{install\|cancel\|recheck}` | 探测插件所需的 Python 3 运行时（系统已装 / 受管目录）；返回 `required`、`ready`、`required_by` 与 `dependencies[]`（`state`: `ok` / `missing` / `installing` / `failed`，含版本、路径、进度与手动安装指引）。`install` 可按 body `{"url": "..."}` 指定下载源，否则依次尝试内置镜像；分批下载 → 解压校验 → 落到 `<root>/deps/python`；`cancel` 取消并清理临时文件；`recheck` 重新探测（无需重启）。安全软件拦截写出 `vcruntime140.dll` 等系统 DLL 同名文件时，解压会自动退回系统自带 `tar.exe` |
| 推荐 | `GET\|POST /music/recommend*` | 每日推荐 / 漫游 / 相似 / 心情电台 / 偏好与反馈（由 `recommend` 插件提供） |
| 设置 | `GET\|POST /music/settings` | 读写 `settings.json` |
| 账号 | `GET\|POST /music/accounts*` | 本地账户注册 / 登录 / 管理、插件账户托管（多账号、当前选择、私有 / 共享访问权）与曲库归属 / 开放；请求用 `X-Rad-Account-Token` 鉴权，未登录返回 `1051`、曲库未开放返回 `1053`；详见 [`api/Readme.md` 2.27](api/Readme.md) |
| 局域网管理 | `/music/lan`、`/music/lan/config`、`/music/lan/devices[/{id}/disconnect]`、`/music/lan/records`、`/music/lan/accounts[/{id}]`、`/music/lan/client/*` | 本机管理接口（走本地账户鉴权，写操作需管理员）：总览与配置（端口 / 监听地址 / 开放插件 / 访客与注册开关）、当前连接设备与断开、登录 / 插件 / 下载 / 设备记录、局域网账号与访问范围管理，以及「连接其它客户端」的主机探测 / 登录注册访客 / 曲库代理 / 插件调用 / 远程下载任务 |
| 局域网远程 | `GET /lan/v1/info`、`POST /lan/v1/auth/{register\|login\|guest\|logout}`、`GET /lan/v1/auth/me`、`POST /lan/v1/ping`、`GET /lan/v1/library[/{sha}[/download\|cover\|lyric]]`、`GET /lan/v1/plugins`、`POST /lan/v1/plugins/{id}/invoke`、`GET\|POST /lan/v1/stats[/sync]` | 局域网独立端口接口，令牌放在 `X-Rad-Lan-Token` 或 `Authorization: Bearer`（下载地址也可用 `?token=`）；按账号访问范围鉴权，失败返回 `1051` 未授权 / `1053` 权限不足 / `1060` 账号停用 / `1061` 设备已断连 / `1062` 访问范围不允许 / `1018` 下载失败；未知路径与外露的 `/music` 在局域网端口返回 HTTP 403 |
| 听歌统计同步 | `GET /music/listen-stats`、`POST /music/listen-stats/{sync\|clear}`、`GET\|POST /lan/v1/stats[/sync]`、`GET\|POST /music/lan/client/stats[/sync]` | 听歌报告跨设备同步（手机连接电脑后两端统计页看到同一份数据）：每台设备推送自己的「贡献账本」（days / tracks / artists / sources / recent，body 带 `device_id`），服务端按设备分桶幂等合并（重复推送不翻倍），返回合并后的全量状态供本地整体回填；落盘 `<root>/listen-stats.json`。本机直连走 `/music/listen-stats/*`；远程走令牌鉴权的 `/lan/v1/stats`；手机端经 `/music/lan/client/stats` 代理（body 带 `host_id`）。`reset: true` 会先移除该设备的全部历史贡献（本端「清空统计」时用） |
| 数据 | `GET /music/data`、`POST /music/data/purge` | 按分类统计占用 / 清除全部数据（需 `confirm: "PURGE"`） |
| 检查更新 | `GET /music/update`、`POST /music/update/{check\|select\|download\|apply}` | 从 GitHub 或 Gitee 拉取版本信息与发布历史、按频道（`release`/`dev`/`canary`）比对版本、**指定任意版本安装（可降级回退）**、分片下载本平台安装包、解压覆盖并重启（需 `confirm: "UPDATE"`）；下载支持多线程（`threads` 1–16）；返回里的 `mode` 说明由谁执行更新（`self` 服务端自更新 / `external` 壳程序负责 / `manual` 只能手动下载）；详见 [`api/Readme.md` 2.20](api/Readme.md) |
| 多语言 | `GET /music/langs`、`GET /music/langs/content?id=`、`POST /music/langs/import`、`POST /music/langs/remove` | 列出 / 读取 / 导入 / 删除数据目录 `langs/` 下的 `.rlan` 语言包（内置包是 `web/langs/` 静态文件，同名时以导入的为准）；导入 body 为 `{filename, pack}`，`pack` 就是 `.rlan` 的 JSON 内容 |
| 分享 / 导出 | `GET /music/share/playlist`、`POST /music/share/export`、`POST /music/share/import`、`GET /music/share/download` | 歌单分享（`.rdl`，JSON）与曲库导出（常规音频文件 / `.rdm` 音频包，zip 封装 `base.json` + 音频 + 封面），并支持这两种文件的导入；详见 [`api/Readme.md` 2.22](api/Readme.md) |
| 用户数据备份 | `POST /music/backup/export`、`POST /music/backup/import` | 可选类别（`parts`: `library` 曲库信息+封面 / `playlists` 歌单与专辑 / `cookies` 登录态 / `settings` 设置）打包成 `.rdmbak`；导入是合并（去重、同名跳过、只补缺失），`?dry_run=1` 只预览清单；下载复用 `GET /music/share/download?name=` |
| 图片代理 | `GET /music/img?u=<encoded url>` | 远程封面同源代理：带正常 UA 取图、按魔数回 `Content-Type`、`Cache-Control` 一天；拒绝回环 / 内网地址，单张上限 12 MiB（前端直连封面失败时兜底） |

示例：

```bash
curl http://127.0.0.1:8765/music/status

curl -X POST http://127.0.0.1:8765/music/search \
     -H "Content-Type: application/json" \
     --data-binary '{"keyword":"海阔天空"}'
```

> Windows 的 `curl.exe -d '{...}'` 容易被 shell 吞掉引号，建议把 JSON 写进文件后用 `--data-binary @body.json`。

### 各客户端怎么更新

同一份前端跑在三种壳里，`GET /music/update` 返回的 `mode` 字段说明「谁来执行更新」：

| 客户端 | `mode` | 检查 / 下载 / 安装 |
| --- | --- | --- |
| 桌面壳（`radmusic_desktop.exe`） | `self` | 服务端自己查 Releases、分片下载 **安装包**（`-win64-desktop-setup.exe`），写 `updates/apply.pending` 后退出；**外壳看到标记就直接拉起安装程序（`/DIR=<安装目录> /LOG=<updates>/installer.log`，显示安装向导），随即关闭自己**，装完由安装包重新拉起程序。安装包会先复制到 `%LOCALAPPDATA%\RadMusic\updates` 再运行（避开低完整性目录）。旧外壳 / 没有外壳时仍由 `updates/apply_update.ps1` 兜底；没装完下次启动会自动续装，最多 2 次。安装目录里有 `radmusic_desktop.exe` 才算桌面端，否则吃 web 版归档 |
| Windows/Linux/macOS 的 `radmusic_server`、浏览器直连本机服务 | `self` | 同上但吃归档（`-win64.zip` / `-linux-x86_64.tar.gz` / `-macos-*.tar.gz`）：解压后逐个文件覆盖并重启 |
| 安卓（APK） | `external` | 服务端没有 `UpdateService`（进程换不掉自己的安装包），只回状态；检查与下载由壳程序完成（`UpdateClient`），下载走系统 `DownloadManager`，装包交系统安装器（需授予「安装未知应用」） |
| 其它宿主（例如手机浏览器直连电脑上的服务） | `manual` | 只显示当前版本与发布页链接，安装包手动下载 |

没装配更新服务的宿主，`GET /music/update` 现在仍返回 200 和完整结构（`supported: false`、`state: "unsupported"`、`mode`），页面据此渲染「由应用自己更新 / 请到发布页手动下载」，而不是停在空白页、点按钮才报错。

### 数据目录

```text
<root>/
├─ tracks/<sha>/            # 已入库音频（持久），sec.json / lyric.lrc 也在这里
├─ tracks/.staging/         # 原子提交暂存
├─ covers/<hash>.<ext>      # 封面存档
├─ index/index.json         # 库索引（唯一键 → 路径，与磁盘不一致时以磁盘为准）
├─ library/                 # 用户数据：playlists/<id>.json、albums/<id>.json
├─ mv/<sha>/mv.json         # MV
├─ presets/eq/              # EQ 预设
├─ logs/radmusic.log        # 运行日志（+ .1 轮转）
├─ settings.json            # 主题、音量、默认音质、插件开关等
├─ accounts/                # 本地账户与插件账户：accounts.json（PBKDF2 密码摘要）、key.bin（AES-256-GCM 凭据密钥）
├─ lan/                     # 局域网开放：config.json（开关/端口/地址/开放插件）、accounts.json（局域网账号与访问范围）、
│                           #   records.json（登录/插件/下载/设备事件，最多 600 条）、client.json（已连接的远程设备与下载任务）、downloads/
├─ library/account.json     # 曲库归属：owner 与 shared_with（可访问曲库的其它本地账户）
├─ plugins/<id>/plugin.json # 通过设置页注册的插件清单
└─ cache/                   # 可随时清理
   ├─ meta/<song_key>/<quality_key>/base.json   # 元数据：一首歌一个文件夹、每个音质一个文件夹
   ├─ audio/ stream/ lyric/ cover/ tmp/
```

关键设计：

- **`base.json` 放在缓存里，不在音频目录**。路径本身即唯一键：`song_key`（歌曲）+ `quality_key`（音源+音质），不同音质天然落在不同目录，结构上不可能互相覆写。
- **写入前读-比较-再写**：内容相同 → `skipped`，可补全字段 → `merged`，同曲同质但内容不同 → `1023 base conflict` 且默认拒绝覆写；提交时先写同目录 `.tmp` 再同卷原子替换。
- **缓存可清理，用户数据不可清理**：`tracks/`、`library/`、`mv/`、`presets/`、`logs/` 不会被 `cache clear` 或 LRU 淘汰删除；`base.json` 可由索引 + 音频/在线源重建到同一路径。

### 多语言

界面文案全部以**中文原文为键**，语言包只提供「中文原文 → 译文」的映射；代码里不用写任何 `t('key')`
调用，渲染出来的中文会被一个 DOM 翻译层（`web/i18n.js`）按文本节点替换，切语言就是把整棵树重翻一遍。
好处是不管文案写在哪个文件、是模板拼出来的还是 `innerHTML` 生成的都能翻；代价是同一个中文词只能对应一个译文
（比如「播放」既是按钮也是标签页，所以标签页改叫「播放体验」）。

内置语言：中文（简体，即界面原文）、中文（繁體，opencc 由简体自动转换）、英语（美国）、英语（英国，继承美式只覆盖拼写）、
中文（萌猫语，靠替换规则逐句改造：错别字 + 句末喵，连以后新加的文案也会被猫化）。

`.rlan` 就是一个 JSON 文件：

```json
{
  "format": "rlan",
  "format_version": 1,
  "id": "en-US",
  "name": "英语（美国）",
  "native_name": "English (United States)",
  "locale": "en-US",
  "author": "Rad Music",
  "version": "1.0.0",
  "inherit": "",
  "direction": "ltr",
  "strings": { "设置": "Settings", "曲库": "Library" },
  "patterns": [["已加入歌单（共 {0} 首）", "Added to playlist ({0} tracks)"]],
  "rules": [],
  "rules_fallback": false
}
```

| 字段 | 说明 |
| --- | --- |
| `strings` | 精确词条，`中文原文` → `译文`；查不到就回落中文，绝不显示 key |
| `patterns` | 带变量的句子。`{0}` / `{1}` 是通配捕获组，译文里用同名占位符回填；`{^0}` 表示「捕获到的内容也是界面词，一并翻译」（只给确定不是用户数据的场景用） |
| `rules` + `rules_fallback` | 逐条替换规则，做「萌猫语」这类整句改造的语言；单遍扫描、长规则优先，不会叠加重复替换 |
| `meow` | 把语气标记固定在句读处：`{"marker": "喵", "before": "，。！？…；"}` 表示「喵」只补在这些标点之前或完整句子末尾，规则表里不用自己写喵（萌猫语就是这样做的，喵绝不会出现在词中间） |
| `inherit` | 继承另一个语言包，只写差异（`en-GB` 就继承了 `en-US`） |

- 内置包放在 `web/langs/*.rlan`，随客户端一起发布；导入的包落到数据目录 `langs/`，两者同名时以导入的为准（官方包可以不发版就更新）。
- 设置页「语言」里可以切换、导入、导出、删除；切换会写进 `settings.json`（`language`）并同步到其它设备。
- 维护流程：`python tools/i18n/extract.py --json tools/i18n/strings.json` 抽出界面文案 → 在 `tools/i18n/en*.json` 补译文 → `python tools/i18n/build_packs.py` 重新编译五套包（繁中用 opencc 自动转换，萌猫语用 `moe_rules.json`）。
- 未加载语言包（`zh-CN`）时翻译层完全关闭，DOM 一个字节都不碰，行为和加多语言之前完全一致。

### 插件机制

插件以 `.rdp` 包分发（ZIP 容器），包根是 `plugindefine.json` + `main.<ext>` + `icon.*`，解包到 `<root>/plugins/<pakagename>/`。宿主与插件之间的数据交换统一走 **pluginapi 服务**（回环 `127.0.0.1:8730`，宿主内独立线程），插件不再直接调用宿主接口。

```json
{
  "name": "网易云音乐",
  "pakagename": "com.radmusic.netease",
  "api_version": "1",
  "version": "0.15.0",
  "developer": "Rad Music",
  "op": ["search", "get_song", "get_url", "get_qualities", "get_lyric", "get_pic", "get_playlist"],
  "platform": ["netease"],
  "musicversion": { "quality_levels": [
    { "id": "lossless", "label": "无损", "level": "lossless", "codec": "flac", "lossless": true }
  ] },
  "access": ["network", "account", "library_read"],
  "settings": ["qps", "timeout_seconds", "retries"],
  "icon": "icon.png",
  "sidebar": false,
  "transport": "http",
  "endpoint": "http://127.0.0.1:8848",
  "command": ["python", "main.py", "--port", "8848"]
}
```

**协议与通道**

- 插件进程由宿主拉起，环境变量下发 `RAD_PLUGINAPI_URL` / `RAD_PLUGINAPI_TOKEN` / `RAD_PLUGIN_PAKAGENAME` / `RAD_PLUGIN_DIR` / `RAD_PLUGIN_DATA_DIR` / `RAD_PLUGIN_LOG_DIR` / `RAD_HOST_VERSION`。
- 插件启动后向 `POST /v1/register` 注册（token 鉴权），报告自己的 `callback`（`http://127.0.0.1:<随机端口>/dispatch`）；之后宿主调用插件 op 一律 `POST <callback>`，即 **DISPATCH**。
- 插件 → 宿主 用 `POST /v1/call`（`service` = `GET` / `ACCESS` / `PUSH` / `NOTICE` / `OPEN` …），由 pluginapi 鉴权、限流后交给宿主主线程执行（单线程核心不直接跑在服务线程里）。
- 未声明的 `op` 返回 `1012`；未声明的 `access` 权限返回 `1053`；插件未注册/未就绪 `1055`；超时 `1010`；限流 `1014`。
- 过渡兼容：插件自己的 `GET /health`、`POST /request` 仍然保留，旧宿主（含安卓内置 Java 音源）或未注册会话时宿主退回直连调用。

**插件 SDK（Python）**

`plugins/_sdk/radplugin.py` 是插件侧 SDK（纯标准库，复制到各插件 `reliance/radplugin.py`；速查见 `plugins/_sdk/README.md`）。目标：**注册 op 只写业务函数，调宿主只写一行**，协议细节全部由 SDK 处理。

新插件最简写法（注册 op + 一行启动，自带 `/health`、`/request`、`/shutdown` 兼容旧宿主，并在宿主下发 `RAD_PLUGINAPI_URL` 时自动接入 pluginapi）：

```python
from reliance import radplugin

sdk = radplugin.SDK("com.example.music", version="1.0.0")

@sdk.op("search")
def search(p):                                   # 参数是一个 dict
    return {"items": [], "has_more": False}      # 成功直接 return data

@sdk.op("get_url")
def get_url(p):
    if not p.get("id"):
        raise radplugin.PluginApiError(1007, "缺少 id")
    return {"url": "https://..."}

if __name__ == "__main__":
    sdk.run()                                    # 自动读 --port，也可 sdk.run(port=8853)
```

已有独立进程的插件保持一行接入（旧 `handle(payload)` 写法与完整信封兼容，注册失败返回 `None` 自动退回旧 `/request`）：

```python
bridge = radplugin.attach("com.radmusic.netease", handle_request, version=VERSION,
                          shutdown=lambda: server.shutdown(), log=log)
```

接入后插件内直接调用宿主（不必再传 bridge）：`radplugin.notice("完成")`、`radplugin.log("...")`、
`radplugin.open(url)`、`radplugin.push("player.command", {...})`、`radplugin.get("music", action="status")`、
`radplugin.get("lyrics", sha="...")`、`radplugin.setting("qps", 6)`、`radplugin.request_permission("notify", "理由")`、
`radplugin.has_permission(...)`、`radplugin.data_dir()`、`radplugin.attached()`。失败统一抛
`PluginApiError(code, message, data)`；`radplugin.setting()` 在未接入时回退默认值，旧宿主兼容不受影响。
SDK 离线自检：`python plugins/_sdk/selftest.py`（假宿主 + 随机端口，覆盖注册、DISPATCH、直接调用、兼容端点和优雅退出）。

**权限与用户同意（pluginapi.md 11.2）**

- `access` 里的权限必须在用户同意后才能使用：未授权 → `1053`，回包里带 `requires_consent / permission / label / risk / reason`，插件侧 SDK 会打一行提示。
- 三档授权：**始终允许**（`always`，落 `<root>/settings.json → plugin_permissions[pakagename][permission]`）、**仅本次运行**（`session`，只在当前宿主进程内有效，重启回到未授权）、**拒绝**（`denied`，落盘；之后调用直接 `1053` 且不再询问）。
- 设置 → 插件 → 设置（权限授权）：每个声明过的权限一个下拉，改完立即生效；插件列表用「待授权 N」标出还没同意过的权限。
- 接口：`GET /music/plugins/{pakagename}/permissions` 查看，`POST` 改 `{permission, mode}`（`always|session|denied|ask`，`ask` = 撤销）。
- 未声明的权限一律 `1053`；清单里出现未知权限名（拼错）会在导入/安装阶段按 `1041` 拒绝，避免「以为授权了其实没生效」。

**安装 / 升级 / 卸载**

- `POST /music/plugins/import?filename=x.rdp[&password=…]`（原始字节）或 JSON `{"path": "...", "password": "..."}`：校验 ZIP 结构 → 读清单 → 加密包校验 `SHA-256(密码 + sec) == secsha` → 解包到 `.staging` → 原子安装（旧版本挪进 `.backup`，失败回滚）。
- 加密包明文只允许 `plugindefine.json` / `icon` / `payload.rdpenc`；载荷是内层 ZIP，AES-256-GCM（PBKDF2-HMAC-SHA256 310000 次，AAD 绑定包名与版本）。
- 同版本重装 `1044`，降级默认 `1044`（`allow_downgrade=1` 可强制），包结构不安全 `1042`，密钥错误 `1043`，清单非法 `1041`。
- 已安装插件列表 `GET /music/plugins`；详情/启停/设置/面板/图标：`/music/plugins/{pakagename}[/enabled|/settings|/panel|/icon]`；卸载 `DELETE /music/plugins/{pakagename}`。
- 升级保留 `<root>/plugin-data/<pakagename>/`（日志、缓存、数据库）；设置值按 pakagename 存在宿主 `settings.json`，旧 id（`netease.source` 等）会自动迁移到新包名。

**已内置的五个插件：**

| 插件（pakagename） | 端口 | 平台 | 类型 | 主要能力 |
| --- | --- | --- | --- | --- |
| `com.radmusic.netease`（网易云音乐） | 8848 | netease | source | 搜索/歌曲/播放地址/音质/歌词/封面/歌单/专辑/歌手/MV/登录 |
| `com.radmusic.bilibili`（哔哩哔哩） | 8849 | bilibili | source | 搜索/歌曲/播放地址/音质/歌词/封面/歌单/MV/登录 |
| `com.radmusic.recommend`（智能推荐） | 8850 | recommend | source | 每日推荐/漫游/探索/相似/心情电台/推荐流/偏好/反馈（读兄弟插件清单，数据经宿主/回环转发） |
| `com.radmusic.equalizer`（调音面板） | — | — | function | `functions: ["eq"]`，`panel.html` 由 `/music/plugins/{id}/panel` 托管，Web Audio 链路在前端 |
| `com.radmusic.ffmpeg`（格式转换） | 8852 | — | function | `functions: ["convert"]`，面板只是壳，转码后端在独立进程，缺 ffmpeg 时自动下载 |

> 宿主仍会读旧 `plugin.json`（字段映射见 `api/pluginapi.md` 附录 D），用于兼容安卓内置 Java 音源与尚未迁移的目录；新插件一律写 `plugindefine.json`。

### 测试

```bash
cd api
mingw32-make test                     # 编译并运行全部用例
build/radmusic_tests.exe storage      # 只跑名字含 storage 的用例
build/radmusic_tests.exe -v           # 列出每个用例名
```

`FILTER=` 是旧文档里的错写法：Makefile 不读这个变量，过滤参数直接传给测试程序即可。在 `G:` 这类受限目录里从 bash 直接跑 exe 可能静默失败，把 `radmusic_tests.exe` 复制到 `%LOCALAPPDATA%\Temp\` 再跑。

覆盖 JSON、加密原语（已知答案向量）、存储防覆写与原子写、歌词三轨、搜索折叠、标签解析、引擎状态机、缓存策略、下载、导入、API 路由与错误码、HTTP 传输层、日志、歌单/专辑/MV、备份合并与收藏歌手设置、账号与会话（注册 / 登录 / 会话失效 / 曲库权限）、局域网开放（端口隔离 / 访问范围 / 分片下载）、运行依赖探测、听歌统计分桶合并。当前结果（`g++ 16.1`，`-Wall -Wextra` 零警告；含插件清单校验、`.rdp` 安装（明文/加密/回滚）、pluginapi 鉴权与会话转发）：

```text
合计: 248 个用例, 通过 248, 失败 0
```

### 已知限制

1. **单用户、无鉴权**：默认只监听 `127.0.0.1`。对外提供服务请放在反向代理后并自行加认证。
2. **传输层保持极简**：每个连接只服务一次请求（固定 `Connection: close`），不支持 chunked（411），不做 TLS。
3. **结构播放与 SMTC**：C++ 引擎维护加载/播放状态机，实际解码在浏览器；SMTC 由桌面壳（`desktop/smtc.cpp`，WinRT ABI）实现，安卓由 `PlaybackService` 提供 MediaSession。
4. **在线下载需要宿主注入取流器**：下载队列、校验、落盘、索引都已实现，但内置 `default_fetch` 只支持本地与 `file://`；`http(s)` 需注入 `fetch` 才能真正下载网络音频。
5. **调音依赖 Web Audio**：EQ 的滤波链在浏览器端（`web/app.js` 的 `window.radmusicEQ`），参数同时存服务端与 localStorage；极少数不支持 Web Audio 的内核会退化为原生播放（声音正常，EQ 不生效）。
6. **依赖平台账号与版权**：部分音质、VIP 曲目、MV 需要登录；接口与音质会随平台策略变化。
7. **外部插件依赖 Python 3**：桌面端 / 服务端版未安装 Python 时，启动会先暂缓拉起这些插件并弹窗提供一键下载（装到 `<数据根>/deps/python`），也可以手动安装后点「重新检测」；仍不可用时设置页显示未就绪，对应音源搜索会跳过（不会导致整体失败）。安卓 APK 用内置 Java 插件替代，不需要 Python。
8. **桌面端用安装包更新，安装程序本身未签名**：应用内更新下载的是 `-win64-desktop-setup.exe`，会显示安装向导，装完自动重启，外壳与服务端一起换（旧的免安装版可以手动下载该安装包、把安装目录选成原目录来原地升级）。安装包未签名，安全软件可能拦一次。另外一种坑是**安装包被放在带「低完整性（Low）」标记的目录里**（某些沙箱 / 受保护目录会给里面新建的文件套上这个标签，Windows 随后会把进程一起降权，连 `%TEMP%` 都写不了，表现为 `Setup was unable to create the directory …\is-XXXX.tmp，Error 5: 拒绝访问`、或静默 exit 4 且没有任何日志）——现在桌面壳会把安装包先复制到 `%LOCALAPPDATA%\RadMusic\updates` 再运行，自动避开这个问题；走旧脚本兜底时，安装程序退出码非 0 仍会切到「免安装包覆盖」并提示一句。想手动跑安装包（含快捷方式 / 卸载项），把 setup.exe 复制到桌面（或 `icacls <文件> /setintegritylevel Medium`）再双击即可；长期正解是给安装包做代码签名。安卓仍然由应用自己下载、安装必须经用户确认系统安装器。

### 常见问题

**`radmusic_server` 双击或从命令行启动后没有任何输出？**
项目放在 `G:` 等受限/网络盘符时可能直接退出。把可执行文件复制到本地盘（例如 `%LOCALAPPDATA%\RadMusic\`）再运行，并用 `--root`、`--web`、`--plugin-dir` 指向原来的数据与页面目录。

**端口被占用？**
换 `--port 8766`；同时注意插件端口（8848 / 8849 / 8850 / 8852）不要与其他程序冲突。

**页面能打开但没有声音 / 无法拖动进度？**
音频由 `GET /music/audio/{sha}` 提供，必须支持 `Range`。确认曲目已在 `tracks/` 落盘（未下载的在线曲目需要先取到播放地址）。

**「音源未就绪」？**
先看「设置 → 插件 → 运行依赖」的状态（缺 Python 时启动会弹窗引导一键下载，也可在卡片里安装 / 重新检测）；也可以确认 `python --version` 可用，手动跑 `python plugins/netease/main.py --port 8848` 看报错，或访问 `http://127.0.0.1:8848/health`。也可以在设置页关闭自动拉起后自行管理进程。

**桌面程序被 360 / 火绒拦截或删除？**
`radmusic_desktop.exe` / `radmusic_server.exe` 是新编译的未签名程序，部分安全软件会当成可疑文件。
在安全软件里把整个程序目录加入信任列表（或对弹窗选「允许」）即可；这不影响程序本身。
另外 WebView2 报 `0x800700AA` 时，多半是上一次的浏览器进程还没退干净 —— 新版会自动重试并换备用数据目录，
实在不行结束任务管理器里残留的 `msedgewebview2.exe`、或重启电脑后重试。

**导出 `.rsk` / `.rdl` 点保存就弹「你没有权限在此位置中保存文件」？**
这是程序的 Low 完整性标签在作祟（有些工作区 / 沙箱会让里面的 exe 继承 Low 标签，进程随之降权），
进程写不了系统的 `%USERPROFILE%\Downloads`。Chromium 遇到写不进去的下载目录时会先弹「另存为」，
而那个对话框也跑在降权进程里，挑哪个位置都会被系统拒绝，最后只剩这句提示。
新版桌面壳在页面加载前就改掉 WebView2 的默认下载目录（`ICoreWebView2Profile::DefaultDownloadFolderPath`）：
系统「下载」文件夹能写就照旧，写不了就换到 `<程序目录>\Downloads`（再不行 `%LOCALAPPDATA%\RadMusic\Downloads`），
于是下载直接落盘，连「另存为」都不弹。实际目录记在 `desktop.log`（`默认下载目录: …`）。
想彻底恢复系统默认目录，对程序目录里的 exe 跑一次 `icacls radmusic_desktop.exe /setintegritylevel Medium`
（安装包安装的版本会自动做这一步），下次启动会自动改回去。

**点了「打开所在文件夹」没反应？**
还是 Low 完整性标签：Windows 会拦下降权进程一切「唤出资源管理器」的请求 —— `explore` 直接返回
`SE_ERR_ACCESSDENIED`（ShellExecute 返回 5），`explorer /select` 则可能返回「成功」却只留下一个卡死的
`explorer.exe` 子进程，窗口永远不出现；Edge 下载面板里自带的「打开文件夹」也是同一个原因被拦下的。
新版服务端在动手之前先查自己的完整性级别（`process_is_low_integrity()`）：低权限时不调 ShellExecute，
直接返回明确原因（1011，`data` 里带 `path` / `folder` / `low_integrity`），前端弹窗把文件位置摆出来并支持
「复制路径」，粘贴到资源管理器地址栏即可；下载列表、导出结果弹窗、皮肤备份的「打开目录」都走同一套提示。
彻底修复仍然是给 exe 加回 Medium：在普通 PowerShell 里执行
`icacls radmusic_desktop.exe radmusic_server.exe /setintegritylevel Medium`，然后重启程序
（安装包安装的版本会自动做这一步）。

**改了前端没生效？**
前端是纯静态文件，刷新浏览器即可（静态响应带 `Cache-Control: no-cache`）。改了后端必须重新编译并重启进程。

**清理缓存会删掉我的歌吗？**
不会。清理只作用于 `cache/`；`tracks/`、`library/`、`mv/`、`presets/`、`logs/` 属于持久数据。

### 文档

| 文档 | 内容 |
| --- | --- |
| [`Readme.md`](Readme.md) | 安装、首次运行、更新与卸载、常见安装问题 |
| [`android/README.md`](android/README.md) | 安卓端构建、Java 插件、边到边显示、媒体通知与系统安装器 |
| [`api/Readme.md`](api/Readme.md) | API 标准：`base.json` 与音质定义、加载/解密/歌词/SMTC/调音/下载/缓存/导入、接口定义、错误码、目录约定、插件标准、版本兼容 |
| [`api/IMPLEMENTATION.md`](api/IMPLEMENTATION.md) | C++ 实现说明：构建与测试、章节 → 代码映射、不可覆写保证、未实现项、版本兼容性 |
| [`plugins/netease/README.md`](plugins/netease/README.md) | 网易云插件：登录、op 列表、音质、风控与降级 |
| [`plugins/bilibili/README.md`](plugins/bilibili/README.md) | 哔哩哔哩插件：搜索、播放地址、MV、登录 |
| [`plugins/recommend/README.md`](plugins/recommend/README.md) | 智能推荐插件：每日推荐、漫游、相似、心情电台、偏好与反馈 |

### 规模

约 **10.8 万行**代码（C++ 核心与测试约 5.4 万行、`web/` 前端约 3.3 万行、`plugins/` Python 插件约 1.3 万行、安卓 Java 约 1.0 万行），无第三方运行时依赖。

### 许可证

本项目采用 **MITNC-1.1（MIT + No Capture License）**，属于 Source-Available（源代码可用）许可，非 OSI 开源许可。除 [`LICENSE`](LICENSE) 中定义的 Excluded Party 外，任何人均可免费使用、修改、分发与商用，但须保留版权声明与完整许可证条款，并遵守文本与数据挖掘权利保留等限制。许可证全文见仓库根目录的 [`LICENSE`](LICENSE)。

## 更新日志

### v0.22.0-canary（`canary` 频道 / prerelease）

v0.22.0-canary 是一次大版本预发布：**账号系统、局域网开放、跨设备听歌统计同步**三条主线落地，外加服务端并发重构、插件 SDK 2.0 与安卓桌面小部件，并修复一批播放 / 音源问题。此版本启用登录门：首次启动需注册本地账户（首个账户为所有者）。

- **账号系统**：本地账户（PBKDF2-HMAC-SHA256 密码摘要、角色 owner / admin / member、首个注册者为所有者）+ 启动登录门（未登录业务接口返回 `1051`，登录锁可开关）；会话持久化到 `accounts/sessions.json`，**本机会话永不失效、远程 30 天活跃窗口**，管理员可给单个会话指定固定失效日期或强制下线（`GET /music/accounts/sessions`、`set-expiry`、`revoke`）。插件账号改由宿主统一托管：凭据 AES-256-GCM 加密入库（`accounts/key.bin`），支持多账号、私有 / 共享访问权，插件调用时由宿主注入 `params._host_account`，插件层不再自行落 `cookie.txt`；首次注册自动把旧 `cookie.txt` 迁入宿主。曲库归属 `library/account.json`（owner / shared_with），未授权账户访问曲库类接口返回 `1053`。桌面壳顺手修复：登录锁开启后无令牌 `POST /music/shutdown` 被拦截导致无法优雅退出——`shutdown` 加入鉴权豁免。
- **局域网开放**：服务端新增第二监听 socket（默认 8766，`--lan-port / --lan-host / --no-lan`，配置热切换失败回滚），只提供 `/lan/v1/*`，`/music` 与静态页一律 403；局域网账号 / 访客 + 每账号访问范围（元数据 / 下载 / 歌词 / 封面 / 插件白名单），曲目下载流式发送并支持 Range 与 RFC5987 附件名；设备心跳 25 秒判离线，登录 / 插件 / 下载 / 设备记录落 `<root>/lan/`；客户端可连接其它 Rad Music 搜索曲库、下载导入本机、调用对方插件。前端新增「局域网」设置页。
- **跨设备听歌统计同步**：手机连接电脑后自动互推听歌报告。每台设备推送自己的「贡献账本」（days / tracks / artists / sources / recent，带 `device_id`），服务端按设备分桶幂等合并（`listen-stats.json`），返回合并全量供本地回填；`reset:true` 先移除该设备全部贡献。本机走 `/music/listen-stats/*`，远程走令牌鉴权 `/lan/v1/stats`，手机端经 `/music/lan/client/stats` 代理；统计页顶部有同步徽标与手动同步按钮。
- **运行依赖（Python 3）检测与自动安装**：启动探测 `python` → `python3` → `py -3` → `<root>/deps/python`，缺失时弹窗引导一键下载官方 embeddable 包（华为云 → python.org → npmmirror 多镜像分片下载，解压校验落 `deps/python`，无需管理员权限），就绪后自动拉起插件；安全软件拦截写出系统 DLL 同名文件时自动回退系统 `tar.exe` 解压；`GET /music/dependencies`、`POST /music/dependencies/{install,cancel,recheck}`。
- **服务端并发重构**：`HttpServer` 改为「accept 主线程 + worker 线程池（4–12）+ 单线程 core lane（独占 ApiDispatcher 与 idle_hook）」——音频流 / 静态文件在各自 worker 直接发送，不再整首缓冲阻塞单线程（歌单大曲库点播不再卡死）；`MetaCache` 加内存索引（sha / platform / path），不再每请求全盘扫描；新增音频路径缓存（`/music/load` 预填）；`MSG_NOSIGNAL` + `TCP_NODELAY` + 128KB 块。安卓端同步优化：封面下载改 2 线程池 + LRU 缓存上限 16、`PluginServer` 改 0–32 弹性线程池、Wi-Fi 锁用低延迟模式。
- **插件 SDK 2.0（radplugin）**：注册 op 只写业务函数（`@sdk.op("search")`，成功直接 return data、失败 `raise PluginApiError`），模块级一行调用宿主（`radplugin.notice / log / open / push / get / setting / request_permission / data_dir`），自带 `/health` `/request` `/dispatch` `/shutdown` 兼容旧宿主；`plugins/_sdk/README.md` + `selftest.py`（假宿主离线自检）。
- **安卓桌面小部件**：新增 PlaybackWidget（封面 192px 圆角图、曲目信息、上一首 / 播放暂停 / 下一首），2 秒节流、息屏不刷、封面单线程 IO 落盘 + SharedPreferences 快照；按钮经 `getForegroundService` PendingIntent 直达 PlaybackService。
- **播放与音源修复**：系统媒体面板切歌误变暂停（`player.wantPlaying` + 安卓 NEXT/PREV 先置 playing + 唤醒锁延迟释放 + `AbortError` 重试）；安卓音质声明改 v3 detail 真实数据（Hi-Res / 杜比不再虚标），`/music/load` 后按最高可播档二次取 URL；歌手页歌曲翻页补全（网易云 `artist_songs_page`、B 站 up 投稿翻页，前端「加载更多 / 全部加载 / 热门↔最新」）；gapless 切歌顿挫（先 `play()` 再渲染、旧元素延迟销毁、预取命中直接接力）；网易云插件在宿主托管模式下扫码登录后凭据回传链路修复。
- **格式转换修复**：Hi-Res（>48kHz）转 OGG / WMA 失败——libvorbis 码率模式与 wmav2 硬上限 48kHz，现自动 `-ar 48000` 重采样；ffmpeg 面板 iframe 请求补 `X-Rad-Account-Token`（登录锁开启下面板不再「无响应」）。
- **桌面端体验**：WebView2 首帧暗色底 + 品牌 splash 消除白屏；首次启动 OOBE 欢迎引导（三步说明 → 注册 → 就绪）；登录会话持久化（重启免登录）。
- **许可证**：由 MIT 改为 **MITNC-1.1**（MIT + No Capture License，Source-Available，非 OSI 开源）。
- **版本号**：`version.hpp` / Makefile / CMakeLists 回落值统一为 `0.22.0-canary`（安卓 versionCode `2200050`；发布流水线仍以 tag 为准）。

### v0.21.2（`release` 频道 / 正式版）

- 启动自动检测更新：打开桌面 / 安卓应用自动检测，发现新版本弹窗提醒（支持稍后提醒 / 忽略此版本 / 查看更新）；修复与版本页自动检查的竞态。
- 安卓端更新：构建频道自动匹配、GitHub 不可达时自动回退 Gitee、原生弹窗提醒。
- 私人 FM 与听歌报告自动偏好：无限续播引擎、喜欢 / 不感兴趣、从听歌报告与最近播放推导口味。
- 网易云 / 哔哩哔哩播放记录上报（桌面 Python 插件与安卓内置插件同步支持）。
- 安卓端补齐网易云封面 / 扫码登录 / 手机号登录 / 播放上报，插件能力与桌面对齐。
- 发布说明新策略：新功能更新在前、关联 PR 引用随后、下载与选包提示在后（`release_notes.sh` 自动生成）。

### v0.21.1-dev（`dev` 频道 / prerelease）

- 私人 FM 页面与无限播放引擎、听歌报告自动偏好。
- 网易云 / 哔哩哔哩播放记录上报（桌面与安卓内置插件同步支持）。
- 安卓端补齐网易云封面 / 扫码 / 手机号登录 / 播放上报。
- 修复音源统计拆分、Dock 拖动抽搐与回弹重播；自动检查更新与 dev/canary 累积订阅档位。

### v0.21.0-canary.1（`canary` 频道 / prerelease）

- 三套组件主题（MD3 Expressive / Miuix / Fluent 2）前端重构。
- 主页双布局（规整 / 表现力 bento）、最近播放、听歌统计、明暗切换 Day-night 按钮。
- 插件侧栏动态入口、全部功能与插件独立页、严格返回层级 + 安卓预测返回。
- 竖屏 FlClash 风格悬浮 Dock（拖动预览切换、transform-only 动画）。

### v0.20.0（`release` 频道 / 正式版）

v0.20.0 建立在 v0.19.0 的插件框架（pluginapi / rdp 加密包 / 权限系统）之上，修掉两个会"丢东西"的问题：清缓存会把在线曲目从曲库永久抹掉，以及曲库封面既不自动抓、也不落盘。更新时选「正式版」频道即可收到。

- **曲库元数据搬出 cache（清缓存不再丢歌）**：`base.json` 原来在 `<root>/cache/meta`，和音频 / 流 / 歌词缓存同属「cache」。设置页「清理全部缓存」会按层清 cache，meta 层一并删除：本地曲目还能靠 `tracks/` 下的音频重建，**在线曲目连音频都在 CDN 上，只有这一份 base.json，一删就永久消失**。现在元数据放 `<root>/library/meta`，启动时自动把旧目录逐条迁过来（已存在的不覆盖、搬空才删旧目录、可重复执行）；`CacheManager` 对 `meta` 层的清理请求一律拒绝并计入 skipped，容量统计仍显示它的大小但不并入「缓存总占用」。数据管理分组同步收口：`library` 组不再删整个 `library/`（否则会连元数据一起带走），只列歌单 / 专辑 / 合并记录。
- **曲库封面自动补齐并落盘**：新增 `POST /music/library/covers`，扫描 `pic` 为空、仍是音源 CDN 远程地址、或本地 `covers/` 文件已丢失的条目，按批（默认 6、上限 20）下载或按「歌名 + 歌手」搜索后落成 `covers/<hash>.<ext>`，回写 `base.json` 并同步索引。曲库页加载完会静默分三轮批处理并就地换图 —— 封面从此走同源 `/music/cover/` 路由，不再每行现拉一次 CDN，也不受 Referer 校验（如 B 站 `i*.hdslb.com`）与弱网影响。
- **安卓播放进程优先级**：`WebView.setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, false)`（API 26+），页面切到后台时渲染进程不再被降级为 waived —— 音频解码与 WebAudio 线程抢不到 CPU 时的断续 / 爆音由此消除。
- **EQ 未启用时不再接管音频元素**：`ensureEqEngine()` 增加闸门，`enabled` 为假且处理图未建过时直接返回，`<audio>` 原生出声、不创建 `AudioContext`；页面回到前台时若图已挂在 EQ 上会 `resume()`，并补了后台音频诊断日志（`adb logcat -s chromium | grep RadMusicAudio`，可看缓冲余量 / readyState / context 状态）。
- **宿主插件面板按音源区分 Cookie 字段**：网易云显示 `MUSIC_U`、哔哩哔哩显示 `SESSDATA`，文案不再一律写 b 站；二维码内容同时认 `url` 与 `qr_url`。
- **版本号**：回落值统一为 `0.20.0`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `2000090`；发布流水线仍以 tag 为准）。

### v0.19.0（`release` 频道 / 正式版）

- **插件框架重构**：新增 `pluginapi` 回环服务（8730，token 鉴权 / 注册 / DISPATCH）、`.rdp` 加密插件包（AES-256-GCM + PBKDF2）、三档权限系统与 Python 插件 SDK（`plugins/_sdk/radplugin.py`），五个内置插件迁到 `com.radmusic.*` 命名并补 `plugindefine.json`。
- **界面**：设置 / 插件页 MD3 重构，竖屏底部栏改为 Liquid Glass dock（磨砂玻璃 + 内外圆角同圆心）。

### v0.18.0-canary（`canary` 频道 / prerelease）

v0.18.0-canary 主打批量格式转换与歌单全量拉取。到「设置 → 版本」切到「金丝雀」频道即可收到预览包；正式版仍以 Releases 首页的 latest 为准。

- **新增格式转换页与 ffmpeg 功能插件**：`plugins/ffmpeg` 是带 `panel.html` 的独立 Python 进程（8852），宿主新增 `/music/convert/{status,formats,install,start,cancel,settings,open-dir}` 把曲目 `sha` 解析成本地路径后转发给插件。支持 MP3 / FLAC / WAV / M4A / AAC / OGG / Opus / WMA / ALAC / AIFF，可调码率、位深、采样率、声道、标签与封面、响度归一化，批次进度实时可查、可取消；ffmpeg 缺失时插件自动下载静态版，也可在设置里指定已有路径。
- **功能插件也能自动拉起**：`transport: "http"` + `endpoint` + `command` 的功能插件现在和播放源插件一样参与探活 / 自动启动，面板打开即是就绪后端；设置页给带面板的插件加了直达按钮，转码插件的面板直接嵌进「格式转换」页。
- **歌单不再被截断**：哔哩哔哩收藏夹 / UP 投稿 / 合集改为按页拉全量（20 / 50 / 100 条一页，带去重与防御上限），安卓网易云按 `trackIds` 分批补齐曲目详情，超过 1000 首的歌单也能拿全；`get_playlist` / `get_album` / `get_artist` 的插件 RPC 超时放宽到 180 秒。
- **「关于」页补充项目与开发者介绍**：新增项目定位 / 技术栈 / 仓库入口卡与开发者卡，外链统一走系统浏览器。
- **版本号**：回落值统一为 `0.18.0-canary`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1800050`；发布流水线仍以 tag 为准）。

### v0.17.4（`release` 频道 / 正式版）

v0.17.4 修复安卓皮肤包导入与系统媒体遥控的一批问题，重点是后台切歌没声音 / 不停旧歌、封面错位，以及移动端歌单详情排版。更新时选「正式版」频道即可收到。

- **皮肤包带封面、安卓能选到文件**：`.rsk` 新增 `cover.jpg`（加密包是 `cover.enc` + `cover_nonce`），封面不进签名，老包照旧可导入；导入时优先用包内封面，没有就从视频 / GIF 壁纸抓一帧补上，旧皮肤记录也会自动补缩略图。安卓上 `.rsk` / `.rlan` / `.rdmbak` / `.rdl` / `.rdm` 曾因 `accept` 被 Blink 过滤、file input 被 `display:none` 隐藏而一个文件都选不到，现在统一走 `openFilePicker()`、input 屏幕外 1px 渲染，系统选择器放开 `zip` / `json` / `octet-stream` 的 MIME 过滤；同时兼容 provider 不报文件大小，加 128 MB 上限和导入中提示。
- **系统媒体遥控不再吃掉指令**：歌词跳转改为双击；点播放 / 暂停键不再被外层误判成「点空白处」而切壁纸 / 歌词模式（改用 `composedPath()` 命中判断）；移动端播放页补队列按钮并修窄屏按钮重叠。Windows SMTC 与安卓 MediaSession 的命令先乐观翻状态再转页面，页面状态一变就主动推送，不再依赖会被后台节流的定时器。
- **后台切歌真正换歌出声**：解析新地址前先停旧音频，失败时清 src 并显示暂停；解析途中按暂停会记住意图、地址就绪后不抢播；音量淡入淡出从 `requestAnimationFrame` 改为定时器，页面在后台不再把音量卡在 0。安卓通知封面去掉会堵塞服务端的同步代理回落，失败缓存 5 分钟、通知按曲目信息去抖，后台不更新封面 / 壁纸 DOM。
- **快速连续切歌的图片 / 歌词不再错位**：通知封面先取缓存再写 metadata，背景代理回落的异步回调校验 `data-cover-key`，歌词与音质档位都用播放代号校验，晚到的旧请求不会再覆盖新歌。
- **歌单详情移动端排版**：头部改成 `.pl-hero` / `.pl-info` / `.pl-actions` 结构，窄屏操作按钮单独一行且不会把标题压成单字，320px 下封面与信息不再挤成两行。
- **版本号**：回落值统一为 `0.17.4`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1704090`；发布流水线仍以 tag 为准）。

> 本发版不含用户曲库与 cookie。

### v0.17.3（`release` 频道 / 正式版）

v0.17.3 是 rc1 的正式发布版：包含 `v0.17.2-rc1-dev` 的桌面更新安装修复，以及随后一批低权限环境、服务端稳定性、皮肤与音源 ID 修复。更新时选「正式版」频道即可收到。

- **桌面端更新显示安装向导**：外壳拉起安装包不再传静默开关，可改目录 / 看进度 / 取消；PowerShell 仅作旧版兜底，安装包的 `[Run]` 用 `icacls` 把两个 exe 抬回 Medium（详见下方 `v0.17.2-rc1-dev` 条目）。
- **低权限环境下导出与「打开所在文件夹」不再假装成功**：下载目录先探测可写性，不可写就回退到程序目录 / `%LOCALAPPDATA%` 并把真实路径回传页面；服务端先查完整性级别，低权限时不调 ShellExecute，直接返回原因与路径，前端新 `web/reveal.js` 统一弹窗并支持复制路径。排错说明见[常见问题](#常见问题)。
- **服务端不再泄漏监听 socket**：插件子进程继承句柄会让服务端退出后端口仍保持 LISTENING，新实例永远连不上；Windows 改用 `SO_EXCLUSIVEADDRUSE` 排他绑定，监听与连接 socket 都清掉继承标志。
- **端口占用提示可操作**：监听失败时保留真实错误码（不被 `close_socket` 冲掉），并提示「可能还有另一个服务端或插件进程握着端口」。
- **清理残留 WebView2 进程**：关窗后异步退出的浏览器进程会锁住 `EBWebView/lockfile`，导致新实例报 `0x8000FFFF` 或弹出系统错误框；启动前按命令行中的用户数据目录精确识别（不误杀其他 WebView2 应用），先等其自行退出，超时才结束。
- **皮肤包可带走动态壁纸**：`.rsk` 现在把视频 / GIF 壁纸文件本身（≤ 64 MB）一起打包，导入时回传到本机曲库；以前只存地址，换设备后就是黑屏或加载失败的 `<video>`。包内另附一张封面截图（`cover.jpg`），导入方的皮肤卡不用再靠纯色渐变占位。
- **安卓视频壁纸兜底**：自动播放被系统拦下时等首次触摸补播，并把视频帧搬到 canvas 上屏；4K / HEVC 等解不出的情况在设置页给出「换 1080p H.264」提示。
- **歌手收藏与 ID 归一化**：前端、安卓端 B 站 / 网易云插件统一剥掉 `source_id` 的音源前缀，旧收藏自动修复去重；网易云 HTTP 200 但 `code >= 400` 不再被当成有效资料，避免歌手页退化成「未知歌手」空壳。
- **版本号**：回落值统一为 `0.17.3`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1703090`；发布流水线仍以 tag 为准）。

> 本发版不含用户曲库与 cookie。

### v0.17.2-rc1-dev（`dev` 频道 / prerelease）

- **桌面端更新不再静默安装**：外壳拉起安装包时不再传 `/VERYSILENT /SUPPRESSMSGBOXES /NOCANCEL /CLOSEAPPLICATIONS /FORCECLOSEAPPLICATIONS`，只保留 `/DIR=<安装目录> /LOG=<updates>\installer.log`，正常显示 Inno 安装向导（可以改目录、看进度、取消）；装完仍由安装包的 `[Run]` 项重新拉起程序。PowerShell 兜底脚本同步改成同样的参数。安装包仍会先复制到 `%LOCALAPPDATA%\RadMusic\updates` 再运行，避开低完整性目录。
- **安装包自动修正 exe 的完整性标签**：某些沙箱 / 受保护目录（例如 `G:\` 工作区）会让安装出来的文件继承 Low 标签，之后桌面壳被降权，暂存更新包时写 `%LOCALAPPDATA%` 会失败（Error 5）。安装程序的 `[Run]` 现在会在启动程序前用 `icacls` 把 `radmusic_desktop.exe` / `radmusic_server.exe` 抬回 Medium；普通目录里本来就是 Medium，属于无害的 no-op。
- **导出 `.rsk` 不再报「没有权限」**：根因是桌面壳从带 Low 完整性标签的目录启动时会被降权，写不了系统的 `%USERPROFILE%\Downloads`。Chromium 在下载目录不可写时会先弹「另存为」，而那个对话框同样跑在降权进程里，选哪个位置都被拒绝，于是只剩一句「你没有权限在此位置中保存文件」。现在外壳在页面加载前就用 `ICoreWebView2Profile::DefaultDownloadFolderPath` 把默认下载目录换成可写位置（系统「下载」能写就照旧；否则 `<程序目录>\Downloads` → `%LOCALAPPDATA%\RadMusic\Downloads`，并记进 `desktop.log`），下载直接落盘、不再弹对话框；用户以后修好完整性标签，下次启动会自动改回系统目录。另外仍保留 `ICoreWebView2_4::add_DownloadStarting` 作为兜底：万一目标目录临时变得不可写，就改存到同名不冲突的路径、把结果写日志并用 toast 回传页面（下载中断时也会把原因翻成中文）。
- **「打开所在文件夹」不再点了没反应**：同一个 Low 标签还会让资源管理器彻底打不开 —— `ShellExecute("explore")` 返回 `SE_ERR_ACCESSDENIED`，`explorer /select` 则可能返回「成功」而窗口永不出现（还会留下一个卡死的 `explorer.exe` 子进程），前端照着返回码弹「已打开」，用户看到的却是毫无反应。现在 `reveal_in_file_manager()` 先查进程完整性级别：低权限时不调 ShellExecute，直接返回明确原因（1011，`data` 里带 `path` / `folder` / `low_integrity`），前端（新 `web/reveal.js`）弹窗展示文件位置并支持「复制路径」，同时说明原因与 `icacls ... /setintegritylevel Medium` 的彻底修法；下载列表、导出结果弹窗、皮肤备份「打开目录」都统一走这里，`openBackupFolder()` 也不再拿「备份目录还没生成」糊弄真实失败。
- **版本号**：回落值统一为 `0.17.2-rc1-dev`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1702000`；发布流水线仍以 tag 为准）。

### v0.17.2-canary（`canary` 频道 / prerelease）

这一版修三件事：**桌面端更新「窗口关了、版本没变」**、**收藏歌手刷新后丢失**、**安卓端网易云歌手页资料空白**。

- **安装包改由桌面壳直接拉起，然后外壳才关闭自己**。以前是服务端起一个 PowerShell 脚本，等进程退出后再装——脚本是脱离父进程的定时任务，很容易被作业对象 / 安全软件 / 沙箱带走，日志停在一半、`apply.pending` 留着，版本自然不动。现在服务端只写 `updates/apply.pending`（`mode=installer`，含安装包路径）就退出；外壳的看门狗确认服务端已退干净后，用 `CreateProcess` 直接拉起 `*-setup.exe`（`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /FORCECLOSEAPPLICATIONS /DIR=<安装目录>`），写 `updates/apply.launched`，再关窗退出。
- **新旧外壳平滑过渡**：外壳启动时写 `updates/shell.launch` 能力标记，服务端还要用 `RadMusicDesktop_SingleInstance` 互斥体确认外壳此刻真的活着，避免上次残留的标记把更新交给死进程；服务端仍会照常准备 `apply_update.ps1` 兜底，但脚本看到 `apply.launched` 就直接退出，不会重复安装，12 秒内等不到才自己跑 setup。旧外壳（没有能力标记）依旧走脚本老路。外壳能接手时，PowerShell 启动失败也不再让更新判失败。
- **安装包先复制到 `%LOCALAPPDATA%\RadMusic\updates` 再运行**：从带「低完整性（Low）」标记的目录（沙箱 / 受保护工作区）启动安装程序会被 Windows 一起降权，连 `%TEMP%` 都写不了（Error 5 / 静默 exit 4）。复制到正常目录后新文件继承 Medium，安装程序能正常解压；复制失败才退回原路径。
- **不再「装完又装」**：外壳成功拉起安装包后写 `apply.launched`，下次启动看到它就把 `apply.pending` / 脚本 / 旧结果一起清掉，服务端的「续装」逻辑不会再对同一个包装第二遍；只有外壳没接住（崩溃 / 启动失败）时才留下标记，由脚本兜底。
- **独立的更新看门狗**：即使服务端不是外壳拉起的（用户先开了 `start_radmusic.bat`，外壳只是复用），更新时也能由外壳完成「拉起安装包 → 关闭自己」，不再依赖服务端进程的父子关系。
- **收藏歌手真正落盘**：`settings.json` 新增白名单字段 `favorite_artists`，按 `(platform, id)` 去重、限制 300 条与字段长度，随备份导出 / 导入迁移；前端收藏时同时保存 `avatar` / `pic` / `alias`，旧收藏在打开歌手页时自动补头像。此前这个字段会被设置白名单静默丢弃，表现为「收藏了但一刷新就没了」。
- **安卓端网易云歌手资料补全**：插件改走 `/api/v1/artist/{id}` 一次取回头像、别名、简介、专辑 / 单曲 / MV 数量与热门歌曲，失败才退回 `/api/artist/top/song`；封面统一升级 HTTPS，搜索列表也带上作品数量。歌手页和收藏列表不再整片空图。
- **版本号**：回落值统一为 `0.17.2-canary`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1702050`；发布流水线仍以 tag 为准）。

> 应用内「设置 → 版本」需要切到「金丝雀」频道才会收到这一版；本发版不含用户曲库与 cookie。

### v0.17.1（`release` 频道 / 正式版）

这一版两件事：**新增「备份与迁移」和安卓端 B 站扫码登录**，再把用户实际踩到的几个坑修完（桌面端更新装不上还反复重启、安卓封面空白、竖屏壁纸黑边、均衡器面板 404、网易云付费曲目报「不支持」、B 站默认播最低码率、安卓播放被音频焦点误暂停）。

- **新增「导入 / 导出用户数据」**（设置 → 数据 → 备份与迁移）：一个 `.rdmbak`（zip）装下可选的四类数据——**曲库信息**（曲目元数据 + 封面，不含音频）、**歌单与专辑**、**Cookie 登录态**、**应用设置**。导入是**合并**：曲目按 sha / (song,quality) 去重、同名歌单跳过、封面只补缺失、设置按字段合并，不会冲掉目标设备上的数据；导入前先 `dry_run` 预览「包里有什么」。安卓的 Cookie 原本存在壳的私有目录、服务端看不到，这一版把落点移进数据根 `plugin-cookies/`（旧目录首次启动自动迁移），导入后由 `RadMusicNative.reloadCookies()` 让 Java 插件立刻重读。接口：`POST /music/backup/export`、`POST /music/backup/import`（`?dry_run=1` 预览），音频迁移仍用「导出音频包 `.rdm`」。
- **安卓端 B 站扫码登录**：插件新增 `login_qr_start` / `login_qr_check` 两个能力，设置 → 插件 → 哔哩哔哩点「扫码登录」直接出二维码（内嵌零依赖 QR 编码器），手机 B 站 App 扫一下就把 Cookie 落到壳里，不用再手抄 `SESSDATA`；扫不动时下方仍保留 Cookie 表单。插件设置面板统一读 `cookie_present` / `cookie_masked`，与 Python 插件字段对齐。
- **B 站音轨选择**：以前直接取 `dash.audio[0]`，实测第一个常是 64K 档，会员用户也一直在听最低码率。现在没指定音质时挑**码率最高的常规音轨**，Hi-Res / 杜比（`dash.flac` / `dash.dolby`，多数 WebView 解不了 `ec-3` / `flac`）只在你明确要求时才选。
- **网易云「The element has no supported sources」**：旧实现拿不到播放地址时会把外链拼出来的 HTML 当音频交给前端，页面只剩一句英文报错，完全看不出是权限问题。现在带 Cookie 走 v1 接口，按「请求档位 → 逐级降级 → 再向上兜底」逐档尝试（`hires`/`lossless`/`exhigh`/`higher`/`standard` 全档位映射），一档都没拿到就把原因说清楚。
- **安卓播放被音频焦点互抢而自动暂停**：来电、通知音、其它 App 抢焦点后本机一直以为「仍持有焦点」，回来就停在暂停态。现在按 `AUDIOFOCUS_LOSS(_TRANSIENT)` 的实际状态重新申请并在获得焦点时恢复播放。
- **桌面端「点了安装更新却装不上、还会反复自动重启」**（真实事故）：下载更新包时文件名被固定拼成 `.zip`，`*-desktop-setup.exe` 下载后变成 `radmusic-vX-win64.zip`；`Start-Process` 只会把这个后缀交给系统「用压缩软件打开」，拿不到退出码，于是每次都判安装失败、保留 `apply.pending`，外壳看到标记就跟着退出 → 下次启动又续装同一个坏包，形成「启动 10 秒自动退出」的循环。现在：
  - 下载落盘沿用发布资源的**真实文件名**（安装包保持 `.exe`，归档保持 `.zip` / `.tar.gz`），非法字符替换成 `-`；
  - `apply_windows_installer()` 执行前校验必须是 `.exe`，不是就直接报「请重新下载」，不再盲跑；
  - 安装脚本对 `Start-Process` 的返回值判空（拿不到进程对象 = 没跑起来），退出码先落 `apply.last_result` 再决定是否删标记；
  - 启动续装时若标记里的「安装包」不是 `.exe`（旧版本留下的坏标记），直接清标记并提示重新下载，**不会再陷入无限重启**。
- **安卓端歌曲封面空白**：三层兜底。
  - `coverUrl()` 把网易云等 CDN 的 `http://` 封面统一升级成 `https://`（个别 ROM 的 WebView 会拦明文资源）；
  - 新增同源图片代理 `GET /music/img?u=`：服务端带正常 UA 取图、按魔数回正确的 `Content-Type`（并拒绝回环/内网地址、限制 12 MiB）；前端 `<img>` 直连失败时自动换代理重试一次，两次都失败才退回音符占位——以前是第一次失败就 `this.remove()`，一次网络抖动就让整行封面永久消失；
  - 安卓通知 / 锁屏 / 超级岛的大图改走 `fetchArtwork()`：带浏览器 UA 与 B 站 / 网易云 Referer、支持 `data:` 封面，直连失败再走本机 `/music/img` 代理。
- **竖屏壁纸「没铺满、dock 下面一条黑条」**：底部那条用来盖住滚动内容的实色/毛玻璃遮罩（`body::after`，高度 = 安全区 + tab bar + 播放栏，z-index 35）把屏幕最下方整片盖成了深色。现在 `html[data-bgimg="1"]` 时整层隐藏，壁纸一直铺到屏幕边缘，两块悬浮卡真正「浮」在壁纸上；没有壁纸时遮罩照旧生效（`.view` 的底部内边距比它更高，内容不会漏出来）。
- **调音插件（均衡器）在安卓上打不开面板**：插件目录只按**进程工作目录**解析，而桌面壳会把工作目录切到数据目录，那里往往残留一份「只有 `plugin.json`、没有 `panel.html`」的旧插件副本——插件列表里有「均衡器音效」，点「打开面板」却是 404。现在相对目录同时以**可执行文件所在目录**为基准解析并去重，面板文件缺失时退回同目录的 `panel.html` / `index.html`；安卓端同步插件清单时除了比对版本戳，还会核对目录树是否与 assets 一一对应，缺文件就强制重解压（旧版本只写了清单、戳却落下了）。均衡器面板补了窄屏布局（≤560 px 时 5 列两行），弹窗高度改成 `min(560px, 70vh)`，手机上不再挤出屏幕。
- **版本号**：回落值统一为 `0.17.1`（`version.hpp` / `Makefile`；发布流水线仍以 tag 为准）。

> 本版走 `release`（正式版）频道，应用内「设置 → 版本」保持默认即可收到；Gitee 镜像同步发同一批包。本发版不含用户曲库与 cookie。

### v0.16.0-canary（`canary` 频道 / prerelease）

这一版把三块「系统级」能力补齐——Windows SMTC、安卓媒体通知、真正出声的调音，顺手修掉安卓返回键卡启动页、竖屏壁纸黑边和插件弹控制台窗口。

- **桌面端接上 Windows SMTC**：任务栏缩略图、音量浮层、锁屏统一显示曲名 / 歌手 / 封面，上一首 / 播放 / 下一首可点，进度条可拖（松手回写播放器）。实现放在新增的 `desktop/smtc.cpp`，直接用 MinGW 自带的 WinRT ABI 头（`ISystemMediaTransportControlsInterop`），不引 C++/WinRT；播放状态由 `web/media.js` 每 700 ms 采样后经 `chrome.webview.postMessage` 上报，按钮事件再 `ExecuteScript` 回到 `RadMusicMedia.command()`，两端共用一套消息格式。
- **安卓接入 MediaSession + 媒体通知**：新增 `PlaybackService`（前台服务 `mediaPlayback` + MediaStyle 通知，带封面、进度与上一首 / 播放 / 下一首）和 `MediaBridge`（弱引用 WebView → `evaluateJavascript`）。锁屏、通知栏、蓝牙耳机与线控都能直接驱动网页播放器，另外处理了 AudioFocus 抢占与耳机拔出自动暂停；小米 HyperOS 的「超级岛」由系统按媒体通知自动上岛，不用私有字段。
- **调音从「只存参数」变成真的滤波**：10 段 EQ + 前置增益改由浏览器 Web Audio 实时处理（`window.radmusicEQ`），预设仍存服务端；EQ 状态另存一份 `localStorage`（`radmusic.eq`），服务端忙或连的是旧版电脑端时照样能调。调音面板改成纯 HTML 插件（`plugins/equalizer/`），随 APK 一起打包，手机上不再需要 Python。
- **搜索结果自动补海报**：新增 `POST /music/search/covers`。在线条目用给定 `url` 或插件的 `get_pic` 取图，落到 `covers/<hash>.<ext>`；本地条目按「歌名 + 歌手 + 时长」联网匹配（最多试 3 个源，时长差 > 15 s、歌手不符一律拒绝），命中才下载，**只读**、不写回元数据。前端只处理「整行都没封面」的卡片：在线行每批 8 条，本地行一次一首、每屏最多 3 首；远程图加载失败会让宿主下一份本地副本，仍失败才退回音符图标。
- **设置页竖屏改成「分类主页 + 子页」**：≤900 宽时先看到三组入口（个性化 / 内容与来源 / 系统），点进去是子页、左上角返回；新增「语言」「调音」两个入口，原来挤在一页里的十几块内容各归其位。
- **萌猫语重做**：规则表只做错别字与谐音（我→偶、是→系、非常→肥肠……），「喵」不再写进规则，改由 `.rlan` 新字段 `meow: {marker, before}` 在句读处统一补——只补在逗号 / 句号 / 问号 / 叹号 / 省略号 / 分号前或整句末尾，半句（以冒号、引号、括号收尾或括号未闭合）不补，纯英文与数字不补。词表缓存升到 v2，升级后自动重建，不会新旧行为混杂。
- **安卓返回键 / 侧滑不再卡在「正在启动」**：启动页与错误页改成原生覆盖层，不再用 `loadDataWithBaseURL` 压进 WebView 历史；返回统一走 `handleBack()`——覆盖层可见时两次返回退出，否则才 `goBack()`；切换服务器 / 重试后清空历史，退出后也不再碰已销毁的 WebView。
- **安卓全面屏（edge-to-edge）**：系统栏透明、内容延伸到状态栏与导航栏下方，栏高通过 `--safe-top` / `--safe-bottom` 喂给网页；键盘弹出时用 insets 给 WebView 垫 `padding-bottom`（edge-to-edge 下 `adjustResize` 失效）。
- **竖屏壁纸不再留黑边**：竖屏时 contain / center 一律按 cover 铺；`fill` / `center` 转成合法的 `background-size`（以前直接塞非法值，会被忽略并沿用旧值）；转屏只重算铺放方式，视频壁纸不会重头播。老皮肤包里 `bg_media` 停在 `video`、实际只有静态图时按图片处理，壁纸不再空白；竖屏底部悬浮卡圆角统一取皮肤 `--r-bar`。
- **插件在 Windows 上彻底后台运行**：`CREATE_NO_WINDOW` 与 `DETACHED_PROCESS` 同时传时前者会被忽略，于是每个插件都带出一个控制台窗口。现在只用 `CREATE_NO_WINDOW` + `SW_HIDE`，stdin 接 `NUL`、stdout / stderr 落到插件目录的 `stdout.log` / `stderr.log`，更新脚本同样隐藏；`start_radmusic.bat` 一并改成隐藏启动。
- **安卓语言跟随系统**：首次启动（还没手动设过语言）按系统语言自动选 en-US / en-GB / zh-TW；语言包优先从 APK assets 读，连的是旧版电脑端、`/langs/` 404 时仍能切换。
- **卡顿时不再整页转圈**：`api.js` 的 GET 加 12 s 超时，语言列表 2 s、调音页三个请求 2.5 s、内置语言包 1.2 s 上限，超时就用缓存 / 内置数据渲染。
- **版本号**：回落值统一为 `0.16.0-canary`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`，versionCode `1600050`；发布流水线仍以 tag 为准）。

> 应用内「设置 → 版本」需要切到 `金丝雀` 频道才会收到这一版；本发版不含用户曲库与 cookie。

### v0.15.1（`release` 频道 / latest，正式稳定版）

这一版把上一轮预览改动转为正式版：修掉「安卓端插件整体不可用」，并把更新流程按客户端拆开，服务端不再假装自己能更新一切。

- **安卓插件修好了**（三个都是真 bug）：
  - 「智能推荐」的 `plugin.json` 写成了 `"platforms": []`，而播放源插件必须声明平台，于是整条清单在加载时被校验拒收——发现页永远显示「推荐插件未连接」。现已改为 `["recommend"]`。
  - 插件清单只在 `web/` 版本号变化时才跟着重同步：前端没变、只改了 `plugin.json` 的升级，装完以后插件目录还是空的/旧的。现在前端包和插件清单各用一份内容摘要（`.web_version` / `.manifests_version`）独立比对，清单变了就一定重写，并顺手删掉已经不存在于 APK 里的插件目录。
  - 安卓侧的清单能力声明远少于 Java 实现：网易云只声明 7 个能力（实际可用 18 个）、哔哩哔哩 7 个（实际 17 个）。宿主按声明的能力路由，没声明的直接回 `1012 未声明 op`——歌单、专辑、歌手、MV、登录、设置这些功能在手机上点一下就是报错。现已按实现补齐；扫码 / 手机号登录仍未实现，因此**不**声明这三个 op（继续用 Cookie 登录）。
- **音频代理不再整个缓冲**：`/media` 转发 MV / 无损时，原来把上游响应整段读进 `ByteArrayOutputStream` 再写回，几百 MB 直接顶到手机内存上限。现在先写响应头（含 `Content-Range`）再用 64 KiB 缓冲流式转发，上游 4xx/5xx 回 502。
- **更新流程按客户端分三种形态**：`GET /music/update` 新增 `supported` / `mode` 两个字段（`self` / `external` / `manual`）。桌面端仍是原来的自更新；安卓是 `external`——服务端不装配 `UpdateService`，只回状态与版本信息，检查/下载/安装由壳程序负责；没有壳的宿主是 `manual`。没装配更新服务时不再返回 `1011` 让页面空白，而是 200 + `state: "unsupported"`。
- **安卓终于有应用内更新**：新增 `UpdateClient`（查 GitHub / Gitee Releases、按频道过滤、挑 `android-arm64.apk`、版本比较与服务端同语义），壳程序用系统 `DownloadManager` 下载，再经 `getUriForDownloadedFile` 交给系统安装器（不需要 FileProvider）；「设置 → 版本」在 `mode: external` 时换成「检查新版本 / 下载并安装 / 继续安装」按钮，并保留频道与下载源切换，进度与结果由壳回调 `window.RadMusicUpdate`。
- **安卓版本号可比较了**：`versionCode` 之前恒为 1，系统与任何工具都无法判断新旧。现在 `build_apk.sh` 按 `主*10000000 + 次*100000 + 修订*1000 + 通道位*10 + 预发布序号` 计算并注入（同时写进 `BuildConfigVersion.CODE` 和清单），`aapt2 link` 也带上 `--version-code`；新增 `REQUEST_INSTALL_PACKAGES` 权限。
- **客户端改用安装包更新（Windows 桌面端）**：以前桌面端拿的是 web 版归档 `-win64.zip`，里面没有 `radmusic_desktop.exe`——「更新」只换了服务端和前端，外壳永远升不上去。现在：
  - 发版多带一个 Inno Setup 安装包 `rad-music-v<版本>-win64-desktop-setup.exe`（`desktop/installer/radmusic.iss`，由 `desktop/build_installer.sh` 编译，CI 的 `desktop-win` job 负责装 Inno Setup 并校验产物存在）。
  - 挑包逻辑按安装目录判断形态：目录里有 `radmusic_desktop.exe` 就优先安装包，其次是旧的 `-win64-desktop.zip`，**绝不**退到 web 版归档；纯服务端仍吃 `-win64.zip`。`GET /music/update` 新增 `package`（`installer` / `archive`）与 `desktop_bundle` 两个字段，界面据此把按钮文案换成「下载安装包 / 安装并重启」。
  - 应用时不再解压：写 `updates/apply_update.ps1` 等旧进程退出，再以 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR=<安装目录>` 静默跑安装程序，装完由安装包的 `[Run]` 项重新拉起程序。安装包装到 `%LOCALAPPDATA%\Programs\RadMusic`（按用户、免 UAC），曲库 `radmusic-data` 就在旁边；卸载时问一句要不要连曲库一起删。
  - `updates/apply.pending` 现在记 `mode` 与安装包路径，续装直接重跑安装包（最多 2 次），超过后提示里直接给出安装包路径。
  - **安装包被安全软件拦下时自动降级**：安装脚本把安装程序的退出码写进 `updates/apply.last_result`；下次启动读到 `mode=installer` 且退出码非 0 就不再重试，而是清掉标记、把本次会话切成「免安装包覆盖」（`pick_release_asset(..., prefer_archive=true)`，挑包里 zip 排到安装包前面），状态里给出 `installer_blocked` 与一句人话提示。覆盖文件不会被拦，所以 360 环境下仍然能升上去。
  - 桌面壳新增服务端看门狗：自己拉起的服务端退出后，若存在未完成的更新标记就立刻跟着退出（否则窗口一直开着、exe 一直被锁，安装程序没法替换）；不是更新的退出则给新进程 3 秒，端口没回来才退。
- **退出程序时插件同步关闭**：插件是宿主用 `DETACHED_PROCESS` 拉起的独立进程，以前程序退出后它们继续挂在后台占内存、占端口（8848/8849/8850/8852），下次启动还得靠 ping 认领回来。现在：
  - 宿主记账两类插件：自己拉起的（保留进程句柄，退出时 `TerminateProcess` 兜底）和启动时 ping 到并认领的（`remember_adopted_plugin`）。
  - 退出路径（`/music/shutdown`、更新安装）统一调 `shutdown_plugin_processes()`：先给认领来的插件发 `POST /shutdown`，再给子进程 1.5 秒自然退出、超时强杀。**纯重启（数据迁移 / 设置页重启）不关插件**——新实例会认领它们，关了反而让新实例面对一个死掉的 endpoint。
  - 三个 Python 插件（netease / bilibili / recommend）都加了 `POST /shutdown`：回 200 后在后台线程调 `server.shutdown()` 正常收尾。
- **发布包补上两个插件**：`plugins/recommend`（智能推荐）与 `plugins/equalizer`（调音面板）以前只在本地 `build_desktop.sh` 里被收进目录，打包脚本 `package.sh` / `package_desktop_win.sh` 却只点名了 netease、bilibili —— 结果发行版里「歌曲推荐」和「调音面板」都是空入口。现在三个打包脚本统一按白名单（`main.py` / `plugin.json` / `README.md` / `preferences.json` / `panel.html`）收全部四个插件。
- **插件登录 / 设置页不再另开系统浏览器窗口**：以前点「打开登录页」是 `window.open(..., '_blank')`，桌面壳没人处理 `NewWindowRequested`，WebView2 就把它丢给默认浏览器 —— 关掉 Rad Music 之后浏览器里还留着一个插件窗口，而背后的插件进程已经跟着程序退出了，只剩一张死页面。现在：
  - 前端改成**应用内弹窗 + iframe**（`openPluginPage()`），关弹窗或关程序一起消失；插件页面里留了「在浏览器中打开」当退路（万一某天插件加了 `X-Frame-Options`）。实测网易云 `/login` 没有 `X-Frame-Options` / CSP，可以正常嵌。
  - 桌面壳补了 `NewWindowRequested` 处理器：凡是 `127.0.0.1` / `localhost` 的新窗口一律拦下并写日志，防止任何漏网的 `window.open` 再往系统浏览器甩窗口；外部链接（发布页等）仍然交给默认浏览器。
- **安装包支持中英双语、安装位置可改**：安装向导开头是「选择安装语言」（简体中文 / English，静默安装不弹、按系统语言自动匹配），界面与提示、桌面快捷方式任务、卸载时的「是否删曲库」提问都跟着切换。默认安装位置改用 `{autopf}\RadMusic` —— 普通权限下还是 `%LOCALAPPDATA%\Programs\RadMusic`，选「为所有用户安装」时自动变成 `Program Files`；**目录页始终显示**（`DisableDirPage=no`），可以装到任意盘任意目录，客户端自更新会沿用 `install_dir` 不变。中文语言文件取自 Inno Setup 6.7.4 官方仓库的 `Files/Languages/Unofficial/ChineseSimplified.isl`，放在 `desktop/installer/` 里随仓库走（Inno 6 本体不自带中文）。
- **多语言**：新增 `web/i18n.js` 与 `.rlan` 语言包机制，内置中文（简体 / 繁体）、英语（英国 / 美国）、中文（萌猫语）五套。
  - 界面文案以**中文原文为键**，靠 DOM 翻译层按文本节点替换，代码里不用写 `t('key')`；切语言整棵树重翻一遍并重渲染当前页（音质标签这类代码拼出来的文案也能跟着变）。
  - 语言包是 JSON，支持 `strings`（精确词条）、`patterns`（带 `{0}` 的句子）、`rules` + `rules_fallback`（逐句替换，萌猫语用）、`inherit`（继承只写差异，`en-GB` 继承 `en-US`）。
  - 设置页新增「语言」标签页：切换 / 导入（`.rlan`）/ 导出 / 删除；当前语言写进 `settings.json` 的 `language`，跨设备同步，另外在本机 `localStorage` 存一份词表缓存，刷新时不会先闪一帧中文。
  - 后端新增 `GET /music/langs`、`GET /music/langs/content?id=`、`POST /music/langs/import`、`POST /music/langs/remove`，导入的包落在数据目录 `langs/`；静态服务放行 `/langs/<name>.rlan` 一级子目录。
  - 繁中由 opencc（`s2twp`）从简体自动转换，萌猫语靠 70 条替换规则（单遍扫描、长规则优先），两者都随词表更新而重新生成。
  - 维护脚本在 `tools/i18n/`：`extract.py` 抽界面文案（自动合并相邻字面量、剥 HTML）、`build_packs.py` 编译五套包；未收录的句子回落中文，并支持按句兜底翻译。
- **版本号**：回落值统一为 `0.15.1`（`version.hpp` / `Makefile` / `CMakeLists.txt` / 安卓 `BuildConfigVersion`；发布流水线仍以 tag 为准）。

> 应用内「设置 → 版本」保持默认 `release` 频道即可收到这一版；GitHub 网络不通时可把下载源切到 **Gitee**。本发版不含用户曲库与 cookie。

### v0.14.1-dev.1（`dev` 频道 / prerelease）

本轮把「不依赖浏览器」的两端正式纳入发布：桌面端与安卓端的安装包从这一版起随 Release 一起提供。

- **桌面端（Windows）**：`rad-music-v0.14.1-dev.1-win64-desktop.zip` —— Win32 + WebView2 原生窗口壳，解压后双击 `radmusic_desktop.exe` 即用，不再需要手动开浏览器。壳会自动拉起同目录的 `radmusic_server.exe`、等端口就绪后打开界面；关窗时通过 `POST /music/shutdown` 优雅退出自己拉起的服务；重复双击只激活已有窗口；若 8765 上已有别的实例在跑则直接复用、退出时不动它。
- **安卓端**：`rad-music-v0.14.1-dev.1-android-arm64.apk` —— WebView 壳 + NDK 交叉编译的 arm64 服务端，一体两用：本机播放手机里的音乐，或填电脑的地址使用全部在线音源。安卓侧不装配 `UpdateService`（APK 更新交给系统安装器），默认数据根改由壳程序用 `--root` 显式传入，也不再尝试往只读的 `nativeLibraryDir` 写 `data_root.txt`。
- **服务端支持 `HEAD` 请求**：此前 `HEAD` 会掉进 JSON 路由，回一句「未知接口」，`<video>` / `<img>` 的探测、代理和下载工具因此把媒体地址判成坏资源。现在 `HEAD` 与 `GET` 走同一套路由，只保留响应头（`Content-Length` 仍是真实长度），body 在发送时截掉。
- **启动不再被插件拖住**：外部插件（Python 进程）的探活与拉起从 `server.start()` 之前挪到之后——原来每个起不来的插件要等好几秒，桌面壳和手机端会误判成「服务端启动失败」。现在先绑端口、界面可用，再补插件；探活超时从 600/500/800 ms 收到 150/150/200 ms，最坏只等 1 秒。
- **插件新增 `export_cookie`**：网易云与哔哩哔哩都支持导出当前生效的 Cookie 明文（含来源、条数、字段名、建议文件名），方便备份与换设备迁移。设置页对应新增导出面板，可直接复制或下载成 `*-cookie-YYYYMMDD-HHMM.txt`。
- **横竖屏切换的残留二级标签**：曲库页那套竖屏二级标签（曲库 / 歌单 / 专辑 / 歌手 / MV）在转回横屏时会以裸按钮留在页面顶部；现在 `.subnav` 桌面端默认隐藏，且 `renderNav` 会同步重绘子导航、隐藏时直接清空节点。
- **版本号**：回落值更新为 `0.14.1-dev.1`。

> 应用内「设置 → 版本」需要切到 `开发版` 频道才会收到这一版；本发版不含用户曲库与 cookie。

### v0.14.0-canary（`canary` 频道 / prerelease）

- **修复「安装更新后服务消失、版本没变」**：替换脚本原先作为服务端子进程启动，父进程退出时会被连带的作业一起杀掉，脚本刚写下 `start waitPid=…` 就没了，覆盖与重启都没发生。
  - 启动改三级：`CREATE_BREAKAWAY_FROM_JOB` → 经 WMI（`Win32_Process.Create`，父进程是 WmiPrvSE）→ 普通方式，尽量跳出作业；
  - 脚本改为 UTF-8 **带 BOM**（此前脚本里只要有中文，PowerShell 5.1 会按 ANSI 解码并把引号弄坏，脚本直接跑不起来），覆盖前比对 exe 大小，旧进程 90 秒不退就放弃覆盖（不再出现两个实例抢同一端口）；
  - 新增 `updates/apply.pending` 标记 + **下次启动自动续装**（最多 2 次，超限只提示不反复重启），设置页「版本」页会显示「上次更新没装完」的提示。

- **动态壁纸（GIF / MP4）**：自定义外观的壁纸不再只能是静态图，上传 GIF 或 MP4 即可当整页背景，并带「播放速度」滑杆（0.25×–4×，实时生效）。
  - 动态壁纸存在 `<曲库>/skins/wallpapers/`，前端只记 URL——几十 MB 的文件塞不进 `localStorage`；换图会自动删旧文件，目录最多留 8 份；
  - MP4/WebM 用 `<video>` + `playbackRate` 调速（原生解码，任意倍速不掉帧）；GIF 用 WebCodecs `ImageDecoder` 逐帧解码到 canvas，按「帧时长 ÷ 倍速」自己排时间轴（CSS 背景图改不了 GIF 帧间隔），内核没有 `ImageDecoder` 时退化为 `<img>` 原速播放；
  - 标签页切到后台自动暂停视频 / 停止 GIF 循环；「从背景取色」和皮肤缩略图会截当前一帧，动态壁纸也能参与取色；导出 `.rsk` 时把壁纸文件本身（≤ 64 MB）与一张封面截图一起打包。

### v0.13.2（`release` 频道 / latest）

相对 v0.13.1-dev 的增量，并将这一轮预览改动转为正式稳定版：

- **插件分类修正**：「智能推荐」插件不再被当成播放源——后端 `/music/quality` 只收录声明了音频能力的 Source 插件，前端用 `isAudioSourcePlugin()` / `pluginCategory()` 统一分类，搜索页音源筛选项、设置页「播放源」列表都不再出现 `recommend`；功能插件（均衡器）也不再显示删除按钮。
- **手机 / 平板竖屏导航（≤900px）**：改成三层结构——底部四个悬浮 tab（曲库 / 搜索 / 发现 / 设置）、曲库页顶部子标签（曲库 / 歌单 / 专辑 / 歌手 / MV）、顶栏右上角「更多」收纳下载 / 导入；播放栏浮在 tab bar 上方，两块圆角卡片间距与内容遮挡统一处理（含自定义外观、背景图、安全区）。桌面（>900px）布局完全不变。
- **手机竖屏适配**：顶栏两行可横滑、播放栏只留上一首 / 播放 / 下一首 / 展开、进度条变成顶部细线、曲目行精简信息、卡片两列、弹窗改底部弹出；顺带修掉导入页内联两列样式和设置页 tab 撑破容器两个真 bug。
- **曲库搜索中文输入法**：搜索时只重绘曲目列表、输入框节点常驻，配合 `compositionstart/end` 与 `isComposing` 保护，拼音组字不再被重绘打断；多选勾选状态在筛选后保持。
- **MV 播放清晰度切换**：MV 舞台新增清晰度菜单，B 站按 `qn` 重新解析并校验实际可用档位、网易云每档自带直链可零请求换源；切档保留播放进度与播放状态，偏好按片记忆（`localStorage`），不支持的档位给出中文提示。插件 `get_mv` 的 `resolutions` / `qn` 参数已补进 README。
- **版本号**：回落值更新为 `0.13.2`。

> 应用内「设置 → 版本」默认接收 `release` 频道更新；本发版不含用户曲库与 cookie。

### v0.13.1-dev（`dev` 频道 / prerelease）

- **皮肤管理**：主题栏里的「我的皮肤」卡片点一下即应用、右上角垃圾桶删除（二次确认）；改名 / 改署名 / 改备注（可顺带用当前外观覆盖）/ 单独导出都收进「皮肤与分享」的管理列表；另有「保存当前外观到皮肤栏」，随手把当前配色存成一张卡。
- **自动备份**：改动自定义外观后自动把当前外观打成 `.rsk` 落到 `<曲库>/skins/`（只留最近 12 份，外观没变不重复写），并提供「立即备份 / 恢复最近 / 打开目录」；恢复会连壁纸一起还原。
- **签名与加密（`.rsk`）**：`skin.json` 升到 v2，新增 `author`（署名）与 `signature`（名字 / 署名 / 主题 / 外观指纹的 SHA-256），导入时能发现「名字或外观被改过」；导出可填密码，整包用 AES-256-GCM（PBKDF2-HMAC-SHA256，15 万次迭代）加密，外观与壁纸各一份密文，导入时必须输入同一密码。旧的明文 `.rsk` 仍兼容。封面（`cover.jpg`，加密包里是 `cover.enc`）随包带走，老包没有封面时由导入方从壁纸截一帧补上。
- **署名与加密（`.rdm`）**：`base.json` 升到 v2，写入 `author` 与 `signature`（名字 / 署名 / 创建时间 / 曲目 sha 列表的 SHA-256）；导出弹窗多了「署名」「密码」，填了密码就把整个 `.rdm` 分块加密（`RDMENC1` 头 + 1 MiB AES-256-GCM 分块，内存占用恒定），导入侧遇到加密包会提示输入密码，结果回报作者与签名校验。
- **新接口**：`POST /music/skin/backup`（`.rsk` 原始字节落盘）、`GET /music/skin/backups`（列表 / 删除）、`GET /music/skin/backup?name=`（取回备份字节）。

### v0.13.0（`release` 频道 / latest）

相对 v0.12.2 的增量：

- **歌单分享（`.rdl`）**：歌单列表卡片右键 / 歌单详情页「分享」可导出 `.rdl`（JSON 封装：`format/version` 头 + 歌单元数据 + 曲目引用），几十 KB，方便发给别人；对方在「导入」页选择该文件即还原歌单（1430 首歌单约 600 KB，实测可直接往返）。
- **曲库导出（批量）**：曲库页新增「导出」按钮，按当前筛选 / 搜索结果批量导出，两种形态：
  - **常规音频文件**：落到 `<曲库>/exports/<名字>/`，文件名 `001 - 歌名 - 歌手.flac`，任何播放器可用；
  - **音频包 `.rdm`**：zip 封装 `base.json`（清单）+ `music/`（音频）+ `covers/`（封面），可整体迁移到另一台机器；
  - 导出只处理已落盘音频，在线曲目自动跳过并在结果里给出原因；同名导出不覆盖（自动加 `-2`）。
- **导入（`.rdl` / `.rdm` / 普通音频）**：新增 `POST /music/share/import`（原始字节，按扩展名分流）；`.rdm` 用**流式解压**（峰值内存与包体积无关，实测 168 MB 包 / 113 MB 浏览器上传均可），音频并入曲库后按清单 `sha` 匹配还原同名歌单，并把封面补进 `covers/`；坏包 / 坏 JSON / 版本过新一律 `1007` 报错。
- **配套能力**：`GET /music/share/download` 附件下载导出产物（中文名走 `filename*=UTF-8''`）；`archive` 模块新增 `write_zip`（stored、流式 CRC）与 `extract_zip_streamed`（分块解压）；「打开所在文件夹」复用 `POST /music/open-folder`。
- **Web UI**：曲库 / 歌单 / 导入三处入口（导出弹窗、分享菜单、导入卡片），导入页文件选择框同时接受音频与两种分享文件。
- **版本号**：回落值更新为 `0.13.0`。

> 导出产物统一保存在 `<曲库>/exports/`，不会写曲库以外的地方；导入只解压到 `<曲库>/cache/tmp/` 并在结束后清理。

### v0.12.2（`release` 频道 / latest）

相对 v0.12.1-canary 的增量，并将 v0.12.1-canary 预览功能转为正式稳定版：

- **歌单内搜索**：歌单详情页新增搜索栏，可按歌名 / 歌手 / 音源实时筛选曲目；带匹配计数（`匹配 N / 总数 首`）、清空按钮与输入防抖（80 ms，上千首大歌单不卡）；双击曲目直接播放；搜索状态下「播放全部」只播当前匹配结果（所见即所得）；移除 / 同步后保留关键词并原地重渲染。
- **歌单曲目平台显示**：未声明音源的曲目缺省记为 `local`，歌单列表与搜索不再出现空白平台。
- **Web UI 样式**：`styles.css` 新增 `.pl-toolbar`（歌单内搜索栏，比主搜索栏矮一档，避免压过头部信息）。
- **智能推荐**：`recommend/preferences.json` 补充 `recent_plays` 示例召回数据，规范化「最近播放」召回。
- **版本号**：回落值更新为 `0.12.2`。
- 随本版转为稳定可用的 v0.12.1-canary 能力：歌单导入接口、均衡器音效插件、插件面板托管、推荐 `excluded_platforms` 等。

> 应用内「设置 → 版本」默认接收 `release` 频道更新；本发版不含用户曲库与 cookie。

### v0.12.1-canary（`canary` 频道预览）

相对 v0.12.0 的增量：

- **歌单导入接口**：新增 `POST /music/playlist/import`，支持裸 ID、`netease:123` / `netease_playlist_123` 前缀，以及网易云分享链接（`music.163.com`、`y.music.163.com` 移动端）导入外部歌单；同一 `(platform, source_id)` 幂等刷新（返回 `existed=true`，语义等同 `sync`）。
- **均衡器音效插件**：新增 `equalizer.dsp` 功能插件（10 段 EQ / 音频 DSP），提供面板 UI（`panel.html`），由后端经 `/music/plugins/{id}/panel` 以 `text/html` 提供。
- **插件面板托管**：后端新增 `plugin_dirs` / `plugin_panel_content`，可按 `--plugin-dir` 定位并以 HTTP 提供功能插件面板文件。
- **智能推荐**：`preferences.json` 支持 `excluded_platforms`（默认排除 bilibili）与 `recent_plays`，用于「最近播放」召回与更精准的推荐。
- **Web UI**：设置页 / 播放页 / 视图更新，覆盖歌单导入、均衡器入口与最近播放等能力。
- API 文档（`api/Readme.md`）同步补充 `playlist_import` 规则 5。

> 注意：`canary` 为预览频道，稳定性不及正式版；应用内「版本」页可切换 `release` / `dev` / `canary` 频道接收对应更新。本发版不含用户曲库与 cookie。

> 简言之：保留版权声明与许可声明即可，软件按「原样」提供、不提供担保。

---

## English

**Rad Music** is a self-hostable music library that unifies **local files** and **online sources** behind one UI:

- A **dependency-free C++17 backend** (its own JSON / SHA-256 / AES-256-GCM / HTTP stack — no third-party libraries).
- A **framework-free static web UI** built with vanilla JS + ES Modules and Material Design 3 styling; playback uses the browser's native `<audio>` element.
- **Out-of-process source plugins** over local HTTP JSON-RPC. The repo ships three sources — **NetEase Cloud Music**, **Bilibili**, **Recommendation** — plus a function plugin for the EQ panel. Android uses built-in Java equivalents.

### Highlights

- **Five built-in languages** (Simplified / Traditional Chinese, UK / US English, and a "moe-cat" variant), switchable in Settings → Language. Language packs are plain JSON files with the `.rlan` extension that you can import, export and share; anything not covered falls back to Chinese.

- Multi-source library with automatic same-song folding; filter & sort by source, quality, title/artist/album/duration.
- Aggregated cross-source search with ±3s duration tolerance folding and pagination.
- HTML5 `<audio>` streaming with HTTP Range seek; quality selection; queue, prev/next, volume.
- Three-track lyrics (original / translation / romanization), synced on both the now-playing page and the mini-player.
- Reference-based playlists & albums (no audio duplication), atomic writes, idempotent dedupe.
- MV support, downloads with dedupe + verification, local import with tag parsing (ID3v2/FLAC/MP4/APE/WAV/Ogg).
- Tiered cache (meta/audio/stream/lyric/cover/tmp) with quotas and LRU eviction that never touches user data.
- 10-band EQ with presets, processed in real time by Web Audio (desktop and Android share the same chain).
- Auto-update from GitHub / Gitee Releases, with channel selection and multi-threaded download (1–16 threads).
- Windows SMTC integration (desktop shell, WinRT ABI): title/artist/cover, playback status, timeline and buttons.

### Quick start

```bash
cd api
mingw32-make            # build server + tests
# or: cmake -S . -B build-cmake && cmake --build build-cmake
cd ..
api/build/radmusic_server.exe --root api/radmusic-data --web web --port 8765 --plugin-dir plugins
```

Or grab a prebuilt package for **Windows x64 / Linux x86_64 / macOS arm64 + x86_64** from [Releases](https://github.com/zbl201054/rad-music/releases). Installation steps are in the [root README](Readme.md#english).

Open <http://127.0.0.1:8765/>. All endpoints return `{ "code": 0, "message": "ok", "data": {} }`; full API, error codes, and the plugin spec live in [`api/Readme.md`](api/Readme.md).

### License

Licensed under the **MITNC-1.1 (MIT + No Capture License)**, a source-available license (not OSI open source). See [`LICENSE`](LICENSE) for the full text.
