# Rad Music · Android 端

把同一个 Rad Music 装进手机：**C++17 服务端交叉编译成 arm64 可执行文件，随 APK 一起打包**，
界面仍然是仓库里那套 `web/`（同一份 HTML/JS/CSS，不做第二套 UI），用应用内的 WebView 加载
`127.0.0.1:8765`。所以它是一个装机即用的独立 App，不需要装浏览器、不需要手动开网页。

---

## 两种使用方式

启动后会让你选一次，之后随时可以在**通知栏的「切换服务器」**里改。

| 模式 | 曲库在哪 | 在线音源（网易云 / 哔哩哔哩） | 需要电脑 |
| --- | --- | --- | --- |
| **本机播放**（默认） | 手机内部存储 `…/files/radmusic-data/` | ✓ 可用（内置 Java 插件，见下） | 不需要 |
| **连接电脑** | 电脑上的曲库 | ✓ 完整可用（含登录、无损） | 需要，同一 Wi-Fi |

> 手机上跑不了 Python，所以桌面端的三个 Python 插件在这里换成了**三个内置的 Java 插件**：
> 以线程形式跑在 app 内，监听 `127.0.0.1:8848`（网易云）、`8849`（B 站）、`8850`（推荐），
> 仍然走「HTTP JSON-RPC」这套原有插件协议 —— 所以 C++ 服务端一行都没改。

### 三个插件的覆盖情况

| 插件 | op 数 | 说明 |
| --- | --- | --- |
| 哔哩哔哩 | 21/21 | 搜索、曲目、播放地址、音质、歌词、封面、歌单（收藏夹/UP 投稿/合集）、MV、UP 主搜索与主页、收藏夹列表、**扫码登录 / Cookie 登录**、**播放记录上报（历史记录）**、设置 |
| 网易云音乐 | 23/23 | 搜索（单曲/歌单/专辑/歌手/MV）、歌单与专辑详情、歌手热歌、MV、歌词、封面、**扫码登录 / 手机号登录 / Cookie 登录**、**播放记录上报（最近播放 + 听歌排行）**、设置 |
| 智能推荐 | 11/11 | 每日推荐、漫游、探索、相似、心情电台、推荐流、偏好读写、反馈、模式列表、设置 |

> ⚠️ 清单里的 `capabilities` 必须与 Java 实现一致：宿主**只按声明的能力路由**，没声明就回 `1012`，
> 声明了却没有实现则会多出一堆点了就报错的入口。`platforms` 对 `type: "source"` 是必填项，
> 漏写会让整条清单在加载时被校验拒收（推荐插件就踩过这个坑）。

两处与桌面版的实际差距：

1. **音质**：网易云用 Cookie 走明文 `player/url/v1` 接口（不需要 weapi/eapi 加密）：登录后能播放会员 / 付费曲目，
   音质按账号权益逐档尝试（标准 / 较高 / 极高 / 无损 / Hi-Res），未登录只有免费曲目；B 站 64/132/192K 可用，
   Hi-Res 与杜比需大会员。要完整的登录态与无损请优先用「连接电脑」模式。
2. **推荐打分**：桌面版有一套精细的相关度/新颖度打分，Android 版做了简化（源权重 + 关键词命中 + 去重），
   **模式与返回字段完全一致**，前端推荐页无需区分。

连接电脑时的用法：

1. 电脑上用 `radmusic_desktop.exe`（或原来的 `start_radmusic.bat`）启动；
2. 记下电脑的局域网 IP（`ipconfig` 里的 IPv4 地址）；
3. App 里选「连接电脑」，填 `192.168.x.x:8765`；
4. 如果连不上，先在手机浏览器打开这个地址确认能通 —— 多半是电脑防火墙挡了 8765 端口。

### 内置音源是怎么跑的

