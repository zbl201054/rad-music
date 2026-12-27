#include "radmusic/settings.hpp"

#include <filesystem>

#include "radmusic/log.hpp"

namespace radmusic {
namespace {

bool valid_quality(std::string_view id) {
    return id == "auto" || id == "hires" || id == "lossless" || id == "high" || id == "medium" ||
           id == "low" || id == "unknown";
}

// 颜色：只接受 #rgb / #rrggbb / #rrggbbaa（前端 <input type=color> 出的是 #rrggbb），空串表示「用默认」
bool valid_color(std::string_view value) {
    if (value.empty()) return true;
    if (value.size() < 4 || value.size() > 9) return false;
    if (value[0] != '#') return false;
    for (size_t i = 1; i < value.size(); ++i) {
        const char c = value[i];
        const bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        if (!hex) return false;
    }
    return value.size() == 4 || value.size() == 7 || value.size() == 9;
}

// 仓库标识（owner/name）：只接受这两段，禁止协议、域名、空白与 ".."，避免被拼进 URL 里跑偏
bool valid_repo_slug(std::string_view value) {
    if (value.empty()) return true;   // 空 = 用默认仓库
    if (value.size() > 128) return false;
    const size_t slash = value.find('/');
    if (slash == std::string_view::npos || slash == 0 || slash + 1 >= value.size()) return false;
    if (value.find('/', slash + 1) != std::string_view::npos) return false;
    for (char c : value) {
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == ':' || c == '?' || c == '#' || c == '\\') {
            return false;
        }
    }
    return value.find("..") == std::string_view::npos;
}

double clamp_double(const json::Value& v, double def, double lo, double hi) {
    double value = v.as_double(def);
    if (!(value == value)) return def;  // NaN
    if (value < lo) value = lo;
    if (value > hi) value = hi;
    return value;
}

// 自定义外观白名单：只保留已知键并做范围收敛，避免前端变化后 settings.json 里堆垃圾字段。
json::Value sanitize_appearance(const json::Value& in) {
    json::Value out = json::Value::object();
    if (!in.is_object()) return out;

    struct ColorKey {
        const char* key;
    };
    static const ColorKey kColors[] = {
        {"bg_color"}, {"accent"}, {"text"}, {"sidebar_color"}, {"topbar_color"},
        {"card_color"}, {"bar_color"},
    };
    for (const auto& entry : kColors) {
        const json::Value* v = in.find(entry.key);
        if (!v || !v->is_string()) continue;
        const std::string value = v->as_string();
        if (valid_color(value)) out.set(entry.key, value);
    }

    // 背景图：URL 或 data URL（本地上传的图片体积大，前端只存 localStorage，
    // 这里限制长度防止 settings.json 被单条超长字符串撑爆）
    if (const json::Value* v = in.find("bg_image"); v && v->is_string()) {
        std::string url = v->as_string();
        if (url.size() > 2048) url.clear();
        out.set("bg_image", url);
    }
    if (const json::Value* v = in.find("bg_fit"); v && v->is_string()) {
        const std::string fit = v->as_string();
        if (fit == "cover" || fit == "contain" || fit == "fill" || fit == "center") {
            out.set("bg_fit", fit);
        }
    }
    // 动态壁纸：kind 决定前端用 <video> / 逐帧解码 / 静态背景，留空则按 URL 后缀推断
    if (const json::Value* v = in.find("bg_media"); v && v->is_string()) {
        const std::string media = v->as_string();
        if (media == "image" || media == "gif" || media == "video") out.set("bg_media", media);
    }

    struct NumKey {
        const char* key;
        double lo;
        double hi;
    };
    static const NumKey kNumbers[] = {
        {"bg_blur", 0, 40},      {"bg_dim", 0, 0.9},
        {"panel_blur", 0, 40},   {"sidebar_alpha", 0.1, 1},
        {"sidebar_radius", 0, 40}, {"topbar_alpha", 0.1, 1},
        {"card_alpha", 0.1, 1},  {"card_radius", 0, 40},
        {"bar_alpha", 0.1, 1},   {"bar_radius", 0, 48},
        {"btn_radius", 0, 999},  {"rainbow_speed", 1, 5},
        // 动态壁纸播放速度（倍速）：0.1× 慢放 … 4× 快放
        {"bg_speed", 0.1, 4},
    };
    for (const auto& entry : kNumbers) {
        const json::Value* v = in.find(entry.key);
        if (!v || !v->is_number()) continue;
        out.set(entry.key, clamp_double(*v, entry.lo, entry.lo, entry.hi));
    }

    if (const json::Value* v = in.find("enabled"); v && v->is_bool()) out.set("enabled", v->as_bool());
    if (const json::Value* v = in.find("bg_use_local"); v && v->is_bool()) {
        out.set("bg_use_local", v->as_bool());
    }
    return out;
}

// 收藏歌手白名单：只保留已知字段、去掉重复项并限制条数 / 字段长度，
// 避免前端或旧备份把 settings.json 撑大（收藏本身只是快捷入口，脏数据直接丢弃）。
json::Value sanitize_favorite_artists(const json::Value& in) {
    json::Value out = json::Value::array();
    if (!in.is_array()) return out;
    const auto trim = [](std::string value, size_t limit) {
        if (value.size() > limit) value.resize(limit);
        return value;
    };
    for (const auto& entry : in.as_array()) {
        if (!entry.is_object()) continue;
        const std::string platform = trim(entry.get_string("platform", ""), 32);
        const std::string id = trim(entry.get_string("id", ""), 64);
        if (platform.empty() || id.empty()) continue;
        bool duplicate = false;
        for (const auto& kept : out.as_array()) {
            if (kept.get_string("platform", "") == platform && kept.get_string("id", "") == id) {
                duplicate = true;
                break;
            }
        }
        if (duplicate) continue;
        json::Value item = json::Value::object();
        item.set("platform", platform);
        item.set("id", id);
        item.set("name", trim(entry.get_string("name", ""), 120));
        item.set("pic", trim(entry.get_string("pic", ""), 1024));
        const std::string avatar = trim(entry.get_string("avatar", ""), 1024);
        if (!avatar.empty()) item.set("avatar", avatar);
        if (const json::Value* alias = entry.find("alias"); alias && alias->is_array()) {
            json::Value list = json::Value::array();
            for (const auto& part : alias->as_array()) {
                if (!part.is_string()) continue;
                std::string name = trim(part.as_string(), 60);
                if (name.empty()) continue;
                list.push_back(name);
                if (list.size() >= 4) break;
            }
            if (!list.empty()) item.set("alias", list);
        }
        out.push_back(item);
        if (out.size() >= 300) break;
    }
    return out;
}

}  // namespace

