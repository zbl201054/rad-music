// Rad music API - 插件标准（pluginapi.md v2.1）
//
// 两类插件：
//   * 音源插件（type=source）：无界面，声明 platform + musicversion，提供 search/get_url 等 op；
//   * 功能插件（type=function）：有界面，声明 functions / sidebar / ui，不提供音乐平台。
//
// 清单文件为 plugindefine.json（插件包根）；过渡期继续兼容旧 plugin.json：
//   plugin.json 的 id → pakagename、platforms → platform、capabilities → op、permissions → access、
//   quality_levels → musicversion.quality_levels，其余字段同名。
// 读入时统一归一化到本结构，写出时同时带上新旧两套字段名（新宿主读新字段、旧宿主读旧字段）。
#pragma once

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/model.hpp"
#include "radmusic/quality.hpp"

namespace radmusic {

enum class PluginType { Source, Function };

const char* plugin_type_id(PluginType type);
PluginType plugin_type_from_id(std::string_view id);   // 未知 → Function

// 语义化版本比较：a<b 返回 -1，相等 0，a>b 返回 1（预发布低于同号正式版）
int semver_compare(std::string_view a, std::string_view b);
bool semver_valid(std::string_view version);
// pakagename 语法：^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$，长度 ≤ 96
bool pakagename_valid(std::string_view name);

// 权限（access，pluginapi.md 11.1）。宿主只认这里列出的名字：未知权限项会让安装失败，
// 避免「拼错权限名 → 用户以为授权了、实际没生效」。
bool permission_known(std::string_view permission);
const char* permission_label(std::string_view permission);   // 中文展示名（设置页用）
const char* permission_risk(std::string_view permission);    // 低 / 中 / 高 / 极高
// 权限目录（id/label/risk），供设置页一次性渲染
json::Value permission_catalog();

// 权限状态（settings.json → plugin_permissions[pkg][permission]）
//   "always"  始终允许（持久化）
//   "session" 仅本次宿主进程有效（不持久化）
//   "denied"  拒绝（持久化）
//   缺省/其他 = 未授权 → 受限服务返回 1053 且带 requires_consent
const char* permission_mode_ask();
const char* permission_mode_always();
const char* permission_mode_session();
const char* permission_mode_denied();
bool permission_mode_valid(std::string_view mode);

struct PluginLimits {
    int max_concurrency = 4;
    int qps = 10;

    json::Value to_json() const;
    static PluginLimits from_json(const json::Value& v);
};

struct PluginSettingsSchema {
    // 入口端点：宿主设置面板「打开设置页」时跳到该 URL（相对/绝对均可）
    std::string endpoint;
    // 插件自描述的配置项；前端按 type 渲染：int / bool / string / select（后端只需给 schema）
    std::vector<json::Value> schema;   // 每个元素形如 {"key","label","type","min","max","default","hint","options"}

    bool present() const { return !endpoint.empty() || !schema.empty(); }
    json::Value to_json() const;
    static PluginSettingsSchema from_json(const json::Value& v);
};

struct PluginUi {
    std::string panel;
    std::string settings;
    std::string login;                       // 登录页（音源插件登录能力）
    std::vector<std::string> menu;           // [菜单名, 项名]
    bool present() const { return !panel.empty() || !settings.empty() || !login.empty() || !menu.empty(); }

    json::Value to_json() const;
    static PluginUi from_json(const json::Value& v);
};

// plugindefine.json → sidebar：是否占用侧边栏、入口标题/图标/排序
struct PluginSidebar {
    bool enabled = false;
    std::string title;
    std::string icon;
    std::string icon_svg;   // 内联 SVG（≤16KB，前端消毒后渲染并跟随主题前景色）
    int order = 100;