```
WebView ──> C++ 服务端(127.0.0.1:8765) ──HTTP JSON-RPC──> Java 插件(8848/8849) ──HTTPS──> 网易云 / B站
                    │                                              │
                    └──── /music/audio 音频流                        └── /media 代理（带 Referer，转发音频流）
```

- 插件清单 `plugin.json` 随 APK 打包（`assets/plugins/`），首次启动解压到 `<曲库>/plugins/`，
  服务端按原逻辑扫描、按 `endpoint` 探活；**升级时靠清单内容摘要判断要不要重写**
  （`<曲库>/plugins/.manifests_version`，与前端包用的 `.web_version` 各管各的）——
  只改 `plugin.json` 的发版也会重新同步，并顺手删掉已从 APK 移除的插件目录；
- 清单里**没有 `command`**，服务端不会尝试拉起子进程（手机上没有 `python`）；
- 网易云 / B 站的音频 CDN 会校验 Referer，所以播放地址指向插件的 `/media` 端点，
  由插件带 Referer 转发，并透传 `Range`（拖动进度条可用）。


---

## 构建

需要 JDK、Android SDK（platform 34 / build-tools 34 / NDK 26.1）。第一次构建会自动下载 R8。

```bash
cd android
./build_apk.sh                 # 完整构建（含交叉编译 C++ 服务端）
./build_apk.sh --skip-native   # 只改了 Java / 前端时，跳过原生编译，快很多
```

产物：`dist/android/radmusic-<版本>-arm64.apk`（约 3.4 MB）

脚本做的事：

1. 用 NDK 的 `aarch64-linux-android24-clang++` 把 `api/src/*.cpp` + `api/tools/radmusic_server.cpp`
   编成 `libradmusic_server.so`（静态链接 libc++，只依赖 libc/libm/libdl，16KB 页对齐）；
2. 把 `web/` 复制进 `assets/`，并写一个 `web_version.txt` 用于判断要不要重新解压；
3. 按版本号算 `versionCode`（`主*10000000 + 次*100000 + 修订*1000 + 通道位*10 + 预发布序号`，
   release=9 / canary=5 / 其它=0；序号取 tag 末尾的 `.N`），注入 `BuildConfigVersion.CODE`、
   临时清单的 `android:versionCode` 与 `aapt2 link --version-code`；
4. `aapt2` 编资源 → `javac` → `d8`（用独立的最新 R8，build-tools 自带的 8.2 在 JDK 21 上会崩）→ 组装；
4. `zipalign` + `apksigner`（调试签名，首次构建自动生成 `android/keystore/`）。

> APK 里刻意把可执行文件命名成 `lib…so` 并开启 `extractNativeLibs="true"`：
> Android 只允许从只读的 `nativeLibraryDir` 执行原生程序，App 私有目录在 Android 10+ 被 W^X 禁止 exec。

## 安装

```bash
adb install -r dist/android/radmusic-<版本>-arm64.apk
```

或者把 APK 传到手机上点开安装（需要允许「安装未知来源应用」）。

首次启动会请求两个权限：

- **通知**：前台服务常驻通知（Android 13+ 需要），不授予的话后台保活会差一些；
- **音乐和音频**：导入手机里的本地音乐时读取文件用。

---

## 实现要点

| 文件 | 职责 |
| --- | --- |
| `MainActivity.java` | WebView 外壳、启动 / 错误遮罩、模式选择、文件选择、下载、返回键、权限、更新桥（`RadMusicNative.update*`） |
| `LocalServer.java` | 拉起 / 停止原生服务端进程、解压 `assets/web` 与插件清单、端口探活、失败自诊断 |
| `ServerService.java` | 前台服务 + 常驻通知（带「切换服务器」入口），保证后台不被回收 |
| `PlaybackService.java` | 系统媒体服务：MediaSession + MediaStyle 媒体通知（锁屏 / 蓝牙按键 / 小米超级岛），封面、进度与播放控制 |
| `PlaybackWidget.java` / `PlaybackWidgetProvider.java` | 桌面小部件：正在播放的封面 / 歌名 / 进度条 + 上一首 / 播放暂停 / 下一首；按钮复用 `PlaybackService` 的指令链路 |
| `MediaBridge.java` | 系统按钮 → `window.RadMusicMedia.command(...)` 的窄桥（只持有 WebView 弱引用） |
| `UpdateClient.java` | 查 GitHub / Gitee Releases、版本比较、系统下载器下载 APK、拉起系统安装器 |

