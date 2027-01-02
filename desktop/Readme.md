# Rad Music

> 自托管音乐库：本地文件 + 在线音源，一个界面统一播放。C++17 零依赖后端 + 无框架 Web UI + 独立音源插件。

[中文](#中文) · [English](#english)

<p align="center">
  <a href="https://github.com/zbl201054/rad-music/releases"><img alt="Release" src="https://img.shields.io/github/v/release/zbl201054/rad-music?label=release"></a>
  <a href="https://github.com/zbl201054/rad-music/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/zbl201054/rad-music"></a>
  <a href="https://github.com/zbl201054/rad-music/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/zbl201054/rad-music"></a>
  <a href="https://github.com/zbl201054/rad-music/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/zbl201054/rad-music/total"></a>
  <a href="https://github.com/zbl201054/rad-music/issues"><img alt="Issues" src="https://img.shields.io/github/issues/zbl201054/rad-music"></a>
  <a href="https://github.com/the-shop/mitnc/blob/v1.1/LICENSE"><img alt="License: MITNC-1.1" src="https://img.shields.io/badge/License-MITNC--1.1-red.svg"></a>
  <a href="https://github.com/zbl201054/rad-music/actions/workflows/build.yml"><img alt="CI Build" src="https://img.shields.io/github/actions/workflow/status/zbl201054/rad-music/build.yml?label=ci"></a>
</p>

**仓库地址**：[GitHub](https://github.com/zbl201054/rad-music) · [Gitee 镜像](https://gitee.com/bolin2010/rad-music)  
**当前发布**：`v0.21.2`（正式版）· `v0.22.0-canary`（金丝雀预览）

---

## 中文

### 目录

- [安装](#安装)
  - [Windows 桌面端（推荐）](#windows-桌面端推荐)
  - [Windows / Linux / macOS 网页版](#windows--linux--macos-网页版)
  - [Android](#android)
  - [从源码构建](#从源码构建)
- [首次运行](#首次运行)
- [更新与卸载](#更新与卸载)
- [常见问题](#常见问题)
- [技术文档目录](#技术文档目录)
- [许可证](#许可证)

### 安装

所有预编译包都在 [GitHub Releases](https://github.com/zbl201054/rad-music/releases/tag/v0.21.2)；GitHub 网络不通时可切到 [Gitee Releases](https://gitee.com/bolin2010/rad-music/releases)。同一个版本会同时发布桌面安装包、桌面免安装版、各平台网页版和安卓 APK。

#### Windows 桌面端（推荐）

适合想要「双击就用、有窗口、系统媒体控件」的用户。

1. 下载 `rad-music-v0.21.2-win64-desktop-setup.exe`。
2. 双击安装。安装向导可选简体中文 / English，安装位置可改，默认在 `%LOCALAPPDATA%\Programs\RadMusic`，普通权限安装不需要 UAC。
3. 安装完成后会自动启动 Rad Music；以后从开始菜单或桌面快捷方式打开即可。
4. 想收开发预览更新：进入 **设置 → 版本 → 频道**，选「开发版」（或「金丝雀」）。

安装程序未做代码签名，安全软件可能拦一次；选择允许，或把安装目录加入信任列表。旧版免安装用户也可以下载这个 setup.exe，把安装目录选成原目录来原地升级。

不想安装？下载 `*-win64-desktop.zip`，解压后双击 `radmusic_desktop.exe`。它会自动拉起同目录的服务端，关窗时一起退出。

#### Windows / Linux / macOS 网页版

适合只想跑一个服务端、用浏览器访问的用户。

| 平台 | 包 | 运行 |
| --- | --- | --- |
| Windows x64 | `*-win64.zip` | 解压后运行 `radmusic_server.exe` |
| Linux x86_64 | `*-linux-x86_64.tar.gz` | `tar -xzf` 后运行 `./radmusic_server` |
| macOS arm64 / x86_64 | `*-macos-arm64.tar.gz` / `*-macos-x86_64.tar.gz` | 同上，按芯片选包 |

然后打开 <http://127.0.0.1:8765/>。默认数据目录是运行目录下的 `radmusic-data/`，页面、API 和音频流都由同一个进程提供，不需要单独装 Web 服务器。

从仓库目录运行时会自动发现 `web/` 和 `plugins/`。如果把 `radmusic_server(.exe)` 复制到别处（例如 `%LOCALAPPDATA%\RadMusic\`），必须显式告诉它数据和页面在哪：

```bash
radmusic_server.exe \
  --root "G:\Rad music\api\radmusic-data" \
  --web  "G:\Rad music\web" \
  --plugin-dir "G:\Rad music\plugins"
```

`--plugin-dir` 不能省，否则在线音源不会加载。端口冲突时加 `--port 8766`。

#### Android

1. 下载 `*-android-arm64.apk` 并安装；系统会要求授予「安装未知应用」权限。
2. 应用内可以本机播放手机里的音乐，也可以填电脑地址连接局域网上的 Rad Music；后者需要在电脑端用 `--host 0.0.0.0` 启动服务端，**只在可信网络内这样做**，因为服务端没有鉴权。
3. APK 本机模式也带内置 Java 音源插件（网易云 / 哔哩哔哩 / 智能推荐），不需要 Python；连接电脑端时则复用电脑上的插件与 Cookie。

#### 从源码构建

需要 C++17 编译器、Make 或 CMake；在线音源与格式转换还需要 Python 3（只用标准库），转换功能另外需要 ffmpeg（没装时插件会自动下载）。

```bash
cd api
mingw32-make server          # Windows / MSYS2；生成 build/radmusic_server.exe
# 或：cmake -S . -B build-cmake && cmake --build build-cmake

# 回到仓库根目录运行
cd ..
api/build/radmusic_server.exe --root api/radmusic-data --web web --port 8765 --plugin-dir plugins
```

Linux / macOS 用 `make`/`cmake` 即可，产物名不带 `.exe`。改过 `.hpp` 后建议先 `mingw32-make clean`，避免旧目标文件与新类布局混链。

### 首次运行

1. 打开 <http://127.0.0.1:8765/>（桌面端会自动打开内嵌窗口）。
2. 进 **设置 → 音源** 看网易云 / 哔哩哔哩 / 智能推荐是否就绪；点「刷新音源信息」可重新探活。
3. 可选：网易云扫码登录可提升音质、解锁部分曲目；哔哩哔哩在插件设置里用扫码或 Cookie 登录。
4. 到 **搜索** 页跨音源找歌；到 **导入** 页扫描本地音乐入库。
5. 需要换格式（MP3 / FLAC / WAV / M4A …）就到 **格式转换** 页：勾选曲目、选格式与码率后批量转码。
   第一次使用会提示下载 ffmpeg（约 80 MB，自动解压到 `plugins/ffmpeg/bin/`）；已经装过 ffmpeg 的话也可以在插件设置里填路径。

本地曲目直接存在数据目录的 `tracks/`；在线曲目下载后才会落盘。清理缓存不会删除已入库音频。

### 更新与卸载

- **应用内更新**：**设置 → 版本**，先选频道（正式版 / 开发版 / 金丝雀），再检查更新。桌面端下载 `*-desktop-setup.exe` 后**显示安装向导**（可以改安装目录、看进度、取消），装完由安装包重新拉起程序；其它平台下载归档解压覆盖；安卓由系统在下载完成后提示安装。
- **同版本重装 / 降级**：版本页可展开发布列表，对任意版本点「安装此版本 / 回退到此版本 / 重装此版本」。
- **Windows 卸载**：通过安装包添加的「卸载 Rad Music」入口；安装时会询问是否一并删除曲库。免安装版直接删目录即可。
- **数据位置**：默认在安装目录旁的 `radmusic-data/`（桌面端）或服务端 `--root` 指定的目录。升级不会动曲库、设置和 Cookie。

> v0.21.2 包含：启动自动检测更新（桌面 / 安卓弹窗提醒，GitHub 不可达自动回退 Gitee）、私人 FM 与听歌报告自动偏好、网易云 / 哔哩哔哩播放记录上报、三套组件主题（MD3 Expressive / Miuix / Fluent 2）、主页双布局、最近播放、听歌统计与竖屏悬浮 Dock，以及 v0.20.0 的曲库封面自动补齐、清缓存不再丢歌。预览用户可切「金丝雀」频道尝鲜 v0.22.0-canary（账号系统 / 局域网开放 / 跨设备听歌统计同步）。

### 常见问题

**服务启动后没有输出、直接退出？**  
项目放在 `G:` 等受限目录时可能出现。把可执行文件复制到本地盘（如 `%LOCALAPPDATA%\RadMusic\`）再运行，并用 `--root`、`--web`、`--plugin-dir` 指回原目录。

**端口被占用？**  
换 `--port 8766`；插件默认用 8848 / 8849 / 8850 / 8852（格式转换），也别冲突。

**「音源未就绪」？**  
确认 `python --version` 可用；手动运行 `python plugins/netease/main.py --port 8848` 看报错，或访问 <http://127.0.0.1:8848/health>。

**安全软件拦截？**  
程序与安装包都未签名，把整个安装目录加入信任列表即可。

**页面能打开但没声音？**  
确认音频已落盘在 `tracks/`；未下载的在线曲目需要先解析播放地址。

更多排错步骤见 [技术文档 → 常见问题](Technical.md#常见问题)。

### 技术文档目录

安装之外的内容都在 [`Technical.md`](Technical.md)：

- [功能特性](Technical.md#功能特性) · [架构](Technical.md#架构) · [目录结构](Technical.md#目录结构)
- [从源码构建与运行细节](Technical.md#从源码构建与运行细节) · [命令行参数](Technical.md#命令行参数)
- [HTTP API](Technical.md#http-api) · [各客户端怎么更新](Technical.md#各客户端怎么更新)
- [数据目录与缓存设计](Technical.md#数据目录) · [多语言实现](Technical.md#多语言)
- [插件机制](Technical.md#插件机制) · [测试](Technical.md#测试)
- [已知限制](Technical.md#已知限制) · [常见问题](Technical.md#常见问题)
- [完整更新日志](Technical.md#更新日志) · [English technical notes](Technical.md#english)

### 许可证

[MITNC-1.1](https://github.com/the-shop/mitnc)（MIT + No Capture License，Source-Available，非 OSI 开源协议）。除许可证中定义的 Excluded Party 外，可自由使用、修改、分发与商用，须保留版权与许可声明。详见 [LICENSE](LICENSE)。

---

## English

Rad Music is a self-hostable music library that unifies local files and online sources in one UI.

- **Windows desktop (recommended)**: download `*-win64-desktop-setup.exe`, run it, and open Rad Music from the start menu. For dev preview builds, switch **Settings → Version → Channel** to Developer (or Canary).
- **Windows / Linux / macOS web**: unpack `*-win64.zip`, `*-linux-x86_64.tar.gz` or `*-macos-*.tar.gz`, run `radmusic_server(.exe)`, then open <http://127.0.0.1:8765/>.
- **Android**: install `*-android-arm64.apk`. Local mode ships built-in Java source plugins; connecting to a desktop service reuses its sources and cookies.
- **From source**: see [From source](#从源码构建) above, or read [Technical.md](Technical.md#从源码构建与运行细节).

Prebuilt packages: [GitHub Releases](https://github.com/zbl201054/rad-music/releases/tag/v0.21.2) · [Gitee mirror](https://gitee.com/bolin2010/rad-music/releases).  
Architecture, API, data format, plugins, tests and the full changelog live in [Technical.md](Technical.md).

Licensed under [MITNC-1.1](LICENSE) (MIT + No Capture License, source-available, not OSI open source).