json::Value AppSettings::to_json() const {
    json::Value v = json::Value::object();
    v.set("theme", theme);
    v.set("color_scheme", color_scheme);
    v.set("player_radius", static_cast<long long>(player_radius));
    v.set("dock_blur", static_cast<long long>(dock_blur));
    v.set("compact_player", compact_player);
    v.set("ui_system", ui_system);
    v.set("motion_character", motion_character);
    v.set("theme_transition", theme_transition);
    v.set("home_layout", home_layout);
    v.set("nav_hidden", nav_hidden);
    v.set("language", language);
    v.set("preferred_quality", preferred_quality);
    v.set("volume", volume);
    v.set("autoplay_next", autoplay_next);
    v.set("mv_source", mv_source);
    v.set("hide_unavailable", hide_unavailable);
    v.set("fold_results", fold_results);
    v.set("fade_enabled", fade_enabled);
    v.set("fade_duration", fade_duration);
    v.set("gapless_enabled", gapless_enabled);
    v.set("gapless_lead", gapless_lead);
    v.set("identify_on_import", identify_on_import);
    v.set("update_threads", static_cast<long long>(update_threads));
    v.set("update_source", update_source);
    v.set("update_repo", update_repo);
    v.set("update_gitee_repo", update_gitee_repo);
    v.set("update_channel", update_channel);
    v.set("update_auto_apply", update_auto_apply);
    v.set("update_auto_check", update_auto_check);
    v.set("play_record_upload", play_record_upload);
    v.set("favorite_artists", favorite_artists);
    v.set("plugin_enabled", plugin_enabled);
    if (!plugin_settings.empty()) v.set("plugin_settings", plugin_settings);
    if (!plugin_permissions.empty()) v.set("plugin_permissions", plugin_permissions);
    v.set("sidebar_collapsed", sidebar_collapsed);
    v.set("nav_more", nav_more);
    if (!appearance.empty()) v.set("appearance", appearance);
    return v;
}