几个和桌面端不同的地方：

- **启动 / 错误遮罩必须是原生 View**（`loadingOverlay` / `errorOverlay`，代码里 `buildOverlays()` 搭的），
  **不要**图省事改成 `web.loadData` 一段 HTML：那张「正在启动 Rad Music…」会被 WebView 当成
  一次页面访问压进历史栈，用户从应用页面侧滑返回就退到它上面 —— 没有按钮、没有脚本，
  本地服务其实在后面跑着，界面却永远停住，只能杀进程。覆盖层不进历史，返回键才落得到
  「回退 / 两次退出」的正常分支；
- **数据目录**：`/data/user/0/com.radmusic.app/files/radmusic-data/`，卸载即清理，不需要存储权限；
- **日志**：`…/files/logs/server.log`，服务端 stdout/stderr 都重定向到这里；
- **服务端参数**：`--root <私有目录> --web <私有目录>/web --port 8765 --no-plugin-autostart --no-log-console`；
- **更新**：服务端在 Android 上不装配 `UpdateService`，`GET /music/update` 回 `mode: "external"` +
  `supported: false` 的状态（不再回 1011 让页面空白）。真正的流程在壳里：
  - 「设置 → 版本 → 检查新版本」→ `RadMusicNative.updateCheck(repo, gitee, channel, source)`
    → 后台线程请求 Releases（`UpdateClient.check`），挑 `…-android-arm64.apk`；
  - 「下载并安装」→ `updateInstall(url, name, version)` → 系统 `DownloadManager`（通知栏可见进度，
    壳内 600ms 轮询进度回推给页面）；
  - 下载完成自动 `updateInstallNow()` → 系统安装器覆盖安装（`REQUEST_INSTALL_PACKAGES` +
    `canRequestPackageInstalls()`，没授权就先弹「去设置」）。
  - 结果通过 `window.RadMusicUpdate.onCheckResult / onProgress / onDownloadDone` 回到页面；
    同一套「版本」页在 `mode: external` 时切换成这条链路。
- **版本比较**：`versionCode` 由 `build_apk.sh` 注入（`主*10000000+次*100000+修订*1000+通道位*10+序号`，
  例如 `0.14.1`=1401090、`0.14.1-canary.1`=1401051、`0.15.0-dev.1`=1500001），
  同签名可覆盖安装；回退到大版本号更低的包时系统会拦（这是 Android 的规则，不是 bug）；
- **「打开所在文件夹」**：Android 没有这个概念，接口返回不支持。

### 桌面小部件

长按桌面 → 小工具 / 桌面小部件 → 添加「Rad Music（正在播放）」：

- 显示封面缩略图、歌名、歌手、播放进度条，以及上一首 / 播放暂停 / 下一首三个按钮；
- 按钮的 PendingIntent 直接指向 `PlaybackService` 的 `play/pause/prev/next` action，和通知栏、
  锁屏按钮走同一条 `MediaBridge` 指令链路，点击后先本地翻转状态立即反馈，再由页面推回准确状态；
- 点小部件本体打开 App。没有播放曲目时显示「点按打开 Rad Music，开始播放」；
- 性能约定：只有换歌 / 播放状态 / 封面变化才完整重建 RemoteViews 并写入
  `SharedPreferences("radmusic_widget")`；纯进度变化 2 秒最多一次、息屏不刷、只用
  `partiallyUpdateAppWidget` 局部更新进度条；封面缩到 192px 圆角后跨进程传递（避免 Binder 上限），
  落盘到 `files/widget_cover.png` 由单独的守护线程 `widget-cover` 完成，服务被杀后重挂小部件仍能显示上次状态。