    bool present() const { return enabled || !title.empty() || !icon.empty() || !icon_svg.empty(); }
    json::Value to_json() const;
    static PluginSidebar from_json(const json::Value& v);
};

// plugindefine.json（兼容旧 plugin.json）
struct PluginManifest {
    std::string id;                            // 兼容字段：始终等于 pakagename
    std::string pakagename;                    // 唯一标识 / 安装目录名 / 设置存储键
    std::string name;
    PluginType type = PluginType::Function;
    std::vector<std::string> platforms;        // 来自 platform（仅音源插件可非空）
    std::string api_version = "1";
    std::string version;
    std::string version_range;                 // 旧字段（过渡期保留，新插件用 min_host_version）
    std::string entry;                         // 旧字段：入口文件名（新插件由 main.<ext> 决定）
    // 外部插件接入方式：
    //   ""/"builtin" = 由宿主编译期内置实现；"http" = 插件进程（经 pluginapi 转发）
    std::string transport;
    std::string endpoint;                      // 过渡期直连地址（插件未注册会话时的兜底）
    std::vector<std::string> command;          // 可选：宿主启动时自动拉起插件进程的命令行
    std::vector<std::string> capabilities;     // 即 op（search/get_song/get_url/...）
    std::vector<std::string> functions;        // 功能插件扩展/代理的宿主功能 ID（如 convert）
    std::vector<QualityLevelSpec> quality_levels;  // 来自 musicversion.quality_levels
    PluginLimits limits;
    std::vector<std::string> permissions;      // 即 access（network/account/library_read/...）
    PluginUi ui;                               // 音源插件必须为空
    PluginSidebar sidebar;                     // 是否占用侧边栏
    PluginSettingsSchema settings_schema;      // 插件自描述的可配置项（设置面板渲染用）
    std::vector<std::string> settings;         // settings/<key>.json 的键名

    // 元信息
    std::string developer;
    std::string devblog;
    std::string factory;
    std::string update_url;                    // 来自 update
    std::string description;
    std::string min_host_version;
    std::string icon;                          // 图标文件名（包根）

    // 加密：sec 非空 = 密码加密包（盐），secsha = SHA-256(密码 + sec)
    std::string sec;
    std::string secsha;
    bool sec_legacy = false;                   // 旧 schema 的 sec:true（main 完整性）

    // 运行时（不在清单里）：安装目录
    std::string dir;

    json::Value to_json() const;
    // to_spec_json()：以 plugindefine.json 的新字段名写出（安装/迁移用）
    json::Value to_spec_json() const;
    static PluginManifest from_json(const json::Value& v);

    // 校验：类型与 platform/musicversion/ui/functions 不得矛盾；api_version / min_host_version 兼容。
    // legacy_compat=true 时放宽「音源必须有 musicversion」（安卓内置 Java 音源等旧清单没有音质定义）。
    Status validate(std::string_view host_api_version = "1",
                    std::string_view host_version = std::string(),
                    bool legacy_compat = false) const;

    bool has_capability(std::string_view op) const;
    bool has_permission(std::string_view permission) const;
    bool provides_platform(std::string_view platform) const;
    bool encrypted() const { return !sec.empty(); }
};

// 宿主提供给其他类插件的 API（5.3）：插件不得自行实现 platform 支持
class HostApi {
public:
    virtual ~HostApi() = default;
    virtual Result<SearchResponse> search(const SearchRequest& request) = 0;
    virtual Result<json::Value> request(std::string_view platform, std::string_view op,
                                        const json::Value& params) = 0;
    virtual Result<BaseInfo> load(std::string_view key) = 0;
    virtual Status start() = 0;
    virtual PlayStatus status() const = 0;
    virtual Status subscribe_play_events(std::string_view subscriber_id) = 0;
};

// 播放源类插件（5.2）
class ISourcePlugin {
public:
    virtual ~ISourcePlugin() = default;
    virtual const PluginManifest& manifest() const = 0;

    virtual std::vector<std::string> platforms() const = 0;
    virtual bool supports(std::string_view version) const = 0;
    virtual std::vector<std::string> ops() const = 0;
    virtual std::vector<QualityLevelSpec> quality_levels() const = 0;