void AppSettings::merge_json(const json::Value& v) {
    if (!v.is_object()) return;

    if (v.contains("theme")) theme = v.get_string("theme", theme);
    if (v.contains("color_scheme")) {
        const std::string scheme = v.get_string("color_scheme", color_scheme);
        if (scheme == "dark" || scheme == "light" || scheme == "auto") color_scheme = scheme;
    }
    if (v.contains("player_radius")) {
        int radius = static_cast<int>(v.get_int("player_radius", player_radius));
        if (radius < 0) radius = 0;
        if (radius > 48) radius = 48;
        player_radius = radius;
    }
    if (v.contains("dock_blur")) {
        int blur = static_cast<int>(v.get_int("dock_blur", dock_blur));
        if (blur < 0) blur = 0;
        if (blur > 48) blur = 48;
        dock_blur = blur;
    }
    if (v.contains("compact_player")) compact_player = v.get_bool("compact_player", compact_player);
    if (v.contains("ui_system")) {
        const std::string next = v.get_string("ui_system", ui_system);
        if (next == "md3" || next == "miuix" || next == "fluent") ui_system = next;
    }
    if (v.contains("motion_character")) {
        const std::string next = v.get_string("motion_character", motion_character);
        if (next == "smooth" || next == "expressive" || next == "reduced") motion_character = next;
    }
    if (v.contains("theme_transition")) theme_transition = v.get_bool("theme_transition", theme_transition);
    if (v.contains("home_layout")) {
        const std::string layout = v.get_string("home_layout", home_layout);
        if (layout == "grid" || layout == "expressive") home_layout = layout;
    }
    if (const json::Value* hidden = v.find("nav_hidden"); hidden && hidden->is_array()) {
        json::Value list = json::Value::array();
        size_t count = 0;
        for (const auto& item : hidden->as_array()) {
            if (!item.is_string()) continue;
            const std::string key = item.as_string();
            if (key.empty() || key.size() > 64 || key == "settings") continue;
            bool dup = false;
            for (const auto& kept : list.as_array()) if (kept.as_string() == key) { dup = true; break; }
            if (dup) continue;
            list.push_back(key);
            if (++count >= 64) break;
        }
        nav_hidden = list;
    }
    if (v.contains("language")) {
        // 只接受形如 en-US / zh-Moe 的包 id（实际是否存在由前端校验，这里只挡脏数据）
        const std::string id = v.get_string("language", language);
        bool ok = id.size() >= 2 && id.size() <= 32;
        for (char c : id) {
            const bool valid = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                               (c >= '0' && c <= '9') || c == '-' || c == '_';
            if (!valid) { ok = false; break; }
        }
        if (ok) language = id;
    }
    if (v.contains("preferred_quality")) {
        const std::string quality = v.get_string("preferred_quality", preferred_quality);
        if (valid_quality(quality)) preferred_quality = quality;
    }
    if (v.contains("volume")) {
        double volume_value = v.get_double("volume", volume);
        if (volume_value < 0.0) volume_value = 0.0;
        if (volume_value > 1.0) volume_value = 1.0;
        volume = volume_value;
    }
    if (v.contains("autoplay_next")) autoplay_next = v.get_bool("autoplay_next", autoplay_next);
    if (v.contains("mv_source")) mv_source = v.get_string("mv_source", mv_source);
    if (v.contains("hide_unavailable")) hide_unavailable = v.get_bool("hide_unavailable", hide_unavailable);
    if (v.contains("fold_results")) fold_results = v.get_bool("fold_results", fold_results);
    if (v.contains("fade_enabled")) fade_enabled = v.get_bool("fade_enabled", fade_enabled);
    if (v.contains("fade_duration")) {
        double value = v.get_double("fade_duration", fade_duration);
        if (value < 0.1) value = 0.1;
        if (value > 5.0) value = 5.0;
        fade_duration = value;
    }
    if (v.contains("gapless_enabled")) {
        gapless_enabled = v.get_bool("gapless_enabled", gapless_enabled);
    }
    if (v.contains("gapless_lead")) {
        double lead = v.get_double("gapless_lead", gapless_lead);
        if (lead < 0.05) lead = 0.05;
        if (lead > 2.0) lead = 2.0;
        gapless_lead = lead;
    }
    if (v.contains("identify_on_import")) {
        identify_on_import = v.get_bool("identify_on_import", identify_on_import);
    }
    if (v.contains("update_threads")) {
        int threads = static_cast<int>(v.get_int("update_threads", update_threads));
        if (threads < 1) threads = 1;
        if (threads > 16) threads = 16;
        update_threads = threads;
    }
    if (v.contains("update_source")) {
        const std::string source = v.get_string("update_source", update_source);
        if (source == "github" || source == "gitee") update_source = source;
    }
    if (v.contains("update_repo")) {
        const std::string repo = v.get_string("update_repo", update_repo);
        if (valid_repo_slug(repo) && !repo.empty()) update_repo = repo;
    }
    if (v.contains("update_gitee_repo")) {
        const std::string repo = v.get_string("update_gitee_repo", update_gitee_repo);
        if (valid_repo_slug(repo)) update_gitee_repo = repo;
    }
    if (v.contains("update_channel")) {
        const std::string channel = v.get_string("update_channel", update_channel);
        if (channel == "release" || channel == "dev" || channel == "canary") update_channel = channel;
    }
    if (v.contains("update_auto_apply")) {
        update_auto_apply = v.get_bool("update_auto_apply", update_auto_apply);
    }
    if (v.contains("update_auto_check")) {
        update_auto_check = v.get_bool("update_auto_check", update_auto_check);
    }
    if (v.contains("play_record_upload")) {
        play_record_upload = v.get_bool("play_record_upload", play_record_upload);
    }
    if (const json::Value* enabled = v.find("plugin_enabled"); enabled && enabled->is_object()) {
        for (const auto& kv : enabled->as_object()) {
            if (kv.second.is_bool()) plugin_enabled.set(kv.first, kv.second.as_bool());
        }
    }
    if (const json::Value* ps = v.find("plugin_settings"); ps && ps->is_object()) {
        for (const auto& kv : ps->as_object()) {
            if (kv.second.is_object()) plugin_settings.set(kv.first, kv.second);
        }
    }
    if (const json::Value* perms = v.find("plugin_permissions"); perms && perms->is_object()) {
        for (const auto& kv : perms->as_object()) {
            if (!kv.second.is_object()) continue;
            json::Value entry = json::Value::object();
            for (const auto& item : kv.second.as_object()) {
                if (item.second.is_string()) entry.set(item.first, item.second);
            }
            plugin_permissions.set(kv.first, entry);
        }
    }
    if (v.contains("sidebar_collapsed")) {
        sidebar_collapsed = v.get_bool("sidebar_collapsed", sidebar_collapsed);
    }
    if (const json::Value* more = v.find("nav_more"); more && more->is_array()) {
        json::Value list = json::Value::array();
        size_t count = 0;
        for (const auto& item : more->as_array()) {
            if (!item.is_string()) continue;
            const std::string route = item.as_string();
            if (route.empty() || route.size() > 48) continue;
            list.push_back(route);
            if (++count >= 16) break;
        }
        nav_more = list;
    }
    if (const json::Value* ap = v.find("appearance"); ap && ap->is_object()) {
        appearance = sanitize_appearance(*ap);
    }
    if (const json::Value* fav = v.find("favorite_artists"); fav && fav->is_array()) {
        favorite_artists = sanitize_favorite_artists(*fav);
    }
}