## 已知限制

1. **内置音源的能力边界**：网易云用 Cookie 走明文 `player/url/v1` 接口（不需要 weapi/eapi 加密），
   登录后能播放会员 / 付费曲目，音质按账号权益逐档尝试；未登录只有免费曲目（付费曲目会明确提示需要登录，
   不再把错误页当音频交给播放器）。B 站可拿 64K / 132K / 192K 三档，Hi-Res 与杜比需要大会员。
   想要最完整的登录态，请用「连接电脑」模式（电脑上跑的是完整 Python 插件）。
2. **后台播放**：WebView 的 `<audio>` 在 App 切后台时通常能继续播（已刻意不调 `web.onPause()`）。
   现在由 `PlaybackService` 提供 MediaSession + MediaStyle 媒体通知：锁屏、蓝牙耳机按键、通知栏
   和**小米 HyperOS 超级岛**都能看到曲目并控制播放；部分 ROM 仍可能在一段时间后冻结进程。
3. **划掉最近任务**会结束本地服务（音乐停止），这是当前的设计。
4. 只提供 **arm64-v8a**（近五年的手机都是这个架构；x86 设备与模拟器暂不支持）。
5. MV 播放能力取决于 WebView 内核，B 站 mp4 正常；部分 HLS 流可能不支持。
6. **语言**：内置语言包随 `web/langs/` 打包；首次启动会按系统语言自动选（英文系统 → English，
   繁体系统 → 繁體中文），设置页「语言」可随时改，导入的 `.rlan` 存在 `<曲库>/langs/`。
7. **调音**：10 段 EQ 由 Web Audio 实时处理；随 APK 一起带上了 `equalizer` 功能插件，
   「设置 → 调音 → 音效插件」里可以打开独立的均衡器面板（纯 HTML，不需要 Python）。
   面板文件随 APK 的 `assets/plugins/` 一起解压到 `<曲库>/plugins/`；同步时会核对目录树
   （不只是版本戳），清单在、`panel.html` 缺的旧残留会被重写，不会再出现「插件列表里有、
   点开面板 404」。面板在 ≤560 px 宽时是 5 列两行的窄屏布局。
8. **用户数据备份**：「设置 → 数据 → 备份与迁移」把曲库信息（含封面）/ 歌单专辑 / Cookie /
   设置打成 `.rdmbak`。本机模式的 Cookie 由 Java 插件自己保存，导出时经
   `RadMusicNative.readCookies()` 交给页面，导入后 `reloadCookies()` 让插件立刻重读；
   落点已从 `<files>/plugin-cookies/` 挪进 `<files>/radmusic-data/plugin-cookies/`（首次启动自动迁移），
   服务端才读得到。备份**不含音频文件**，音频迁移请用「导出音频包（.rdm）」。
9. 插件日志在 `…/files/logs/`（服务端）与 logcat 的 `RadMusicPlugin` tag（Java 插件）。


## 排错

**闪退 / 点按钮后自动退出**：App 会把未捕获异常写进 `…/files/logs/crash.log`，
下次打开时会弹窗把上次的堆栈贴出来 —— 截图即可反馈，不用连电脑。



启动失败时页面会直接显示**进程状态 + 服务端日志末尾**，不用连电脑。常见原因：

| 现象 | 原因 |
| --- | --- |
| 「服务进程：已退出（code=127）」 | 原生库不匹配（装了 x86 设备）或无法执行 |
| 「服务进程：运行中但端口未就绪」 | 数据目录不可写、端口被占用 |
| 页面能开但没声音 | 未授予音频权限、或曲目没有落盘（本机模式需先导入） |
| 连接电脑失败 | 不在同一 Wi-Fi、电脑防火墙、地址端口写错 |
