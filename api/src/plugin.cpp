#include "radmusic/plugin.hpp"

#include <algorithm>
#include <cctype>
#include <string>
#include <vector>

namespace radmusic {
namespace {

std::vector<std::string> string_array(const json::Value* v) {
    std::vector<std::string> out;
    if (!v) return out;
    if (v->is_string()) {
        if (!v->as_string().empty()) out.push_back(v->as_string());
        return out;
    }
    if (v->is_array()) {
        for (const auto& item : v->as_array()) {
            if (item.is_string() && !item.as_string().empty()) out.push_back(item.as_string());
        }
    }
    return out;
}

bool has_string(const std::vector<std::string>& list, std::string_view value) {
    return std::find(list.begin(), list.end(), std::string(value)) != list.end();
}

void dedupe(std::vector<std::string>* list) {
    std::vector<std::string> out;
    for (const auto& item : *list) {
        if (!has_string(out, item)) out.push_back(item);
    }
    *list = std::move(out);
}

json::Value string_array_json(const std::vector<std::string>& list) {
    json::Value arr = json::Value::array();
    for (const auto& item : list) arr.push_back(item);
    return arr;
}

// musicversion 兼容两种写法：
//   { "quality_levels": [ {...}, ... ] }
//   ["standard", "lossless", ...]（归一化等级名，直接当 id/label/level）
std::vector<QualityLevelSpec> parse_musicversion(const json::Value& v) {
    std::vector<QualityLevelSpec> out;
    const json::Value* levels = &v;
    if (v.is_object()) {
        const json::Value* found = v.find("quality_levels");
        if (!found) found = v.find("levels");
        levels = found;
    }
    if (!levels) return out;
    if (levels->is_array()) {
        for (const auto& item : levels->as_array()) {
            if (item.is_string()) {
                json::Value obj = json::Value::object();
                const std::string id = item.as_string();
                obj.set("id", id);
                obj.set("label", id);
                obj.set("level", id);
                out.push_back(QualityLevelSpec::from_json(obj));
            } else {
                out.push_back(QualityLevelSpec::from_json(item));
            }
        }
    }
    return out;
}

// 旧 plugin.json 的 settings_schema.schema → settings 键名 + 声明式定义（迁移期用）
std::vector<std::string> schema_keys(const PluginSettingsSchema& schema) {
    std::vector<std::string> keys;
    for (const auto& field : schema.schema) {
        if (!field.is_object()) continue;
        const std::string key = field.get_string("key");
        if (!key.empty()) keys.push_back(key);
    }
    return keys;
}

}  // namespace

const char* plugin_type_id(PluginType type) {
    return type == PluginType::Source ? "source" : "function";
}

PluginType plugin_type_from_id(std::string_view id) {
    return id == "source" ? PluginType::Source : PluginType::Function;
}

int semver_compare(std::string_view a, std::string_view b) {
    auto parts = [](std::string_view text, int out[4]) {
        // 只读 MAJOR.MINOR.PATCH[-prerelease]，忽略 +build
        std::string_view core = text;
        const size_t plus = core.find('+');
        if (plus != std::string_view::npos) core = core.substr(0, plus);
        std::string_view pre;
        const size_t dash = core.find('-');
        if (dash != std::string_view::npos) {
            pre = core.substr(dash + 1);
            core = core.substr(0, dash);
        }
        out[0] = out[1] = out[2] = 0;
        size_t i = 0;
        int index = 0;
        int value = 0;
        bool any = false;
        for (; i <= core.size() && index < 3; ++i) {
            if (i == core.size() || core[i] == '.') {
                out[index++] = any ? value : 0;
                value = 0;
                any = false;
                continue;
            }
            if (core[i] < '0' || core[i] > '9') break;
            value = value * 10 + (core[i] - '0');
            any = true;
        }
        out[3] = pre.empty() ? 1 : 0;   // 1 = 正式版（高于同号预发布）
    };
    int pa[4] = {0, 0, 0, 1};
    int pb[4] = {0, 0, 0, 1};
    parts(a, pa);
    parts(b, pb);
    for (int i = 0; i < 3; ++i) {
        if (pa[i] != pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    if (pa[3] != pb[3]) return pa[3] < pb[3] ? -1 : 1;
    return 0;
}

bool semver_valid(std::string_view version) {
    if (version.empty()) return false;
    int digits = 0;
    bool dot = false;
    for (char ch : version) {
        if (ch >= '0' && ch <= '9') {
            ++digits;
        } else if (ch == '.') {
            if (!digits) return false;
            digits = 0;
            dot = true;
        } else if (ch == '-' || ch == '+') {
            break;
        } else if (std::isalpha(static_cast<unsigned char>(ch)) || ch == '.' || ch == '_') {
            break;   // 预发布后缀允许字母
        } else {
            return false;
        }
    }
    return dot && digits > 0;
}

bool pakagename_valid(std::string_view name) {
    if (name.empty() || name.size() > 96) return false;
    int segments = 0;
    bool need_alpha = true;
    bool segment_has_char = false;
    for (char ch : name) {
        if (ch == '.') {
            if (!segment_has_char || need_alpha) return false;
            ++segments;
            need_alpha = true;
            segment_has_char = false;
            continue;
        }
        if (need_alpha) {
            if (ch < 'a' || ch > 'z') return false;
            need_alpha = false;
            segment_has_char = true;
            continue;
        }
        const bool ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_';
        if (!ok) return false;
        segment_has_char = true;
    }
    if (!segment_has_char || need_alpha) return false;
    ++segments;
    return segments >= 2;
}

namespace {
struct PermissionEntry {
    const char* id;
    const char* label;
    const char* risk;
};
const PermissionEntry kPermissions[] = {
    {"network", "访问网络", "中"},
    {"account", "账号凭据", "高"},
    {"library_read", "读取曲库", "中"},
    {"library_write", "写入曲库", "高"},
    {"userdata", "读取用户数据", "中"},
    {"filesystem", "读写用户文件", "高"},
    {"download", "调用下载", "中"},
    {"upload", "选择并上传文件", "中"},
    {"audio_dsp", "接入音频链", "中"},
    {"ui", "界面入口", "低"},
    {"notify", "消息提示", "低"},
    {"open_url", "打开网页", "低"},
    {"update", "插件更新", "中"},
    {"shell", "执行本地命令", "极高"},
    {"player", "控制播放器", "中"},
};

const PermissionEntry* find_permission(std::string_view id) {
    for (const auto& entry : kPermissions) {
        if (id == entry.id) return &entry;
    }
    return nullptr;
}
}  // namespace

bool permission_known(std::string_view permission) { return find_permission(permission) != nullptr; }

const char* permission_label(std::string_view permission) {
    const PermissionEntry* entry = find_permission(permission);
    return entry ? entry->label : "未知权限";
}

const char* permission_risk(std::string_view permission) {
    const PermissionEntry* entry = find_permission(permission);
    return entry ? entry->risk : "?";
}

json::Value permission_catalog() {
    json::Value list = json::Value::array();
    for (const auto& entry : kPermissions) {
        json::Value item = json::Value::object();
        item.set("id", entry.id);
        item.set("label", entry.label);
        item.set("risk", entry.risk);
        list.push_back(item);
    }
    return list;
}

const char* permission_mode_ask() { return "ask"; }
const char* permission_mode_always() { return "always"; }
const char* permission_mode_session() { return "session"; }
const char* permission_mode_denied() { return "denied"; }

bool permission_mode_valid(std::string_view mode) {
    return mode == "ask" || mode == "always" || mode == "session" || mode == "denied";
}

json::Value PluginLimits::to_json() const {
    json::Value v = json::Value::object();
    v.set("max_concurrency", static_cast<long long>(max_concurrency));
    v.set("qps", static_cast<long long>(qps));
    return v;
}

PluginLimits PluginLimits::from_json(const json::Value& v) {
    PluginLimits limits;
    if (!v.is_object()) return limits;
    limits.max_concurrency = static_cast<int>(v.get_int("max_concurrency", limits.max_concurrency));
    limits.qps = static_cast<int>(v.get_int("qps", limits.qps));
    return limits;
}

json::Value PluginUi::to_json() const {
    json::Value v = json::Value::object();
    if (!panel.empty()) v.set("panel", panel);
    if (!settings.empty()) v.set("settings", settings);
    if (!login.empty()) v.set("login", login);
    if (!menu.empty()) {
        json::Value items = json::Value::array();
        for (const auto& m : menu) items.push_back(m);
        v.set("menu", items);
    }
    return v;
}

PluginUi PluginUi::from_json(const json::Value& v) {
    PluginUi ui;
    if (!v.is_object()) return ui;
    ui.panel = v.get_string("panel");
    ui.settings = v.get_string("settings");
    ui.login = v.get_string("login");
    if (const json::Value* menu = v.find("menu"); menu && menu->is_array()) {
        for (const auto& item : menu->as_array()) ui.menu.push_back(item.as_string());
    }
    return ui;
}

json::Value PluginSidebar::to_json() const {
    json::Value v = json::Value::object();
    v.set("enabled", enabled);
    if (!title.empty()) v.set("title", title);
    if (!icon.empty()) v.set("icon", icon);
    if (!icon_svg.empty()) v.set("icon_svg", icon_svg);
    v.set("order", static_cast<long long>(order));
    return v;
}

PluginSidebar PluginSidebar::from_json(const json::Value& v) {
    PluginSidebar sidebar;
    if (v.is_bool()) {
        sidebar.enabled = v.as_bool();
        return sidebar;
    }
    if (!v.is_object()) return sidebar;
    sidebar.enabled = v.get_bool("enabled", true);
    sidebar.title = v.get_string("title");
    sidebar.icon = v.get_string("icon");
    sidebar.icon_svg = v.get_string("icon_svg");
    if (sidebar.icon_svg.size() > 16384) sidebar.icon_svg.clear();
    sidebar.order = static_cast<int>(v.get_int("order", 100));
    return sidebar;
}

json::Value PluginSettingsSchema::to_json() const {
    json::Value v = json::Value::object();
    if (!endpoint.empty()) v.set("endpoint", endpoint);
    if (!schema.empty()) {
        json::Value arr = json::Value::array();
        for (const auto& field : schema) arr.push_back(field);
        v.set("schema", arr);
    }
    return v;
}

PluginSettingsSchema PluginSettingsSchema::from_json(const json::Value& v) {
    PluginSettingsSchema s;
    if (!v.is_object()) return s;
    s.endpoint = v.get_string("endpoint");
    if (const json::Value* arr = v.find("schema"); arr && arr->is_array()) {
        for (const auto& item : arr->as_array()) {
            if (item.is_object()) s.schema.push_back(item);
        }
    }
    return s;
}

json::Value PluginManifest::to_spec_json() const {
    json::Value v = json::Value::object();
    v.set("name", name);
    v.set("pakagename", pakagename.empty() ? id : pakagename);
    v.set("api_version", api_version);
    if (!version.empty()) v.set("version", version);
    if (!developer.empty()) v.set("developer", developer);
    if (!devblog.empty()) v.set("devblog", devblog);
    if (!factory.empty()) v.set("factory", factory);
    if (!update_url.empty()) v.set("update", update_url);
    v.set("op", string_array_json(capabilities));
    if (!functions.empty()) v.set("functions", string_array_json(functions));
    if (!platforms.empty()) v.set("platform", string_array_json(platforms));
    if (!quality_levels.empty()) {
        json::Value levels = json::Value::array();
        for (const auto& spec : quality_levels) levels.push_back(spec.to_json());
        json::Value mv = json::Value::object();
        mv.set("quality_levels", levels);
        v.set("musicversion", mv);
    }
    v.set("access", string_array_json(permissions));
    if (!settings.empty()) v.set("settings", string_array_json(settings));
    if (sidebar.present()) v.set("sidebar", sidebar.to_json());
    v.set("ui", ui.present() ? ui.to_json() : json::Value());
    if (!description.empty()) v.set("description", description);
    if (!min_host_version.empty()) v.set("min_host_version", min_host_version);
    if (!icon.empty()) v.set("icon", icon);
    v.set("limits", limits.to_json());
    if (encrypted()) {
        v.set("sec", sec);
        v.set("secsha", secsha);
    } else if (sec_legacy) {
        v.set("sec", true);
        v.set("secsha", secsha);
    } else {
        v.set("sec", json::Value());
    }
    if (!transport.empty()) v.set("transport", transport);
    if (!endpoint.empty()) v.set("endpoint", endpoint);
    if (!command.empty()) {
        json::Value argv = json::Value::array();
        for (const auto& part : command) argv.push_back(part);
        v.set("command", argv);
    }
    // 过渡字段：旧宿主 / 设置页仍按 type 与 capabilities 读取
    v.set("type", std::string(plugin_type_id(type)));
    v.set("capabilities", string_array_json(capabilities));
    v.set("permissions", string_array_json(permissions));
    if (!platforms.empty()) v.set("platforms", string_array_json(platforms));
    return v;
}

json::Value PluginManifest::to_json() const {
    json::Value v = to_spec_json();
    // 旧宿主（含 Android 内置桥）读的是这些名字：两套字段同时给出，保证双向兼容
    v.set("id", id.empty() ? pakagename : id);
    v.set("pakagename", pakagename.empty() ? id : pakagename);
    return v;
}

PluginManifest PluginManifest::from_json(const json::Value& v) {
    PluginManifest m;
    if (!v.is_object()) return m;

    // 标识：新 pakagename 优先，旧 id 兜底
    m.pakagename = v.get_string("pakagename");
    m.id = v.get_string("id");
    if (m.id.empty()) m.id = m.pakagename;
    if (m.pakagename.empty()) m.pakagename = m.id;

    m.name = v.get_string("name");
    m.type = plugin_type_from_id(v.get_string("type", "function"));

    // platform 兼容字符串 / 数组；旧 plugin.json 用 platforms
    if (const json::Value* platform = v.find("platform")) {
        m.platforms = string_array(platform);
    } else if (const json::Value* platforms = v.find("platforms")) {
        m.platforms = string_array(platforms);
    }
    // 未声明 type 时按字段推断：有 platform 即音源插件
    if (!v.find("type") && !m.platforms.empty()) m.type = PluginType::Source;

    m.api_version = v.get_string("api_version", "1");
    m.version = v.get_string("version");
    m.version_range = v.get_string("version_range");
    m.entry = v.get_string("entry");
    m.transport = v.get_string("transport");
    m.endpoint = v.get_string("endpoint");
    m.command = string_array(v.find("command"));

    // op（新）/ capabilities（旧）
    if (const json::Value* op = v.find("op")) {
        m.capabilities = string_array(op);
    } else {
        m.capabilities = string_array(v.find("capabilities"));
    }
    dedupe(&m.capabilities);
    m.functions = string_array(v.find("functions"));

    if (const json::Value* mv = v.find("musicversion")) {
        m.quality_levels = parse_musicversion(*mv);
    } else if (const json::Value* levels = v.find("quality_levels")) {
        m.quality_levels = parse_musicversion(*levels);
    }

    if (const json::Value* limits = v.find("limits")) m.limits = PluginLimits::from_json(*limits);

    // access（新）/ permissions（旧）
    if (const json::Value* access = v.find("access")) {
        m.permissions = string_array(access);
    } else {
        m.permissions = string_array(v.find("permissions"));
    }
    dedupe(&m.permissions);

    if (const json::Value* ui = v.find("ui"); ui && ui->is_object()) m.ui = PluginUi::from_json(*ui);
    if (const json::Value* sidebar = v.find("sidebar")) m.sidebar = PluginSidebar::from_json(*sidebar);
    if (const json::Value* settings = v.find("settings_schema"); settings && settings->is_object())
        m.settings_schema = PluginSettingsSchema::from_json(*settings);
    m.settings = string_array(v.find("settings"));
    // 旧清单把设置项塞在 settings_schema.schema 里：迁移期一并认下
    for (const auto& key : schema_keys(m.settings_schema)) {
        if (!has_string(m.settings, key)) m.settings.push_back(key);
    }

    m.developer = v.get_string("developer");
    m.devblog = v.get_string("devblog");
    m.factory = v.get_string("factory");
    m.update_url = v.get_string("update");
    m.description = v.get_string("description");
    m.min_host_version = v.get_string("min_host_version");
    m.icon = v.get_string("icon");
    m.dir = v.get_string("dir");

    // sec：字符串 = 密码加密包的盐；布尔 true = 旧「仅完整性」模式
    if (const json::Value* sec = v.find("sec")) {
        if (sec->is_string()) m.sec = sec->as_string();
        else if (sec->is_bool() && sec->as_bool()) m.sec_legacy = true;
    }
    m.secsha = v.get_string("secsha");

    if (m.capabilities.empty() && m.type == PluginType::Source) {
        m.capabilities = {"search", "get_song", "get_url", "get_qualities", "get_lyric"};
    }
    return m;
}

Status PluginManifest::validate(std::string_view host_api_version, std::string_view host_version,
                               bool legacy_compat) const {
    const std::string pkg = pakagename.empty() ? id : pakagename;
    if (pkg.empty()) return Status(ErrorCode::InvalidManifest, "插件清单缺少 pakagename");
    if (!pakagename_valid(pkg)) {
        return Status(ErrorCode::InvalidManifest,
                      "pakagename 不合法（需反向域名、小写字母开头）: " + pkg);
    }
    if (name.empty() || name.size() > 64) {
        return Status(ErrorCode::InvalidManifest, "插件 name 需为 1-64 字符: " + pkg);
    }
    if (!version.empty() && !semver_valid(version)) {
        return Status(ErrorCode::InvalidManifest, "插件 version 不是语义化版本: " + version);
    }

    if (!api_version.empty() && !host_api_version.empty() && api_version != host_api_version) {
        return Status(ErrorCode::Incompatible,
                      "插件 api_version=" + api_version + " 与宿主 " + std::string(host_api_version) + " 不兼容");
    }
    if (!min_host_version.empty() && !host_version.empty()) {
        if (semver_compare(min_host_version, host_version) > 0) {
            return Status(ErrorCode::Incompatible, "插件要求宿主 ≥ " + min_host_version + "，当前 " +
                                                       std::string(host_version));
        }
    }

    std::string error;
    if (!QualityLevelSpec::validate_all(quality_levels, &error)) {
        return Status(ErrorCode::InvalidManifest, error);
    }
    // 未知权限项拒绝安装（11.1「避免拼写错误导致误授权」）
    for (const auto& permission : permissions) {
        if (!permission_known(permission)) {
            return Status(ErrorCode::InvalidManifest, "插件声明了未知权限项: " + permission);
        }
    }

    if (encrypted() && secsha.size() != 64) {
        return Status(ErrorCode::InvalidManifest, "sec 非空时 secsha 必须是 64 位小写 hex");
    }
    if (sec_legacy && secsha.size() != 64) {
        return Status(ErrorCode::InvalidManifest, "旧 sec=true 时 secsha 必须是 main 的 SHA-256");
    }

    // 外部进程插件：transport=http 且没有 endpoint 时，必须能被宿主经 pluginapi 拉起
    if (transport == "http" && endpoint.empty() && command.empty() && entry.empty()) {
        return Status(ErrorCode::InvalidManifest, "transport=http 的插件必须声明 endpoint 或 command");
    }

    if (type == PluginType::Source) {
        if (platforms.empty()) {
            return Status(ErrorCode::InvalidManifest, "音源插件必须声明 platform");
        }
        if (quality_levels.empty() && !legacy_compat) {
            return Status(ErrorCode::InvalidManifest, "音源插件必须声明 musicversion");
        }
        if (!functions.empty()) {
            return Status(ErrorCode::InvalidManifest, "音源插件不得声明 functions");
        }
        if (sidebar.present() && sidebar.enabled) {
            return Status(ErrorCode::InvalidManifest, "音源插件不得占用侧边栏");
        }
        if (ui.present()) {
            return Status(ErrorCode::InvalidManifest, "音源插件必须无界面（ui 必须为空）");
        }
    } else {
        if (!platforms.empty()) {
            return Status(ErrorCode::InvalidManifest, "功能插件不得声明 platform");
        }
        if (!quality_levels.empty()) {
            return Status(ErrorCode::InvalidManifest, "功能插件不得声明 musicversion");
        }
        if (functions.empty() && !ui.present() && !(sidebar.present() && sidebar.enabled)) {
            return Status(ErrorCode::InvalidManifest, "功能插件必须声明 functions / ui / sidebar 之一");
        }
    }
    return Status::success();
}

bool PluginManifest::has_capability(std::string_view op) const {
    return has_string(capabilities, op);
}

bool PluginManifest::has_permission(std::string_view permission) const {
    return has_string(permissions, permission);
}

bool PluginManifest::provides_platform(std::string_view platform) const {
    return has_string(platforms, platform);
}

// ---------------------------------------------------------------- PluginRegistry

void PluginRegistry::add_source(std::shared_ptr<ISourcePlugin> plugin) {
    if (!plugin) return;
    PluginManifest manifest = plugin->manifest();
    if (manifest.pakagename.empty()) manifest.pakagename = manifest.id;
    if (manifest.id.empty()) manifest.id = manifest.pakagename;
    for (auto& entry : entries_) {
        if (entry.manifest.id == manifest.id) {
            entry.manifest = manifest;
            entry.source = plugin;
            entry.enabled = true;
            entry.crashed = false;
            return;
        }
    }
    Entry entry;
    entry.manifest = manifest;
    entry.source = std::move(plugin);
    entries_.push_back(std::move(entry));
}

void PluginRegistry::add_function(std::shared_ptr<IFunctionPlugin> plugin) {
    if (!plugin) return;
    PluginManifest manifest = plugin->manifest();
    if (manifest.pakagename.empty()) manifest.pakagename = manifest.id;
    if (manifest.id.empty()) manifest.id = manifest.pakagename;
    for (auto& entry : entries_) {
        if (entry.manifest.id == manifest.id) {
            entry.manifest = manifest;
            entry.function = plugin;
            entry.enabled = true;
            entry.crashed = false;
            return;
        }
    }
    Entry entry;
    entry.manifest = manifest;
    entry.function = std::move(plugin);
    entries_.push_back(std::move(entry));
}

Status PluginRegistry::add_manifest(const PluginManifest& manifest) {
    Status valid = manifest.validate();
    if (!valid.ok()) return valid;
    for (auto& entry : entries_) {
        if (entry.manifest.id == manifest.id) {
            const std::string dir = entry.manifest.dir;
            entry.manifest = manifest;
            if (entry.manifest.dir.empty()) entry.manifest.dir = dir;
            return Status::success();
        }
    }
    Entry entry;
    entry.manifest = manifest;
    entries_.push_back(std::move(entry));
    return Status::success();
}

std::shared_ptr<ISourcePlugin> PluginRegistry::source_for_platform(std::string_view platform) const {
    for (const auto& entry : entries_) {
        if (!entry.enabled || entry.crashed || !entry.source) continue;
        if (entry.manifest.provides_platform(platform)) return entry.source;
    }
    return nullptr;
}

std::vector<std::shared_ptr<ISourcePlugin>> PluginRegistry::enabled_sources() const {
    std::vector<std::shared_ptr<ISourcePlugin>> out;
    for (const auto& entry : entries_) {
        if (entry.enabled && !entry.crashed && entry.source) out.push_back(entry.source);
    }
    return out;
}

std::vector<std::shared_ptr<IFunctionPlugin>> PluginRegistry::function_plugins() const {
    std::vector<std::shared_ptr<IFunctionPlugin>> out;
    for (const auto& entry : entries_) {
        if (entry.enabled && !entry.crashed && entry.function) out.push_back(entry.function);
    }
    return out;
}

std::vector<PluginManifest> PluginRegistry::manifests() const {
    std::vector<PluginManifest> out;
    out.reserve(entries_.size());
    for (const auto& entry : entries_) out.push_back(entry.manifest);
    return out;
}

const PluginManifest* PluginRegistry::manifest_of(std::string_view plugin_id) const {
    for (const auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) return &entry.manifest;
    }
    return nullptr;
}

bool PluginRegistry::remove_manifest(std::string_view plugin_id) {
    for (auto it = entries_.begin(); it != entries_.end(); ++it) {
        if (it->manifest.id == plugin_id) {
            entries_.erase(it);
            return true;
        }
    }
    return false;
}

bool PluginRegistry::has_implementation(std::string_view plugin_id) const {
    for (const auto& entry : entries_) {
        if (entry.manifest.id != plugin_id) continue;
        return static_cast<bool>(entry.source) || static_cast<bool>(entry.function);
    }
    return false;
}

bool PluginRegistry::is_crashed(std::string_view plugin_id) const {
    for (const auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) return entry.crashed;
    }
    return false;
}

std::vector<std::string> PluginRegistry::plugins_with_capability(std::string_view op) const {
    std::vector<std::string> out;
    for (const auto& entry : entries_) {
        if (!entry.manifest.has_capability(op)) continue;
        out.push_back(entry.manifest.id);
    }
    return out;
}

std::vector<std::string> PluginRegistry::plugins_with_function(std::string_view function) const {
    std::vector<std::string> out;
    for (const auto& entry : entries_) {
        if (!entry.enabled || entry.crashed) continue;
        if (has_string(entry.manifest.functions, function)) out.push_back(entry.manifest.id);
    }
    return out;
}

Status PluginRegistry::check_capability(std::string_view platform, std::string_view op) const {
    bool platform_known = false;
    for (const auto& entry : entries_) {
        if (!entry.manifest.provides_platform(platform)) continue;
        platform_known = true;
        if (!entry.enabled || entry.crashed) continue;
        if (entry.manifest.has_capability(op)) return Status::success();
        return Status(ErrorCode::UnsupportedCapability,
                      "插件 " + entry.manifest.id + " 未声明 op: " + std::string(op));
    }
    if (platform_known) return Status(ErrorCode::PluginDisabled, "插件被禁用或已崩溃隔离");
    return Status(ErrorCode::PlatformError, "platform 未知或无可用插件: " + std::string(platform));
}

std::vector<QualityLevelSpec> PluginRegistry::quality_levels_of(std::string_view platform) const {
    for (const auto& entry : entries_) {
        if (entry.manifest.provides_platform(platform)) return entry.manifest.quality_levels;
    }
    return {};
}

void PluginRegistry::set_enabled(std::string_view plugin_id, bool enabled) {
    for (auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) entry.enabled = enabled;
    }
}

bool PluginRegistry::is_enabled(std::string_view plugin_id) const {
    for (const auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) return entry.enabled && !entry.crashed;
    }
    return false;
}

void PluginRegistry::mark_crashed(std::string_view plugin_id) {
    for (auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) entry.crashed = true;
    }
}

void PluginRegistry::set_dir(std::string_view plugin_id, const std::string& dir) {
    for (auto& entry : entries_) {
        if (entry.manifest.id == plugin_id) entry.manifest.dir = dir;
    }
}

}  // namespace radmusic