AppSettings AppSettings::from_json(const json::Value& v) {
    AppSettings settings;
    settings.merge_json(v);
    return settings;
}

SettingsStore::SettingsStore(const LibraryPaths& paths) : paths_(paths) {}

Status SettingsStore::load() {
    const std::filesystem::path file = paths_.root / "settings.json";
    std::error_code ec;
    if (!std::filesystem::exists(file, ec) || ec) {
        values_ = AppSettings();
        return Status::success();
    }
    auto text = read_text_file(file);
    if (!text.ok()) {
        RM_LOG_WARN("settings", "读取 settings.json 失败: " + text.status().message);
        return Status::success();
    }
    json::Value parsed = json::Value::parse(text.value());
    if (parsed.is_null()) {
        RM_LOG_WARN("settings", "settings.json 不是合法 JSON，已回退默认设置");
        return Status::success();
    }
    values_ = AppSettings::from_json(parsed);
    // 插件包名迁移（pluginapi.md 附录 D）：旧 id → 反向域名。
    // 只做「新键缺失时补一份」，旧键保留（回退到旧宿主时设置不丢）。
    migrate_legacy_plugin_ids();
    return Status::success();
}

void SettingsStore::migrate_legacy_plugin_ids() {
    static const std::pair<const char*, const char*> kAliases[] = {
        {"netease.source", "com.radmusic.netease"},
        {"bilibili.source", "com.radmusic.bilibili"},
        {"recommend.assistant", "com.radmusic.recommend"},
        {"ffmpeg.tools", "com.radmusic.ffmpeg"},
        {"equalizer.dsp", "com.radmusic.equalizer"},
    };
    for (const auto& alias : kAliases) {
        const std::string old_id(alias.first);
        const std::string new_id(alias.second);
        if (const json::Value* enabled = values_.plugin_enabled.find(old_id);
            enabled && enabled->is_bool() && values_.plugin_enabled.find(new_id) == nullptr) {
            values_.plugin_enabled.set(new_id, *enabled);
        }
        if (const json::Value* settings = values_.plugin_settings.find(old_id);
            settings && settings->is_object() && values_.plugin_settings.find(new_id) == nullptr) {
            values_.plugin_settings.set(new_id, *settings);
        }
    }
}

