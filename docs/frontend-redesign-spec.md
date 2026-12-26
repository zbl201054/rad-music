# Rad Music 前端重构设计文档

> 版本：v1.1（定稿 · 已确认）　日期：2026-12-26　状态：**方案已确认，P0 基础模块已开工（旧界面未切换）**
> 范围：`web/` 全部界面层（外壳、导航、主页、播放器、各业务页、设置页、插件界面宿主）+ 配套的 `api/` 设置 / 插件清单扩展 + 安卓壳 `MainActivity.java` / `AndroidManifest.xml` 的返回手势改造。
> 关联规范：[MD3 知识库](../Android-MD3-Knowledge-main/AI-INSTRUCTIONS.md)、[Miuix 官方文档](https://compose-miuix-ui.github.io/miuix/zh_CN/)、[Fluent 2 设计系统](https://fluent2.microsoft.design/)。
> **决策记录**：用户已于 2026-12-26 确认 D1–D16 全部按推荐结论通过；其中 **D12 修订为「设置入口固定显示、不可隐藏」，其余导航按钮（含主页、插件入口）均可隐藏**。§13 补充问题一并按推荐 / 默认结论确认。**v1.1 增补 D17：任何插件（含内置 equalizer / ffmpeg / recommend）的侧边栏入口都由插件元数据 `sidebar` 动态生成，不写死在导航里；图标由插件提供（SVG / 图片），缺省用主题默认图标。**
> **v0.2 增补内容**（已并入本定稿）：① 新主页（曲库入口 / 今日推荐 / 歌手 / 搜索聚合）；② 侧边栏按钮可隐藏（设置除外）；③ 侧边栏的 Miuix 式形变动效；④ 主题切换过渡动画；⑤ 动效策略改为「形状平滑优先、默认少回弹」（`motion_character=smooth`）；⑥ 安卓预测返回（Predictive Back）与严格的返回层级，并修复现有返回 bug。

---

## 0. 已确认的 17 项决策（v1.1 定稿）

用户已于 2026-12-26 确认：D1–D16 全部按「推荐」通过；**D12 按用户意见修订：设置按钮固定显示、不可隐藏，其余侧边栏 / 底栏按钮全部可隐藏**；**v1.1 追加 D17（用户提出）：插件侧边栏按钮（含内置插件）不写死，按 `sidebar` 参数动态加入，图标由插件提供 SVG / icon，缺省用默认图标**。下表作为实施与验收的基线，不再逐项询问。

| # | 决策点 | 确认结论 | 备注 / 已否决的备选 |
|---|---|---|---|
| D1 | Miuix 玻璃用在哪些主题 | **只在 Miuix 主题**使用 Miuix Glass；MD3 主题用官方 tonal surface（MD3 没有玻璃材质）；Fluent 主题用官方 Solid / Mica / Acrylic / Smoke | 若三套主题都套 Miuix 玻璃，会同时违反 MD3 与 Fluent 官方材质规范，且 Fluent 的 Mica 语义（不透明、聚焦态）失效 |
| D2 | 侧边栏缩略形态 | 设置项 `sidebar_collapsed_style`：**跟随主题（默认）/ 仅图标 / 图标+文字**。默认值按各主题官方形态 | 强制「仅图标 / 图标+文字」时，三套主题各有部分场景属于**规范外扩展**（见 §8.3），需接受偏差说明 |
| D3 | 重构方式 | **渐进替换（Strangler）**：先立新设计系统与新外壳，旧页面暂挂载在新外壳里，按页迁移，最后删旧 CSS/JS | 一次性推倒重写：一致性最好，但 `views.js` 4,532 行 + `settings.js` 4,938 行同时重写，回归面过大 |
| D4 | 技术栈 | 继续**零构建原生 ES Modules + 轻量组件层 + CSS `@layer`**，不引入框架、不引入构建链 | 引入 React/Vue 需改 4 处部署与安卓资源流程，离线 WebView 无必要 |
| D5 | 自定义外观与严格规范的关系 | 严格遵循主题规范；「自定义外观」改为**自由皮肤模式**（默认只保留壁纸、强调色、玻璃开关，圆角只能选规范档位），任意数值作为「越界自定义」显式开启 | 完全保留现有任意圆角/颜色会破坏三套主题的形状与色彩规范 |
| D6 | 插件改组件的权限模型 | 新增 `ui_override` 权限；插件通过**声明式令牌 / 变体 / 插槽 / 沙箱渲染器**四级扩展改任意组件，宿主做契约校验与崩溃回退 | 直接允许插件注入全局 CSS/操作宿主 DOM：风险高、冲突不可控 |
| D7 | 导航目的地 | 一级目的地改为 **5 个**：**主页 / 曲库 / 搜索 / 发现 / 设置**（新增主页并作为默认首屏，`#home`）；次级入口（歌单 / 专辑 / 歌手 / MV / 下载 / 导入 / 转换）仍走曲库子标签、设置或「更多」；`nav_more` 保留 | MD3 NavigationBar 上限 5 项正好占满；若希望主页不占底栏，可改为「主页 + 4 个原一级项 = 6」，但移动端底栏会超限，需把其中一项降为二级 |
| D8 | Miuix 玻璃光学保真 | **动效 100% 按 `GlassMotion` 数值；光学用 CSS 分层 + 官方模糊半径 / 阴影 / 描边做基线，WebGL 折射作为可选增强** | Web 无 AGSL RuntimeShader，无法逐像素复刻折射；需确认可接受「动效完全一致、折射近似」 |
| D9 | 主题配色来源 | MD3：HCT 种子色生成 26 角色；Miuix：官方默认蓝 `#3482FF` / `#277AF7`（不跟随机种子色，可选项提供 Monet 取色）；Fluent：`brandWeb` 与中性色令牌 | 若要求三套主题共用同一「紫罗兰 / 深海 / 日落…」种子色，会偏离 Miuix / Fluent 默认视觉，只能算自定义皮肤 |
| D10 | Fluent 圆角取哪套值 | 实现取 **Fluent UI React v9 tokens**：2 / 4 / 6 / 8 / circular；同时保留站点设计稿的 8 / 12 档说明 | Fluent 2 设计站点 `shapes` 写 Large 8 / X-Large 12，而 v9 Web token 是 Large 6 / X-Large 8，两者不一致，必须二选一 |
| D11 | 动效性格（v0.2） | 新增 `motion_character`：默认 **`smooth`**（Apple 式平滑：默认无回弹，以**形状 / 容器平滑过渡**为主；MD3 改用官方 **Standard** scheme，Miuix 仅玻璃组件与手势保留官方 `GlassMotion`）；设置里可切 `expressive`（主题原生弹性） | 若坚持 MD3 Expressive 弹簧默认 + 所有弹层都弹，会与「少弹簧、多平滑」的诉求冲突；`expressive` 作为可选项保留 |
| D12 | 侧边栏按钮显隐（v0.2，**已修订**） | `nav_hidden[]`：除**设置固定显示、不可隐藏**外，其余侧边栏 / 底栏按钮（含主页、二级入口、插件入口）全部可隐藏；隐藏项仍可从「更多 → 全部功能」与 URL 进入；「更多」溢出按钮在有隐藏项时出现且不可隐藏 | 设置始终保留在导航中（桌面侧栏 / 移动 dock / Fluent 面板），不会出现无法进入设置的问题；隐藏「主页」时启动仍默认落主页 |
| D13 | 侧边栏动效（v0.2） | 三套主题的侧栏展开 / 缩略统一采用 **Miuix 式形变编排**（容器宽度 / 圆角 / 位置连续形变 + 行项错峰 + 指示器拖拽弹簧），但**时长 / 曲线按各主题取值**；Miuix 主题严格用官方 300ms 曲线与行弹簧数值 | 三套主题都硬套 Miuix 数值会破坏 MD3 / Fluent 的转场规范；统一的是编排，不是数值 |
| D14 | 主题切换过渡（v0.2） | 切换组件主题 / 明暗 / 强调色时播放 **快照交叉淡化 + 轻微形状收放**（View Transitions API，300–320ms 无回弹）；从主题卡片切换时用圆形揭示（从被点卡片位置扩散，约 420–480ms）；系统明暗自动切换只做交叉淡化 | 直接瞬时切换会闪一下混合样式；若不用 View Transitions 需接受简化遮罩淡出方案（见 §6.3.6） |
| D15 | 预测返回（v0.2） | 安卓端开启 `enableOnBackInvokedCallback=true`，API 33+ 注册 `OnBackInvokedCallback`，API 34+ 用 `OnBackAnimationCallback` 把手势进度传给前端做实时预览；API < 33 仍走 `onBackPressed → JS` 同一层级逻辑；浏览器 Back / Esc 复用同一 `BackController` | 不开启则 Android 13+ 无法做应用内预测返回预览，只能退回传统返回键行为 |
| D16 | 返回层级（v0.2） | 采用**严格返回栈**：浮层（LIFO，支持嵌套）→ 队列抽屉 → 全屏播放页 → MV 舞台 → 设置子页 → 详情页 → 一级页返回**主页** → 主页再返回才退出；一级 tab 切换不累积历史 | 维持现在的浏览器式 history 堆叠会出现「从搜索回曲库再回搜索…」的混乱，不符合手机端层级预期；需替换 `settings.js` 的 `mobileFromHome` 启发式与 `onBackPressed → web.goBack()` |
| D17 | 插件侧边栏入口与图标（v1.1，**用户提出**） | 侧边栏不写死任何插件按钮（包括随应用内置的 equalizer / ffmpeg / recommend / 安卓内置插件）；统一由 `GET /music/plugins` 返回的 `plugin.sidebar` 元数据生成：仅 `enabled !== false && sidebar.enabled === true` 才加入，按 `sidebar.order` 排序；标题取 `sidebar.title`（缺省回退插件 `name`）。图标解析顺序：`sidebar.icon_svg`（内联 SVG，消毒后可着色）→ `sidebar.icon`（包内文件，支持 .svg / 图片）→ 插件顶层 `icon` → 主题默认图标 `plugin` | 内置插件要出现在侧边栏也必须由自己的 `sidebar.enabled` 声明（如 ffmpeg 当前 `sidebar.enabled=false`，若需要「格式转换」入口就把其 manifest 改为 `true`，而不是在前端恢复硬编码）；旧 `NAV_ITEMS` 里的 `convert` 固定项与其他硬编码插件入口全部删除 |

---

## 1. 目标、范围与约束

### 1.1 目标

1. **三套完整组件主题**：`md3`（Material 3 Expressive）、`miuix`（Xiaomi HyperOS / Miuix）、`fluent`（Fluent 2 / WinUI 3）。切换主题后，**组件形态、颜色、字体、形状、动效、布局与交互细节全部随主题切换**，不是只换 CSS 变量。
2. **Miuix 玻璃控件**：凡玻璃表面（导航栏、侧边栏、顶栏按钮、弹窗、对话框、底部抽屉、播放栏、移动 dock、玻璃卡片）按 Miuix `miuix-glass` / `miuix-material` 的材质定义与 `GlassMotion` 动效实现。
3. **移动端 / 桌面端分别符合规范**：每套主题有自己的断点、导航形态、输入方式（触摸 / 鼠标 / 键盘）与无障碍要求。
4. **侧边栏可展开 / 缩略**，缩略形态可在设置中选择「仅图标」或「图标+文字」。
5. **每个组件都能被功能插件改变**：稳定组件 ID + 组件契约 + 四级扩展点 + 冲突与回退机制。
6. **保持现有能力不回退**：本地 / 在线音源、播放器、歌词、下载、导入、转换、歌单、备份、皮肤、i18n、安卓 / 桌面 / 浏览器三端壳。
7. **新增主页（Home）**（v0.2）：聚合「搜索入口 + 播放今日推荐（大卡）+ 曲库按钮 + 歌手」；为默认首屏与一级导航第一项。
8. **导航显隐（v0.2）**：设置内可逐个隐藏侧边栏 / 底栏按钮（**「设置」固定显示不可隐藏**，主页、二级入口、插件入口均可隐藏），并由「更多 → 全部功能」溢出兜底。
9. **插件侧边栏数据驱动（v1.1）**：任何插件（含内置插件）的侧边栏按钮都不写进宿主导航代码，只根据 `plugin.sidebar` 元数据生成；插件自带 SVG / 图片图标，没有则用主题默认图标（§9.5）。
9. **动效与形状（v0.2）**：默认平滑、无回弹，以形状 / 容器的平滑过渡为主；主题切换有专属过渡；侧栏形变参考 Miuix。
10. **返回体验（v0.2）**：手机端严格层级返回、浮层逐层退出、嵌套弹窗按 LIFO 关闭；安卓接入预测返回手势预览。

### 1.2 非目标（本次文档不决定）

- 不改后端业务逻辑、音频引擎、插件进程模型（只新增 UI 扩展所需的清单字段、设置项与静态资源路由）。
- 不引入联网字体 / CDN；所有图标与样式离线内嵌。
- 不重做 `.rdm` / `.rsk` 文件格式主体（仅 `.rsk` 皮肤 JSON 增加可选元数据与旧皮肤迁移）。
- 不做「非 Miuix 主题的折射 WebGL 着色器」（仅 Miuix 主题的玻璃引擎有可选的折射增强）。

### 1.3 硬约束

| 约束 | 说明 |
|---|---|
| 无构建链 | 前端由 `radmusic_server` 直接托管静态文件；安卓把 `web/` 打进 `assets/web/`；桌面 WebView2 复用同一目录。新增代码须为浏览器可直接执行的 ES Modules + CSS。 |
| 四处同步 | 改 `web/` 后必须同步 `web/`、`api/build/web/`、`desktop/web/`、`android/assets/web/`；本机验证还需同步 `%LOCALAPPDATA%\RadMusic\web\`（见既有约定）。 |
| 运行环境 | 现代 Chromium（桌面 WebView2、Android System WebView、桌面浏览器）。`backdrop-filter`、`:has()`、`color-mix()` 已有使用基础；`CSS linear()`、`View Transitions`、`corner-shape` 均需做特性检测降级。 |
| 输入与安全区 | 安卓壳通过行内变量注入 `--safe-top` / `--safe-bottom`；不得直接写 `env(safe-area-inset-*)`。 |
| 无外网依赖 | Android 360px 宽屏、离线可用、无网络字体；图标按主题打子集。 |
| 现有状态与接口 | `api.js`、`media.js`、`i18n.js`、`state`、路由 `#route/id/sub`、`navigate()` 等既有契约尽量保留；业务接口零改动。 |
| 安卓壳改动（v0.2） | 仅限返回手势：`MainActivity.java` 注册 `OnBackInvokedDispatcher` 回调、`AndroidManifest.xml` 开启 `enableOnBackInvokedCallback`、JS 桥新增 `RadMusicBack` / `setBackEnabled`。其余壳逻辑不动。 |
| 降级基线 | 不支持 View Transitions / `corner-shape` / `backdrop-filter` / 预测返回 API 的旧设备必须可用：分别退化为遮罩淡出 / 普通圆角 / 不透明表面 / 传统返回键 + 双击退出。 |

---

## 2. 规范来源与核验记录

> 所有数值均来自下列来源（读取日期 2026-12-26）。文档中凡属推断会显式标 **⚠️ 推断**。

### 2.1 Material Design 3 Expressive（以项目内知识库为准）

| 主题 | 采用文件 / 结论 |
|---|---|
| 动效 | `01-Foundations/motion.md`：新范式为**弹簧物理学**；Expressive / Standard 两 scheme；12 组 damping / stiffness 数值；转场仍用 legacy easing + duration；Web 曲线转换表。 |
| 形状 | `01-Foundations/shape-system.md`：10 档圆角 `0 / 4 / 8 / 12 / 16 / 20 / 28 / 32 / 48 / full`；按钮按下圆角变小；Shape morph 仅 Compose 可用，**Web 官方不可用**。 |
| 色彩 | `01-Foundations/color-system.md`：26 个标准角色、HCT、三档对比度、静态 / 动态取色；禁止 `on` 色混用等。 |
| 字体 | `01-Foundations/typography.md`：Baseline 15 档（表见 §5.1）；中文行高 ×1.07；Emphasized 15 档只变字重。 |
| 布局 | `01-Foundations/layout.md`：五档断点 600 / 840 / 1200 / 1600；边距 16dp（Compact）/ 24dp（Medium+）；固定窗格 360dp / 412dp。 |
| 桌面 | `01-Foundations/desktop.md`：多窗格、限宽、right-click、悬停 / 焦点、禁止把手机 UI 拉满。 |
| 导航 | `02-Components/navigation-rail.md`、`navigation-drawer.md`：Expressive 推荐 collapsed / expanded navigation rail；drawer 不再推荐；rail 3–7 个目的地；collapsed 不隐藏；展开宽度 220–360dp，collapsed 读图约 96dp（⚠️ 知识库标注为视觉判读）。 |
| 无障碍 | `01-Foundations/accessibility.md`：触控 48×48dp、间隔 8dp、正文 4.5:1 / 大字 3:1、图形 3:1、字体 200%。 |
| Compose 动画 | `03-Android-Compose/animations.md`：减少动态、性能（只动 transform / opacity）。 |

### 2.2 Miuix（官方文档 + 官方源码）

- 文档：`https://compose-miuix-ui.github.io/miuix/zh_CN/guide/glass`、`guide/material`、`components/glass` 及下列组件页：
  `glassnavigationbar`、`glassnavigationrail`、`glasspopup`、`glassdropdownpreference`、`glassdialog`、`glassbottomsheet`、`glasstransformpopup`、`glasstopappbar`、`glassiconbutton`、`glassfloatingactionbar`、`glassfloatingtoolbar`、`glasstabrow`、`glasscard`、`glasssearchoverlay`。
- 源码（`github.com/compose-miuix-ui/miuix`，`main`，Apache-2.0）：
  `GlassMotion.kt`、`GlassPress.kt`、`GlassMaterials.kt`、`GlassShadow.kt`、`GlassDefaults.kt`、`GlassNavigationRail.kt`、`NavigationRailInteraction.kt`、`Colors.kt`、`TextStyles.kt`。
- 平台前提：`miuix-glass` Android `minSdk 24`，玻璃效果依赖 `RuntimeShader`（Android 13+）；低于该版本退化为不透明 `containerColor`；`miuix-blur` 声明 `minSdk 33`（低版本跳过模糊层）。对应到 Web：**不支持 `backdrop-filter` 或用户关闭透明效果时，按官方语义退化为不透明容器色**。

### 2.3 Fluent 2 / Fluent UI React v9 / WinUI

- 设计站点：`fluent2.microsoft.design/motion`、`/material`、`/color`、`/typography`、`/shapes`、`/elevation`、`/layout`、`/accessibility`。
- 令牌源码：`github.com/microsoft/fluentui` → `packages/tokens/src/global/{curves,durations,brandColors}.ts`、`src/alias/{lightColor,darkColor}.ts`、`src/utils/createLightTheme.ts`。
- Windows / WinUI：`learn.microsoft.com/windows/apps/design/signature-experiences/motion`、`/materials`、`controls/navigationview`、`accessibility`。
- 发现的不一致：Fluent 2 站点 `shapes` 与 v9 token 圆角值不同（见 D10）；站点 Motion 未给逐组件映射表，组件时长需按 duration / curve 语义映射（本文给出的映射标 ⚠️ 推断）。

### 2.4 动效、形状与返回（v0.2 增补来源）

| 主题 | 结论 / 出处 |
|---|---|
| Apple 平滑动效（「少弹簧、多平滑」的依据） | SwiftUI `Animation` 文档：`smooth` 是**无回弹**的平滑弹簧，`bouncy` 回弹更强，`snappy` 回弹较小；`snappy(duration:extraBounce:)` 默认 `duration=0.5s`、`extraBounce=0.0`，文档注明基准 bounce 为 0.15；`smooth` 被 Apple 作为各平台默认动画风格（Meet with Apple 视频）。本文 `smooth` 性格即取「临界阻尼、无过冲、以形状 / 容器连续变化为主」。 |
| CSS 连续圆角 / 超椭圆 | Chrome / Edge **139+** 支持 `corner-shape: squircle` / `superellipse(k)`（边框、阴影、焦点环自动跟随形状）；Firefox / Safari 尚未支持。Chrome 147 起有 `border-shape`、135 起有 `shape()`。→ Web 实现**必须** `CSS.supports('corner-shape', 'squircle')` 渐进增强，不支持时退回普通圆角，不能依赖它撑布局。 |
| 安卓预测返回 | Android 13（API 33）引入 `OnBackInvokedCallback` / `OnBackInvokedDispatcher`；Android 14（API 34）增加 `OnBackAnimationCallback`（`onBackStarted` / `onBackProgressed` / `onBackInvoked` / `onBackCancelled`）与 `BackEvent`，可做手势进度预览。当前工程 `targetSdk=34`、`enableOnBackInvokedCallback="false"`，未接入。 |
| Miuix 返回语义 | 官方文档：`GlassDialog` / `GlassBottomSheet` 支持返回手势关闭（`onDismissRequest` 在完成返回手势时回调，`enableNestedScroll` 等参与）；`GlassPopup` / `GlassTransformPopup` 的返回处理依赖 `LocalNavigationEventDispatcherOwner`（没有时外部点击仍可关闭）；`GlassDropdownPopup`、`GlassNavigationRail` 折叠态拖拽选择均属可打断交互。→ 预测返回预览在 Miuix 主题下应驱动玻璃对话框 / 抽屉的遮罩与位移动画。 |

---

## 3. 现状评估（重构边界）

| 文件 | 体量 | 现状问题 | 重构处置 |
|---|---:|---|---|
| `web/styles.css` | 3,584 行 / 163 KB | 三套主题只有颜色变量差异；残留 v0.19 MD3 类名与竖屏 Liquid Glass 特例；玻璃用硬编码 `backdrop-filter blur(var(--dock-blur))`，靠选择器覆盖深浅色；大量 `@media (max-width: 900px)` 混在组件规则里 | 拆为 `styles/base.css`（reset / a11y / utilities）+ 三套主题包 `themes/*` + 组件 CSS；旧的 3,584 行在迁移完成后删除 |
| `web/app.js` | 3,825 行 | 外壳、状态、路由、播放器、EQ 音频图、弹窗、toast、contextMenu、i18n 全在一个文件；侧边栏只有「展开 / 折叠」两态 | 拆出 `core/`（store、router、player、audio-graph、platform、i18n）；外壳改由 `ui/layout` 驱动 |
| `web/views.js` | 4,532 行 | 每个页面拼 `innerHTML` 字符串，交互逻辑内联；与 MD3 类名强耦合 | 按页迁入 `screens/*`，使用组件层；迁移期间留在旧挂载点 |
| `web/settings.js` | 4,938 行 | 设置项用字符串拼接；`THEMES` / `TABS` / 外观 UI 写死；插件详情页逻辑与样式耦合 | 先迁设置页（它是所有控件的集合）；`TABS` 数据化 |
| `web/appearance.js` | 1,190 行 | 输出 `--c-*` 行内变量覆盖主题；任意颜色 / 圆角与三套规范冲突 | 降级为「自由皮肤」模块，只在自由模式下写变量；严格主题不读它 |
| `web/skins.js` / `skinbackup.js` / `skinfile.js` | 合计 ~1,100 行 | 皮肤与 `.rsk` 备份绑定旧外观 | 兼容读取旧皮肤；`.rsk` v2 增加 `ui_system` 字段 |
| 插件 UI | 仅 `ui.panel` / `ui.settings` / `ui.login` iframe + `menu.items` 占位 | 插件无法改任何宿主组件；`menu.items` 在部分宿主仍是 1054 | 新增 §9 组件扩展协议 |
| 侧边栏 | `sidebar_collapsed` 布尔 | 折叠后只剩图标且无文字选项；移动 dock 与桌面侧栏是两套硬编码 DOM | 统一 `AppShell` + 每主题导航渲染器，支持 `expanded / collapsed` 与 `auto / icon / icon_label` |
| 图标 | `icons.js` 单套自绘 SVG（约 50 个） | 三套主题共用一套图标 | 增加语义图标名 → 各主题图标集的映射，离线打包子集 |
| 启动首页（v0.2） | 默认路由 `library` | 没有主页；曲库 / 搜索 / 发现 / 设置 4 个一级入口 | 新增 `home` 屏幕与默认路由；主页聚合「搜索入口 + 今日推荐大卡 + 曲库按钮 + 歌手」 |
| 侧栏显隐（v0.2） | 仅有 `nav_more` 分组 | 不能逐个隐藏；设置与插件入口无法移出侧栏 | 新增 `nav_hidden[]`，**设置固定不可隐藏**，其余导航项逐个开关 + 重置；「更多 → 全部功能」兜底 |
| 插件侧边栏入口（v1.1） | `NAV_ITEMS` 写死了 `convert`（ffmpeg 功能），`equalizer` 等插件入口未由 `sidebar` 驱动；`sidebar.icon` 字段后端已解析但前端未消费 | 内置插件按钮被硬编码或完全不显示；插件无法通过 `sidebar` 自主决定是否加入侧边栏；无 `icon_svg` / 缺省图标规则 | 新增 `core/nav-model.js`：核心导航只保留宿主页面，所有插件入口由 `/music/plugins` 的 `sidebar` 动态生成（enabled / order / title）；图标按 `icon_svg → sidebar.icon → 顶层 icon → 默认图标` 解析并消毒 |
| 返回逻辑（v0.2，**现有 bug**） | `MainActivity.onBackPressed → handleBack()`：`web.canGoBack() ? web.goBack() : confirmExit()`；`enableOnBackInvokedCallback="false"` | ① 弹窗 / 右键菜单 / 队列抽屉 / 播放页 / MV 舞台 / 插件面板都是 DOM 状态、不在 history 里，按返回直接 `web.goBack()` 跳到上一路由甚至退出，**不会先关浮层**；② `openModal` 只有一个 `#modal` 槽，`confirmDialog` 覆盖前一个弹窗并触发其 `onClose`，**嵌套弹窗会同时关掉**；③ `settings.js` 用 `mobileFromHome` 启发式 + `history.back()`，深链 / 重渲染 / 子页切换后返回层级不稳定；④ `navigate()` 只 `replaceState`，设置子页 `/settings/<tab>` 却用 `location.hash` 推历史，两套历史模型混用；⑤ Escape 只处理画质菜单与播放页，弹窗 / 菜单 / MV 没有统一关闭；⑥ 安卓返回键不会产生 `Escape` 事件 | 新增 `core/back.js`（层级返回控制器）+ 浮层层栈 + 严格路由父子表；安卓接入预测返回（§8.6） |
| 动效现状（v0.2） | 现有 `styles.css` 以 `200–320ms cubic-bezier` 过渡与少量按压缩放为主；上一版方案（v0.1）则几乎全部走弹簧 | 缺少统一的「形状语言」：卡片 / 面板 / 弹层之间靠淡入淡出与缩放，没有共享容器形变；弹簧与缓动混用且无「何时该弹、何时该滑」的约束 | 新增 `motion_character=smooth` 默认策略与形状平滑过渡工具箱（§4.7、§7.3），弹簧只用于直接操作与主题强制场景 |

---

## 4. 目标架构

### 4.1 设计系统不是换肤，而是三套并行实现

轴拆分为 5 个独立维度，写在 `<html>` 上，避免正交组合失控：

| 属性 | 取值 | 作用 |
|---|---|---|
| `data-ui` | `md3` \| `miuix` \| `fluent` | 组件主题（形态 / 动效 / 布局 / 令牌体系 / 图标 / 字体栈） |
| `data-scheme` | `light` \| `dark` | 明暗方案（`auto` 由 `platform.js` 解析为实际值） |
| `data-platform` | `mobile` \| `desktop`（由壳与输入能力推断） | 平台交互、默认密度、桌面专属能力 |
| `data-glass` | `full` \| `reduced` \| `off` | 玻璃 / 透明效果能力降级（系统减少透明、低性能、用户关闭） |
| `data-motion` | `smooth` \| `expressive` \| `reduced` | 动效性格（v0.2）：默认 `smooth`；`expressive` 为主题原生弹性；系统 / 应用内「减少动态」→ `reduced` |

强调色 / 肤色与 `data-ui` 解耦：MD3 用 `--seed`，Fluent 用 `--brand-*` 阶梯，Miuix 默认走官方色；由主题管理器根据 `data-ui` 决定是否消费「强调色」设置。

### 4.2 目录结构（全部为原生静态文件，无打包）

```text
web/
  index.html                 # 只保留语义壳：<rad-app> + 启动脚本
  core/
    store.js                 # 可订阅状态树（替代散落的全局可变 state 写入）
    router.js                # #route/id/sub 解析、严格路由父子表、转场触发
    back.js                  # 【v0.2】BackController：层级返回栈 + 浮层层栈 + 历史同步
    nav-model.js             # 【v0.2】导航项模型：顺序、显隐（nav_hidden）、更多分组、溢出
    player.js                # 播放引擎（从 app.js 抽出，保持现有 audio/EQ 逻辑）
    platform.js              # 壳检测、宽度档、输入能力、减少动态/透明、性能档、返回桥能力
    theme-transition.js      # 【v0.2】ThemeTransition：View Transitions 快照 / 降级遮罩
    i18n.js                  # 现有 i18n 适配
    dom.js                   # h() / part() / 事件委托 / focus helpers
  ui/
    registry.js              # 组件注册表、组件契约、插件覆盖解析
    theme.js                 # ThemeManager：ui_system/scheme/platform/motion → 主题包 + 令牌写入
    motion.js                # 动效引擎：spring / smooth 求解、linear() 生成、WAAPI、减少动态降级
    shape.js                 # 【v0.2】形状平滑过渡工具：FLIP morphRect、morphRadius、共享元素、连续圆角检测
    surfaces.js              # 表面引擎：tonal / glass / mica / acrylic / smoke
    components/              # 无状态渲染函数 + 行为控制器（见 §6）
    layout/                  # AppShell、TopBar、NavHost（含溢出「全部功能」）、PlayerBar、PlayerPage、OverlayHost
    icons/                   # 语义图标名 → 各主题 SVG 子集
  themes/
    md3/    { tokens.css, components.css, motion.js, shape.css, icons.js, manifest.js }
    miuix/  { tokens.css, glass.css, components.css, motion.js, shape.css, icons.js, manifest.js }
    fluent/ { tokens.css, materials.css, components.css, motion.js, shape.css, icons.js, manifest.js }
  screens/                   # 迁移后的业务页（home.js 为 v0.2 新增主页）
  plugins/                   # plugin-ui-bridge.js、slot-host.js、renderer-sandbox.js
  styles/  { base.css, a11y.css, utilities.css, legacy-bridge.css(临时) }
```

> 不引入 React / Vue 的判断依据：现有三端直接托管静态目录、离线优先、资源极小；新架构用「模板函数 + 行为控制器 + 原生 Custom Element 包装复杂交互」即可，避免构建链和安卓资源管线的二次改造成本。

### 4.3 组件契约（插件扩展与跨主题一致性的基石）

每个组件在注册表中有一条契约，**三套主题实现同一契约**，插件也针对契约而不是针对某套主题的 DOM 改：

```js
registerComponent('player.bar', {
  parts: ['root', 'cover', 'meta', 'transport', 'progress', 'actions'],
  variants: ['glass', 'tonal', 'solid'],
  states: ['rest', 'hover', 'pressed', 'focused', 'playing', 'loading', 'disabled'],
  props: { compact: 'boolean', showActions: 'boolean', radius: 'token' },
  events: ['toggle-play', 'prev', 'next', 'seek', 'open-player', 'open-queue'],
  slots: { 'actions.start': {}, 'actions.end': {} },
  a11y: { rootRole: 'region', label: '正在播放' },
  // 【v0.2】返回与动效契约：所有可关闭浮层 / 全屏层必须声明，BackController 据此注册层与预测预览
  back: { layer: 'persistent', dismissible: true, preview: 'translate-down' },
  motion: { press: 'shrink-shape', enter: 'fade-rise', sharedElement: 'cover' },
  // 插件可按主题 / 明暗定制令牌，或在用户授权下提供 renderer
  tokens: ['--rad-player-bg', '--rad-player-height', '--rad-player-radius'],
});
```

DOM 统一带 `data-rad-comp="player.bar"` 与 `data-rad-part="transport"`，CSS 与插件样式只允许通过部件与令牌命中。主题实现放在各自 `themes/<id>/components.css` + `ui/components/<name>.js` 的布局渲染分支中。

### 4.4 CSS 分层

```css
@layer rad.reset, rad.tokens, rad.theme, rad.components, rad.plugin, rad.screens;
```

- `rad.tokens`：三套主题的原始令牌（MD3 `--md-sys-*`、Miuix `--miuix-*`、Fluent `--fluent-*`）。
- `rad.theme`：按 `html[data-ui="..."]` 注入的组件级令牌与 `@property` 动画值。
- `rad.components`：结构与状态。
- `rad.plugin`：插件令牌 / 样式覆盖，**始终在主题之后、页面样式之前**，保证可预测覆盖。
- 屏幕专属样式放 `rad.screens`；禁止组件样式写 `!important` 与内联 `style` 覆盖主题（现有 `settings.js` 大量内联样式迁移时清理）。

### 4.5 主题包接口（`manifest.js`）

```js
export default {
  id: 'miuix',
  nameKey: 'ui.theme.miuix',
  breakpoints: { medium: 600, expanded: 840, large: 1200, xl: 1600 },
  nav: { compact: 'nav-bar', wide: 'nav-rail', railWidth: 250, collapsed: 'capsule', barHeight: 54, homeDefault: true },
  tokens: { format: 'miuix', scheme: 'attr' },
  motion: { scheme: 'miuix-glass', reducedMotion: 'fade-only', smoothPolicy: 'glass-official+shape-smooth' },
  // 【v0.2】形状与主题切换：cornerShape 仅在浏览器支持时启用；themeSwitch 见 §6.3.6
  shape: { continuous: true, squircle: 'superellipse(2)', morph: ['card', 'button', 'sheet', 'indicator'] },
  themeSwitch: { mode: 'crossfade', duration: 300, revealDuration: 460, easing: 'smooth' },
  surfaces: { floating: 'glass', modal: 'glass', transient: 'glass', persistent: 'solid' },
  platform: {
    mobile: { dock: true, contextMenu: 'long-press' },
    desktop: { rail: 'overlay-over-content', contextMenu: 'right-click' }
  }
};
```

`ThemeManager.apply({ui_system, scheme, platform, glass, motion})` 负责：切 `data-*`、写 `--seed` / brand、通知已挂载组件重建（或增量切换 CSS 属性）；**主题切换通过 `ThemeTransition` 走快照过渡**（§6.3.6），不允许中间态混用两套类名。

### 4.6 组件渲染方式

- **简单组件**：`renderButton(props)` 返回 DOM 片段；所有文本走 `textContent` 或 `esc()`，禁止把外部数据直接拼进 `innerHTML`（旧代码常见）。
- **有状态交互组件**（Dialog、Popup、Sheet、Dropdown、Tabs、Slider、NavRail）：**控制器（状态机）+ 主题渲染器（DOM/CSS）**分离。控制器负责焦点陷阱、roving tabindex、Escape / 点击外部 / 安卓返回关闭、拖拽速度判定、手势打断与回弹；主题渲染器只负责结构与动画类。
- **复杂长列表**：沿用字符串模板 + 事件委托，但外层类名、部件属性与令牌必须来自契约；列表行结构迁入组件 `list.item`，不再每页各写一套。
- 现有 `document.addEventListener` 委托与 `eventHits()` 模式保留，避免重画 `innerHTML` 后事件目标丢失的旧坑。

### 4.7 动效性格与形状平滑过渡（v0.2）

**原则：默认少用弹簧、默认不回弹；「形状先变、内容后换」，更接近 Apple（SwiftUI `.smooth` 无回弹、`.snappy` 少量回弹、容器连续形变）的观感；只有「手指直接操作」与「主题规范强制」的场景保留弹簧。**

#### 4.7.1 两档动效性格（`settings.motion_character`）

| 性格 | 定位 | MD3 | Miuix | Fluent |
|---|---|---|---|---|
| `smooth`（**默认，推荐**） | 平滑、无过冲、形状过渡优先 | 使用官方 **Standard motion scheme**（spatial damping 0.9，仅极轻过冲；effects damping 1.0）+ 保留 Expressive 的颜色 / 字体 / 形状；页面转场走 legacy easing | 玻璃组件（侧栏 / 导航栏 / 弹窗 / 对话框 / 抽屉 / 按钮 / 顶栏）**保留官方 `GlassMotion` 数值**（D8 / D13）；非玻璃组件、卡片、页面转场用 smooth 曲线 | 原样使用 duration + curve 令牌（本就无回弹）；不引入弹簧 |
| `expressive`（可选） | 主题原生更有弹性 | 官方 Expressive scheme（damping 0.6 / 0.8） | `GlassMotion` + 可选的弹性放大（仍不改变官方默认值之外的令牌） | 不适用（Fluent 无弹簧规范），行为同 `smooth` |
| `reduced` | 系统 / 应用内减少动态 | 三主题统一：仅 ≤150ms 淡入淡出；禁用位移、缩放、形状变形、视差、玻璃形变 | 同左 | 同左 |

> 说明：MD3 官方允许在 `MotionScheme` 层替换为 Standard 或自建 custom scheme（M3 知识库「Level 2 自定义」），因此 `smooth` 下的 MD3 仍然完全合规；Miuix 的 `GlassMotion` 仍按源码逐值实现，仅把**非玻璃**的通用过渡收敛为平滑曲线。

#### 4.7.2 场景 → 动效手段

| 场景 | `smooth` 默认做法 | `expressive` / 原生 |
|---|---|---|
| 按下 / 选中 / hover / 开关 | 颜色 + 形状反馈：80–150ms 缓动；按钮按压缩放 0.97–0.98 或按规范圆角收缩，**不过冲** | 主题自带按压弹簧 / 状态层 |
| 直接操作（导航指示器、抽屉拖拽、侧栏拖拽、滑块） | **保留弹簧**（手速继承、可打断）；Miuix 保持官方 `navIndicator` 等数值 | 同左 + 更强回弹 |
| 弹窗 / 菜单 / 抽屉进出 | 淡入 + 轻微缩放（0.96 → 1，无回弹）+ 圆角插值；退出更快（约为进入 70%） | Miuix `GlassMotion` / MD3 fast spatial / Fluent tokens |
| 容器 / 页面转场（卡片 → 详情、Hero → 播放页、设置分类 → 子页） | **共享容器形变（FLIP）+ 内容交叉淡化**，300–420ms smooth；不做整屏弹跳 | 同左，形状弹簧按主题 |
| 主题切换 | 快照交叉淡化 + 轻微形状收放 / 圆形揭示（§6.3.6） | 同左（主题切换始终用 smooth，不随 `expressive` 回弹） |
| 数据变更（数字、进度、文字切换） | 80–150ms 淡入或交叉淡化；数字不做弹簧 | 同左 |

#### 4.7.3 形状平滑过渡工具箱（`ui/shape.js`）

1. **`morphRect(el, from, to, {radiusFrom, radiusTo})`**：FLIP 容器形变。先 `getBoundingClientRect()` 记录起点，终态布局完成后用 `transform: translate/scale` 反推起点，再以 WAAPI 动画到恒等变换；圆角用 `border-radius` 或 `clip-path: inset(... round ...)` 同步插值；内容用两层交叉淡化（旧内容 0–40% 淡出、新内容 30–100% 淡入，避免半透明叠字）。用途：Hero 卡 → 播放页、列表项 → 播放栏、按钮 → 弹出菜单、曲库卡 → 曲库页。
2. **`morphRadius(el, from, to)`**：圆角 / 连续角插值。用于底部抽屉随拖拽进度增圆角、卡片展开、按钮按压。Miuix 侧用 `smoothing=1` 的连续圆角；Chrome 139+ 可用 `corner-shape: squircle` / `superellipse(2)`（`CSS.supports('corner-shape', 'squircle')` 检测），不支持就退化为等半径普通圆角，**不强行用 SVG 伪造导致阴影 / 焦点环错位**。
3. **指示器胶囊拉伸**：Miuix 导航栏 / 胶囊用前缘（`navIndicator` 0.7 / 0.4s）与后缘（`navIndicatorTrail` 0.75 / 0.5s）两套弹簧；MD3 / Fluent 的选中指示器在 smooth 下用 200–250ms 曲线移动 + 宽 / 高形状插值，不做整条位移弹跳。
4. **共享元素**：播放页封面 / 专辑封面 / 歌手头像支持浏览器 View Transitions（`view-transition-name`）或 FLIP；不支持时淡入 + 同位置接管。
5. **进出场形状**：只对 `transform` / `opacity` / 圆角 / `clip-path` 做动画；长列表行**不做**整表错峰动画，只做 40ms 步进的少量首屏元素或不做。

#### 4.7.4 smooth 令牌（Web 实现）

| 令牌 | 值 | 说明 |
|---|---|---|
| `--rad-smooth-response` | `0.42s` | 临界阻尼弹簧（`damping=1.0`）的响应时间，等价近似 SwiftUI `.smooth` 的「无回弹平滑」 |
| `--rad-smooth-enter` | `320ms` | 进入 / 页面形变默认；大容器 380–420ms |
| `--rad-smooth-exit` | `220ms` | 退出默认（约为进入 70%） |
| `--rad-smooth-press` | `120ms` | 按压 / 状态反馈 |
| `--rad-ease-smooth` | `cubic-bezier(0.32, 0.72, 0, 1)` | ⚠️ 工程近似曲线（业界常用的 iOS 式减速曲线，**非 Apple 官方发布令牌**）；支持 `linear()` 时用临界阻尼弹簧采样曲线替代 |
| `--rad-ease-keep` | `cubic-bezier(0.25, 0, 0, 1)` | 可打断过渡的中间段 / 颜色状态层 |

> 实现上 `motion.js` 提供 `smooth({duration})`（`damping=1.0` 的弹簧求解）与 `spring({damping, response})` 两套；`smooth` 性格下除非契约明确标注 `gesture: true` 或 `themeRequired: true`，组件控制器不得调用带过冲的弹簧。

---

## 5. 三套主题规范落盘

### 5.1 Material 3 Expressive（`md3`）

#### 颜色与明暗
- 26 个标准角色 + `surfaceContainerLowest…Highest`；`outline` 只用于描边，不用于可点击边界定义。实现采用 **HCT 种子色生成 tonal palettes**：建议将 `material-color-utilities` 的 HCT 核心以纯 JS 子集形式内嵌（Apache-2.0，离线，体积约数十 KB），支持任意强调色；不再用 `color-mix` 近似。可选项：三档对比度（Standard / Medium / High）先只做 Standard，Medium/High 列入二期。
- 现有 `violet / ocean / sunset / forest / sakura / mono` 映射为 MD3 的 6 个种子色；`rainbow` 更改为动态更新 `--seed`（不再靠旧渐变覆盖），`custom` 使用强调色输入为种子。

#### 字体（Baseline 15 档，中文行高 ×1.07）
| 样式 | 字号 / 行高 | 字重 | 字距 |
|---|---|---|---|
| Display L / M / S | 57/64 · 45/52 · 36/44 | 400 | -0.25 / 0 / 0 |
| Headline L / M / S | 32/40 · 28/36 · 24/32 | 400 | 0 |
| Title L / M / S | 22/28 · 16/24 · 14/20 | 400 / 500 / 500 | 0 / 0.15 / 0.1 |
| Body L / M / S | 16/24 · 14/20 · 12/16 | 400 | 0.5 / 0.25 / 0.4 |
| Label L / M / S | 14/20 · 12/16 · 11/16 | 500 | 0.1 / 0.5 / 0.5 |

Emphasized 档仅字重提升（400→500、500/700→700），字号行高不变；只用于 Primary 按钮、选中列表项 / 菜单项、Badge、Extended FAB。字体栈 `Roboto` + 中文 `Noto Sans SC / Source Han Sans`，离线可用文泉驿或系统黑体兜底。Unicode / 语言高度按知识库只对中文行高 ×1.07，通过 `html[lang^="zh"]` 的令牌乘数实现。

#### 形状（十档）
`none 0 · xs 4 · s 8 · m 12 · l 16 · l+ 20 · xl 28 · xl+ 32 · xxl 48 · full`。组件默认：Card 12、Dialog 28、Bottom sheet 顶部 28、Chip 8、FAB 16（Expressive 可 28）、按钮 full（按压时圆角变小，按官方按钮档位：XS/S 12→8、M/L/XL 28→16，⚠️ 该按下态属官方组件表，Web 用 CSS 过渡模拟）。
**Web 限制**：`MaterialShapes` / shape morph 官方标注 Web 暂不可用 → 不实现 35 个形状库互变，只实现按钮按压圆角变化与加载指示器（Wavy / 形状 morph 仅在 Web 标注为近似）。

#### 动效（Expressive / Standard 两套官方 scheme；默认取 Standard，见 §4.7）
| 类别 | 速度 | Expressive dampingRatio / stiffness | Standard dampingRatio / stiffness（`smooth` 默认使用） |
|---|---|---:|---:|
| spatial | fast | 0.6 / 800 | 0.9 / 1400 |
| spatial | default | 0.8 / 380 | 0.9 / 700 |
| spatial | slow | 0.8 / 200 | 0.9 / 300 |
| effects | fast | 1.0 / 3800 | 1.0 / 3800 |
| effects | default | 1.0 / 1600 | 1.0 / 1600 |
| effects | slow | 1.0 / 800 | 1.0 / 800 |

- `spatial`：位移 / 旋转 / 尺寸 / 圆角（Expressive 允许过冲；Standard 仅极轻过冲）；`effects`：颜色 / 透明度（damping 恒为 1.0，禁止过冲）。
- `motion_character=smooth`（默认）→ `data-ui="md3"` 使用 **Standard** scheme，仅对直接操作保留 spatial 弹簧；`motion_character=expressive` → 使用下表 Expressive 值。两种都走 `MaterialExpressiveTheme` / 官方 MotionScheme 能力范围，不手写非规范弹簧。
- 页面 / 平台转场仍用 legacy easing + duration（官方明示目前未迁到弹簧）：进入 `emphasized.decelerate` / 大区 `emphasized`、退出 `emphasized.accelerate`；建议进入 400–500ms、退出 200–300ms；顶部级切换纯淡入淡出（Top-level），前进 / 后退滑动 + 淡入淡出，禁止 lateral 用于顶级导航。`smooth` 下的容器转场优先用 §4.7 的共享容器形变（按 M3 Container transform 的适用场景：浅层级、hero 元素），不叠加弹簧。
- 状态层：hover 8%、focus 10%、pressed 10%、dragged 16%（onSurface 叠层）。
- 减少动态：位移 / 缩放降级为细淡入淡出；禁用视差与形状变形；不以动画时长承载业务时序。

#### 桌面与自适应
断点 600 / 840 / 1200 / 1600：Compact 底部 NavigationBar（3–5 项）+ 二级 tabs；Medium 折叠 rail；Expanded / Large 展开 rail（220–360dp，取 256dp）；XL 可选第三窗格。桌面必须：右键菜单、hover 态、键盘焦点环、至少一种快捷键路径、底部面板改 side sheet / 菜单（不贴窗口底边）、单栏内容限宽（约 70 字符）。本项目一级目的地 **5 个**（v0.2：主页 / 曲库 / 搜索 / 发现 / 设置），正好落在 NavigationBar 上限 5 项与 rail 的 3–7 项范围内；歌单 / 专辑 / 歌手 / MV 作为曲库内二级 tabs，下载 / 导入 / 转换进设置或「更多」。

---

### 5.2 Miuix（`miuix`）

#### 颜色（`Colors.kt` 默认值，节选核心；完整 50 字段以源码为准）
| 字段 | 浅色 | 深色 |
|---|---|---|
| `primary` / `onPrimary` | `#3482FF` / `#FFFFFF` | `#277AF7` / `#FFFFFF` |
| `primaryContainer` / `onPrimaryContainer` | `#5D9BFF` / `#FFFFFF` | `#338FE4` / `#FFFFFF` |
| `background` / `onBackground` | `#FFFFFF` / `#000000` | `#242424` / `#E6FFFFFF` |
| `surface` / `onSurface` | `#F7F7F7` / `#000000` | `#000000` / `#F2F2F2` |
| `surfaceContainer` / `onSurfaceContainer` | `#FFFFFF` / `#000000` | `#242424` / `#E6FFFFFF` |
| `onSurfaceContainerVariant` | `#959595` | `#737373` |
| `surfaceContainerHigh` | `#F0F0F0` (`on`: `#A2A2A2`) | `#292929` (`on`: `#666666`) |
| `surfaceContainerHighest` | `#E8E8E8` (`on`: `#000000`) | `#2D2D2D` (`on`: `#E9E9E9`) |
| `secondary` / `secondaryContainer` | `#E6E6E6` / `#F0F0F0` | `#505050` / `#434343` |
| `tertiaryContainer` / `onTertiaryContainer` | `#EAF2FF` / `#3482FF` | `#2B3B54` / `#4788FF` |
| `outline` / `dividerLine` | `#D9D9D9` / `#E0E0E0` | `#404040` / `#393939` |
| `error` / `onError` | `#E94634` / `#FFFFFF` | `#F12522` / `#FFFFFF` |
| `windowDimming` | `#000000` 30% | `#000000` 60% |
| `onSurfaceSecondary` / `Summaries` / `Actions` | `#000` 80% / 60% / 40% | `#FFF` 80% / 50% / 40% |

Miuix 还提供 `ThemeController` 的 Monet 动态取色（System/Light/Dark + Monet…）。实现默认跟 `data-scheme` 用官方浅 / 深色表；若用户选「跟随强调色」则按 Monet 映射到 Miuix 字段（可选，非必需）。

#### 字体（`TextStyles.kt` 默认值）
| 样式 | 字号 | 字重 / 行高 | 用途 |
|---|---|---|---|
| `main` | 17 | 400 | 主文本 |
| `paragraph` | 17 | 400 / 1.2em | 段落 |
| `body1` / `body2` | 16 / 14 | 400 | 列表项 / 次级说明 |
| `button` | 17 | 400 | 按钮（含 GlassDialogButton，最小高 50dp） |
| `footnote1` / `footnote2` | 13 / 11 | 400 | 脚注 / 极小标注 |
| `headline1` / `headline2` | 17 / 16 | 400 | 小标题 |
| `subtitle` | 14 | **Bold** | 分组副标题 |
| `title1`–`title4` | 32 / 24 / 20 / 18 | 400 | 页面 / 区块标题 |

字体族沿用系统默认（HyperOS 为 MiSans）；Web 字体栈 `"MiSans", "HarmonyOS Sans SC", "Noto Sans SC", system-ui, sans-serif`，不内嵌字体文件。

#### 形状与阴影
- `GlassShape` 圆角每角可单独指定，支持百分比胶囊；默认圆角 **24dp**，`smoothing = 1`（连续圆角曲线，`0` 为普通圆角）；`GlassDefaults.Overspill = 3dp`（材质外扩后裁切）。
- 阴影（`GlassShadows`，色 `black 5%`，`dispersion 0.5`）：`Low` 半径 44 / y 0；`Regular` 64 / y 2；`High` 80 / y 4；`ExtraHigh` 96 / y 70（遮罩上对话框）；`Float` 24 / y 0（悬浮控件）。Web 用 `box-shadow` 近似（半径折算为 blur，按 `density / SourceDensity`，Web 上 1px≈1dp 取 1/3 缩放系数可配置）。
- 导航：`GlassNavigationBar` 胶囊最小高 **54dp**、图标 25dp、标签 11sp（字体缩放 ≥1.6 时 16sp）、内边距 6dp 垂直 / 8dp 水平、指示器上下内缩 3dp、左右外延 5dp；`GlassNavigationRail` 展开宽 **250dp**、左侧与底部边距 **12dp**、折叠胶囊高 **44dp**、胶囊顶部偏移 **4dp**，折叠态是**顶部居中的纯文字胶囊**，带展开开关，支持与导航栏相同的横向拖拽选择。
- `GlassIconButton`：圆形，直径 **44dp**，图标默认 28dp 画布；按下内容透明度 0.6、缩放见动效。

#### 玻璃材质（`GlassMaterials.kt`，核心）
| 材质 | 用途 | 模糊半径 | Light 层（颜色 / 混合） | Dark 层（颜色 / 混合） |
|---|---|---:|---|---|
| `puredThinGlass` | 悬浮栏、顶栏按钮、导航栏 / 侧栏、独立按钮 | 20dp | `#05000000` PlusDarker → `#99FFFFFF` SoftLight → `#66FFFFFF` HardLight | `#1A000000` PlusDarker → `#66565656` Luminosity → `#993F3F3F` Overlay |
| `popupViewGlass` | 弹窗菜单 | 60dp | `#05000000` PlusDarker → `#99FFFFFF` SoftLight → `#99FFFFFF` HardLight | `#1A000000` PlusDarker → `#996C6C6C` Luminosity → `#99060606` SoftLight |
| `dialogGlass` | 对话框、底部抽屉（与弹窗同材质） | 60dp | 同 `popupViewGlass` Light | 同 `popupViewGlass` Dark |
| `actionBarMask` | 顶栏遮罩带 | 40dp / 60dp | `#33F9F9F9` Overlay → `#B3FFFFFF` HardLight | `#75000000` ColorBurn → `#52000000` SrcOver |

- 其它常量：`NoiseCoefficient = 0.0045`（模糊抖动 / 颗粒，0 关闭）、`CornerRadius = 24dp`、`Smoothing = 1`、`SourceDensity = 3`。
- 采样规则（官方）：背景采样必须包含不透明背景、**排除玻璃表面自身**（避免自采样）；弹窗 / 对话框 / 抽屉还要排除自身遮罩；`backdrop = null` 时用不透明 `containerColor` 回退（浅色白，深色 `#2C2C2C`），同时保留描边与投影。
- 组件尺寸速查：`GlassPopup` 最小宽 200 / 最大宽 288 / 最大高 416 / 安全边距 12dp，行最小高 44dp，行水平内边距 20dp、垂直 10dp，按压高亮内缩 7dp、圆角 15dp，图标 24dp、勾 24dp、箭头 16dp，分割线 0.5dp、水平内缩 20dp、垂直间距 7.75dp；`GlassDialogButton` 圆角 16dp、最小高 50dp、内容水平内边距 24dp；`GlassBottomSheet` 顶角圆角、`dialogGlass`、渐进模糊带最大 32dp / 下探 24dp、标题栏按钮 44dp、拖拽关闭、嵌套滚动；`GlassTopAppBar` 标题模糊半径 8dp、按钮直径 44dp、按钮材质 `puredThinGlass`、Small 描边、按下内容 alpha 0.6、背景带向下延伸 10dp、渐变起始 `backgroundAlpha`。

#### 玻璃动效（`GlassMotion.kt` 原始数值）
弹簧在源码中以 `folmeSpring(damping, response)` 表示（`response` 单位秒）。Web 换算：`stiffness = (2π / response)²`（⚠️ 与 Compose `spring(dampingRatio, stiffness)` 等价写法；可在 `motion.js` 统一做转换并保留 response 可读性）。

| 令牌 / 场景 | damping | response(s) | 备注 |
|---|---:|---:|---|
| `pressDown` / `pressUp` | 0.99 / 0.99 | 0.15 / 0.30 | 按下缩放；缩放目标 = `max((短边 - 10dp)/短边, 0.9)` |
| `navIndicator`（前缘） / `navIndicatorTrail`（后缘） | 0.7 / 0.75 | 0.40 / 0.50 | 导航指示器拉伸胶囊，两缘不同弹簧 |
| `navDragFollow` | 1.0 | 0.15 | 拖拽时指示器跟手（临界阻尼） |
| `navPressEnter` / `navPressExit` | 1.0 / 0.95 | 0.20 / 0.35 | 导航项按压填充 |
| `navShowHide` | 1.0 | 0.30 | 导航栏显隐；隐藏缩放 0.6、隐藏模糊 18dp、再显示延迟 100ms |
| `navContent` | — | — | 颜色 / 内容过渡 `tween 150ms cubic-bezier(0.33,0,0.67,1)`；透明度不用弹簧 |
| `popupEnter` / `popupExit` | 0.8 / 0.95 | 0.28 / 0.20 | 弹窗缩放进入（`POPUP_ENTER_SCALE 0.2`），退出缩到 0.5 |
| `popupMorph`（几何） | 0.82 | 0.33 | 锚定菜单宽高纵横比一起弹簧；`fade` 进 200ms / 出 150ms；自身内容模糊 200ms |
| `transformBounds` 进 / 出 | 0.8 / 0.8 | 0.40 / 0.28 | `GlassTransformPopup` 从控件矩形长成面板；起始宽 15%、高/宽 0.2、圆角 4dp、模糊 40px → 0 |
| `transformCenter` 进 / 出 | 0.8 / 0.8 | 0.25 / 0.40 | 面板中心移动（比 bounds 更快到位） |
| `transformIconMaterial` / `transformContentMaterial` | — | — | 控件内容与面板内容各 80ms 线性，中间 50ms 间隔（方向互换）；模糊 50px |
| `arcBounds` 进 / 出 | 0.8 / 0.8 | 0.35 / 0.22 | 下拉菜单几何弧线；`arcPosition` 进 0.22 / 出 0.35（快慢互换形成弧线）；fade 进 50ms / 出 200ms；出向 30dp 模糊；起始宽 69% |
| `dialogEnter` / `dialogExit` | 0.95 / 0.95 | 0.35 / 0.15 | 对话框显隐；遮罩色 `#33000000` |
| `secondaryPopup` 进 / 出 | 0.95 / 0.95 | 0.35 / 0.20 | 二级菜单 |
| `barExpand` / `barCollapse` / `barTrack` | 1.0 | 0.30 / 0.15 / 0.60 | 顶栏大标题展开 / 收起 / 滚动跟随 |
| `scaleIn` / `scaleOut` | 0.6 / 0.75 | 0.35 / 0.20 | 通用缩放表面 |
| `fadeIn` / `fadeOut` | — | — | 80ms / 150ms 线性；透明度绝不使用弹簧 |
| 顶栏背景带淡入淡出 | — | — | 100ms 线性；按钮浮入 350ms 线性 |
| 导航侧栏形变（`GlassNavigationRail.kt`） | — | — | 宽度 / 顶部 / 圆角共用 `tween 300ms cubic-bezier(0.4,0,0.2,1)`；面板起始展开 300ms 同曲线，收起 `spring(stiffness 200, damping 0.8)`；行弹簧 `frequency = (展开 26.75 / 折叠 21.5) / (1 + 0.03·position)`、`damping 0.97`；高度弹簧展开 `220 / 0.83`、折叠 `462.25 / 0.97`；图标 alpha 展开 200ms / 折叠 120ms；角标 300ms |

**返回手势（v0.2）**：`GlassDialog`、`GlassBottomSheet` 的 `onDismissRequest` 在完成返回手势时触发（官方支持预测性返回与拖拽关闭）；`GlassPopup` / `GlassTransformPopup` 需要 `LocalNavigationEventDispatcherOwner` 处理返回（无宿主时只支持外部点击关闭）。Web 端映射：这三类浮层都注册到 `BackController` 顶层，预测返回进度 `p ∈ [0,1]` 直接驱动 `GlassDialog` 的缩放淡出、`GlassBottomSheet` 的位移植出与遮罩 alpha，提交后走对应的 `dialogExit` / `sheetExit` 弹簧，取消则反向回弹到稳定态。

> 侧边栏形变是 Miuix 官方少有的「tween 形变 + 行弹簧错峰」组合，也是 D13「三主题统一的 Miuix 式侧栏编排」的数值蓝本（见 §6.3.5）。`smooth` 性格下仅此区域与玻璃材质动效保留官方弹簧，不扩散到其他组件。

#### 组件实现映射
Miuix 的玻璃组件是本主题**唯一**的浮层实现：`GlassTopAppBar`（可折叠标题 + 背景带 + 玻璃按钮）、`GlassNavigationBar`（移动底栏）、`GlassNavigationRail`（宽屏侧栏）、`GlassIconButton`、`GlassFloatingActionButton`、`GlassFloatingToolbar`、`GlassSearchOverlay`（渐进模糊搜索层）、`GlassTabRow`、`GlassTransformPopup` / `GlassPopup` / `GlassSecondaryPopup` / `GlassDropdownPopup` / `GlassDropdownPreference`、`GlassDialog` / `GlassDialogButton`、`GlassBottomSheet`、`GlassCard`、`GlassTextField`。非玻璃基础控件（`Switch`、`Checkbox`、`RadioButton`、`Slider`、`TextField`、`Card`、`BasicComponent`、`Snackbar`、`Tooltip`、`ProgressIndicator`、`SearchBar`、`PullToRefresh` 等）按 `miuix-ui` / `miuix-preference` 对应组件规格实现，浮层使用 `Overlay*` / `Window*` 的 Miuix 动效；需要玻璃外观的菜单 / 抽屉一律升级为对应 `Glass*` 组件。

---

### 5.3 Fluent 2（`fluent`）

#### 颜色（Fluent UI React v9 tokens 中性色 + `brandWeb`）
| 用途 | Light | Dark |
|---|---|---|
| `colorNeutralBackground1` | `#FFFFFF` | `#292929` |
| `Background2` / `Background3` | `#FAFAFA` / `#F5F5F5` | `#1F1F1F` / `#141414` |
| `colorNeutralForeground1` | `#242424` | `#FFFFFF` |
| `Foreground2` / `Foreground3` | `#424242` / `#616161` | `#D6D6D6` / `#ADADAD` |
| `ForegroundDisabled` | `#BDBDBD` | `#5C5C5C` |
| `colorNeutralStroke1` / `Stroke2` | `#D1D1D1` / `#E0E0E0` | `#666666` / `#525252` |
| `colorNeutralStrokeAccessible` | `#616161` | `#ADADAD` |
| `colorBrandBackground` / Hover / Pressed | `#0F6CBD` (80) / `#115EA3` (70) / `#0C3B5E` (40) | `#115EA3` (70) / `#0F6CBD` (80) / `#0C3B5E` (40) |
| `colorBrandForeground1` | `#0F6CBD` | `#479EF5` (100) |
| `colorNeutralForegroundOnBrand` | `#FFFFFF` | `#FFFFFF` |
| 共享语义色 | 成功 / 警告 / 危险用 Fluent shared palette；状态用 `colorStatus*` tokens | 同源，饱和度 / 亮度按暗色令牌调整 |

`brandWeb` 阶梯：`10 #061724 · 20 #082338 · 30 #0A2E4A · 40 #0C3B5E · 50 #0E4775 · 60 #0F548C · 70 #115EA3 · 80 #0F6CBD · 90 #2886DE · 100 #479EF5 · 110 #62ABF5 · 120 #77B7F7 · 130 #96C6FA · 140 #B4D6FA · 150 #CFE4FA · 160 #EBF3FC`。交互态：hover / pressed / selected 用对应 tokens，不靠手调透明度；焦点态**不改控件底色**，加粗描边（Focus 2px，外描 / 内描对比色）。

#### 字体（Web Type Ramp）
`Caption 2` 10/14（Regular / Semibold）· `Caption 1` 12/16（Regular / Semibold / Bold）· `Body 1` 14/20（Regular / Semibold / Bold）· `Subtitle 2` 16/22（Semibold / Bold）· `Subtitle 1` 20/26（Semibold）· `Title 3` 24/32 · `Title 2` 28/36 · `Title 1` 32/40 · `Large Title` 40/52 · `Display` 68/92（均 Semibold）。字体 `Segoe UI Variable`，回退 `Segoe UI` 与系统字体；中文回退 `Microsoft YaHei UI / Noto Sans SC`。正文对比度 ≥ 4.5:1、大字 ≥ 3:1、交互边缘 ≥ 3:1。

#### 形状 / 描边 / 高度
- 圆角见 D10：实现值 `None 0 · Small 2 · Medium 4 · Large 6 · XLarge 8 · Circular 10000`（按钮 / 输入 / 菜单 4；弹层 / 大容器 6；Dialog / Drawer / 大卡片 8；徽标 / 开关轨道 / 头像胶囊 50%）。不默认给贴屏幕边缘的容器加圆角。
- 描边：Thin 1px（Web）/ Thick 2px / Thicker 3px / Thickest 4px；控件默认 1px 边框 + 底部分隔线。
- 阴影：`shadow2 / 4 / 8 / 16 / 28 / 64`；映射：卡片无描边用 4，抬升卡片 / FAB / 抬升 AppBar 用 8，悬停卡 / Callout / Tooltip 用 16，底部 Sheet / 侧导航 / 抬升 Tab 栏用 28，Dialog / 弹出对话框用 64。Windows 风格用描边代替 key shadow 的规则保留说明，Web 统一用双阴影（key + ambient）+ 1px 描边近似。

#### 材质
| 材质 | 语义（官方） | Web 实现 |
|---|---|---|
| Solid | 不透明，靠颜色与高度区分区域；最常用 | 实色 `colorNeutralBackground*` + `shadow*` |
| Mica | 不透明，桌面壁纸色微染；窗口失焦变中性色；采样一次 | **限制**：浏览器 / WebView2 无法读取桌面壁纸；用 `colorNeutralBackground*` + 可选「Mica 着色」纯色偏移近似。桌面壳若能通过原生桥提供壁纸主色，再接入；默认按中性回退 |
| Acrylic | 半透明毛玻璃，**只用于临时、点击外部即消失的浮层**（Flyout、菜单、下拉） | `backdrop-filter: blur(30px) saturate(1.2)` + 染色层（浅色 `rgba(252,252,252,0.6)` / 深色按令牌）+ 噪点纹理 + 1px 半透明描边；禁止用于常驻内容 / 卡片 |
| Smoke | 模态遮罩，始终半透明黑，暗色模式也一样 | `colorBackgroundOverlay`（浅色黑 40% / 深色黑 50%，取令牌），用于 Dialog 背后 |

#### 动效令牌（`@fluentui/tokens`）
- 时长：`durationUltraFast 50 · Faster 100 · Fast 150 · Normal 200 · Gentle 250 · Slow 300 · Slower 400 · UltraSlow 500`（ms）。
- 曲线：`curveAccelerateMax cubic-bezier(0.9,0.1,1,0.2)`、`AccelerateMid cubic-bezier(1,0,1,1)`、`AccelerateMin cubic-bezier(0.8,0,0.78,1)`、`DecelerateMax cubic-bezier(0.1,0.9,0.2,1)`、`DecelerateMid cubic-bezier(0,0,0,1)`、`DecelerateMin cubic-bezier(0.33,0,0.1,1)`、`EasyEaseMax cubic-bezier(0.8,0,0.2,1)`、`EasyEase cubic-bezier(0.33,0,0.67,1)`、`Linear cubic-bezier(0,0,1,1)`。
- 用法（⚠️ 逐组件映射为推断，依据 Fluent 的 duration / curve 语义与 Windows Motion 的用途表）：进入用 `DecelerateMid/Max`（大面板 Max）+ `Normal/Gentle`；退出用 `AccelerateMid/Max` + `Fast/Normal`；颜色 / hover / 焦点用 `EasyEase` + `Faster/Fast`；按下反馈 `UltraFast`；Tooltip `Fast`；Flyout / 菜单 `Fast` 进 / `Faster` 出；Dialog `Normal` 进 / `Fast` 出；抽屉 / 侧面板 `Gentle/Slow`；页面顶级切换快速淡入淡出（不用大位移）。
- Fluent 2 四条转场：Enter & Exit、Elevation、Top level（快速淡入淡出）、Container transform（尺寸 / 位置变化）。编舞：重要元素更慢更显眼，次要元素同步；连续列表项可用短错峰（40ms 量级）；减少动态时禁用位移与缩放，只用短淡入淡出；提供应用内「减少动态」开关。
- 若后续引入 `@fluentui/react-motion` 的等价实现：优先用 WAAPI + 令牌时长 / 曲线；当前零构建约束下用 CSS transitions + 小型 WAAPI 封装即可。

#### 导航（WinUI NavigationView 规范）
- 断点（`NavigationView` 默认）：**≤640px** `LeftMinimal`（仅菜单按钮，面板以 Acrylic 浮层覆盖）；**641–1007px** `LeftCompact`（仅图标）；**≥1008px** `Left`（展开面板）。Header 固定高 52px；内容边距 Minimal 12px，其他 24px。面板宽度：WinUI 默认资源 `Expanded 320px` / `Compact 48px`（⚠️ 文档页未列数值，取 WinUI 主题资源，落地前以当前 WinUI 源码复核）。
- 面板：导航项 / 分隔线 / 分组头 / 可选搜索框 / 底部 FooterMenuItems + Settings；选中指示器沿左边缘（Top 模式沿底边）；同一时刻仅一个指示器；折叠子树中的选中项显示在第一个可见祖先上。
- 键盘：↑ / ↓ 在项目间移动；Enter / Space 调用；Esc 关闭浮层；对话 / 浮层关闭后焦点回到触发点。
- 移动端 Fluent：采用 `LeftMinimal` 等价形态（顶部 52px 栏 + 汉堡按钮 + Acrylic 覆盖面板），不强行套 MD3 的底部导航；这是 Fluent NavigationView 在窄窗口下的官方行为。

---

## 6. 核心组件与屏幕结构

### 6.1 屏幕结构（信息架构保持，导航层级收敛；v0.2 新增主页）

```text
AppShell
├─ NavRegion          # MD3: NavigationBar / Rail；Miuix: GlassNavigationBar / GlassNavigationRail；
│                     # Fluent: NavigationView pane（expanded / compact / minimal overlay）
│                     # 末尾固定「更多 / 全部功能」溢出入口（有隐藏项时出现），见 §8.5
├─ MainRegion
│  ├─ TopAppBar        # 标题 / 搜索 / 主题化操作按钮（GlassTopAppBar / TopAppBar / Fluent Header 52px）
│  ├─ SubNav (可选)    # 曲库二级：曲库 / 歌单 / 专辑 / 歌手 / MV（Tabs / GlassTabRow / TabList）
│  └─ ViewHost         # 页面挂载 + 转场
├─ PlayerRegion        # 移动：迷你播放条浮在 dock 上方；桌面：底部播放栏（各主题材质不同）
├─ OverlayHost         # Dialog / Popup / Sheet / Toast / ContextMenu / ThemeTransition 快照层
└─ BackPreviewLayer    # 【v0.2】预测返回手势的实时预览（只动 transform / opacity / 圆角）
全屏页：PlayerPage（封面壁纸单句歌词 / 歌词列表两模式 + 队列抽屉）、MVStage、插件 iframe 面板
一级目的地（5 个，父级均为主页 home）：
  home（主页，默认首屏）/ library（曲库）/ search（搜索）/ discover（发现）/ settings（设置）
二级入口：
  library → playlists / albums / artists / mv（曲库内 tabs 或列表内进入）
  library/search → 详情页（歌单详情 / 专辑详情 / 歌手详情）
  settings → settings/<tab> → settings/plugins → settings/plugins/<id>
  低频核心入口：downloads / import（设置或「更多 → 全部功能」）
插件侧边栏入口（v1.1，动态，不写死）：
  来源 = GET /music/plugins 中 enabled !== false 且 sidebar.enabled === true 的插件（含内置 equalizer / ffmpeg / Android 内置插件）
  排序 = sidebar.order 升序 → 标题 → pakagename；标题 = sidebar.title || name || pakagename
  入口 id = plugin:<pakagename>；动作 = 打开该插件的 ui.panel / 内置界面；图标见 §9.5、缺省为主题默认图标 plugin
  例：均衡器（com.radmusic.equalizer, sidebar.enabled=true）会出现在导航；格式转换（com.radmusic.ffmpeg）当前 sidebar.enabled=false 则不出现，除非它自己把 manifest 改为 true
```

> `nav_more` 设置保留：`nav_more` 中的路由在桌面导航里归入「更多」分组，在移动端归入顶栏「更多」面板 / 设置入口；主题内不再出现 7 个以上一级目的地。
> `nav_hidden`（v1.1）：除**设置固定显示、不可隐藏**外，任意导航项（含主页 / 二级入口 / 插件入口 `plugin:<pakagename>`）都能隐藏；隐藏项从侧栏、底栏、更多分组中消失，但仍可从导航末尾的「更多 → 全部功能」与 URL 进入（§8.5）。
> 导航底部固定保留「设置」；有隐藏项时追加不可隐藏的「更多 / 全部功能」。`convert` 等插件入口不再属于宿主核心 `NAV_ITEMS`，从插件 `sidebar` 元数据生成（§9.5）。
> 返回关系：主页是根；其它一级页返回键一律回主页；详情页返回父列表；设置子页逐层返回；浮层 / 播放页 / MV 舞台作为层在就地关闭（§8.6）。

### 6.2 组件映射总表

| 契约 ID | MD3 Expressive | Miuix | Fluent 2（WinUI / Fluent UI v9） | 备注 |
|---|---|---|---|---|
| `app.shell` | NavigationRail / NavigationBar + Scaffold | Scaffold + GlassNavigationRail / GlassNavigationBar | NavigationView + 自定义 Content | 断点与折叠策略不同，见 §8 |
| `nav.bar`（移动） | NavigationBar（高度 80dp 内、指示器胶囊） | GlassNavigationBar（最小高 54dp，浮动胶囊，拖拽选择） | 移动端 `LeftMinimal` 覆盖面板（非底栏） | MD3 / Miuix 移动底栏；Fluent 用汉堡面板 |
| `nav.rail`（宽屏） | Collapsed（96dp，图标+标签）/ Expanded（220–360dp，选 256dp） | GlassNavigationRail 展开 250dp 面板 ↔ 顶部文字胶囊 | LeftCompact 48px / Left 320px | Miuix 侧栏为覆盖式浮层，内容按 progress 让位 |
| `nav.item` | NavigationRailItem / NavigationBarItem；激活 indicator + Emphasized 标签 | GlassNavigationItem；按压缩放 + 拖拽指示器 | NavigationViewItem（左侧指示条 / 行高亮） | 所有项目标区 ≥48dp |
| `topbar` | TopAppBar（Center / Small / Medium，标题折叠） | GlassTopAppBar（可折叠标题 8dp 模糊 + 背景带） | Header 52px / CommandBar | 桌面加窗口拖拽区留白由壳处理 |
| `subnav.tabs` | Primary / Secondary Tabs | GlassTabRow / GlassSegmentedTabRow | TabList | 选中指示器动画按主题 |
| `button` | Filled / Tonal / Outlined / Text / Elevated；full 形状 + 按压圆角收缩 | Button / TextButton / GlassIconButton 等；主按钮 17sp | Button（primary / secondary / outline / subtle / transparent） | 三套各自实现，不互相混用 |
| `icon-button` | IconButton（标准 / filled / tonal / outlined） | IconButton / GlassIconButton（44dp 圆形，按下缩放） | Button appearance=subtle + icon / IconButton | |
| `segmented` | SegmentedButton（单 / 多选） | SegmentedTab / TabRow | TabList / ToggleButton 组合 | |
| `switch` | Switch（选中轨 + thumb，Expressive 形状变化） | Switch（Miuix 色板，禁用态独立色） | Switch（Fluent 胶囊轨 + 圆钮） | |
| `checkbox` / `radio` | Checkbox / RadioButton | Checkbox / RadioButton（Preference 行） | Checkbox / Radio | |
| `slider` | Slider（轨道 / 手柄 Expressive 形状） | Slider（`sliderBackground` / `sliderKeyPoint`） | Slider（Fluent 轨道 + 圆钮） | 播放器进度条统一用此契约 |
| `text-field` | Outlined / Filled TextField | GlassTextField（玻璃表面）/ TextField | Input / Textarea / SearchBox | 玻璃输入框仅 Miuix |
| `search` | SearchBar / SearchView | GlassSearchOverlay（渐进模糊全屏搜索层） | SearchBox / AutoSuggestBox | 搜索页顶部形态不同 |
| `select` / `dropdown` | ExposedDropdownMenu | GlassDropdownPreference / GlassDropdownPopup | Dropdown / Combobox（Acrylic 浮层） | Miuix 下拉从行展开弧线动画 |
| `card` | Card（filled / elevated / outlined，12dp） | Card / GlassCard（玻璃表面 24dp） | Card（4/8 圆角 + shadow4） | |
| `list-item` | ListItem（1/2/3 行） | BasicComponent 行（主 / 副 / 说明 / 尾操作） | List / Item | 曲目行、设置行、插件行都用它 |
| `chip` / `badge` | FilterChip / AssistChip / Badge | 小标签 / Badge | Tag / Badge / CounterBadge | 音质徽章、状态徽章 |
| `dialog` | BasicDialog / Dialog（28dp 圆角，Expressive 弹簧） | GlassDialog（dialogGlass 60dp + `#33000000` 遮罩 + 50dp 按钮） | Dialog（8px 圆角 + smoke 遮罩 + shadow64） | 重写现有 `openModal` |
| `popup-menu` | Menu（重定位 / 弹簧） | GlassPopup / GlassTransformPopup（锚点变形） | Menu / ContextMenu（Acrylic） | 右键菜单与「⋯」菜单 |
| `bottom-sheet` | BottomSheet（顶部 28dp，拖拽） | GlassBottomSheet（dialogGlass，渐进模糊可选） | 桌面用侧面板 / 对话框；移动可用 Drawer | 桌面 Fluent 不贴底抽屉 |
| `dropdown-popup` | Menu | GlassDropdownPopup / GlassSecondaryPopup | Dropdown / Menu | |
| `toast` | Snackbar（底部临时反馈） | Snackbar | Toast（临时轻提示）/ MessageBar（需要持续可见的状态提示） | 统一 4s / 错误 6s |
| `tooltip` | Plain / Rich Tooltip | Tooltip | Tooltip（shadow16，Acrylic 可选） | |
| `progress` | Linear / Circular（Expressive Wavy 仅作加载态可选） | ProgressIndicator | ProgressBar / Spinner | |
| `skeleton` | Skeleton（静态 / 脉动） | 占位骨架 | Skeleton | 列表加载 |
| `empty-state` | 空状态插画 + 标题 + 按钮 | 同 | 同 | 共用布局 |
| `player.bar` | Surface container 悬浮条 + 状态层按钮 | puredThinGlass 悬浮玻璃条（20dp） | Solid + shadow8（常驻表面不用 Acrylic） | 移动与桌面同一契约，布局变体 |
| `player.page` | 全屏 Surface，Container transform 进入 | 玻璃顶栏 + 封面 + 单句歌词 / 歌词列表 | 全屏内容页，Top-level 转场 | 两模式（封面壁纸 / 歌词）保留 |
| `queue` | SideSheet（桌面）/ BottomSheet（移动） | GlassBottomSheet / 侧栏面板 | 侧面板（桌面）/ Drawer（移动） | |
| `settings.section` / `settings.row` | 卡片分组 + ListItem 行 | 小标题 + BasicComponent 行 | 设置卡片 + 行 | 设置页全部由这两者拼 |
| `plugin.panel` | Dialog / BottomSheet 内 iframe | GlassDialog / GlassBottomSheet 内 iframe | Dialog / 面板内 iframe | 保留同源 iframe 与注入脚本；打开时注册返回层 |
| `surface.glass` | 不提供（用 tonal surface） | Miuix Glass 引擎（§7） | 不提供（用 Acrylic / Mica / Smoke） | 插件可改令牌，但默认按主题 |
| `home.hero`（v0.2） | Elevated Card 28dp + Filled 主按钮 + 封面氛围底 | GlassCard（24dp，popupViewGlass 可选）+ 主按钮 / GlassIconButton | Card（8px + shadow4，hover 抬升 shadow8）+ Primary Button | 「播放今日推荐」大卡，见 §6.4 |
| `home.library-entry`（v0.2） | Large Filled tonal Card + 笔形 / 曲库图标 + 计数 | Miuix Card 大按钮 + 图标 + 计数 | Dashboard Tile（Card + 图标 + 计数） | 进入曲库 |
| `home.artists`（v0.2） | Carousel / 横向 ListItem（头像 64–72dp） | 横向头像列表（BasicComponent / Card 变体） | 横向 Card 列表 / 头像组 | 收藏歌手，空态引导去歌手页 |
| `home.search-entry`（v0.2） | SearchBar / SearchView 入口（顶栏或卡内） | SearchBar → `GlassSearchOverlay` | SearchBox（顶栏或 Hero 上方） | 聚合搜索入口，带最近搜索词 |
| `home.section-slot`（v0.2） | 插件可插入的区块容器 | 同 | 同 | 插件扩展点（§9） |
| `nav.overflow`（v0.2） | 「更多」溢出按钮 / 菜单（隐藏项兜底） | GlassPopup 列表 | MenuButton / Menu | 仅当存在隐藏项且不在主列表时出现 |
| `theme.transition`（v0.2） | 主题切换快照层（View Transitions / 遮罩淡出） | 同 | 同 | §6.3.6 |
| `back.preview`（v0.2） | 预测返回预览层（手势驱动的缩放 / 圆角 / 位移） | Miuix 玻璃浮层预览 | 浮层预测预览 | §8.6 |
| `plugin.sidebar-entry`（v1.1） | 动态插件导航项：`icon` 来自插件（SVG 可着色 / 图片），缺省为主题图标 `plugin` | 同（Miuix 线性图标集） | 同（Fluent 线性图标集） | 只由 `sidebar` 元数据生成，不写死；见 §9.5 |

> ⚠️ 推断项：Miuix 的 `miuix-preference` 与 `miuix-ui` 基础控件对外 API 较少逐项数值（官方文档以组件清单与属性表为主），具体行高 / 内边距在实现前将按对应组件文档页与源码逐一核对，文中未给出数值的地方不臆造为「官方值」。Fluent 逐组件动效映射同样为语义映射，见 §5.3。

### 6.3 关键组件规约

#### 6.3.1 移动 dock / 播放栏（Miuix 主题示例）
- Dock 使用 `GlassNavigationBar` 规格：胶囊最小高 54dp、四周留安全区 + 12dp 边距；每项图标 25dp + 标签 11sp（大字体 16sp）；选中指示器为半透明填充（浅色黑 6% / 深色白 12%；按压浅色黑 16% / 深色白 26%），上下内缩 3dp、左右外延 5dp；拖拽选择时指示器前缘（0.7 / 0.4s）与后缘（0.75 / 0.5s）分别弹簧拉伸，松手后按就近槽位提交一次 `onSelect`；拖拽跟手用 `navDragFollow(1.0, 0.15s)`；隐藏时缩到 0.6 + 18dp 模糊，100ms 后再出现。
- 迷你播放条：`puredThinGlass`（20dp）+ `GlassShadows.Float`；它与 dock 是**兄弟玻璃表面**，不嵌套；滚动内容需 `padding-bottom` 让位；`body::after` 遮罩只保留安全区与两块玻璃之间的缝隙，保持采样透明。
- 桌面侧栏：`GlassNavigationRail` 展开态 250dp 面板，起边与底部 12dp、顶栏式折叠按钮 44dp；折叠态为顶部居中的 44dp 高文字胶囊（含展开按钮），与顶栏中间区域重叠时顶栏标题 alpha 跟随展开进度隐藏；宽 / 高 / 圆角 300ms `cubic-bezier(0.4,0,0.2,1)`，行按 `frequency(position)` 弹簧错开。

#### 6.3.2 MD3 导航（`md3` 主题）
- Compact（<600）：底部 NavigationBar，最多 5 项（v0.2 为 5 项：主页 / 曲库 / 搜索 / 发现 / 设置；有隐藏项时按可见项显示，并给「更多」留位），标签始终显示；选中指示器为 `secondaryContainer` 胶囊，内容 `onSecondaryContainer`；顶栏 `TopAppBar` + 曲库二级 tabs。
- Medium（600–839）：collapsed navigation rail，宽 96dp，图标在上标签在下，**不隐藏**；可展开为 overlay（可选）。
- Expanded（840–1199）/ Large（1200–1599）：expanded rail，宽 256dp（官方范围 220–360），选中指示器包裹图标 + 标签；内容区双栏 / 限宽；XL（≥1600）可选第三窗格。
- 不使用 NavigationDrawer 作为主方案（M3 Expressive 已不推荐），`nav_more` 多出的功能进 secondary tabs / 设置 / 顶栏菜单。
- 桌面：右键上下文菜单（`Menu`）、hover 状态层 8%、焦点环、快捷键、底部功能不贴窗口底边。

#### 6.3.3 Fluent 导航（`fluent` 主题）
- 严格按 NavigationView 三档：≥1008px 展开 Left 320px；641–1007px LeftCompact 48px 仅图标，展开为 Acrylic 浮层；≤640px LeftMinimal 仅汉堡按钮，展开为 Acrylic 覆盖面板。Header 52px；内容边距 12 / 24px。
- 面板可手动 pin / unpin（用户要求可展开可缩略）：pin 状态持久化；在 <1008px 强制 overlay，不挤压内容。
- 选中项左侧 4px 指示条 + 行高亮（Fluent 色令牌）；Footer 放插件 / 帮助入口；Settings 固定在底部。
- 桌面右键、hover 用 `colorSubtleBackgroundHover`、焦点 2px 双色描边；菜单 / Flyout / Tooltip 用 Acrylic + shadow16；Dialog 8px 圆角 + shadow64 + Smoke。

#### 6.3.4 浮层与动画
- Miuix 全部弹层用 `GlassTransformPopup` / `GlassPopup` / `GlassDialog` / `GlassBottomSheet` 对应动效表；`GlassTransformPopup` 的「从锚点矩形长成面板」用 FLIP + WAAPI 弹簧实现（§7.3）。
- MD3：Menu 从 anchor 展开（`smooth` 默认用 Standard spatial fast 0.9/1400 + effects fast；`expressive` 可用 0.6/800）、Dialog 缩放 + 淡入、BottomSheet 纵向展开；关闭更快（effects 退出约 150–200ms）。`smooth` 性格下弹窗无过冲。
- Fluent：Flyout 淡入 + 轻微上移（Decelerate + Fast）、Dialog 缩放淡入（DecelerateMid + Normal）、退出 Accelerate + Faster/Fast。
- Toast：三套主题统一 4s（错误 6s）自动消失；`prefers-reduced-motion` 淡入淡出；含操作按钮时停留更久。
- 关闭渠道统一收口到 `BackController`：外部点击、关闭按钮、Esc、安卓返回、浏览器 Back 都走同一个 dismiss（含退出动画与焦点归还）；嵌套浮层以 LIFO 顺序逐个关闭（§8.6）。

#### 6.3.5 侧边栏 Miuix 式形变编排（v0.2，三主题统一编排 / 各自取令牌）

> 目标：侧栏展开 ↔ 缩略的动画要像 Miuix 的 `GlassNavigationRail` 一样「一个表面连续形变」，不是整块侧栏淡出再淡入。三套主题**共用同一套编排步骤与状态机**，具体曲线 / 时长按各主题规范取值；Miuix 主题严格使用官方数值（D13）。

**编排 7 步（同一进度 `progress: 0→1` 驱动，只读布局 / 绘制，不逐帧重渲染组件）**

| 步骤 | 内容 | Miuix（官方） | MD3（`smooth` 默认） | Fluent |
|---|---|---|---|---|
| ① 触发 | 点击 rail toggle / 汉堡按钮，记录按钮矩形作为形变源 | 折叠态胶囊顶部居中，展开为起始边面板 | TopAppBar 前导按钮 | Header 汉堡按钮 |
| ② 容器形变 | 宽度、圆角、位置 / 高度同步插值，**单一表面不替换节点** | 宽 250dp ↔ 文字胶囊（最小宽 192dp、高 44dp、顶偏移 4dp）；圆角 20dp ↔ 高/2；`tween 300ms cubic-bezier(.4,0,.2,1)`；收起起始位 `spring(stiffness 200, damping 0.8)`；阴影 `GlassShadows.Float` | Collapsed rail 96dp ↔ Expanded rail 256dp；圆角按 rail 形状（16→20 或胶囊）；`smooth` 300–320ms 无回弹；`expressive` 用 Standard/Expressive spatial default | LeftCompact 48px ↔ Left 320px（overlay 打开时从 48px 侧滑展开为面板）；`DecelerateMid` + `Gentle/Normal`；收起 `AccelerateMid` + `Fast/Normal` |
| ③ 内容让位 | 主内容区按同一进度重新布局，禁止突然跳宽 / 裁切 | 内容平移 `(Margin 12dp + 展开宽) × progress`，页面宽度不被裁掉 | 内容区用 grid 列宽从 96→256px 同步过渡；内容 `min-width:0` 防溢出 | ≥1008px 展 / 收时内容边距同步让位（24px）；<1008px 面板为覆盖层不挤压内容 |
| ④ 行项 | 逐行宽 / 高 / 位置过渡，后行略慢形成跟随感 | 行弹簧频率 `=(展开 26.75 / 折叠 21.5) / (1 + 0.03·position)`，`damping 0.97`；行宽 / 左边距从槽位插值到 `250 − 2×12 = 226dp` | 统一 240ms `smooth` 无回弹，自前行向后每行 +20ms 错峰（不做弹簧） | 180–220ms `DecelerateMin/EasyEase`；仅方向性淡入 + 位移 4px，不缩放文字 |
| ⑤ 图标 ↔ 标签 | 图标列与文字交叉淡化，不缩放字号、不省略号截断 | 图标 24dp 列宽 36dp；折叠图标列淡出（alpha 120ms），展开图标 200ms 淡入；角标 300ms | Collapsed = 图标 + 标签（96dp 足够，标签不消失）；Expanded 标签只是布局变宽，不重播动画 | Compact 仅图标；展开时标签淡入 4px 上移，图标位置不动 |
| ⑥ 指示器 | 选中胶囊跟随当前项；拖拽时前缘 / 后缘分别弹到位 | 前缘 `navIndicator(0.7, 0.4s)`、后缘 `navIndicatorTrail(0.75, 0.5s)`；拖拽跟手 `navDragFollow(1.0, 0.15s)`；按下 `navPressEnter/Exit`；内容色 150ms `cubic-bezier(.33,0,.67,1)` | 选中指示器用 240ms smooth 移动 + 形状插值（胶囊宽度 / 高度过渡），无回弹 | 左侧 4px 指示条 + 行高亮 150ms `EasyEase`，无滑动胶囊 |
| ⑦ 收尾 | 动画结束才允许滚动 / 切换；中途再次点击反向 retarget | 仅当展开且所有行稳定时启用滚动；形变不中断按压 | 过渡期间 `aria-busy` / 指针事件按层级管理；中途切换沿用同一进度反向 | 同上；焦点不因收展丢失（回到 toggle 按钮） |

**行为细则**
- **缩略形态**：`sidebar_collapsed_style=auto` 时按各主题官方形态（§8.3）；`icon` / `icon_label` 时形变编排不变，只改变折叠终态的宽 / 圆角 / 图标列与标签可见性。
- **移动端**：`nav.bar`（MD3/Miuix）没有侧栏展收；Fluent 的覆盖面板从汉堡按钮区形变展开（`morphRect`），关闭时收回按钮位置。Miuix 折叠胶囊的**横向拖拽选择**保留（官方同款手势），MD3/Fluent 不加拖拽选择。
- **性能**：形变期间在容器加 `.nav-morphing`（限制 `will-change: width, border-radius`，内部行文本 `layout containment`）；玻璃表面在动画中只重绘边缘，不重建模糊层；动画结束后移除。
- **减少动态**：直接切到终态 / 120ms 淡入淡出，不播放宽度与行错峰。

#### 6.3.6 主题切换过渡（v0.2）

**触发**：设置在「外观 → 组件主题 / 配色方案 / 强调色」中更改；系统明暗变化（`auto`）。修改后**先落本地快照与 `ThemeManager.apply` 预构建**，再播放过渡，不等服务器返回（保存失败只回滚设置，不打断界面）。

**主方案（Chromium 111+ `document.startViewTransition`）**
1. 记录触发源：从主题卡片切换时记录被点卡片中心 / 矩形；系统自动切换时用视口中心。
2. 调用 `document.startViewTransition(async () => { applyThemeTokens(); rebuildThemedComponents(); })`：浏览器自动快照旧画面，回调内一次性换成新主题 DOM（**回调里不 await 网络 / 图片**，只做同步构建 + 必要的下一帧 `requestAnimationFrame`）。
3. 自定义伪元素动画（默认 `--rad-smooth` 无回弹）：
   - **交叉淡化 + 轻微形状收放**：`::view-transition-old(root)` 300ms 内淡出并缩至 `0.985`（只缩到不明显，避免「页面在跳」）；`::view-transition-new(root)` 从 `0.99` 到 `1` 并淡入，320ms；旧层略快退（0–180ms 淡出），新层 80–320ms 淡入，避免灰蒙中间态。
   - **圆形揭示（从主题卡片切换时）**：新主题 `clip-path: circle(0 at x y)` → `circle(半径到最远角 at x y)`，约 420–480ms `--rad-ease-smooth`；旧主题保持静止；揭示半径用「到四角最大距离」计算，结束后清理 clip-path。
   - 只对 root 快照做过渡；顶栏 / 侧栏 / 底栏不单独设置 `view-transition-name`（避免上百个伪元素同时动画导致卡顿）。需要保留播放器封面的连续感时可只给封面一个稳定 `view-transition-name`，并在切换完成后沿用。
4. 过渡期间 `html[data-theme-switching]`：禁止重复触发 / 点击穿透（`pointer-events:none` 于主容器，保留 `aria-live` 状态文本「正在切换主题」）；若用户连续点选，**先 `skipTransition()` 立即完成上一轮，再开新一轮**，不做排队。
5. **不重播页面入场动画**：主题切换只做快照过渡，新主题页面里的 `Home` / 列表不触发出场缩放或错峰。

**降级方案（无 View Transitions）**
- 用「旧底色遮罩 + 新内容淡入」：在 `html` 写旧主题的 `background` / 文字色为全屏固定层 `.theme-fade`（`z-index` 最高、`pointer-events:none`），换主题后该层 260ms 淡出、新内容 260ms 淡入；不克隆 DOM（避免视频 / canvas 丢失帧）。体验比主方案弱，但不会出现两套主题样式混合中间态。

**减少动态**：只保留 ≤150ms 不透明度交叉淡化；禁用圆形揭示、缩放与「形状收放」。**首屏**：沿用 `readSkinCache()` 先按缓存主题上色再等设置，绝不能出现「先亮后暗闪一帧」。

#### 6.4 主页（`home`，v0.2）

**定位**：打开应用的默认首屏（`#home`），也是 Android / 桌面启动与「主页」返回键的根页面。目标是 3 秒内让用户完成四件事之一：继续听今天的推荐、进入曲库、找歌手、直接搜索。**只做聚合与入口，不新增数据源。**

**页面结构**

```text
Home
├─ HomeSearchEntry     ① 搜索入口：放大镜 + 「搜索歌曲 / 歌手 / 专辑」；桌面可内联输入，移动点按进入搜索页并聚焦
├─ HomeHero            ② 今日推荐大卡：封面氛围背景 + 「今日推荐」小标 + 大标题「播放今日推荐」+ 主按钮（播放全部）
│                        次操作：换一批 / 查看全部（进入发现页推荐模式）
├─ HomeQuickRow        ③ 曲库大按钮（主）+（可选）歌单 / 专辑 次级入口（按当前导航显隐规则）
├─ HomeArtists         ④ 歌手：收藏歌手横向列表；点歌手 → 歌手详情页；「全部歌手」→ #artists
└─ HomeSections slot   ⑤ 插件 / 推荐扩展区块（home.sections）；默认为空，不占位
```

**数据与行为**

| 区块 | 数据来源 | 交互 | 加载 / 空 / 错状态 |
|---|---|---|---|
| 搜索入口 | 本地最近搜索词（新增 `localStorage.radmusic.recentSearch`，最多 8 条，脱敏只存关键词） | 点击 / 回车 → `navigate('search')`，自动聚焦搜索框；最近词以 Chip 形式展示在搜索框下，可单条删除 | 无最近词时不显示 Chip 行；进入搜索页失败不影响主页 |
| 今日推荐 Hero | 现有推荐插件：`POST /music/request {source:'recommend', op:'recommend_daily', params:{}}`（返回 `data.items`，复用 `recommendItemToPlayItem()`；把该函数从 `views.js` 迁到共享 `core/recommend.js`） | 主按钮「播放今日推荐」→ 将当日条目转成播放项一次性 `enqueueAndPlay`（全部入队，第一首开始）；次按钮「查看全部」→ 进入发现页并定位每日推荐；曲目少于 1 时禁用主按钮 | 骨架卡加载；插件未启用 / 无网络 / 空结果 → Hero 切换为**兜底卡**「播放我的曲库」（随机或顺序播放本地曲库，若曲库也为空则引导去导入），副文案说明「推荐插件暂不可用」，不显示整页错误；失败可点「重试」 |
| 曲库入口 | 现有 `state.library`（本地曲目数）、`state.playlists` / `state.albums`（已加载时显示数量） | 点击整卡 → `navigate('library')`；主标题「曲库」、副标题「N 首歌曲 · M 个歌单」 | 数量未知时省略计数，不转圈阻塞 |
| 歌手 | `state.settings.favorite_artists`（现有字段：`platform / id / name / pic / avatar`）；不足 3 位时追加推荐插件 `modes` 返回的平台热门歌手或「歌手探索」入口 | 头像卡点击 → 走现有歌手打开流程（`platform` + 名称/ID）；「全部歌手」→ `#artists` | 无收藏歌手 → 显示引导卡「还没有收藏歌手，去歌手页看看」→ `#artists`，不显示空横滑 |

- **缓存**：今日推荐按本地日期缓存在会话内（`state.home.daily = {date, items, seeds}`），当天重复回主页不重复请求；下拉刷新（Miuix `PullToRefresh` / 其它主题下拉刷新按钮）与「换一批」强制刷新。不要把该缓存写入 `settings.json`。
- **播放语义**：`播放今日推荐` 与发现页每日推荐的播放行为保持一致（同一批转换、同一偏好反馈）；加入队列后可在队列 / 播放页查看来源标记（`source = 'daily'`）。
- **埋点 / 反馈**：沿用现有 `sendFeedback('play', item)`；「换一批」不写负反馈。

**三套主题的表现**

| 区块 | MD3 Expressive | Miuix | Fluent 2 |
|---|---|---|---|
| 顶栏 / 标题 | TopAppBar（Medium 大标题「主页」随滚动收起），桌面顶栏右侧放搜索 | `GlassTopAppBar`（标题「主页」，背景带随滚动淡入；搜索框点击后打开 `GlassSearchOverlay`） | 顶栏 52px 内放 `SearchBox`（桌面）/ 移动为搜索入口行；无起伏动画 |
| 搜索入口 | 全宽 `SearchBar`（圆角 full，24dp 高），最近词 FilterChip | `SearchBar`（Miuix 样式），弹 `GlassSearchOverlay` 渐进模糊 | `SearchBox`（4px 圆角 + 下边框），最近词 `Tag` |
| 今日推荐 Hero | `Card`（Elevated，28dp 大圆角，`surfaceContainerHigh` + 封面图 20% 染色 / 不可用时用种子色渐变）；主按钮 `Filled Button`（full 形状、label large emphasized）；封面使用 1:1 裁切氛围图 + 右侧信息；桌面横向大卡（高约 280–320px），移动 16:9–4:3 卡 | `GlassCard`（24dp 连续圆角，`popupViewGlass` 材质叠在页面壁纸上；无壁纸时用同圆角 Card + 轻投影）；主按钮 Miuix `Button`（17sp）或玻璃圆形播放键 56dp；封面圆角 16dp + 文字区 | `Card`（8px 圆角，`shadow4`，hover 抬到 `shadow8` + 2px 上移）；主按钮 Fluent `Button`（primary，4px 圆角）；左侧封面 1:1 卡 + 右侧标题 / 说明，桌面大横卡 |
| 曲库入口 | Filled tonal `Card`（12–16dp 圆角），大号曲库图标 + 「曲库」+ 数量 + 箭头；按压时圆角收缩 | `Card` 大按钮（12dp 内部边距，16dp 圆角），Miuix 主色图标底，整卡 `glassPress` 按压缩放 | `Card`（4px 圆角，hover 边框加深），图标 + 标题 + 数量 + chevron |
| 歌手 | 横向 Carousel（卡片 160dp 宽，头像 / 封面 16dp 圆角），两侧露出下一张的一半提示可滑 | 横向列表（圆形头像 64dp + 名字，`BasicComponent` 风格），轻阴影 | 横向 `Card` 列表（头像 72px 圆形或方形圆角 4px），hover 抬升；桌面可用两行网格显示 8 位 |
| 搜索聚合（v0.2 含义） | 搜索页仍是统一搜索；主页只做入口 + 最近词；若搜索已有输入，主页入口回填最近关键词 | 同左，`GlassSearchOverlay` 全屏覆盖搜索 | 桌面主页搜索框可直接输入并回车进入搜索结果页（带关键词），移动端跳转搜索页 |
| 响应式 | 移动单列：Hero → 曲库 → 歌手；≥840px 桌面 12 栏：Hero 占 8 栏，曲库 + 搜索占 4 栏，歌手通栏 8 位横滑 | 移动单列；≥840px 展开侧栏 + 内容限宽 1120px 内双栏（Hero 左 2/3、曲库右 1/3）；壁纸上 Hero 用玻璃 | 移动 `LeftMinimal` 下内容边距 12px 单列；≥1008px 展开导航，Hero 占 8/12 栏，曲库卡 4/12 栏，边距 24px |
| 空 / 错 | 各区块独立骨架，Hero 最优先；整页不做全屏 spinner | 同左；骨架用表面色，不用玻璃（避免空态也吃模糊） | 同左；用 `Skeleton` 形状 4px 圆角 |

**主页动效（smooth 默认）**
- 进入主页：Hero 与区块只做 240ms 淡入 + 6px 上移（无弹跳，不逐项长错峰）；骨架 → 内容交叉淡化。
- 点击「播放今日推荐」：按钮按压形状反馈（120ms）→ 若有封面，封面共享元素 / `morphRect` 过渡到播放页 / 迷你播放条（300–380ms）；`smooth` 性格下不做弹跳；`expressive` 可按主题弹簧。
- 曲库卡 / 歌手卡：hover 抬升（Fluent shadow / MD3 state layer / Miuix 按压缩放按官方 `pressDown/Up`）；按下圆角轻微收缩；不改变字号。
- 横向歌手列表：拖动跟手 + 惯性滚动；松手不回弹过度（iOS 式边缘微弹仅 Miuix / `expressive` 可选）。

**可访问性与降级**
- 语义：`<main>` 内一个 `<h1>主页</h1>`；区块用 `<section aria-labelledby>`；Hero 主按钮 `aria-label="播放今日推荐，共 N 首"`；封面图 `alt=""`（装饰）或「今日推荐封面」；歌手卡是 `<button>` / `<a>` 带歌手名；搜索框 `role="searchbox"` + label。
- Hero 背景图上的文字必须有遮罩渐变保证 ≥4.5:1；封面加载失败退化为种子色渐变；`prefers-reduced-motion` 全部改淡入。
- 今日推荐插件不可用时主页仍能完成「进入曲库 / 搜索 / 歌手」主要任务（优雅降级）。
- 插件扩展：`home.hero` 的 `actions.start / actions.end / media` 插槽、`home.sections`（追加区块，例如推荐插件放「漫游 / 心情电台」入口）、`home.artists.after`；插件停用即移除，不影响内置区块。

---

## 7. Miuix 玻璃与动效实现方案（Web）

### 7.1 分层表面引擎（`ui/surfaces.js`）

Web 不能直接调用 AGSL `RuntimeShader`，拆成四层合成：

1. **Backdrop 模糊层**：`backdrop-filter: blur(radius) saturate(...)`（`radius` = 官方 20 / 40 / 60dp；1 CSS px ≈ 1dp）。不支持 `backdrop-filter` 或 `data-glass="off"` → 直接使用官方 `containerColor` 回退（白 / `#2C2C2C`）。
2. **材质色层**：按官方 `GlassColorLayer` 顺序叠加，使用 CSS 混合模式近似：
   - `PlusDarker` → 黑色叠层（`mix-blend-mode: multiply` 或普通半透明黑，⚠️ 非完全等价，按视觉校准）
   - `SoftLight` → `soft-light`；`HardLight` → `hard-light`；`Overlay` → `overlay`；`Luminosity` → `luminosity`；`ColorBurn` → `color-burn`；`SrcOver` → 普通叠层。
   - `alpha`（透明度乘数）同时作用于色层、光照、描边与阴影；`enabled = false` 时只渲染内容，等价于关闭玻璃。
3. **边缘描边与阴影层**：`GlassEdgeStrokes`（`MiddleLight / MiddleDark` 用于导航栏 / 侧栏 / 抽屉，`SmallLight / SmallDark` 用于按钮 / 对话框，宽 0.5–1px）；`GlassShadows.*` 用 `box-shadow`；连续圆角用 `corner-shape`（Chromium 新特性，不支持时退化为同半径圆角，⚠️ 需特性检测）。
4. **颗粒 / 噪点层**：用内嵌 SVG `feTurbulence` 静态噪点（`pointer-events:none`），亮度对应 `NoiseCoefficient 0.0045` 的轻微抖动，避免纯 CSS 平滑模糊的塑料感。

> 组件映射：`puredThinGlass` → 顶部栏、侧栏、导航栏、按钮；`popupViewGlass` → 菜单；`dialogGlass` → 对话框 / 抽屉；`actionBarMask` → 顶栏滚动背景带（滚动进度驱动透明度）。

### 7.2 采样规则（避免「糊上自己」）

- 玻璃元素**不能**作为自身或其它玻璃元素的祖先（否则 `backdrop-filter` 采样出现自采样环 / 双重模糊）；每个浮层使用 `OverlayHost` 作为兄弟节点挂在 `body` 顶层，而非嵌在侧栏 / 顶栏内部。
- 折叠 / 弹出菜单用 portal 挂到 `body` 的 `#overlay-root`，使用窗口坐标定位并扣除宿主偏移（对应官方 `anchorBounds` 窗口坐标语义）。
- 有壁纸 / 背景时，`body::after` 的安全区遮罩继续保留，但只遮安全区与玻璃缝隙，不能覆盖玻璃本体（延续现有实现的有效经验）。
- 若布局必须把玻璃放在裁剪容器内，裁剪容器不得设置 `overflow:hidden` 影响投影；投影放到外层。

### 7.3 动效引擎（`ui/motion.js` + `ui/shape.js`，v0.2 调整）

- 统一提供：
  - `spring({damping, response, mass})`：半隐式积分，支持中途重定向（retarget）与初速度继承，**只用于直接操作 / `expressive` 性格 / `themeRequired` 的 Miuix 玻璃动效**。
  - `smooth({duration})`：`damping = 1.0` 的临界阻尼弹簧求解（对应 §4.7 `--rad-smooth-response 0.42s`），**默认动效性格的首选**；无过冲、可被 retarget。
  - `toCssLinear(spec)`：启动时采样生成 CSS `linear()` easing（`@supports (transition-timing-function: linear(...))` 检测）；不支持时降级为 `cubic-bezier(0.32, 0.72, 0, 1)` 近似或 JS 求解。
  - `waapi(el, keyframes, springOrTokens)`：WAAPI 驱动；透明度只用 `tween`（Miuix `fadeIn 80ms / fadeOut 150ms`、MD3 effects、Fluent duration 令牌）。
  - `shape.morphRect / morphRadius / sharedElement / capsuleMorph`（§4.7.3）：FLIP / View Transitions / `corner-shape` 特性检测；不支持时退化为淡入 + 普通圆角。
  - `shape.cornerShapeSupported()`：`CSS.supports('corner-shape', 'squircle')`；仅影响连续圆角增强，不影响布局与阴影回退路径。
- **契约门禁**：组件控制器调用 `motion.spring` 必须带 `reason`（`gesture` | `themeRequired` | `expressive`）；`data-motion="smooth"` 时非上述 reason 的弹簧调用在开发模式直接告警并降级为 `smooth()`。`data-motion="reduced"` 时全部走 `fade ≤150ms`。
- **监听可见性**：JS 弹簧 / smooth 在 `document.hidden` 时直接结算到终态，避免后台停摆累积（UI 动效不承担业务时序）。
- **减少动态**：`prefers-reduced-motion` 或应用内开关 → 仅短淡入淡出；玻璃按下缩放、锚点形变、视差、形状变形全部禁用；保留状态层的即时颜色变化。
- **Miuix 专项**：所有 `GlassMotion` 值集中在 `themes/miuix/motion.js` 并可单测（damping / response 换算 stiffness 与采样曲线）；`GlassNavigationRail` 形变行弹簧按 `position` 递减规则实现；拖拽取消必须恢复到当前选中项且不触发回调。**非玻璃组件**在 `smooth` 下统一用 `smooth()` / 曲线，不额外加弹簧。
- **MD3 专项**：`themes/md3/motion.js` 暴露 Expressive / Standard 两套 12 个弹簧令牌；`smooth` 默认选 Standard（damping 0.9 / 1.0），`expressive` 选 Expressive；effects 强制 damping = 1.0；页面转场用 legacy easing 表。
- **Fluent 专项**：`themes/fluent/motion.js` 暴露 8 个时长 + 9 条曲线令牌；所有 `transition` 必须引用令牌，禁止散落手写 cubic-bezier。
- **主题切换 / 预测返回**：`ThemeTransition` 与 `BackController` 只使用 `smooth` / 淡入淡出，不跟随 `expressive` 回弹；预测返回进度驱动期间不启动任何自动动画。

### 7.4 保真边界（必须承认的差异）

| 项 | Miuix 原生 | Web 方案 | 结论 |
|---|---|---|---|
| 动效曲线与弹簧 | Folme spring（damping / response） | 同一组 damping / response 的 JS 弹簧求解；CSS `linear()` 采样 | **一致**（可做数值断言） |
| 模糊半径、色层顺序、阴影、描边、圆角、尺寸 | 官方值 | 官方值 | **一致**（`PlusDarker` 等混合模式为近似） |
| 折射 / 光照 / 色散 / 全屏 RuntimeShader | AGSL 着色器逐像素 | 无 CSS 等价物；可选 WebGL 着色器做轻微边缘折射 | **基线近似**；按 D8 确认：CSS 分层为默认基线，WebGL 折射仅作为可选增强 |
| 手势中断 / 重定向 | Compose 弹簧物理 | JS 弹簧支持 retarget 与速度继承；`pointer events` + `setPointerCapture` | 一致 |
| 低版本 / 弱设备 | 原生自动退化为不透明容器色 | `@supports` + `data-glass` + 性能档检测 | 一致语义 |

---

## 8. 响应式、输入与侧边栏

### 8.1 平台适配层（`core/platform.js`）

输出并写到 `<html>`：

- `data-platform`：安卓 WebView（`RadMusicNative` / UA）→ mobile；桌面 WebView2 / 桌面浏览器 → desktop；窗口宽度参与响应的断点另算。
- `data-input`：`touch` / `hybrid`（触摸本 + 鼠标）/ `pointer`，由 `matchMedia('(hover:hover) and (pointer:fine)')` 与最近输入事件判定；用于 hover 态、右键菜单、触控目标放大。
- `data-glass`：`full`（默认）/ `reduced`（`prefers-reduced-transparency` 或用户关闭）/ `off`（`backdrop-filter` 不支持、低端设备、低电量策略）。安卓壳可经 JS 桥上报系统「移除透明效果」设置（新增桥字段，可选）。
- `reducedMotion`：`prefers-reduced-motion: reduce` 与应用内开关（`motion_character = reduced` 或 `motion_reduced`）。
- `motionCharacter`（v0.2）：`smooth` / `expressive` / `reduced`，写到 `data-motion`，决定组件控制器允许的动效手段（§4.7）。
- `backCapabilities`（v0.2）：`{ native: 'predictive' | 'legacy' | 'none', edge: 'left' | 'right' | 'both' }`；安卓 API 34+ → `predictive`（带进度），API 33 → `legacy`（可拦截无进度），API < 33 / 浏览器 → `legacy`（拦截）/ 浏览器原生历史。
- `shapeCapabilities`：`corner-shape`、View Transitions、`linear()` 支持情况，写入 `<html data-shape="...">` 供主题渐进增强。
- 尺寸：CSS 像素近似 dp（WebView 默认 1 CSS px = 1 dp）；用 `ResizeObserver(document.documentElement)` 或 `window.resize` 更新宽度档，**只改 `data-width`，不按设备型号判断**。
- 安全区：继续用 `--safe-top` / `--safe-bottom` 行内变量；键盘弹出时（安卓 `visualViewport` 变化）给底部 dock / 输入面板让位。

### 8.2 三套主题的断点与导航形态

| 宽度（CSS px） | MD3（600 / 840 / 1200 / 1600） | Miuix（600 / 840 / 1200 / 1600，按 Android 窗口尺寸类） | Fluent（640 / 1007 / 1008） |
|---|---|---|---|
| < 600 | 底部 NavigationBar：最多 5 个可见项（主页 / 曲库 / 搜索 / 发现 / 设置，**设置固定末位**）；有隐藏项时以「更多」占位并压缩可见项 | GlassNavigationBar 浮动胶囊：同上语义，最少保留「设置」+「更多」 | LeftMinimal：顶栏汉堡 + Acrylic 覆盖面板（主页 / 全部目的地；设置固定底部） |
| 600–839 | Collapsed rail（96dp，图标+标签） | 折叠状态 rail（顶部文字胶囊）或导航栏，按可用高度 | 600–640 仍 Minimal；641+ LeftCompact 48px 仅图标 |
| 840–1199 | Expanded rail（256dp） | GlassNavigationRail 展开 250dp（默认展开，可折叠成顶部胶囊） | 641–1007 LeftCompact 48px；1008+ Left 展开 320px |
| 1200–1599 | Expanded rail + 限宽内容 | 展开 250dp + 限宽 | Left 展开 320px + 内容 24px 边距 |
| ≥1600 | Expanded rail + 可选第三窗格 | 展开 250dp | Left 展开 320px |

> 断点只决定**导航容器形态**；具体显示哪些按钮由 `nav_hidden`、`nav_more` 与 `GET /music/plugins` 的 `sidebar` 元数据共同决定（§8.5 / §9.5）。一级固定顺序：`home → library → search → discover`，随后是按 `sidebar.order` 排序的**可见插件入口**（含内置插件），最后固定「settings」；其余核心二级入口与隐藏项进入「更多 / 全部功能」。移动 dock 只放宿主一级项 + 设置，插件入口与二级入口统一进「全部功能」面板（避免底栏超过 5 格）。

### 8.3 侧边栏状态机与「缩略显示」设置

**状态机**：`expanded`（完整侧栏 / 面板）↔ `collapsed`（缩略）。移动端（<600 / <640）没有常驻侧栏，底部导航或汉堡面板；`sidebar_collapsed` 只作用于宽屏。持久化字段沿用 `sidebar_collapsed`，新增 `sidebar_collapsed_style ∈ { auto, icon, icon_label }`。**展 / 收动画统一遵循 §6.3.5 的 Miuix 式形变编排**。

| `sidebar_collapsed_style` | MD3 | Miuix | Fluent |
|---|---|---|---|
| `auto`（跟随主题规范，默认） | Collapsed rail 96dp：图标 + 标签（官方） | 顶部居中**文字胶囊** 44dp 高（官方 `GlassNavigationRail` 折叠态；无图标列，文字可拖拽选择 + 展开开关） | 48px（CSS px）icon-only 面板（官方 LeftCompact） |
| `icon`（仅图标） | 80dp 图标 rail（baseline 宽度）+ tooltip / `aria-label`；**规范外扩展**（MD3 rail 要求标签） | 自定义紧凑玻璃胶囊（图标 + 展开开关），高 44dp；**规范外扩展**（Miuix 折叠态为文字胶囊） | 48px 仅图标（官方 LeftCompact，与默认一致） |
| `icon_label`（图标+文字） | 96dp collapsed rail（与 `auto` 一致；可把 collapsed 宽度调到 96–120dp 适配 200% 字号） | 文字胶囊（同 `auto`；如强制竖排图标+文字则变为自定义 100–120dp 侧栏，**规范外扩展**） | 紧凑宽度扩到 96–120px 显示图标+标签；**规范外扩展**（WinUI 紧凑态默认仅图标） |

**实现要点**：
- 缩略态下所有项仍须有可访问名称（`aria-label` 或隐藏可视标签 + tooltip）；触控目标 ≥48dp（Fluent 桌面 40px 视觉 + 32px 最小点击区按官方，触摸设备放大到 44/48）。
- 文本缩放 200% 时，`icon_label` 优先自动提升到 `icon` 或加宽侧栏，不允许截断省略号（MD3 明确不要缩小字号 / 省略号换行）。
- 展 / 收动画严格按 §6.3.5：Miuix 用 300ms 形变曲线 + 行弹簧；MD3 / Fluent 共用编排但用各自 `smooth` / 曲线；不再使用「整块淡出 + 宽度瞬变」。
- 展 / 收过渡期间禁止内容跳动：内容区宽度与侧栏同一进度驱动（grid 列插值 / 内容 inset），或动画期间给内容加 `contain: layout`。
- 侧栏形变过程中**不重建玻璃模糊层**：容器尺寸用 `transform` 驱动视觉外壳，内部导航列表宽度随进度裁剪；动画结束才提交最终布局（避免每帧 `backdrop-filter` 重新分配）。

### 8.4 桌面与移动差异检查表

| 能力 | 移动（触摸） | 桌面（鼠标 / 键盘） |
|---|---|---|
| 导航 | 底栏 / 汉堡面板 + 返回手势（安卓） | rail / 侧栏常驻或 pin；快捷键聚焦；Esc 关闭 |
| 上下文操作 | 长按 / 行尾「⋯」按钮 | 右键 `contextmenu` 用主题菜单组件；同样提供「⋯」按钮作为快捷键替代 |
| Hover / Focus | 无 hover 依赖；focus 用于外接键盘 | 必须 hover 态、`:focus-visible` 焦点环（各主题描边规格） |
| 拖拽 | 长按触发，滚动优先 | 指针按下即拖，拖拽态提升 + 半透明 + 放置指示 |
| 滚动 | 惯性滚动 + 下拉刷新（Miuix 可用 PullToRefresh） | 滚轮 + 滚动条样式；滚动条按主题；顶部栏随滚动折叠 / 背景带 |
| 抽屉 | GlassBottomSheet / BottomSheet / Drawer | 优先 side sheet / 对话框 / 菜单，不贴底边 |
| 系统 | `--safe-*`、物理返回（预测手势）、媒体通知、性能降级 | WebView2 窗口、Web Message 媒体同步、无系统返回 |

### 8.5 导航项显隐：「除设置外，每个侧边栏按钮都能隐藏」（v0.2，定稿）

**数据模型**
- 新增设置 `nav_hidden: string[]`（v0.2）；元素为导航项 ID：
  - 内置核心路由：`CORE_NAV_ITEMS` 中除 `settings` 外的 id（`home` / `library` / `search` / `discover` / `playlists` / `albums` / `artists` / `mv` / `downloads` / `import`）。**不含 `convert` 或任何插件按钮**——`convert` 由 ffmpeg 插件的 `sidebar` 声明生成（§9.5）。
  - 插件入口：`plugin:<pakagename>`（来自插件 `sidebar.enabled` / `sidebar.order`，是否出现在导航完全由插件元数据决定，不写死在宿主代码里；渲染为导航项后与其他项共用同一个隐藏开关）。
- **`settings` 固定显示、不可隐藏**：`nav_hidden` 中即使出现 `settings` 也一律忽略（前端开关禁用并标注「固定显示」；后端 `settings.cpp` 清洗时直接剔除，防手改配置）；设置入口永远是导航最后一项（桌面 rail / Fluent 面板底部；移动 dock 最后一格）。
- 语义：**隐藏 = 从所有导航表面移除该按钮**（桌面侧栏 / rail 及「更多」分组、移动底栏、Fluent 导航面板），但**页面本身仍存在且可通过 URL / 「全部功能」进入**；`nav_hidden` 不删除数据、不影响路由守卫与权限。
- 与 `nav_more` 的关系：`nav_more` 继续负责桌面侧栏的次级分组；被 `nav_hidden` 的项从 `nav_more` 中也排除。默认内置可见一级项：`home, library, search, discover` + 固定 `settings`；`playlists, albums, artists, mv, downloads, import` 默认进入「更多 / 全部功能」；插件入口默认可见（若其 `sidebar.enabled=true` 且未隐藏），按 `sidebar.order` 排在核心一级项之后、设置之前。
- **插件入口来源（v1.1）**：`buildNavModel({ plugins, hidden, mode })` 消费 `GET /music/plugins` 的列表——仅 `plugin.enabled !== false && plugin.sidebar && plugin.sidebar.enabled === true` 生成条目；`sidebar.order`（缺省 100）升序，同序按标题、`pakagename` 字典序；标题取 `sidebar.title || plugin.name || pakagename`；入口动作是打开该插件 `ui.panel`（内置插件同规则）。插件被禁用 / 卸载时入口自动消失，其 `nav_hidden` 项随清理。
- 当前路由被隐藏时：页面仍正常渲染，只是导航中无高亮；返回键按 §8.6 的层级继续工作。
- 隐藏「主页」时：启动 / 空 hash 仍默认打开主页（`#home`），只是主页不出现在导航里；设置页开关旁提示「启动仍默认打开主页」。
- 图标：插件入口的图标按 §9.5 的解析顺序与消毒规则处理；核心项使用主题图标集。

**防锁死兜底：「更多 / 全部功能」**
- 设置入口不可隐藏，因此导航永远至少有「设置」一项；**只要存在任意隐藏项**（隐藏的导航按钮或插件入口），导航末尾自动出现**不可隐藏**的「更多 / 全部功能」按钮：
  - 桌面 rail：底部固定（位于设置上方）；折叠态为图标按钮（`menu` / `more` 图标）+ 可访问名称「全部功能」。
  - 移动底栏 / dock：最多 5 格，**「设置」固定占最后一格**。无隐藏项时，前 4 格依次显示可见一级项（主页 / 曲库 / 搜索 / 发现）；存在隐藏项时，倒数第二格固定给「更多 / 全部功能」，其余可见一级项按顺序占用前面最多 3 格，放不下的进入「更多」。Fluent 移动端走汉堡面板，面板底部固定「设置」+「全部功能」两行。
- 「全部功能」面板/页：列出全部内置目的地 + 已启用插件入口（包括被隐藏的），带图标、名称、插件标识；被隐藏项与普通入口**一致显示**（不灰显），仅在设置页内标注已隐藏；点按进入后按当前状态高亮；面板本身是浮层，注册返回层（§8.6）。用户在设置页关掉某个隐藏项后，它会立即回到原导航位置。
- 即使隐藏除设置外的全部按钮：导航仍显示「设置」(+「更多 / 全部功能」)，不会出现空白导航。

**设置界面（设置 → 外观 → 侧边栏 / 导航）**
- 分组「导航按钮」：逐项显示 `图标` + `名称` + `所属分组`（一级 / 更多 / 插件）+ 显示开关；插件项以 `插件` 徽章区分；插件被禁用 / 卸载时该项灰显并自动从 `nav_hidden` 清理。
  - **「设置」行**：开关禁用、固定开启，右侧带锁 / 「固定显示」字样与说明「设置入口不可隐藏」。
  - **「主页」行**：开关可用；关闭时展示提示「启动仍默认打开主页」。
- 操作：每项开关即改即存（`saveSettings({nav_hidden})`）；「全部显示 / 恢复默认」两个按钮（恢复默认 = `nav_hidden: []`）；桌面端改动时侧栏即时播放显隐（淡出 / 原位让位，不做整栏重播）。
- 数据校验（`settings.cpp`）：`nav_hidden` 仅接受字符串数组，去重，单项长度 ≤ 64、总数 ≤ 64；仅接受除 `settings` 外的已知内置 route 或 `plugin:` 前缀，`settings` 与其余非法值直接丢弃；`.rdmbak` 备份自动包含；旧版本读到未知字段忽略。

**交互与无障碍**
- 开关用主题 `Switch`（`role="switch"` + 行 label 关联；「设置」行 `aria-disabled="true"` 且不可聚焦到开关或呈只读状态）；「更多」按钮有 `aria-haspopup` / `aria-expanded`；隐藏项在 DOM 中不存在于主导航（不是 `display:none` 保留 Tab 焦点）；「全部功能」面板内用 roving tabindex。
- 视觉：项的隐藏 / 恢复只影响该项，导航布局用 160–220ms `smooth` 让位过渡（`smooth` 性格下无回弹）；不重播整个侧栏入场；「设置」项始终存在且高亮逻辑与其他项一致。

### 8.6 预测返回与统一返回栈（v0.2，修复现有返回 bug）

#### 8.6.1 现有问题清单（必须一并修掉）

| # | 现状 | 后果 |
|---|---|---|
| B1 | `MainActivity.handleBack()`：`web.canGoBack() ? web.goBack() : confirmExit()`（`onBackPressed` 与 `onKeyDown` 都进这里） | 按返回是让 WebView 走浏览器历史，不感知应用内浮层：弹窗打开时按返回会跳回上一个页面甚至直接退出 |
| B2 | `enableOnBackInvokedCallback="false"`，未注册 `OnBackInvokedCallback`，targetSdk 34 | Android 13+ 无预测返回手势预览，也无法把返回进度交给前端 |
| B3 | 浮层（modal / ctx-menu / queue / player-page / MV / 插件面板 / 画质菜单）都没有进任何返回栈 | 不能「先关浮层」；多个浮层之间没有关闭顺序 |
| B4 | `openModal` 只有一个 `#modal` 容器，`confirmDialog` 会覆盖当前弹窗并触发上一个 `onClose` | 嵌套弹窗（如歌单里再确认、插件授权里再确认）会同时关闭/返回值错乱 |
| B5 | `settings.js` 的 `mobileFromHome` 布尔 + `history.back()` 判断「从哪来」 | 深链、刷新、子页互跳、插件详情返回层级不稳定 |
| B6 | `navigate()` 只 `replaceState`，而设置子页用 `location.hash = ...` 推历史，`history.back()` 与 `hashchange` 混用 | 浏览器历史与页面层级不一致；安卓返回和界面返回按钮行为不一致 |
| B7 | Escape 处理器只关画质菜单与播放页（且 `mvStage.open` 直接 return） | 桌面键盘用户无法用 Esc 逐层关闭弹窗 / 右键菜单；安卓返回不产生 Escape 事件，不能依赖键盘事件兜底 |
| B8 | 关闭按钮直接改 DOM / 改状态；返回键走 `web.goBack()` | 两条关闭路径不等价，动画、焦点归还、历史同步、副作用清理都可能缺一半 |

#### 8.6.2 返回层级（严格层级，手机端唯一标准）

```text
优先级（栈顶先关）：
① 瞬时浮层：画质菜单 / 右键菜单 / 下拉菜单 / Popup / Tooltip 外的气泡（Tooltip 不拦截）
② 对话框栈：任意 Dialog / Confirm / Prompt / 搜索浮层 / 插件面板 iframe（严格 LIFO，可嵌套）
③ 抽屉：队列抽屉、筛选/更多 BottomSheet、SideSheet（含嵌套滚动状态保留）
④ 全屏层：MV 舞台（关闭回播放页/来源）；全屏图片预览等
⑤ 播放页 PlayerPage（关闭回打开它的来源页，保留页面滚动位置与列表状态）
⑥ 设置子页：settings/plugins/<id> → settings/plugins → settings/<tab> → settings
⑦ 详情页：playlist/<id> → playlists；album/<id> → albums；artist/<id> → artists；mv 详情 → mv 列表；其余详情按父列表
⑧ 一级页面：library / search / discover / settings（子页已退尽时）→ 主页 home
⑨ 主页 home：无应用内可退目标 → 交给系统退出（Android 13+ 系统预测回桌面；API<33 双击返回退出）
```

**路由父子表（`core/router.js` 的 `parentOf(route, params)`）**

| 路由 | 父级 | 返回行为 |
|---|---|---|
| `home` | `null` | 交给系统 / 双击退出 |
| `library` / `search` / `discover` / `settings` | `home` | 回主页（若来自其他一级页也不累积，始终回主页） |
| `playlists` / `albums` / `artists` / `mv`（视为曲库二级） | `library`（并恢复对应二级 tab） | 曲库对应 tab |
| `playlist/<id>` | `playlists`（回曲库 · 歌单） | 保留列表滚动位置 |
| `album/<id>` | `albums` | 同上 |
| `artist/<id>` | `artists` | 同上 |
| `settings/<tab>` | `settings` | 设置分类列表（桌面回桌面设置首页面板） |
| `settings/plugins` | `settings` | 设置首页（桌面保留设置页） |
| `settings/plugins/<id>` | `settings/plugins` | 插件列表 |
| `downloads` / `import` / `convert` | `settings`（或进入时的来源页 `from`，仅在直接深链时回 settings） | 来源页 |
| 任意深链直达详情 | 自动构造祖先链 `[home, …, 当前]` | 保证第一次返回不会直接退出应用 |

- **一级 tab 切换**（底栏 / 侧栏一级项）：重置路由栈为 `[home, target]`（`home` 为 `[home]`）；不保留之前 tab 的详情层级。因此「曲库 → 专辑详情 → 点搜索 tab → 返回」→ 回 `home`，绝不回到旧详情。
- **二级 tab 切换**（曲库内「曲库 / 歌单 / 专辑 / 歌手 / MV」）：视为同层切换，更新当前栈顶为 `library/<tab>`，不推新历史；返回回 `home`（或详情返回对应 tab）。
- **浮层不属于路由栈**：打开浮层不改变 URL 路由，但入 `layerStack` 并推一条 history sentinel（见 8.6.3），关闭后回到原路由。
- **不保留的情况**：Toast / Snackbar 不拦截返回（自动消失）；正在拖拽中的浮层先取消拖拽再按层级关闭；正在播放动画的浮层忽略重复返回（防连按）；键盘输入法可见时由系统先收键盘（不触发应用层返回）。

#### 8.6.3 `BackController`（`core/back.js`）与历史同步

```js
BackController = {
  // 路由层
  routeStack: [{route: 'home'}, ...],          // 规范化祖先链，栈顶为当前页
  pushRoute(route, params, {replace?}),        // 按 parentOf 规范化，pushState（replace 仅用于参数同步）
  // 浮层 / 全屏层
  layerStack: [{id, kind, dismissible, preview, commit, cancel, historyToken, historyPushed}],
  pushLayer(layer),                            // 注册 + 压栈 + history.pushState({rad:true, layer:id})
  dismissTop({fromBack = true, velocity = 0}), // 通过层自己的关闭动画关闭；内部 popstate 不再重复处理
  requestBack(),                               // 唯一返回入口：优先 layerStack 栈顶 → routeStack 上一层 → 回 false
  canGoBack(),                                 // 通知原生 setBackEnabled；同时驱动返回按钮可见性
}
```

- **唯一入口**：安卓物理返回 / 预测回调、桌面 `Alt+←` / 浏览器 Back、Esc、界面上的返回按钮、Android 系统返回手势，**全部调用 `BackController.requestBack()` 或对应的层 dismiss**；禁止页面再各自 `history.back()`（删除 `settings.js` 的 `mobileFromHome` / `goSettingsHome` 逻辑）。
- **历史映射**：每次 `pushRoute` 写 `{rad: true, type: 'route', route, params, depth}`；每个浮层 `pushLayer` 写 `{rad: true, type: 'layer', id}`（同一条路由地址）；关闭成功后回退该条 history entry。`popstate` 到达时：
  - 若 `state.type === 'route'` → 将路由栈对齐到该 route（必要时按 `parentOf` 重建祖先链），重渲染页面；
  - 若 `state.type === 'layer'` 且当前层栈更深 → 关闭栈顶直到匹配（只播一次退出动画）；
  - 若 `popstate` 的目标不是 `rad` 状态（用户从外部历史回来）→ `replaceState` 归位到 `home`，防止离开应用。
- **关闭路径统一**：关闭按钮 / 外部点击 / Esc / 返回手势都走层的 `dismiss()`；`dismiss()` 负责退出动画、清理副作用（定时器、轮询、播放？不停止播放）、焦点归还到打开它的触发元素；`BackController` 只负责栈与历史。
- **路由切换动效**：返回（pop）用反向转场（前进 / 后退 slide + fade 由主题决定）；`smooth` 性格下无回弹；`reduced` 仅 120ms 淡入淡出。**返回页不重新播放首屏入场动画**，仅恢复滚动位置。
- **页面状态保持**：路由切换时不销毁播放器 / 搜索状态；列表滚动位置按 route + key 缓存（`scrollPositions` Map，返回时恢复）；设置子页返回时保持设置列表滚动与分类高亮。

#### 8.6.4 安卓预测返回接入（`MainActivity.java` + `AndroidManifest.xml`）

**清单**：`android:enableOnBackInvokedCallback="true"`（保留 `targetSdk 34`；`minSdk 24` 不变）。

**原生侧**
- **API 34+（`Build.VERSION.SDK_INT >= 34`）**：注册 `OnBackInvokedCallback` 实为 `android.window.OnBackAnimationCallback`：
  - `onBackStarted(BackEvent)` → `evaluateJavascript("window.RadMusicBack?.start({edge: <swipeEdge>, progress: <progress>})")`；
  - `onBackProgressed(BackEvent)` → 转发 `progress`（0..1）与横向位移（px 换算）；**不做节流**，JS 侧用 rAF 合并到下一帧只改 transform / opacity；
  - `onBackInvoked()` → `window.RadMusicBack?.commit()`；
  - `onBackCancelled()` → `window.RadMusicBack?.cancel()`。
  - 仅在 `backEnabled == true` 时注册；为 `false` 时注销，让系统执行**预测回桌面**动画。
- **API 33（`SDK_INT == 33`）**：注册普通 `OnBackInvokedCallback`（无进度），`onBackInvoked()` → `window.RadMusicBack?.invoke()`（JS 层按层级关闭或返回 false）；`backEnabled == false` 时注销。
- **API 24–32**：保留 `onBackPressed()` / `KEYCODE_BACK`；先调用 JS `window.RadMusicBack?.invoke()`，JS 返回/`backEnabled == false` 时：若加载或错误遮罩显示 → 现有 `confirmExit()`；否则两次返回退出（2000ms 内）。
- **状态变更**：JS 通过现有 `RadMusicNative` 桥新增 `setBackEnabled(boolean)`（也可用 `evaluateJavascript` 返回值读取）；`MainActivity` 只更新标志并按 API 注册 / 注销回调。加载中 / 错误遮罩存在时强制按旧逻辑处理。
- **输入法**：优先让系统处理 IME 返回（系统回调优先级高于应用）；若测试机型上 IME 可见时仍触发应用回调，则在 JS 侧 `requestBack` 开头判断 `document.activeElement` 为可编辑元素且 `visualViewport.height` 明显缩小时先 `blur()` 并返回 `true`（收键盘，不退层）。
- **预测返回期间禁止叠加动画**：`BackController` 在 `start` 后对顶层 `setPreviewProgress(p)` 直接赋值，不再启动 `smooth()` / 弹簧；`commit` 后在 150–220ms 内播完退出（`reduced` 直接 80ms 淡出）；`cancel` 反向 180ms `smooth` 回位。

**JS 桥（`window.RadMusicBack`）**：`start({edge, progress})`、`progress(progress)`、`commit()`、`cancel()`、`invoke()`（无进度旧系统 / 第三方触发）、`canGoBack()`（供原生查询，可选）。

#### 8.6.5 预测返回预览的视觉映射（越靠栈顶越先响应）

| 栈顶 | 预览（`progress` 0→1） | 取消 / 提交 | 主题差异 |
|---|---|---|---|
| 瞬时浮层（菜单 / 画质 / 下拉） | 从锚点缩小淡出（scale 1 → 0.92，opacity 1 → 0.6，`transform-origin` 指向 anchor） | 取消：回位；提交：走主题退出曲线 | Miuix 走 `GlassPopup` 退出弹簧；MD3/Fluent smooth |
| Dialog / 确认框 | 面板 scale 1 → 0.94、圆角 24/28/8 → +4px、透明度渐隐；Smoke / Scrim alpha 跟随 | 取消回弹到稳定态；提交走 `dialogExit` / `smooth` | Miuix `dialogGlass` 官方 `dialogExit(0.95, 0.15)`；MD3 Standard spatial；Fluent `AccelerateMid + Fast` |
| BottomSheet / 队列抽屉 | 面板 `translateY(progress × 高度)`，顶角圆角随进度增大到 32/40（形状平滑），遮罩淡出；内容不重新布局 | 取消回落到原位（≤180ms smooth）；提交滑出后卸载 | Miuix 支持预测返回 + 嵌套滚动传递；MD3 纵向展开；Fluent 抽屉 / 侧面板用 Decelerate/Accelerate |
| 全屏播放页 | 向来源位置收缩（共享元素：封面 → Hero 封面 / 迷你播放条），圆角从全屏 0 → 卡片圆角，底层来源页淡入 | 取消展开回全屏；提交 `morphRect` 完成并卸载 | 三主题均用形状平滑过渡（§4.7）；Miuix 播放页顶栏玻璃边缘淡出 |
| MV 舞台 | 等比缩小回播放页区域 + 淡出 | 同上 | 同上 |
| 路由返回（无浮层） | 页面内容随进度轻微平移 / 缩小（≤ 8px / 0.98），上一级页面边缘淡入预览（仅顶栏标题可略露） | 取消回位；提交切回父页面（禁用新入场动画） | `smooth` 无回弹；Miuix 仅用淡入 + 位移，避免与玻璃冲突 |
| 主页（根） | **不注册应用回调** → 系统自带预测回桌面动画（API 33+）；API < 33 用双击退出 toast | — | — |

**预览层实现约束**：所有预览只写 `transform`、`opacity`、`filter`（可选轻模糊）与有限圆角；不做模糊重算（不改变玻璃 `backdrop-filter` 半径）；不触发组件重渲染（用 `data-back-preview` 类 + CSS 变量）；预览期间禁止滚动与新浮层打开。

#### 8.6.6 关闭后的焦点、状态与并发保护

- **焦点归还**：层记录 `triggerEl`；关闭动画完成后 `focus({preventScroll:true})` 回触发按钮；若触发元素已被重渲染销毁，焦点落到该层所在页面的标题 / 主区域（`tabindex="-1"`）。
- **防连按**：`requestBack()` 在退出动画期间对同一层幂等（再次调用返回 false 或排队下一层需 120ms 间隔）；`popstate` 与界面关闭同时发生时只执行一次。
- **异步关闭**：有未完成提交（如删除歌单 / 保存设置）的对话框若 `dismissible:false`，预测返回应被拒绝（不注册回调或不提供预览），不能关闭一半。
- **iframe 插件面板**：宿主层负责关闭；iframe 内自己的历史不接入宿主（面板内链接用 `OPEN` 或内部状态管理，不改变宿主地址栏）；面板关闭时先卸载 iframe 再回焦点。
- **与手势冲突**：应用暂不使用边缘侧滑抽屉；底部抽屉的纵向拖拽与安卓边缘返回手势不冲突（返回手势从屏幕边缘开始；抽屉内部横向拖拽控件先消费 pointer，不触发返回）。预测返回开始后，顶层层需取消进行中的拖拽 / 惯性滚动。
- **无障碍**：返回后页面 `h1` / 主标题获得焦点并播报「返回 X 页」；预测返回预览不依赖视觉；所有浮层保留显式关闭按钮与 Esc。

---

## 9. 插件组件扩展体系（让每个组件都可被修改）

### 9.1 扩展模型：一个 ID、四种改法

| 级别 | 插件声明 | 能改什么 | 风险 / 权限 | 示例 |
|---|---|---|---|---|
| L1 令牌 | `ui.tokens`（按主题 / 明暗） | 任意组件暴露的 `--rad-*` 令牌（颜色、圆角档位、高度、玻璃 alpha 等） | 低；`ui` 即可 | 插件把播放栏改成琥珀色；调整窗口圆角档 |
| L2 变体 / 属性 | `ui.components[id].variant / props` | 组件契约里的枚举变体与布尔属性（不能写任意 CSS） | 低；`ui` | 让播放栏默认 `compact`；设置页行默认双行摘要 |
| L3 插槽 | `ui.slots` + `ui.components[id].slots` | 往契约声明的插槽塞自己的界面（iframe 沙箱或声明式按钮组） | 中；`ui` + `sidebar`/面板权限 | 均衡器在播放栏加「EQ」按钮；推荐插件在发现页卡片右上角加「不感兴趣」 |
| L4 渲染器 | `ui.renderers[id]` | 完全替换组件某部件 / 整个组件的视觉与交互（在沙箱 iframe 渲染，宿主桥接数据与事件） | 高；新增 **`ui_override`** 权限 | 第三方插件给播放栏做自定义磁带皮肤；给设置行做自定义控件 |

> 「每个组件」的保证方式：所有组件在 `registry.js` 注册并发布契约（§4.3），`settings → 插件 → 组件扩展` 页列出每个组件的可改项与实际生效的覆盖来源；第三方测试用「契约一致性测试」验证每套主题实现都实现了全部部件。

### 9.2 清单扩展（`plugindefine.json` → `ui`）

```json
"access": ["ui", "ui_override"],
"ui": {
  "panel": "web/panel.html",
  "settings": "web/settings.html",
  "tokens": {
    "themes": ["md3", "miuix", "fluent"],
    "light": { "player.bar": { "--rad-player-bg": "#3B2A12" } },
    "dark":  { "player.bar": { "--rad-player-bg": "#1E1608" } }
  },
  "components": {
    "player.bar": {
      "variant": "compact",
      "props": { "showQuality": true },
      "slots": { "actions.end": ["web/eq-button.html"] }
    },
    "topbar": { "props": { "dense": true } },
    "home.sections": { "slots": { "sections": ["web/home-recommend-card.html"] } }
  },
  "renderers": {
    "player.bar": { "entry": "web/player-bar.js", "parts": ["root"] }
  },
  "slots": ["sidebar.footer", "home.hero.actions", "home.artists.after"]
}
```

- `tokens` 只允许写入组件契约声明的令牌名；未声明令牌被忽略并记录日志（防止全局污染）。
- `renderers.entry` 由插件包 `web/` 提供，宿主以沙箱 iframe 加载，通过 `postMessage` 传递 props、事件回调、主题令牌快照；渲染结果挂载在 `data-rad-comp` 容器内的隔离层（Shadow DOM 或 iframe），宿主样式不可越界。
- 插件入口 `sidebar.enabled` / `sidebar.order` 渲染出的导航项同样受 `nav_hidden`（ID 前缀 `plugin:`）与 §8.5「全部功能」管理；插件禁用 / 卸载时由 `nav-model` 自动剔除并清理 `nav_hidden`。
- 任何插件打开的界面（`ui.panel`、登录页、内嵌面板、渲染器弹出的层）必须经 `BackController.pushLayer()` 注册，默认 `dismissible: true`；L4 渲染器不得自行监听系统返回或 `popstate`，关闭统一由宿主层代理，避免与严格返回层级冲突。
- 后端改动：`plugindefine.json` 校验（`ui.*` 文件存在、`ui_override` 权限枚举、大小 / 扩展名限制）、静态资源路由 `GET /music/plugins/{pakagename}/ui/{path}`（禁止 `..`）、`GET /music/plugins` 返回 `ui_contributions` 摘要、`pluginapi.md` 与 `api/pluginapi.md` 同步更新；`menu.items` 的 1054 差异一并补齐（历史遗留）。

### 9.3 解析顺序、冲突与回退

1. 内置主题默认实现。
2. 插件覆盖（L1–L4）：用户在「组件扩展」里设置优先级（数字越大越优先；相同优先级按 `pakagename` 字典序，保证确定性）。
3. 用户本地覆盖（设置里的手动令牌，最高）。
4. 运行时守卫：L4 渲染器加载超时（>800ms）、抛错、契约校验缺必需部件 → **自动跳过该覆盖**并回退到下一候选，错误提示写入插件详情页与日志；禁用 / 卸载插件立即重建受影响组件。
5. 冲突面板：同一组件被多个插件以不兼容变体声明时，设置页显示「冲突：A 与 B 都修改了 player.bar.variant」，由用户选主用或停用。
6. 主题切换时 L1 令牌按当前 `data-ui` 取对应分组；L4 渲染器重新挂载并收到新主题令牌，不得缓存旧主题 DOM。

### 9.4 内置插件示范

- `equalizer`（均衡器）：L3 在 `player.bar` 的 `actions.end` 插入按钮、在 `player.page` 插入 DSP 面板入口；L2 把设置行改造成滑块 + 数值。
- `recommend`（智能推荐）：既是主页「今日推荐 Hero」的数据源（`recommend_daily`），也可通过 L3 往 `home.sections` 插入「漫游 / 心情电台」入口卡、往 `home.hero.actions.end` 加「换一批」；L3 在发现页 `card` 增加「不感兴趣 / 更多类似」操作（现有能力）；L2 让推荐流卡片使用 `elevated` 变体。
- `bilibili` / `netease` 登录：保持 `ui.panel/login` iframe 方式，改为在主题化的 `plugin.panel` 容器中打开（Dialog / Sheet 由主题决定）；作为返回层注册，登录弹窗内返回先关弹窗而不是退出插件详情页。

### 9.5 插件侧边栏入口与图标（v1.1，D17）

**总则：侧边栏里没有任何「写死的插件按钮」**
- 当前实现里 `NAV_ITEMS` 固定包含 `convert`，`equalizer` 等插件的入口也没有从插件元数据生成；重构后**全部删除**：
  - 宿主核心导航 `CORE_NAV_ITEMS` 只保留：`home / library / search / discover`（一级）+ `playlists / albums / artists / mv / downloads / import`（二级 / 更多）+ 固定不可隐藏的 `settings`。**不包含 `convert`、equalizer、ffmpeg 或任何插件条目**。
  - 插件入口统一由 `GET /music/plugins` 返回的插件列表动态生成；**内置插件（equalizer、ffmpeg、recommend 以及安卓端 Java 内置插件）与第三方插件走完全相同的 `sidebar` 规则**，不存在特权硬编码。
  - 因此：`equalizer` 声明 `sidebar.enabled=true` → 显示；`ffmpeg` 当前 `sidebar.enabled=false` → **不显示**；若产品希望恢复「格式转换」入口，应在 `plugins/ffmpeg/plugindefine.json` 把 `sidebar.enabled` 改为 `true`（以及 `/music/plugins` 能读取到该字段），**不得**在前端把它写回核心导航。
  - 原 `convert` 页面 / 旧 `nav_more` 逻辑迁移后：点击插件入口 `plugin:<pakagename>` 打开该插件的 `ui.panel`（同源 iframe，放进主题化的页面或 `OverlayHost` 层，注册返回层）；没有 `ui.panel` 的功能插件（纯后台）不应声明 `sidebar.enabled=true`（后端导入校验拒绝或告警）。

**元数据（`plugindefine.json` → `sidebar`）**

```json
"sidebar": {
  "enabled": true,
  "title": "均衡器",
  "order": 60,
  "icon": "icon.svg",
  "icon_svg": "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\"><path d=\"M5 19V9M12 19V5M19 19v-6\"/></svg>"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `enabled` | boolean | 是否加入侧边栏；`false` / 缺省 = 不加入（即使插件已启用、正在运行）。旧 `boolean` 简写仍兼容 |
| `title` | string（≤40 字符） | 导航项标题；缺省用插件 `name`，再缺省用 `pakagename` |
| `order` | number（默认 100） | 升序排序；相同时按标题、再按 `pakagename` 字典序，保证多插件显示顺序确定 |
| `icon` | string（可选） | 相对插件包根的图标路径，支持 `.svg` / `.png` / `.webp` / `.jpg` / `.jpeg`；禁止 `..` 与绝对路径 |
| `icon_svg` | string（可选，≤16KB） | 内联 SVG（单色，建议 `fill` / `stroke` 用 `currentColor` 以跟随主题前景色）；服务端与前端双重校验，消毒失败回退下一来源 |

**图标解析顺序与渲染（前端 `resolvePluginSidebarIcon`，已实现）**

1. `sidebar.icon_svg`（内联 SVG）：白名单消毒后内联渲染，`20–24px`（按各主题导航图标尺寸），随主题文字色着色；
2. `sidebar.icon` 文件：
   - `.svg`：从同源 `GET /music/plugins/{pakagename}/sidebar-icon?v={version}` 取回文本 → 同一白名单消毒 → 内联渲染并按 `currentColor` 着色；取回失败 / 非 SVG 响应 → 回退为 `<img>`；
   - 位图（png / webp / jpg）：`<img>` 显示（`object-fit: contain`，不强行染色），加载失败触发 `onerror` 回退默认图标；
3. 插件顶层 `icon` 字段：走既有 `GET /music/plugins/{id}/icon` 路由，按文件后缀决定 SVG 内联着色或位图；
4. 以上皆无 / 被拒绝 / 加载失败：**主题默认图标 `plugin`**（三套主题各自图标集里的通用插件图标，`currentColor`，自动适配明暗与折叠 / 展开态）。

**安全与校验（不可省略）**
- **SVG 白名单消毒**（`sanitizeSvgMarkup`）：仅允许标签 `svg / g / path / circle / rect / line / polyline / polygon / ellipse`；仅允许展示属性白名单（`viewBox / fill / stroke / stroke-width / stroke-linecap / stroke-linejoin / fill-rule / clip-rule / opacity / transform / d / cx / cy / r / rx / ry / x / y / x1 / x2 / y1 / y2 / points` 等）；**拒绝** `<script>`、`<style>`、`<foreignObject>`、`<iframe>`、`<image>`、`<use>`、`<a>`、`<animate>`、`<set>`、`on*` 事件属性、`href` / `xlink:href`、`style` 属性、`url(...)`、`javascript:` / `data:` / `vbscript:` 协议、XML 处理指令 / DOCTYPE、超过 16KB 的内联 SVG、以及标签外层混入的非 SVG 标记。不合法一律视为无图标 → 回退。
- **服务端**：`PluginSidebar` 增加 `icon_svg` 字段与长度上限；新增 `GET /music/plugins/{pakagename}/sidebar-icon` 安全读取 `sidebar.icon`（仅包内相对路径、按后缀返回 MIME：`image/svg+xml` / `image/png` / `image/webp` / `image/jpeg`，单文件 ≤256KB、`X-Content-Type-Options: nosniff`，404 时前端回退）；`GET /music/plugins` 返回完整 `sidebar`（含 `icon_svg`）与插件 `icon` 元数据；`icon` / `icon_svg` 声明的文件存在性纳入导入校验（缺失时回退默认图标或告警，不阻塞插件启用）。
- **安卓内置插件**：`LocalServer` / 内置插件注册表在生成插件列表时，必须同样带上 `sidebar: {enabled,title,order,icon,icon_svg}` 与 `icon` 字段（从内置清单或 Java 侧元数据映射），否则它们也不能进入侧边栏；前端不区分「内置 / 第三方」。

**导航模型（已实现：`web/core/nav-model.js` + `tools/frontend-tests/nav-model.test.mjs`）**
- `buildNavModel({plugins, hidden, mode})` 输出：
  - `nav`：桌面侧栏 / Fluent 面板顺序 = 可见核心一级项（home / library / search / discover）→ 可见插件入口（`sidebar.order` 升序）→ 固定 `settings`；
  - `dock`：移动底栏只放核心一级项 + 固定 `settings`（插件入口不挤占底栏，统一进「全部功能」）；
  - `all`：全部核心项（含隐藏）+ 插件入口（含隐藏）+ 设置，供「全部功能」面板使用；
  - `hidden`：当前被隐藏的可隐藏项（含 `plugin:<pakagename>`）；`overflow.desktop / overflow.mobile`：是否需要「更多 / 全部功能」。
- 模式规则：`sidebar.enabled !== true`、`plugin.enabled === false`、缺 `pakagename` 的插件不生成入口；已启用但运行时崩溃的插件仍保留入口（打开后由 `plugin.panel` 显示错误，不静默消失）；同一个 `pakagename` 只生成一项。
- 隐藏：插件入口 id 为 `plugin:<pakagename>`，与核心项一样受 `nav_hidden` 管理；插件禁用 / 卸载时由 `nav-model` 自动清理 `nav_hidden` 中的对应项；「全部功能」中与普通入口一致显示（不灰显），设置页内标「已隐藏」。
- 可访问性：导航项是按钮 / 链接，可访问名称取 `sidebar.title`（或插件名），图标 `aria-hidden="true"`（装饰），插件标识以徽章 / `data-plugin` 标识但不进入可访问名称；折叠态 / 仅图标态通过 tooltip + `aria-label` 保留标题。
- 视觉：插件图标与核心图标同尺寸、同容器、同选中 / 按压态；位图图标居中 20×20（容器 24×24）；默认图标严格使用主题图标集（MD3 Material 风格、Miuix 线性、Fluent 线性），不允许退化成表情符号或文字占位。

**验收补充（并入 T2 / T8，见 §12.4）**
- 禁用 `sidebar.enabled`（改 manifest 或停用插件）→ 入口立即消失且不残留空白占位；重新启用 → 按 `order` 回到原位置；
- 内置 equalizer 与第三方插件使用同一渲染路径（DOM 上同为 `data-kind="plugin"`，无内置特判）；ffmpeg 在 `sidebar.enabled=false` 时不出现，改为 `true` 后出现在对应 `order` 位置；
- `icon_svg` 合法 → 着色随主题 / 明暗变化；含 `<script>` / `onload` / 外链 / 超长 → 被拒绝并回退下一来源；无任何图标 → 显示主题默认 `plugin` 图标；位图 404 / 损坏 → `onerror` 回退默认图标，不出现破图；
- 插件入口可被 `nav_hidden` 隐藏 / 在「全部功能」恢复；插件卸载后 `nav_hidden` 自动清理。

---

## 10. 设置、数据兼容与迁移

### 10.1 新增 / 调整设置项（需前后端双改）

| 字段 | 类型 / 取值 | 默认 | 说明 |
|---|---|---|---|
| `ui_system` | `md3` \| `miuix` \| `fluent` | `md3`（或按旧 `theme` 推断） | 组件主题 |
| `color_scheme` | `dark` \| `light` \| `auto` | `dark` | 新增 `auto`（跟随系统，`platform.js` 解析） |
| `sidebar_collapsed_style` | `auto` \| `icon` \| `icon_label` | `auto` | 缩略形态 |
| `nav_hidden`（v0.2 / v1.1） | string[]（核心 route id 或 `plugin:<pakagename>`；**不含 `settings`**） | `[]` | 除设置外每个侧边栏 / 底栏按钮可隐藏（含动态生成的插件入口）；插件入口是否出现首先由 `plugin.sidebar.enabled` 决定，隐藏只是在可见时从导航移除；`settings` 与非法项在后端清洗时丢弃；仍可经「全部功能」与 URL 进入；去重、单项 ≤64 字符、总数 ≤64 |
| `motion_character`（v0.2） | `smooth` \| `expressive` \| `reduced` | `smooth` | 动效性格；`reduced` 也可由系统 `prefers-reduced-motion` 强制进入；与旧 `motion_reduced` 取或（旧字段保留兼容） |
| `motion_reduced` | boolean | `false` | 兼容保留：为 `true` 时等同 `motion_character=reduced`（读时优先） |
| `glass_quality` | `auto` \| `high` \| `off` | `auto` | 玻璃 / 透明效果降级；`off` 等价 `data-glass=off` |
| `dock_blur` | 0–48 | 24 | 仅自由外观模式生效；严格主题忽略（见 D5） |
| `theme` | 旧字段 | — | 保留为强调色 / 种子色 id（violet/ocean/…/custom/rainbow）；`THEMES` 列表按 `ui_system` 解释 |
| `sidebar_collapsed` | boolean | — | 保留：宽屏展开 / 缩略 |
| 默认路由 | 常量（非设置） | `home` | `ROUTE_META` 新增 `home`；`NAV_ITEMS` 首项为 `home`；启动 / 空 hash 落 `#home`；未知路由回退 `home`（原为 `library`） |
| `theme_transition`（v0.2，可选开关） | boolean | `true` | 关闭后主题切换不做揭示动画（仅保留 150ms 淡化，照顾低端机 / 晕动敏感用户） |

后端：`settings.hpp` 增加字段、`settings.cpp` 的 `to_json` / `merge_json` 白名单与范围校验；`sanitize_appearance` 继续用于自由外观；`.rdmbak` 备份兼容无需变更（未知旧字段忽略即可）。前端：`appearance.js` 的 `applyAppearance` 仅在自由外观模式写入 `--c-*` 行内变量，严格模式不运行；`nav_hidden` 同时参与 `navSignature()` 使侧栏与底栏在设置保存后即时重绘。安卓壳改动仅涉及返回回调与 JS 桥（§8.6.4），不新增权限。

### 10.2 皮肤与 `.rsk`

- `.rsk` 增加可选顶层 `ui_system`、`seed`、`scheme`；旧皮肤按 `ui_system: "md3"` + `seed` 映射导入，`appearance` 保留在「自由外观」分组中，不自动开启。
- `.rsk` 签名 / 加密格式不变；`skinfile.js` 解析时对缺失字段给默认值。
- 旧 `THEMES` 与 `APPEARANCE_PRESETS`：`photo` / `solid` 预设转为自由外观预设，不再出现在严格主题的皮肤栏首位。

### 10.3 i18n

- 新增文案键：主题名、组件主题说明、侧边栏缩略三选项、减少动态、玻璃质量、组件扩展面板、插件冲突提示；**v0.2 新增**：主页（标题 / 今日推荐 / 播放今日推荐 / 曲库 / 歌手 / 最近搜索 / 推荐不可用兜底）、导航按钮显隐（全部显示 / 恢复默认 / 全部功能 / 已隐藏提示）、动效性格（平滑 / 主题原生 / 减少动态）、主题切换中状态、返回层级提示（键盘收起、退出确认）、预测返回相关无障碍播报；`langs/` 语言包补键，缺键回退中文。语言切换后组件层重渲染（沿用现有整页重渲染策略，但新架构可按主题令牌与文案分区更新）。

### 10.4 部署与同步

- 仍按既有规矩同步 `web/` → `api/build/web/`、`desktop/web/`、`android/assets/web/`、`%LOCALAPPDATA%\RadMusic\web\`；新增目录为 `web/core|ui|themes|screens|plugins|styles`，同步脚本若只拷贝根目录文件需确认递归拷贝（`cp -r` / `robocopy`）。
- 安卓 `build_apk.sh` 若显式列出 web 文件，需改为整目录拷贝；APK 体积增量目标 < 300KB（不含可选字体）。

---

## 11. 实施计划（渐进替换）

> 每个阶段都保持可运行、可回滚（feature flag `ui_revamp` 保留旧外壳直到阶段 4）。阶段顺序按「风险低的先验证设计系统，风险高的后迁移」。

| 阶段 | 内容 | 交付 / 验收 | 回滚 |
|---|---|---|---|
| P0 规范冻结 / 基础模块 | 文档定稿（D1–D17）；导出三套动效 / 形状令牌与基础模块：`ui/motion.js`、`ui/shape.js`、`ui/registry.js`、`core/back.js`、**`core/nav-model.js`（v1.1）**、三主题 `motion.js` 与单测 | 令牌数值单测：MD3 Expressive/Standard 各 12 组、Miuix 30 项 GlassMotion、Fluent 8 时长 / 9 曲线与源码一致；`smooth()` 无过冲；`nav-model`：核心导航无插件写死项、插件入口由 `sidebar.enabled/order/title` 生成、`nav_hidden` 忽略 settings、图标四级回退与 SVG 消毒；`back` 严格层级脚本 | 无用户可见变化 |
| P1 内核、外壳、导航与返回 | `platform / store / router / nav-model / back` 抽离；`AppShell` + 三主题 `nav.*` / `topbar` / `OverlayHost`；**新增 `home` 路由占位与 5 个一级目的地**；`nav_hidden` 模型 + 「全部功能」溢出；**插件侧边栏入口改为 `buildNavModel` 动态生成（移除 `convert` / equalizer 等硬编码；实现图标渲染与默认图标回退，§9.5）**；**侧栏 Miuix 式形变**（§6.3.5）；`OverlayHost` 改成多层栈（嵌套弹窗、菜单、队列、播放页、MV 全部经 `BackController`）；**安卓预测返回**（manifest + `OnBackInvokedCallback/OnBackAnimationCallback` + `RadMusicBack` / `setBackEnabled` 桥，API<33 回退）；`ThemeTransition` 主方案 + 降级；旧 `views.js` 通过 `legacy-bridge.css` 挂进 `ViewHost`；删除 `settings.js` 的 `mobileFromHome` 逻辑前先由层级表接管 | 桌面 1440×900 + 移动 390×844：三主题外壳、5 项导航 + 动态插件入口、侧栏展开 / 缩略（Miuix 形变数值 + MD3/Fluent 适配）、按钮显隐与重置、「全部功能」兜底；返回层级脚本（§12.4 T5/T6）通过；安卓 API 34 模拟器 / 真机预测返回预览与取消正常；主题切换有过渡且不混帧；旧业务页可用 | `ui_revamp=0` 走旧 index；安卓返回改动可单独回退 `enableOnBackInvokedCallback=false` |
| P2 基础组件 + 设置页 + 主页 | `button / icon-button / switch / slider / text-field / select / search / card / list-item / chip / dialog / popup-menu / bottom-sheet / toast / tabs / progress / skeleton / empty-state`；迁移设置页全部子页（外观页先做：组件主题、配色、侧栏缩略与导航按钮显隐、动效性格、主题切换预览）；落地**新主页**（搜索入口 / 今日推荐 Hero / 曲库卡 / 歌手 / 空错兜底）；浮层预测返回预览（对话框 / 抽屉 / 菜单） | 设置页 11 个子页 × 三主题 × 两明暗 × 两平台；200% 字号不截断；嵌套确认框 LIFO 正确；主页四区块可用，推荐插件未启用时 Hero 自动降级为「播放我的曲库」；主页 → 曲库 / 搜索 / 歌手跳转与返回层级正确；主题切换过渡在设置页触发 | 设置页 / 主页路由可退回旧渲染 |
| P3 业务页迁移 | 曲库 / 搜索 / 发现 → 歌单 / 专辑 / 歌手 / MV → 下载 / 导入 / 转换 → 播放器全屏页 / 队列 / MV 舞台（按页替换）；播放页 / 队列 / MV 接入预测返回预览；所有详情页按父子表返回；恢复滚动位置 | 每页迁移前后行为清单核对；返回脚本（§12.4 T5）全绿；播放页共享元素形变 + 预测返回取消 / 提交正确；列表滚动性能（三主题玻璃同屏 ≤ 2 层）；中等窗口 / 宽屏符合各主题断点 | 单页级回退开关 |
| P4 插件扩展体系 | 清单 schema / 后端校验 / 沙箱渲染器 / 设置页「组件扩展」；**`sidebar.icon_svg` / `sidebar-icon` 路由 / SVG 消毒与回退全链路（§9.5）**；`home.sections` / `home.hero` 插槽；插件入口接入 `nav_hidden` 与「全部功能」；插件面板全部注册返回层；`equalizer` 与 `recommend` 试点 | 四级扩展各有演示插件；禁用 / 崩溃回退 / 冲突提示通过测试；`ui_override` 未授权被拒；T9 插件侧边栏入口与图标全项通过；`recommend` 在主页与发现页均生效；插件登录弹窗返回先关弹窗 | 移除 `ui` 扩展即回旧 iframe 面板 |
| P5 清理 | 删旧 `styles.css` 冗余（3,584 行）、`legacy-bridge.css`、旧 `settings.js` / `views.js` 遗留；`build_apk.sh` 确认整目录拷入 `web/`；补 `docs` / `android/README.md` / `Technical.md` | 全量回归矩阵（含安卓 API 24 / 33 / 34 设备）通过；代码体量与 CSS 体积下降（目标前端总字节不高于现状 + 10%） | git revert |

**实施进度（2026-12-26）**：P0 已完成代码模块 `web/ui/motion.js`、`web/ui/shape.js`、`web/ui/registry.js`、`web/core/back.js`、`web/core/nav-model.js`、`web/themes/{md3,miuix,fluent}/motion.js`，以及单测 `tools/frontend-tests/p0.test.mjs`（10 项）与 `tools/frontend-tests/nav-model.test.mjs`（5 项），全部通过；三套 `tokens.css` 草案、插件图标全链路（`sidebar-icon` 路由 / 前端加载器）、截图脚本与 P1 外壳实现待继续。新增模块尚未被旧 `index.html` 引用，不影响现有应用。

---

## 12. 验收标准与测试矩阵

### 12.1 矩阵

- **主矩阵（视觉截图 / DOM 断言）**：3 主题 × 2 明暗 × 3 视口（360×800 安卓竖屏、800×1280 平板、1440×900 桌面）× 2 输入（触摸 / 鼠标键盘）× 2 玻璃（full / off），`smooth` 性格；核心页面每组合至少 1 张截图 + DOM 断言（部件存在、角色、对比度抽检、无横向溢出）。
- **抽检矩阵**：`expressive` / `reduced` 性格在各主题各取主页、设置外观、播放页、一个弹窗；主题切换分别在 View Transitions 支持 / 不支持环境各跑一次。
- **安卓返回专项**：模拟器或真机 API 34（`OnBackAnimationCallback`，预测进度）、API 33（回调无进度）、API 24–32（`onBackPressed` 回退）各一台 / 一镜像，跑 §12.4 T6。
- **工具**：沿用本机 `msedge --headless=new --force-device-scale-factor=1 --window-size=... --screenshot`；无头窗口最小宽度 492px，量视口用 `dump-dom` 读 `innerWidth`。安卓预测返回用 `adb shell input swipe` 从屏幕边缘慢速滑动并录屏 / 抓帧，确认进度预览。

### 12.2 分主题硬性检查

| 主题 | 必须一致的规格 |
|---|---|
| MD3 | 26 角色齐全且 `on*` 配对正确；15 档字体 + 中文行高 ×1.07；10 档圆角且单屏 ≤ 3 档；`smooth` 默认 Standard（spatial damping 0.9 / effects 1.0），`expressive` 切 Expressive（0.6 / 0.8 / 1.0）且 effects 不过冲；导航 5 项（3–7 范围内）、collapsed rail 不隐藏；桌面右键 / hover / 焦点；48dp 触控目标；减少动态降级 |
| Miuix | `GlassMotion` 每个令牌与源码一致；**侧栏形变 300ms 曲线 + 行弹簧频率公式 + 收起 `spring(200, 0.8)`**；玻璃材质模糊半径 20/40/60dp 与色层顺序一致；阴影 `Low/Regular/High/ExtraHigh/Float`；导航栏高 54dp / 侧栏 250dp / 折叠胶囊 44dp / 图标按钮 44dp / 弹窗 200–288dp 宽 / 行高 44dp / 对话框按钮 50dp；低能力退化不透明；首帧无自采样白块；`smooth` 下非玻璃组件不出现额外弹簧 |
| Fluent | 中性色 `bg1/fg1/stroke1` 等令牌一致；字体 ramp 10 档；时长 8 个 / 曲线 9 条不手写散值；Acrylic 只用于临时浮层（Flyout / Menu / Tooltip / 覆盖导航面板）；Mica 常驻表面为不透明中性色；Dialog 8px + shadow64；NavigationView 640/1007/1008 三档行为；焦点 2px 双色描边；对比度 4.5:1 / 3:1 |
| 跨主题（v0.2） | `smooth` 下非手势 / 非 `themeRequired` 动效无回弹（弹簧采样单调不过冲）；主题切换不出现「半边旧主题半边新主题」的中间帧；侧栏展 / 收期间内容不横向溢出、不裁切；`reduced` 下全部为 ≤150ms 淡入淡出 |

### 12.3 功能与无障碍回归

- 所有既有业务清单：本地扫描 / 播放 / 歌词 / 歌单 / 下载 / 导入导出 / 转换 / 推荐 / 备份 / 皮肤 / 语言切换 / 插件登录。
- 键盘：Tab 顺序、focus trap（Dialog / Sheet）、**Esc 逐层关闭（按 §8.6.2 顺序：画质 / 菜单 → Dialog 栈 → 抽屉 → 播放页 → 返回路由）**、方向键在 tabs / menu / rail 中移动、Space/Enter 激活；右键菜单可用键盘打开。
- 屏幕阅读器语义：导航 `role=navigation` / `aria-current`；对话框 `role=dialog aria-modal` + 标题关联；Toast `aria-live`；进度条 `role=progressbar`；主页 `h1=主页` + 各区块 `section aria-labelledby`；关闭浮层后焦点回到触发元素。
- 动效：`prefers-reduced-motion` / `motion_character=reduced` 下无缩放 / 位移 / 形变 / 揭示（仅 ≤150ms 淡入淡出）；后台标签页动画直接结算；不靠动画时长承载跳转。
- 性能：任意时刻同屏 `backdrop-filter` 最大层数 ≤ 2（移动 ≤ 1 个大面积 + 1 个小控件）；侧栏 / 抽屉动画只动 transform / opacity，不逐帧重算玻璃模糊；滚动列表 60fps 目标，低端机自动 `data-glass=reduced`；`contain: paint/layout` 限定重绘范围。
- 插件：四级扩展演示、优先级 / 冲突、禁用插件后组件恢复、渲染器异常自动回退、未授权 `ui_override` 拒绝；插件入口显隐 / 全部功能 / 返回层。

### 12.4 专项验收脚本（v0.2 新增）

**T1 主页**
1. 冷启动 / 空 hash → 落到 `#home`；一级导航第一项高亮；顶栏标题「主页」。
2. 「播放今日推荐」：点击后第一首开始播放、队列含全部当日推荐；每日缓存命中不重复请求；「换一批」强制刷新；「查看全部」进入发现页每日推荐。
3. 推荐插件被禁用 / 断网 / 返回空：Hero 切换为「播放我的曲库」兜底卡并可播放本地曲库；不出现整页报错或死按钮。
4. 曲库卡进入 `#library`；歌手卡进入对应歌手详情（无收藏歌手显示引导卡）；搜索入口进入 `#search` 且搜索框获得焦点。
5. 320px 宽 + 200% 字号：Hero 不溢出、按钮文字不截断；对比度达标。

**T2 导航按钮显隐**
1. 设置 → 外观 → 侧边栏：对除「设置」外的每个内置项逐个关闭显示，确认桌面 rail、移动底栏、`nav_more` 分组同步消失；刷新 / 重启保持；隐藏「主页」时提示「启动仍默认打开主页」，冷启动仍落 `#home`。
2. 「设置」固定不可隐藏：设置列表中「设置」行的开关为禁用 / 只读并标注「固定显示」；手工在 `settings.json` 的 `nav_hidden` 写入 `settings` 后重启，读取时被忽略；插件令牌覆盖也无法隐藏设置；任何情况下桌面 rail、移动底栏、Fluent 面板都显示设置入口并落在末位。
3. 隐藏除设置外的全部内置项 + 禁用所有插件：导航仅剩「设置」+「更多 / 全部功能」；面板列出全部目的地并可进入；`home` 仍可通过 URL / 启动访问。
4. 插件入口隐藏后插件仍运行；禁用 / 卸载插件后 `nav_hidden` 中对应 `plugin:<id>` 自动清理，重新启用时按默认显示；隐藏的插件入口在「全部功能」中正常显示、可进入。
5. 隐藏当前所在页：页面不跳转、无高亮、返回键仍按层级工作；「全部显示 / 恢复默认」一次清空 `nav_hidden` 并即时恢复所有按钮。

**T3 侧栏形变（Miuix 式）**
1. Miuix 主题：抓帧测得宽度 / 圆角 / 顶部 / 行错峰与 §5.2 一致；面板由 250dp 连续变为顶部文字胶囊（或反之），中途不出现整块闪断；`GlassShadows.Float` 全程存在。
2. MD3 / Fluent：同一套编排（容器形变 + 内容让位 + 行错峰 + 指示器）可见，但无过冲；MD3 collapsed 保持图标 + 标签；Fluent 640 / 1007 / 1008 三档行为正确。
3. 动画中途反向点击：从当前位置平滑反向（不跳到终态再重播）；动画期间滚动 / 点击被正确管理，结束后才允许 rail 内滚动。
4. `sidebar_collapsed_style` 三种值分别验证；`reduced` 下直接切终态 / 120ms 淡入淡出。

**T4 主题切换过渡**
1. 设置里从一张主题卡切到另一张：出现快照过渡（交叉淡化 + 形状收放或圆形揭示），任意时刻截帧不存在新旧主题混搭的控件；切换结束后所有组件均为新主题。
2. 连续快速点 3 张主题卡：不排队、不卡死；最终停在最后点击的主题。
3. 系统明暗自动切换：只做交叉淡化（不带圆形揭示）；`reduced` / `theme_transition=false`：≤150ms 淡化或瞬时。
4. 不支持 View Transitions 的环境：遮罩淡出方案可用、无两套样式混帧；刷新后首帧与缓存主题一致（无亮暗闪帧）。
5. 切换后插件组件 / 自定义令牌跟随重渲染，不残留旧主题 DOM。

**T5 返回层级（手机 / 桌面共用的层级脚本）**
1. 主页 → 曲库 · 歌单 → 歌单详情 → 打开播放页 → 队列抽屉 → 「加入歌单」对话框 → 嵌套确认框。连按返回应依次：确认框（取消，底层对话框仍在）→ 加入歌单框 → 队列抽屉 → 播放页 → 歌单详情 → 歌单列表 → 曲库 tab → **主页**（不再经过中间 tab）；再返回才退出（API<33 第一次提示双击退出，API 33+ 交给系统预测回桌面）。
2. 设置：主页 → 设置 → 插件 → 插件详情 → 登录弹窗：返回依次关弹窗 → 插件详情 → 插件列表 → 设置首页 → 主页；深链直接打开 `#settings/plugins/<id>` 后返回仍按此链，不直接退出。
3. 一级 tab 乱序切换后再返回：曲库 →（详情）→ 搜索 tab → 返回 → 主页；不回到旧详情；曲库内二级 tab 切换不污染返回层级。
4. 搜索页：键盘/输入法可见时按返回先收键盘（不退层）；无键盘时先关筛选 / 建议层，再回主页。
5. 浏览器 Back / 桌面 `Alt+←` / Esc：关层与路由行为与手机层级一致；地址栏 `#route/id/sub` 正确；刷新后状态可恢复。
6. 嵌套对话框：底层对话框的表单值 / 滚动位置在顶层确认框关闭后保持；每个弹窗独立销毁，不出现「关一个连带关另一个」。
7. 播放页 / 队列 / MV 舞台返回后：来源页滚动位置、已选 tab、搜索关键词保持；焦点回到来源列表项或标题。

**T6 预测返回（安卓）**
1. API 34 真机 / 模拟器：队列抽屉 / 对话框 / 播放页 / 子页面逐层慢速边缘滑入：内容随手指进度实时缩放 / 位移 / 圆角过渡（只动 transform / opacity），无新动画抢跑；中途松手回退 → 层保持且动画回位；继续滑到底 → 层按 §8.6.5 关闭并回到正确父级。
2. 在主页：通知栏回调已注销 → 系统原生预测回桌面动画正常；再次打开应用仍在主页。
3. API 33：无进度预览，但返回仍逐层关闭；API 24–32：`onBackPressed → JS` 同样逐层关闭，主页双击退出。
4. 输入法可见时返回先收键盘；动画进行中连按返回不跳层；不可关闭的保存中对话框（`dismissible:false`）不允许预测返回。
5. 旋转屏幕 / 切后台再回来：层栈与预览状态一致，不重复注册回调；卸载 Activity 时回调反注册。

**T7 动效性格**
1. `motion_character=smooth`（默认）：检查 `motion.js` 调用日志，除 `gesture` / `themeRequired` / sidebar Miuix 外无带过冲弹簧；MD3 用 Standard；Fluent 曲线未变。
2. `expressive`：MD3 恢复 Expressive 弹簧；Miuix 玻璃仍按官方；其它主题无回归。
3. `reduced` / 系统减少动态：无缩放、无 FLIP、无圆形揭示、无玻璃形变；仅淡入淡出；主题切换、侧栏、弹窗、返回全部即时或 ≤150ms。

**T8 插件与扩展（在既有插件测试上追加）**
- `recommend` 启用时主页 Hero 与 `home.sections` 推荐区块出现；禁用后两者消失且 Hero 兜底正常；插件面板 / 渲染器弹层按返回只关弹层。

**T9 插件侧边栏入口与图标（v1.1 / D17）**
1. 核心导航无插件写死项：检查 `CORE_NAV_ITEMS` / 渲染后的侧栏 DOM，`convert`、`equalizer` 等不是核心项；`equalizer` 启用且 `sidebar.enabled=true` 时出现，`ffmpeg`（当前 `sidebar.enabled=false`）不出现；把 ffmpeg manifest 改为 `true` 并重启后按 `sidebar.order` 出现「格式转换」，前端代码不变。
2. 停用 `equalizer` 插件（enabled=false）→ 入口立即消失且不占位；重新启用 → 回到原 `order` 位置；重名 / 多插件按 `order`、标题、`pakagename` 确定性排序。
3. 图标：给测试插件分别配置 ① 合法 `icon_svg`（`currentColor`）→ 随明暗 / 选中态变色；② `sidebar.icon: "icon.svg"` → 通过 `sidebar-icon` 路由取回、消毒、着色；③ `sidebar.icon: "icon.png"` → 位图 20×20 居中显示；④ 不写任何图标 → 使用当前主题默认 `plugin` 图标；⑤ 损坏的 `icon_svg`（`<script>`、`onload`、`href`、`url()`、>16KB）→ 被拒绝并回退；⑥ 位图 404 → 回到默认图标，无破图。
4. `/music/plugins/{id}/sidebar-icon`：拒绝 `../` 路径与超限文件，MIME 正确、`nosniff`；`GET /music/plugins` 带完整 `sidebar` 元数据（`icon_svg` 已包含）。
5. `plugin:<pakagename>` 可被设置页开关隐藏：桌面侧栏 / 移动「全部功能」同步；插件卸载后 `nav_hidden` 自动清理；重新安装 / 启用默认显示。
6. 安卓内置插件（Java 内置音源 / 功能插件）同样只按其 `sidebar` 元数据生成入口，无「内置特判」；没有 `sidebar` 元数据的内置插件不出现。

---

## 13. 风险与未决问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| 旧业务页 9,000+ 行同步改造量大 | 迁移期长、遗漏交互 | 渐进挂载 + 页级回退开关；每页迁移前写行为清单 |
| 三套主题组件实现数量约 3× | 维护成本 | 共用控制器与契约；CSS 令牌化；用脚本检查「契约部件是否齐全」 |
| `backdrop-filter` 在低端安卓掉帧 | 滚动卡顿 | `data-glass` 自动降级；限制同屏玻璃层数；玻璃元素固定尺寸、内部内容不频繁重绘；侧栏形变期间不重算模糊 |
| Web 无法读取桌面壁纸 / 系统透明偏好 | Fluent Mica 不能真着色、玻璃降级判断失真 | 默认中性回退 + 可选原生桥字段（桌面 / 安卓壳按需扩展） |
| Fluent 规范值两套（站点 vs v9 tokens） | 圆角视觉不一致 | D10 先定一套；文档记录另一套差异 |
| 旧皮肤 / 自由外观用户升级后外观变化 | 用户预期落差 | 旧皮肤自动进「自由外观」模式并保留配置；提示「严格主题 vs 自由外观」 |
| 插件渲染器安全 / 稳定性 | 宿主界面被破坏 | 沙箱 iframe + 契约校验 + 超时回退 + `ui_override` 权限 + 冲突面板 |
| **返回逻辑改动面大（v0.2）** | 旧代码大量直接改 DOM / `history.back()` / 同时关弹窗；漏改一处就会出现层级错乱 | P1 一次性替换 `navigate / openModal / closeModal / contextMenu / Escape / android back` 为统一入口；`BackController` 提供调试面板（`?debug=back` 显示栈）；T5/T6 全绿前不进入 P3 |
| **嵌套弹窗重构（v0.2）** | 现有 `confirmDialog` / `promptDialog` 依赖单 `#modal` 槽，返回值靠 `onClose` 回调 | `OverlayHost` 支持窗口栈，每个弹窗独立 Promise / cleanup；旧 API 保留薄包装逐步迁移 |
| **预测返回与系统 / IME / 手势冲突（v0.2）** | 手势被吞、输入法收不起、主页不触发系统回桌面 | 只在 `canGoBack=true` 注册回调；主页注销；IME 优先系统；真机分 API 档验证；保留 `glass_quality` / 关闭预测的降级开关（`predictive_back=false` 可选） |
| **主题切换快照成本（v0.2）** | 低端机掉帧、视频 / Canvas 快照异常、可访问性树短暂冻结 | 只快照 root、不 await 异步；连续点击 `skipTransition()`；降级为遮罩淡出；`theme_transition=false` 可关；过渡期间 `aria-busy` |
| **形状过渡影响布局 / 绘制（v0.2）** | 圆角 / 边界动画触发重绘、阴影抖动、`corner-shape` 兼容性 | 只对 transform / opacity / 圆角位置动画；FLIP 用 transform 不逐帧改 layout；`corner-shape` 特性检测 + 回退；`reduced` 关闭 |
| **新主页依赖推荐插件（v0.2）** | 插件未启用 / 离线时 Hero 空白，首页失去主操作 | 明确兜底「播放我的曲库」+ 占位骨架；推荐请求失败可重试；不阻塞曲库 / 搜索 / 歌手入口 |
| **导航隐藏误配置（v0.2，已规避）** | 用户把导航按钮都隐藏后无法进入功能 / 设置 | **「设置」硬编码不可隐藏**（前端禁用开关 + 后端 `settings.cpp` 清洗剔除 `settings`）；隐藏项统一由不可隐藏的「更多 → 全部功能」兜底；设置页提供「全部显示 / 恢复默认」 |
| **smooth 与 MD3 / Miuix 原生弹性冲突（v0.2）** | 规范审查可能认为「不够 Expressive / Glass」 | `motion_character=expressive` 一键切回主题原生；Miuix 玻璃组件与侧栏始终保留官方 `GlassMotion` 数值；文档记录两种性格的合规定位 |
| **插件 SVG 图标注入风险（v1.1）** | 恶意或损坏的 SVG 可携带脚本 / 外链 / 超大内容，破坏导航或泄露信息 | 前后端双重限制；`sanitizeSvgMarkup` 白名单标签 / 属性，拒绝脚本、事件、`href`、`url()`、foreignObject；内联 ≤16KB、文件 ≤256KB；失败一律回退主题默认图标；文件走同源专用路由并 `nosniff` |
| **插件侧边栏入口缺失 / 错位（v1.1）** | 内置插件（如 ffmpeg）因 manifest `sidebar.enabled=false` 不显示，用户以为功能丢失；或插件崩溃后入口消失 | 插件详情页保留固定「打开面板」入口并显示 sidebar 状态；首页 / 设置可进入全部插件；`enabled=true` 但崩溃的插件保留侧栏入口并在面板显示错误；排序 / 标题规则确定，便于测试 |
| **删除硬编码 `convert` 的迁移风险（v1.1）** | 旧书签 `#convert`、旧 `nav_more` 里的 `convert`、`HANDHELD_TABS` / 面包屑中的旧路由残留 | 保留 `#convert` 路由兼容（重定向到对应插件面板或保留内置页作为兼容入口）；`nav_more` 清洗时丢弃已不存在的 route；P1 的 nav 重构一次性替换 `renderNav` / `HANDHELD_TABS` 引用并跑 T2/T9 |

**已确认的补充决定（2026-12-26，随 D1–D17 一并确认）**
1. `dock_blur` 仅自由外观模式生效，严格主题移除（仅保留于自由皮肤）。
2. 不新增「Fluent Mica 手动着色」设置：Mica 默认以中性不透明表面回退，预留桌面壳桥接壁纸色字段供后续可选接入。
3. 主题切换：主题卡片触发用**圆形揭示**，系统自动明暗切换用**交叉淡化**；主方案 View Transitions，降级为遮罩淡出。
4. 插件 L4 渲染器：所有已授权 `ui_override` 的插件均可使用；显式授权 + 沙箱 iframe + 超时 / 报错自动回退。
5. MD3：不实现 Web 不可用的 shape morph / 35 形状库，仅保留按钮按压圆角变化与加载指示器近似。
6. 主页「今日推荐」不可用：兜底为「播放我的曲库」。
7. 隐藏的导航项在「全部功能」中与普通入口一致显示（不灰显），设置页内标明已隐藏。
8. 插件被禁用 / 卸载时清理 `nav_hidden` 中对应 `plugin:<id>`，重新启用后按默认可见。

---

## 14. 参考来源

**MD3（项目知识库）**：`Android-MD3-Knowledge-main/AI-INSTRUCTIONS.md`；`01-Foundations/{motion,shape-system,color-system,typography,layout,desktop,interaction-states,accessibility}.md`；`02-Components/{navigation-rail,navigation-drawer,expressive-components}.md`；`03-Android-Compose/{animations,adaptive-layout}.md`。
**Miuix**：`https://compose-miuix-ui.github.io/miuix/zh_CN/guide/glass`、`/guide/material`、`/components/glass` 及各组件子页；源码 `https://github.com/compose-miuix-ui/miuix`（`GlassMotion.kt`、`GlassPress.kt`、`GlassMaterials.kt`、`GlassShadow.kt`、`GlassDefaults.kt`、`GlassNavigationRail.kt`、`NavigationRailInteraction.kt`、`Colors.kt`、`TextStyles.kt`）。
**Fluent 2**：`https://fluent2.microsoft.design/{motion,material,color,typography,shapes,elevation,layout,accessibility}`；`https://github.com/microsoft/fluentui`（`packages/tokens/src/global/{curves,durations,brandColors}.ts`、`src/alias/{lightColor,darkColor}.ts`）；`https://learn.microsoft.com/windows/apps/design/signature-experiences/{motion,materials}`、`/controls/navigationview`。
**项目现状**：`web/` 全部源码、`api/src/settings.cpp`、`api/pluginapi.md`、`android/AndroidManifest.xml`、`android/java/com/radmusic/app/MainActivity.java`、`Technical.md`、`Readme.md`。
**v0.2 增补**：Apple Developer `SwiftUI/Animation`（`smooth` / `snappy` / `bouncy`、`spring(response:dampingFraction:)`）；Chrome Developers《在 Blink 中实现 CSS 边角形状的极端情况》与《Web 界面最新动态（`corner-shape` 139+ / `border-shape` 147+ / `shape()` 135+）》；Android 官方预测返回文档（`developer.android.com/guide/navigation/custom-back/predictive-back-gesture`、`OnBackAnimationCallback` / `OnBackInvokedDispatcher`）；Miuix 官方 Glass 组件页（`GlassDialog` / `GlassBottomSheet` / `GlassPopup` 的预测返回与 `onDismissRequest` 说明）。

---

## 附录 A：令牌速查（实现时直接落进 `themes/*/tokens.css`）

### A.1 语义映射

| 语义 | MD3 | Miuix | Fluent |
|---|---|---|---|
| 页面背景 | `surface` / `surfaceContainerLow` | `background` / `surface` | `colorNeutralBackground1` / `2` |
| 常驻面板 | `surfaceContainerLow` | `surfaceContainer` | `colorNeutralBackground3` |
| 浮层表面 | `surfaceContainerHigh` | `dialogGlass` / `popupViewGlass`（玻璃） | `colorNeutralBackground1` + shadow16/64（菜单 Acrylic） |
| 主文字 | `onSurface` | `onBackground` / `onSurface` | `colorNeutralForeground1` |
| 次文字 | `onSurfaceVariant` | `onSurfaceContainerVariant` | `colorNeutralForeground2/3` |
| 主色 | `primary` | `primary` | `colorBrandBackground` / `colorBrandForeground1` |
| 成功 | `tertiary`（或自定义 success） | 自定义绿（Miuix 无 success 字段） | Fluent shared green / `colorPaletteGreen*` |
| 危险 | `error` | `error` | `colorPaletteRed*` / `colorStatusDanger*` |
| 描边 | `outlineVariant` | `outline` / `dividerLine` | `colorNeutralStroke1/2` |
| 焦点 | `focusIndicator`（3dp 外环） | `onBackground` 状态层 / 焦点高亮 | 2px 双色 focus ring |
| 遮罩 | `scrim` | `windowDimming` | `colorBackgroundOverlay`（Smoke） |

### A.2 动效语义（组件控制器只调语义名；`smooth` 默认 / `expressive` 主题原生）

```text
# default = motion_character=smooth：默认无回弹、形状优先；标 [gesture] / [miuix] 的才用弹簧
press            默认 smooth 120ms + 形状收缩（按钮圆角 / scale 0.97）          [expressive] MD3 spatial.fast | Miuix pressDown/Up | Fluent UltraFast+EasyEase
indicatorSlide   默认 240ms smooth + 胶囊形状插值；Miuix 保持官方弹簧             [gesture][miuix] MD3 spatial.default | Miuix navIndicator(0.7,0.4)+navIndicatorTrail(0.75,0.5) | Fluent Fast+DecelerateMid
navMorph         侧栏形变 §6.3.5：Miuix 300ms tween+行弹簧；MD3/Fluent smooth 240–320ms   [miuix] 官方 GlassNavigationRail 数值
expand/collapse  默认 smooth 260–320ms；大容器 380–420ms                         [expressive] MD3 spatial.default (big slow) | Miuix barExpand/barCollapse | Fluent Gentle/Slow
enter (popup)    默认 淡入 + 0.96→1（无过冲）+ 锚点形变                           [expressive] MD3 spatial.fast+effects.fast | Miuix popupEnter(0.8,0.28) / fadeIn 80ms | Fluent Fast+DecelerateMid
exit (popup)     默认 更快（约 70%）淡出 + 0.96                            [expressive] MD3 spatial.fast+effects.fast | Miuix popupExit(0.95,0.20) / fadeOut 150ms | Fluent Faster+AccelerateMid
dialog / sheet   默认 smooth（进入 300ms / 退出 210ms）+ 圆角插值                  [miuix] dialogEnter/Exit(0.95,0.35/0.15)、sheet drag | MD3 Standard | Fluent Normal/Fast + DecelerateMid/AccelerateMid
pageEnter/Exit   默认 共享容器形变 FLIP 320–420ms / 淡出 200ms                    MD3 emphasized（legacy） | Fluent Top-level fade: Normal/Fast + DecelerateMid/AccelerateMid | Miuix navShowHide + fade（⚠️ 推断）
themeSwitch      快照交叉淡化 300–320ms + 可选圆形揭示 420–480ms（始终 smooth，不回弹）  §6.3.6
backPreview      手势进度直驱 transform/opacity/圆角，无自动动画；提交 150–220ms / 取消 180ms smooth  §8.6.5
glassMorph       仅 Miuix：[miuix] transformBounds / arcBounds / popupMorph 官方弹簧
smooth tokens    response 0.42s（damping 1.0）：enter 320 / exit 220 / press 120ms；fallback cubic-bezier(0.32,0.72,0,1)（⚠️ 近似）
```

### A.3 关键数值卡（Miuix）

- 圆角：默认 24dp；导航栏胶囊 50%；侧栏展开 20dp / 折叠 = 高/2；对话框按钮 16dp；弹窗按压高亮 15dp。
- 尺寸：`GlassNavigationBar` 54dp；`GlassNavigationRail` 250 / 44 / 12dp；`GlassIconButton` 44dp；弹窗宽 200–288、高 416；行高 44dp；`GlassDialogButton` 50dp；顶栏按钮 44dp；渐进模糊带 32dp / 延伸 24dp。
- 模糊：20dp（thin）/ 40dp（actionBarMask 浅色）/ 60dp（popup / dialog / actionBarMask 深色）。
- 阴影：Low 44 / Regular 64 / High 80 / ExtraHigh 96 / Float 24；黑色 5%。

### A.4 关键数值卡（Fluent）

- 时长 ms：50 / 100 / 150 / 200 / 250 / 300 / 400 / 500。
- 圆角：0 / 2 / 4 / 6 / 8 / full（站点版 0 / 2 / 4 / 8 / 12 / 50%，待 D10 定）。
- 断点：640 / 1007；Header 52；内容边距 12 / 24；面板 48 / 320；Acrylic 模糊 30px。
- 阴影：2 / 4 / 8 / 16 / 28 / 64。