    virtual Result<BaseInfo> resolve(std::string_view item_id) = 0;
    virtual Result<SearchItem> search(std::string_view keyword, const json::Value& options) = 0;
    virtual Result<std::string> open(std::string_view item_id) = 0;
    virtual Result<json::Value> request(std::string_view op, const json::Value& params) = 0;
    virtual Result<std::vector<Quality>> qualities(std::string_view item_id) = 0;

    // 一次搜索返回多条结果（默认退化为单条，兼容只实现 search() 的旧插件）。
    // 真实音源插件应覆盖此方法，让 /music/search 能返回该源的完整结果列表。
    virtual Result<std::vector<SearchItem>> search_all(std::string_view keyword, const json::Value& options) {
        auto one = search(keyword, options);
        if (!one.ok()) return Result<std::vector<SearchItem>>(one.status());
        std::vector<SearchItem> items;
        items.push_back(std::move(one.value()));
        return Result<std::vector<SearchItem>>::success(std::move(items));
    }
};

// 其他类插件（5.3）
class IFunctionPlugin {
public:
    virtual ~IFunctionPlugin() = default;
    virtual const PluginManifest& manifest() const = 0;
    virtual std::vector<std::string> ui_entries() const = 0;
    virtual Status on_enable(HostApi& host) = 0;
    virtual Status on_disable() = 0;
};

// 插件注册表：按 platform / capability / 类型查找，处理禁用与冲突
class PluginRegistry {
public:
    void add_source(std::shared_ptr<ISourcePlugin> plugin);
    void add_function(std::shared_ptr<IFunctionPlugin> plugin);

    std::shared_ptr<ISourcePlugin> source_for_platform(std::string_view platform) const;
    std::vector<std::shared_ptr<ISourcePlugin>> enabled_sources() const;
    std::vector<std::shared_ptr<IFunctionPlugin>> function_plugins() const;

    // 清单校验通过并加载的清单
    Status add_manifest(const PluginManifest& manifest);
    std::vector<PluginManifest> manifests() const;
    const PluginManifest* manifest_of(std::string_view plugin_id) const;

    // 卸载清单（设置页「删除插件」/ 卸载 .rdp 用）；返回是否确实删掉了
    bool remove_manifest(std::string_view plugin_id);
    // 该清单是否挂了真实实现（原生播放源/功能插件）；纯声明清单只有元数据
    bool has_implementation(std::string_view plugin_id) const;
    // 是否因崩溃被隔离
    bool is_crashed(std::string_view plugin_id) const;
    // 声明了某能力的插件 id 列表（设置页「视频源」等选择器用）
    std::vector<std::string> plugins_with_capability(std::string_view op) const;
    // 声明了某宿主功能（functions）且启用的插件 id 列表（功能插件路由用）
    std::vector<std::string> plugins_with_function(std::string_view function) const;

    // 某源是否声明了某个 op（未声明 → 1012）
    Status check_capability(std::string_view platform, std::string_view op) const;
    // 平台音质定义（唯一来源是插件清单，见 5.4 / 2.13）
    std::vector<QualityLevelSpec> quality_levels_of(std::string_view platform) const;

    void set_enabled(std::string_view plugin_id, bool enabled);
    bool is_enabled(std::string_view plugin_id) const;
    // 标记崩溃隔离（1013）
    void mark_crashed(std::string_view plugin_id);

    // 更新清单里的安装目录（rdp 导入 / 扫描时填充）
    void set_dir(std::string_view plugin_id, const std::string& dir);

private:
    struct Entry {
        PluginManifest manifest;
        std::shared_ptr<ISourcePlugin> source;
        std::shared_ptr<IFunctionPlugin> function;
        bool enabled = true;
        bool crashed = false;
    };
    std::vector<Entry> entries_;
};

}  // namespace radmusic