bool SettingsStore::session_permission(std::string_view pakagename, std::string_view permission) const {
    auto plugin = session_permissions_.find(std::string(pakagename));
    if (plugin == session_permissions_.end()) return false;
    auto item = plugin->second.find(std::string(permission));
    return item != plugin->second.end() && item->second;
}

void SettingsStore::set_session_permission(std::string_view pakagename, std::string_view permission,
                                           bool grant) {
    auto& entry = session_permissions_[std::string(pakagename)];
    if (grant) {
        entry[std::string(permission)] = true;
    } else {
        entry.erase(std::string(permission));
    }
}

void SettingsStore::clear_session_permissions(std::string_view pakagename) {
    session_permissions_.erase(std::string(pakagename));
}

std::string SettingsStore::effective_permission(std::string_view pakagename,
                                                std::string_view permission) const {
    if (session_permission(pakagename, permission)) return "session";
    return plugin_permission(pakagename, permission);
}

Status SettingsStore::save() {
    std::error_code ec;
    std::filesystem::create_directories(paths_.root, ec);
    return write_text_file_atomic(paths_.root, paths_.root / "settings.json", values_.to_json().dump(2));
}

bool SettingsStore::plugin_enabled(std::string_view plugin_id, bool def) const {
    const json::Value* v = values_.plugin_enabled.find(plugin_id);
    if (!v || !v->is_bool()) return def;
    return v->as_bool();
}

void SettingsStore::set_plugin_enabled(std::string_view plugin_id, bool enabled) {
    values_.plugin_enabled.set(std::string(plugin_id), enabled);
}

void SettingsStore::forget_plugin(std::string_view plugin_id) {
    values_.plugin_enabled.erase(std::string(plugin_id));
    values_.plugin_settings.erase(std::string(plugin_id));
    values_.plugin_permissions.erase(std::string(plugin_id));
}

std::string SettingsStore::plugin_permission(std::string_view pakagename, std::string_view permission) const {
    const json::Value* entry = values_.plugin_permissions.find(std::string(pakagename));
    if (entry && entry->is_object()) {
        const json::Value* mode = entry->find(std::string(permission));
        if (mode && mode->is_string()) {
            const std::string value = mode->as_string();
            if (value == "always" || value == "denied") return value;
        }
    }
    return "ask";
}

void SettingsStore::set_plugin_permission(std::string_view pakagename, std::string_view permission,
                                          std::string_view mode) {
    const std::string key(pakagename);
    json::Value entry = values_.plugin_permissions.find(key) ? *values_.plugin_permissions.find(key)
                                                             : json::Value::object();
    if (!entry.is_object()) entry = json::Value::object();
    if (mode == "always" || mode == "denied") {
        entry.set(std::string(permission), std::string(mode));
    } else {
        entry.erase(std::string(permission));
    }
    if (entry.is_object() && entry.as_object().empty()) {
        values_.plugin_permissions.erase(key);
    } else {
        values_.plugin_permissions.set(key, entry);
    }
}

void SettingsStore::set_plugin_setting(std::string_view plugin_id, const json::Value& patch) {
    const std::string key(plugin_id);
    json::Value entry = values_.plugin_settings.is_object() ? values_.plugin_settings.get(key) : json::Value();
    if (!entry.is_object()) entry = json::Value::object();
    if (patch.is_object()) {
        for (const auto& kv : patch.as_object()) {
            entry.set(kv.first, kv.second);
        }
    }
    values_.plugin_settings.set(key, entry);
}

void SettingsStore::clear_plugin_setting(std::string_view plugin_id) {
    values_.plugin_settings.erase(std::string(plugin_id));
}

}  // namespace radmusic
