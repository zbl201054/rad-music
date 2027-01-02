// Rad Music API - 局域网开放接口实现（/lan/v1 远程接口 + /music/lan 本机管理 / 客户端连接代理）
//
// 远程接口（局域网独立端口，或本机调试）：
//   GET  /lan/v1/info                              主机信息（免登录）
//   POST /lan/v1/auth/register|login|guest         注册 / 登录 / 访客登录 → 返回令牌
//   POST /lan/v1/auth/logout                       退出登录
//   GET  /lan/v1/auth/me                           当前账号 + 访问范围
//   POST /lan/v1/ping                              设备心跳（刷新在线状态）
//   GET  /lan/v1/library?q=&offset=&limit=         曲库元数据查询
//   GET  /lan/v1/library/{sha}                     曲目详情
//   GET  /lan/v1/library/{sha}/download            曲目文件下载（支持 Range，流式发送）
//   GET  /lan/v1/library/{sha}/cover|lyric         封面 / 歌词
//   GET  /lan/v1/plugins                           当前账号可调用的插件清单
//   POST /lan/v1/plugins/{id}/invoke {op, params}  调用主机开放的插件
//
// 本机管理（/music/lan，走本地账户鉴权；写操作需管理员）：
//   GET  /music/lan                                总览（配置 / 运行状态 / 设备 / 账号 / 插件）
//   POST /music/lan/config                         修改配置（enabled / host / port / 开放插件等）
//   GET  /music/lan/devices                        当前连接设备
//   POST /music/lan/devices/{id}/disconnect        断开设备
//   GET  /music/lan/records?type=&limit=&offset=   登录 / 插件 / 下载 / 设备记录
//   GET/POST/DELETE /music/lan/accounts[/{id}]     局域网账号与访问范围管理（guest 可改范围）
//   /music/lan/client/*                            连接其它客户端（主机探测 / 登录 / 浏览 / 下载 / 调用插件）
#include "radmusic/api.hpp"

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <set>

#include "radmusic/accounts.hpp"
#include "radmusic/lan.hpp"
#include "radmusic/log.hpp"
#include "radmusic/remote_source.hpp"
#include "radmusic/version.hpp"

namespace radmusic {
namespace {

const std::string& request_client_ip(const ApiRequest& request) {
    static const std::string kLocal = "127.0.0.1";
    return request.client_ip.empty() ? kLocal : request.client_ip;
}

std::string lower_copy(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (unsigned char c : text) out.push_back(static_cast<char>((c >= 'A' && c <= 'Z') ? c - 'A' + 'a' : c));
    return out;
}

bool contains_ci(const std::string& haystack, const std::string& needle_lower) {
    if (needle_lower.empty()) return true;
    return lower_copy(haystack).find(needle_lower) != std::string::npos;
}

std::string ext_of(const std::string& path) {
    const size_t dot = path.find_last_of('.');
    if (dot == std::string::npos) return std::string();
    return lower_copy(path.substr(dot));
}

std::string audio_mime_of(const std::string& path) {
    const std::string ext = ext_of(path);
    if (ext == ".mp3") return "audio/mpeg";
    if (ext == ".flac") return "audio/flac";
    if (ext == ".wav") return "audio/wav";
    if (ext == ".m4a") return "audio/mp4";
    if (ext == ".aac") return "audio/aac";
    if (ext == ".ogg" || ext == ".opus") return "audio/ogg";
    if (ext == ".ape") return "audio/x-ape";
    if (ext == ".wma") return "audio/x-ms-wma";
    if (ext == ".aif" || ext == ".aiff") return "audio/aiff";
    return "application/octet-stream";
}

std::string image_mime_of(const std::string& path) {
    const std::string ext = ext_of(path);
    if (ext == ".png") return "image/png";
    if (ext == ".webp") return "image/webp";
    if (ext == ".gif") return "image/gif";
    if (ext == ".bmp") return "image/bmp";
    return "image/jpeg";
}

std::string url_encode_text(std::string_view text) {
    static const char* kHex = "0123456789ABCDEF";
    std::string out;
    for (unsigned char c : text) {
        const bool safe = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' ||
                          c == '_' || c == '.' || c == '~';
        if (safe) {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('%');
            out.push_back(kHex[c >> 4]);
            out.push_back(kHex[c & 0x0f]);
        }
    }
    return out;
}

// 不允许从局域网调用的敏感 / 账号类 op（防止远程退出主机账号、导出凭据或改主机设置）
bool lan_blocked_plugin_op(const std::string& op) {
    static const std::set<std::string> kBlocked = {
        "login_cookie", "login_qr_start", "login_qr_check", "login_phone", "logout", "export_cookie",
        "check_login", "settings", "shutdown", "register", "unregister", "install", "cancel", "report_play",
        "preferences_set",
    };
    return kBlocked.count(op) > 0;
}

void fill_session_event(json::Value& ev, const LanSession& session) {
    ev.set("device_id", session.device_id);
    ev.set("device_name", session.device_name);
    ev.set("ip", session.ip);
    ev.set("guest", session.guest);
    ev.set("account_id", session.account_id);
    ev.set("account", session.guest ? std::string("guest") : session.account_id);
}

ApiResponse lan_scope_denied(const std::string& message) {
    return ApiResponse::failure(ErrorCode::LanAccessDenied, "权限不足：" + message);
}

int parse_query_int(const ApiRequest& request, const std::string& key, int def) {
    const std::string text = request.query_value(key, request.body.get_string(key));
    if (text.empty()) return def;
    return std::atoi(text.c_str());
}

}  // namespace

// ---------------------------------------------------------------- 元数据辅助

namespace {

json::Value lan_track_json(const ApiDispatcher& /*api*/, const LibraryPaths& paths, const BaseInfo& base,
                           const LanScope& scope, bool detailed) {
    json::Value v = json::Value::object();
    v.set("sha", base.sha);
    v.set("name", base.name);
    v.set("title", base.name);
    v.set("author", base.author);
    v.set("artists", json::Value::array());
    {
        // author 可能是 "A / B" 形式：拆成数组方便客户端展示，同时保留原字段
        json::Value artists = json::Value::array();
        if (!base.author.empty()) artists.push_back(base.author);
        v.set("artists", artists);
    }
    v.set("album", base.album);
    v.set("platform", base.platform);
    v.set("version", base.version);
    v.set("duration", static_cast<long long>(base.duration_seconds));
    v.set("duration_seconds", static_cast<long long>(base.duration_seconds));
    v.set("quality", base.quality.to_json());
    v.set("quality_id", base.quality.quality_id.empty() ? base.quality.codec : base.quality.quality_id);
    v.set("secret", base.secret != 0);

    // 本地文件解析
    std::string audio_path;
    std::error_code ec;
    if (base.location.rfind("http://", 0) != 0 && base.location.rfind("https://", 0) != 0) {
        std::filesystem::path file = base.location;
        if (file.is_relative()) file = paths.root / file;
        if (std::filesystem::exists(file, ec) && !ec && std::filesystem::is_regular_file(file, ec)) {
            audio_path = file.u8string();
        }
    }
    const bool has_file = !audio_path.empty();
    long long size = 0;
    if (has_file) {
        const auto bytes = std::filesystem::file_size(std::filesystem::path(audio_path), ec);
        if (!ec) size = static_cast<long long>(bytes);
        std::string safe_title = base.name.empty() ? base.sha : base.name;
        for (char& ch : safe_title) {
            const unsigned char c = static_cast<unsigned char>(ch);
            if (c < 0x20 || ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' || ch == '"' ||
                ch == '<' || ch == '>' || ch == '|') {
                ch = '_';
            }
        }
        v.set("download_filename", safe_title + ext_of(audio_path));
    }
    v.set("has_file", has_file);
    v.set("size", size);
    const bool downloadable = has_file && base.secret == 0 && scope.library_download;
    v.set("downloadable", downloadable);

    // 封面 / 歌词可用性
    bool local_cover = false;
    if (base.pic.rfind("covers/", 0) == 0 && base.pic.find("..") == std::string::npos) {
        local_cover = std::filesystem::exists(paths.root / base.pic, ec) && !ec;
    }
    const bool lyric_ok = std::filesystem::exists(paths.lyric_file(base.sha, "lrc"), ec) && !ec;
    v.set("has_cover", local_cover);
    v.set("has_lyric", lyric_ok);
    if (scope.library_cover && local_cover) {
        v.set("cover_url", "/lan/v1/library/" + base.sha + "/cover");
    }
    if (scope.library_lyric && lyric_ok) v.set("lyric_url", "/lan/v1/library/" + base.sha + "/lyric");
    if (downloadable) v.set("download_url", "/lan/v1/library/" + base.sha + "/download");
    if (detailed) {
        if (scope.library_cover) v.set("pic", base.pic);
        v.set("location_local", has_file);
        v.set("tag_source", base.tag_source);
        v.set("item_id", base.item_id);
    }
    return v;
}

json::Value lan_server_info_json(const LanConfig& config) {
    json::Value info = json::Value::object();
    info.set("name", config.server_name.empty() ? std::string("Rad Music 主机") : config.server_name);
    info.set("version", version_string());
    info.set("guest_enabled", config.guest_enabled);
    info.set("allow_register", config.allow_register);
    json::Value features = json::Value::array();
    for (const char* f : {"library_metadata", "library_download", "library_cover", "library_lyric", "plugins"}) {
        features.push_back(f);
    }
    info.set("features", features);
    json::Value modes = json::Value::array();
    modes.push_back("login");
    modes.push_back("register");
    modes.push_back("guest");
    info.set("auth_modes", modes);
    return info;
}

}  // namespace

// ---------------------------------------------------------------- 远程接口 /lan/v1

ApiResponse ApiDispatcher::h_lan_public(const ApiRequest& request) {
    if (lan_ == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "局域网模块未装配");
    const std::string& method = request.method;
    const std::string action = request.segment(2);
    const std::string seg3 = request.segment(3);
    const std::string seg4 = request.segment(4);
    const std::string ip = request_client_ip(request);

    auto require_session = [&](LanSession* session) -> ApiResponse {
        const Status status = lan_->check_session(request.lan_token, session);
        if (!status.ok()) {
            RM_LOG_WARN("lan", "未授权 / 失效访问 " + request.path + "（" + ip + "）：" + status.message);
            ApiResponse failure = ApiResponse::failure(status.code, status.message);
            if (status.code == ErrorCode::Unauthorized || status.code == ErrorCode::DeviceOffline) {
                failure.data.set("authenticated", false);
                failure.data.set("login_required", true);
            }
            return failure;
        }
        return ApiResponse::success();
    };
    auto session_event = [&](json::Value& ev, const LanSession& session) {
        fill_session_event(ev, session);
        if (!session.guest) {
            if (const LanAccount* account = lan_->find_account(session.account_id)) {
                ev.set("account", account->username);
                ev.set("account_name", account->display_name.empty() ? account->username : account->display_name);
            }
        } else {
            ev.set("account", std::string("guest"));
            ev.set("account_name", std::string("访客"));
        }
    };

    // ---- info（免登录）
    if (action == "info" && (method == "GET" || method == "POST")) {
        return ApiResponse::success(lan_server_info_json(lan_->config()));
    }

    // ---- auth
    if (action == "auth") {
        if (seg3 == "register" && method == "POST") {
            const std::string username = request.body.get_string("username");
            const std::string password = request.body.get_string("password");
            const std::string display = request.body.get_string("display_name");
            auto record_fail = [&](const std::string& message) {
                json::Value ev = lan_->event_new("login", "register", false, message);
                ev.set("account", username);
                ev.set("account_name", username);
                ev.set("guest", false);
                ev.set("device_id", request.device_id);
                ev.set("device_name", request.device_name);
                ev.set("ip", ip);
                lan_->record_event(ev);
                RM_LOG_WARN("lan", "局域网注册失败（" + ip + "，" + username + "）：" + message);
            };
            if (!lan_->config().allow_register) {
                const std::string message = "主机未开放自助注册，请联系主机管理员创建局域网账号";
                record_fail(message);
                return ApiResponse::failure(ErrorCode::PermissionDenied, message);
            }
            auto created = lan_->create_account(username, password, display, nullptr);
            if (!created.ok()) {
                record_fail(created.status().message);
                return ApiResponse::from_status(created.status());
            }
            const LanAccount& account = created.value();
            const LanSession session =
                lan_->open_session(false, &account, request.device_id, request.device_name, ip);
            json::Value ev = lan_->event_new("login", "register", true, "注册并登录成功");
            ev.set("account", account.username);
            ev.set("account_name", account.display_name.empty() ? account.username : account.display_name);
            ev.set("guest", false);
            ev.set("device_id", session.device_id);
            ev.set("device_name", session.device_name);
            ev.set("ip", ip);
            lan_->record_event(ev);
            RM_LOG_INFO("lan", "远程注册并登录：" + account.username + "（" + ip + "）");
            json::Value data = json::Value::object();
            data.set("token", session.token);
            data.set("account", lan_->account_public_json(account));
            data.set("scope", account.scope.to_json());
            data.set("info", lan_server_info_json(lan_->config()));
            return ApiResponse::success(data);
        }
        if (seg3 == "login" && method == "POST") {
            const std::string username = request.body.get_string("username");
            const std::string password = request.body.get_string("password");
            auto verified = lan_->verify_login(username, password);
            auto record = [&](bool ok, const std::string& message, const LanAccount* account,
                              const std::string& device_id, const std::string& device_name) {
                json::Value ev = lan_->event_new("login", "login", ok, message);
                ev.set("account", username);
                ev.set("account_name", account != nullptr ? account->display_name : username);
                ev.set("guest", false);
                ev.set("device_id", device_id);
                ev.set("device_name", device_name);
                ev.set("ip", ip);
                lan_->record_event(ev);
            };
            if (!verified.ok()) {
                record(false, verified.status().message, nullptr, request.device_id, request.device_name);
                RM_LOG_WARN("lan", "局域网登录失败（" + ip + "，" + username + "）：" + verified.status().message);
                return ApiResponse::from_status(verified.status());
            }
            const LanAccount& account = verified.value();
            const LanSession session =
                lan_->open_session(false, &account, request.device_id, request.device_name, ip);
            record(true, "登录成功", &account, session.device_id, session.device_name);
            RM_LOG_INFO("lan", "远程登录成功：" + account.username + "（" + ip + "）");
            json::Value data = json::Value::object();
            data.set("token", session.token);
            data.set("account", lan_->account_public_json(account));
            data.set("scope", account.scope.to_json());
            data.set("info", lan_server_info_json(lan_->config()));
            return ApiResponse::success(data);
        }
        if (seg3 == "guest" && method == "POST") {
            auto record = [&](bool ok, const std::string& message, const LanSession* session) {
                json::Value ev = lan_->event_new("login", "guest", ok, message);
                ev.set("account", std::string("guest"));
                ev.set("account_name", std::string("访客"));
                ev.set("guest", true);
                ev.set("device_id", session != nullptr ? session->device_id : request.device_id);
                ev.set("device_name", session != nullptr ? session->device_name : request.device_name);
                ev.set("ip", ip);
                lan_->record_event(ev);
            };
            if (!lan_->config().guest_enabled) {
                const std::string message = "主机未开放访客访问，请使用局域网账号登录或联系主机管理员";
                record(false, message, nullptr);
                return ApiResponse::failure(ErrorCode::PermissionDenied, message);
            }
            const LanSession session = lan_->open_session(true, nullptr, request.device_id, request.device_name, ip);
            record(true, "访客登录成功", &session);
            RM_LOG_INFO("lan", "访客登录（" + ip + "，设备 " + session.device_name + "）");
            json::Value account = json::Value::object();
            account.set("id", std::string("guest"));
            account.set("username", std::string("guest"));
            account.set("display_name", std::string("访客"));
            account.set("guest", true);
            account.set("enabled", true);
            account.set("scope", lan_->guest_scope().to_json());
            json::Value data = json::Value::object();
            data.set("token", session.token);
            data.set("account", account);
            data.set("scope", lan_->guest_scope().to_json());
            data.set("info", lan_server_info_json(lan_->config()));
            return ApiResponse::success(data);
        }
        if (seg3 == "logout" && method == "POST") {
            LanSession session;
            ApiResponse auth = require_session(&session);
            if (!auth.ok()) return auth;
            lan_->logout_session(request.lan_token, "用户退出登录");
            json::Value ev = lan_->event_new("login", "logout", true, "退出登录");
            session_event(ev, session);
            lan_->record_event(ev);
            RM_LOG_INFO("lan", "远程退出登录：" + std::string(session.guest ? "访客" : session.account_id) + "（" + ip +
                                   "）");
            json::Value data = json::Value::object();
            data.set("logged_out", true);
            return ApiResponse::success(data);
        }
        if (seg3 == "me" && (method == "GET" || method == "POST")) {
            LanSession session;
            ApiResponse auth = require_session(&session);
            if (!auth.ok()) return auth;
            json::Value data = json::Value::object();
            data.set("account_id", session.account_id);
            data.set("guest", session.guest);
            data.set("device_id", session.device_id);
            data.set("device_name", session.device_name);
            data.set("ip", session.ip);
            data.set("server_time", lan_now_ms());
            if (session.guest) {
                data.set("username", std::string("guest"));
                data.set("display_name", std::string("访客"));
                data.set("scope", lan_->guest_scope().to_json());
            } else {
                const LanAccount* account = lan_->find_account(session.account_id);
                if (account == nullptr) {
                    return ApiResponse::failure(ErrorCode::Unauthorized, "账号不存在或已被主机删除，请重新登录");
                }
                data.set("username", account->username);
                data.set("display_name", account->display_name.empty() ? account->username : account->display_name);
                data.set("scope", account->scope.to_json());
            }
            data.set("info", lan_server_info_json(lan_->config()));
            return ApiResponse::success(data);
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知认证接口: " + request.path);
    }

    // ---- ping（心跳，刷新设备在线时间）
    if (action == "ping" && (method == "GET" || method == "POST")) {
        LanSession session;
        ApiResponse auth = require_session(&session);
        if (!auth.ok()) return auth;
        json::Value data = json::Value::object();
        data.set("online", true);
        data.set("server_time", lan_now_ms());
        data.set("device_id", session.device_id);
        return ApiResponse::success(data);
    }

    // ---- library（以下全部需要令牌）
    if (action == "library") {
        LanSession session;
        ApiResponse auth = require_session(&session);
        if (!auth.ok()) return auth;
        const LanScope scope = session.guest
                                   ? lan_->guest_scope()
                                   : (lan_->find_account(session.account_id) != nullptr
                                          ? lan_->find_account(session.account_id)->scope
                                          : LanScope{});
        auto deny = [&](const std::string& what) {
            RM_LOG_WARN("lan", "权限不足（" + std::string(session.guest ? "访客" : session.account_id) + "）：" + what);
            return lan_scope_denied(what);
        };

        if (seg3.empty() && method == "GET") {
            if (!scope.library_query) return deny("当前账号未开放曲库元数据查询");
            const std::string keyword = request.query_value("q", request.body.get_string("q"));
            const std::string keyword_lower = lower_copy(keyword);
            int offset = parse_query_int(request, "offset", 0);
            int limit = parse_query_int(request, "limit", 50);
            if (offset < 0) offset = 0;
            if (limit <= 0) limit = 50;
            if (limit > 200) limit = 200;
            std::vector<BaseInfo> all = meta_.list_all();
            int matched = 0;
            json::Value items = json::Value::array();
            for (const auto& base : all) {
                if (!keyword_lower.empty() && !contains_ci(base.name, keyword_lower) &&
                    !contains_ci(base.author, keyword_lower) && !contains_ci(base.album, keyword_lower) &&
                    !contains_ci(base.platform, keyword_lower) && !contains_ci(base.sha, keyword_lower)) {
                    continue;
                }
                if (matched >= offset && static_cast<int>(items.size()) < limit) {
                    items.push_back(lan_track_json(*this, paths_, base, scope, false));
                }
                ++matched;
            }
            json::Value data = json::Value::object();
            data.set("total", static_cast<long long>(matched));
            data.set("offset", static_cast<long long>(offset));
            data.set("limit", static_cast<long long>(limit));
            data.set("items", items);
            data.set("server_time", lan_now_ms());
            return ApiResponse::success(data);
        }

        const std::string sha = seg3;
        std::optional<BaseInfo> base_opt;
        if (auto path = meta_.find_by_sha(sha); path.has_value()) {
            auto read = meta_.read(*path);
            if (read.ok()) base_opt = read.value();
        }

        if (seg4.empty() && method == "GET") {
            if (!scope.library_query) return deny("当前账号未开放曲库元数据查询");
            if (!base_opt.has_value()) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "曲库中没有该曲目（sha=" + sha + "）");
            }
            json::Value data = lan_track_json(*this, paths_, *base_opt, scope, true);
            data.set("server_time", lan_now_ms());
            return ApiResponse::success(data);
        }

        if (seg4 == "download" && method == "GET") {
            auto record_download = [&](bool ok, const std::string& message, long long bytes) {
                json::Value ev = lan_->event_new("download", "download", ok, message);
                session_event(ev, session);
                ev.set("sha", sha);
                if (base_opt.has_value()) {
                    ev.set("title", base_opt->name);
                    ev.set("author", base_opt->author);
                }
                ev.set("bytes", bytes);
                lan_->record_event(ev);
            };
            if (!scope.library_download) {
                const std::string message = "当前账号未开放曲目文件下载";
                record_download(false, message, 0);
                RM_LOG_WARN("lan", "下载被拒（权限不足）：" + std::string(session.guest ? "访客" : session.account_id) +
                                       " sha=" + sha);
                return lan_scope_denied(message);
            }
            if (!base_opt.has_value()) {
                record_download(false, "曲库中没有该曲目", 0);
                return ApiResponse::failure(ErrorCode::FileNotFound, "曲库中没有该曲目（sha=" + sha + "）");
            }
            const BaseInfo& base = *base_opt;
            if (base.secret != 0) {
                const std::string message = "该曲目为加密曲目，暂不支持局域网下载";
                record_download(false, message, 0);
                return ApiResponse::failure(ErrorCode::DownloadFailed, "下载失败：" + message);
            }
            auto resolved = audio_path_for(sha);
            if (!resolved.ok()) {
                const std::string message = "音频文件不存在或已被移动（可能已从本机曲库移除）：" + base.location;
                record_download(false, message, 0);
                RM_LOG_WARN("lan", "下载失败（" + std::string(session.guest ? "访客" : session.account_id) + "）：" +
                                       message);
                return ApiResponse::failure(ErrorCode::DownloadFailed, "下载失败：" + message);
            }
            std::error_code ec;
            const auto size = std::filesystem::file_size(std::filesystem::path(resolved.value()), ec);
            const long long bytes = ec ? 0 : static_cast<long long>(size);
            std::string title = base.name.empty() ? sha : base.name;
            for (char& ch : title) {
                const unsigned char c = static_cast<unsigned char>(ch);
                if (c < 0x20 || ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' || ch == '"' ||
                    ch == '<' || ch == '>' || ch == '|') {
                    ch = '_';
                }
            }
            const std::string filename = title + ext_of(resolved.value());
            record_download(true, "下载已开始", bytes);
            lan_->record_download_bytes(session.device_id, bytes);
            RM_LOG_INFO("lan", "局域网下载：" + base.name + "（" + std::to_string(bytes) + " 字节，" +
                                   std::string(session.guest ? "访客" : session.account_id) + "，" + ip + "）");
            json::Value data = json::Value::object();
            data.set("sha", sha);
            data.set("name", base.name);
            data.set("size", bytes);
            data.set("_file_path", resolved.value());
            data.set("_filename", filename);
            data.set("_mime", audio_mime_of(resolved.value()));
            return ApiResponse::success(data);
        }

        if (seg4 == "cover" && method == "GET") {
            if (!scope.library_cover) return deny("当前账号未开放封面读取");
            if (!base_opt.has_value()) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "曲库中没有该曲目（sha=" + sha + "）");
            }
            if (base_opt->pic.rfind("covers/", 0) != 0) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "该曲目没有本地封面");
            }
            auto resolved = cover_path_for(base_opt->pic);
            if (!resolved.ok()) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "封面文件不存在或已被移除");
            }
            json::Value data = json::Value::object();
            data.set("_file_path", resolved.value());
            data.set("_mime", image_mime_of(resolved.value()));
            data.set("_filename", std::filesystem::path(resolved.value()).filename().u8string());
            return ApiResponse::success(data);
        }

        if (seg4 == "lyric" && method == "GET") {
            if (!scope.library_lyric) return deny("当前账号未开放歌词读取");
            if (!base_opt.has_value()) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "曲库中没有该曲目（sha=" + sha + "）");
            }
            auto lrc = read_text_file(paths_.lyric_file(sha, "lrc"));
            if (!lrc.ok()) {
                return ApiResponse::failure(ErrorCode::LyricUnavailable, "该曲目暂无歌词");
            }
            json::Value data = json::Value::object();
            data.set("sha", sha);
            data.set("format", std::string("lrc"));
            data.set("lrc", lrc.value());
            auto trans = read_text_file(paths_.lyric_file(sha, "tlyric"));
            if (trans.ok()) data.set("translation", trans.value());
            return ApiResponse::success(data);
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知曲库接口: " + request.path);
    }

    // ---- plugins
    if (action == "plugins") {
        LanSession session;
        ApiResponse auth = require_session(&session);
        if (!auth.ok()) return auth;
        const LanScope scope = session.guest
                                   ? lan_->guest_scope()
                                   : (lan_->find_account(session.account_id) != nullptr
                                          ? lan_->find_account(session.account_id)->scope
                                          : LanScope{});
        if (!scope.allows_plugin_calls()) {
            return lan_scope_denied("当前账号未开放插件调用权限");
        }
        if (seg3.empty() && method == "GET") {
            json::Value items = json::Value::array();
            for (const auto& manifest : plugins_.manifests()) {
                if (!lan_->plugin_allowed(scope, manifest.id)) continue;
                json::Value item = json::Value::object();
                item.set("id", manifest.id);
                item.set("name", manifest.name);
                item.set("version", manifest.version);
                item.set("description", manifest.description);
                item.set("type", manifest.type == PluginType::Source ? "source" : "function");
                item.set("enabled", plugins_.is_enabled(manifest.id));
                json::Value platforms = json::Value::array();
                for (const auto& p : manifest.platforms) platforms.push_back(p);
                item.set("platforms", platforms);
                json::Value ops = json::Value::array();
                for (const auto& op : manifest.capabilities) {
                    if (!lan_blocked_plugin_op(op)) ops.push_back(op);
                }
                item.set("ops", ops);
                items.push_back(item);
            }
            json::Value data = json::Value::object();
            data.set("items", items);
            data.set("total", static_cast<long long>(items.size()));
            return ApiResponse::success(data);
        }
        const std::string plugin_id = seg3;
        if (seg4 == "invoke" && method == "POST") {
            const std::string op = request.body.get_string("op");
            auto record = [&](bool ok, const std::string& message, long long duration_ms) {
                json::Value ev = lan_->event_new("plugin", "invoke", ok, message);
                session_event(ev, session);
                ev.set("plugin_id", plugin_id);
                if (const PluginManifest* manifest = plugins_.manifest_of(plugin_id)) {
                    ev.set("plugin_name", manifest->name);
                }
                ev.set("op", op);
                ev.set("duration_ms", duration_ms);
                lan_->record_event(ev);
            };
            if (!scope.plugin_use || scope.plugin_mode == "none") {
                record(false, "当前账号未开放插件调用权限", 0);
                return lan_scope_denied("当前账号未开放插件调用权限");
            }
            if (!lan_->plugin_opened(plugin_id)) {
                const std::string message = "插件 " + plugin_id + " 未在主机端开放到局域网";
                record(false, message, 0);
                RM_LOG_WARN("lan", "插件调用被拒（未开放）：" + plugin_id + " op=" + op);
                return ApiResponse::failure(ErrorCode::PermissionDenied, "权限不足：" + message);
            }
            if (!lan_->plugin_allowed(scope, plugin_id)) {
                const std::string message = "当前账号无权调用插件 " + plugin_id;
                record(false, message, 0);
                return lan_scope_denied(message);
            }
            const PluginManifest* manifest = plugins_.manifest_of(plugin_id);
            if (manifest == nullptr) {
                record(false, "插件不存在", 0);
                return ApiResponse::failure(ErrorCode::PluginNotFound, "插件不存在: " + plugin_id);
            }
            if (!plugins_.is_enabled(plugin_id)) {
                const std::string message = "插件已禁用或未加载: " + plugin_id;
                record(false, message, 0);
                return ApiResponse::failure(ErrorCode::PluginDisabled, message);
            }
            if (op.empty()) {
                record(false, "缺少 op", 0);
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少要调用的插件操作 op");
            }
            if (lan_blocked_plugin_op(op)) {
                const std::string message = "插件操作 " + op + " 不允许从局域网调用";
                record(false, message, 0);
                return ApiResponse::failure(ErrorCode::PermissionDenied, "权限不足：" + message);
            }
            if (!manifest->has_capability(op)) {
                const std::string message = "插件 " + plugin_id + " 未声明操作 " + op;
                record(false, message, 0);
                return ApiResponse::failure(ErrorCode::UnsupportedCapability, message);
            }
            json::Value params = json::Value::object();
            if (const json::Value* p = request.body.find("params"); p && p->is_object()) params = *p;

            const auto started = std::chrono::steady_clock::now();
            Result<json::Value> result = Result<json::Value>::failure(ErrorCode::PluginDisabled, "插件不可用");
            bool called = false;
            // 进程内播放源（如内置演示源 / 单测里的 Fake 源）：直接调插件对象
            if (manifest->endpoint.empty() && manifest->type == PluginType::Source) {
                for (const auto& source : plugins_.enabled_sources()) {
                    if (source != nullptr && source->manifest().id == manifest->id) {
                        ScopedPluginAccountBypass bypass;   // 远程调用不携带主机插件账户凭据
                        result = source->request(op, params);
                        called = true;
                        break;
                    }
                }
            }
            if (!called && (!manifest->endpoint.empty() || manifest->transport == "http")) {
                ScopedPluginAccountBypass bypass;
                result = plugin_request(manifest->id, manifest->endpoint, op, params, 20000);
                called = true;
            }
            if (!called) {
                result = Result<json::Value>::failure(ErrorCode::NotReady, "插件没有可用的调用通道（进程未就绪或未声明 transport）");
            }
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                                     std::chrono::steady_clock::now() - started)
                                     .count();
            if (!result.ok()) {
                record(false, result.status().message, elapsed);
                RM_LOG_WARN("lan", "插件调用失败：" + plugin_id + "." + op + "：" + result.status().message);
                return ApiResponse::failure(result.status().code, result.status().message);
            }
            json::Value value = result.value();
            if (value.is_object() && value.contains("credential")) value.erase("credential");
            record(true, "调用成功", elapsed);
            RM_LOG_INFO("lan", "插件调用：" + plugin_id + "." + op + "（" +
                                   std::string(session.guest ? "访客" : session.account_id) + "，" +
                                   std::to_string(elapsed) + " ms）");
            json::Value data = json::Value::object();
            data.set("plugin_id", plugin_id);
            data.set("op", op);
            data.set("result", value);
            data.set("duration_ms", elapsed);
            return ApiResponse::success(data);
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知插件接口: " + request.path);
    }

    // ---- stats：听歌统计跨设备同步（手机端连接电脑端后共用一份听歌报告）
    if (action == "stats") {
        LanSession session;
        ApiResponse auth = require_session(&session);
        if (!auth.ok()) return auth;
        // 设备身份优先取请求体（客户端自己生成的稳定 id），缺省退回连接头里的设备 id
        std::string device_id = request.body.get_string("device_id", request.device_id);
        std::string device_name = request.body.get_string("device_name", request.device_name);
        if (device_id.empty()) device_id = session.device_id;
        if (device_name.empty()) device_name = session.device_name;
        if (device_id.empty()) device_id = "remote";

        // GET /lan/v1/stats → 只拉合并后的全量状态
        if (seg3.empty() && (method == "GET" || method == "POST")) {
            return ApiResponse::success(listen_stats().state_json());
        }
        // POST /lan/v1/stats/sync → 提交该设备的贡献，返回合并后状态
        if (seg3 == "sync" && method == "POST") {
            json::Value merged = listen_stats().sync(device_id, device_name, request.body);
            merged.set("device_id", device_id);
            RM_LOG_INFO("lan", "听歌统计同步：设备 " + device_name + "（" + ip + "）");
            return ApiResponse::success(merged);
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知统计接口: " + request.path);
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知局域网接口: " + request.path);
}

// ---------------------------------------------------------------- 本机导入（远程下载完成后）

ApiResponse ApiDispatcher::import_local_file(const std::string& abs_path, const std::string& filename) {
    (void)filename;
    if (importer_ == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "导入模块未装配");
    std::error_code ec;
    if (!std::filesystem::exists(std::filesystem::path(abs_path), ec) || ec) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "待导入的音频文件不存在");
    }
    json::Value paths = json::Value::array();
    paths.push_back(abs_path);
    json::Value req = json::Value::object();
    req.set("paths", paths);
    req.set("mode", std::string("copy"));
    req.set("conflict", std::string("skip"));
    req.set("tag_fallback", std::string("filename"));
    req.set("recursive", false);
    auto result = importer_->run(req);
    if (!result.ok()) return ApiResponse::from_status(result.status());
    const json::Value& report = result.value();
    const long long imported = report.get_int("imported", 0);
    const long long skipped = report.get_int("skipped", 0);
    if (imported <= 0 && skipped <= 0) {
        std::string detail = "未导入任何文件";
        if (const json::Value* items = report.find("items"); items && items->is_array() && !items->as_array().empty()) {
            const std::string message = items->as_array().front().get_string("message");
            if (!message.empty()) detail = message;
        }
        return ApiResponse::failure(ErrorCode::DownloadFailed, "导入本机曲库失败：" + detail);
    }
    return ApiResponse::success(result.value());
}

// ---------------------------------------------------------------- 本机管理 /music/lan

ApiResponse ApiDispatcher::h_lan(const ApiRequest& request) {
    if (lan_ == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "局域网模块未装配");
    const std::string& method = request.method;
    const std::string sub = request.segment(2);
    const std::string seg3 = request.segment(3);
    const std::string seg4 = request.segment(4);

    // 本机管理权限：配置了本地账户时要求管理员（单账户 / 未配置本地账户时放行）
    const LocalAccountInfo* me = nullptr;
    if (accounts_ != nullptr) me = accounts_->find_account(accounts_->context_account());
    const bool is_admin = me == nullptr || me->is_admin();
    auto require_admin = [&]() -> ApiResponse {
        if (is_admin) return ApiResponse::success();
        return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以修改局域网开放设置");
    };

    auto overview_json = [&]() -> json::Value {
        json::Value data = json::Value::object();
        const LanConfig& config = lan_->config();
        json::Value cfg = json::Value::object();
        cfg.set("enabled", config.enabled);
        cfg.set("host", config.host);
        cfg.set("port", static_cast<long long>(config.port));
        cfg.set("server_name", config.server_name);
        cfg.set("allow_register", config.allow_register);
        cfg.set("guest_enabled", config.guest_enabled);
        json::Value open = json::Value::array();
        for (const auto& id : config.open_plugins) open.push_back(id);
        cfg.set("open_plugins", open);
        data.set("config", cfg);

        json::Value runtime = json::Value::object();
        const bool running = lan_->listener_running();
        const uint16_t bound = lan_->bound_port();
        runtime.set("running", running);
        runtime.set("bound_port", static_cast<long long>(bound));
        runtime.set("listen_error", lan_->listener_error());
        json::Value addresses = json::Value::array();
        json::Value urls = json::Value::array();
        const auto ips = LanService::local_ipv4_addresses();
        for (const auto& ip : ips) addresses.push_back(ip);
        for (const auto& ip : ips) {
            urls.push_back("http://" + ip + ":" + std::to_string(bound != 0 ? bound : config.port));
        }
        runtime.set("addresses", addresses);
        runtime.set("urls", urls);
        runtime.set("local_url", "http://127.0.0.1:" + std::to_string(bound != 0 ? bound : config.port));
        runtime.set("discovery_port", static_cast<long long>(lan_->discovery_port()));
        runtime.set("discovery_active", lan_->discovery_port() != 0);
        data.set("runtime", runtime);

        json::Value stats = json::Value::object();
        stats.set("online_devices", static_cast<long long>(lan_->online_device_count()));
        stats.set("sessions", static_cast<long long>(lan_->active_session_count()));
        stats.set("events", static_cast<long long>(lan_->event_count()));
        json::Value devices = json::Value::array();
        for (const auto& device : lan_->devices()) devices.push_back(device.to_json());
        stats.set("devices_total", static_cast<long long>(devices.size()));
        data.set("stats", stats);
        data.set("devices", devices);

        json::Value accounts = json::Value::array();
        for (const auto& account : lan_->accounts()) accounts.push_back(lan_->account_public_json(account));
        data.set("accounts", accounts);
        data.set("guest", lan_->guest_public_json());

        json::Value plugin_list = json::Value::array();
        for (const auto& manifest : plugins_.manifests()) {
            json::Value item = json::Value::object();
            item.set("id", manifest.id);
            item.set("name", manifest.name);
            item.set("version", manifest.version);
            item.set("description", manifest.description);
            item.set("type", manifest.type == PluginType::Source ? "source" : "function");
            item.set("enabled", plugins_.is_enabled(manifest.id));
            item.set("open", lan_->plugin_opened(manifest.id));
            json::Value ops = json::Value::array();
            for (const auto& op : manifest.capabilities) ops.push_back(op);
            item.set("ops", ops);
            plugin_list.push_back(item);
        }
        data.set("plugins", plugin_list);
        data.set("is_admin", is_admin);
        return data;
    };

    // ---- 客户端连接代理（/music/lan/client/...）
    if (sub == "client") {
        auto host_state = [&](LanClientHost& host, bool ok, const std::string& message) {
            host.last_error = ok ? std::string() : message;
            lan_->save_client();
        };
        auto auth_failure_update = [&](LanClientHost& host, const LanReply& reply) {
            if (reply.code == static_cast<int>(ErrorCode::Unauthorized) ||
                reply.code == static_cast<int>(ErrorCode::DeviceOffline) ||
                reply.code == static_cast<int>(ErrorCode::LanAccountDisabled)) {
                host.authenticated = false;
                host.token.clear();
                host.last_error = reply.message.empty() ? "登录已失效，请重新登录" : reply.message;
                lan_->save_client();
            }
        };

        if (seg3 == "hosts" && seg4.empty()) {
            if (method == "GET") {
                json::Value list = json::Value::array();
                for (const auto& host : lan_->hosts()) list.push_back(lan_->host_json(host));
                json::Value data = json::Value::object();
                data.set("device_id", lan_->client_device_id());
                data.set("device_name", lan_->client_device_name());
                data.set("hosts", list);
                return ApiResponse::success(data);
            }
            if (method == "POST") {
                const std::string name = request.body.get_string("name");
                const std::string host_addr = request.body.get_string("host");
                long long port = request.body.get_int("port", 0);
                if (port <= 0 || port > 65535) {
                    return ApiResponse::failure(ErrorCode::InvalidMetadata, "端口需在 1-65535 之间");
                }
                auto added = lan_->add_host(name, host_addr, static_cast<uint16_t>(port));
                if (!added.ok()) return ApiResponse::from_status(added.status());
                LanClientHost* host = lan_->mutable_host(added.value().id);
                // 添加后立即探测一次，方便界面直接显示在线状态
                LanReply reply = lan_->client_call(host->host, host->port, "GET", "/lan/v1/info", nullptr, "", 2500);
                json::Value probe = json::Value::object();
                if (!reply.transport_ok) {
                    host->online = false;
                    host_state(*host, false, reply.transport_error);
                    probe.set("online", false);
                    probe.set("message", reply.transport_error);
                } else if (reply.code == 0) {
                    host->online = true;
                    host->remote_name = reply.data.get_string("name");
                    host_state(*host, true, "");
                    probe.set("online", true);
                    probe.set("info", reply.data);
                } else {
                    host->online = true;
                    host_state(*host, false, reply.message);
                    probe.set("online", true);
                    probe.set("message", reply.message);
                }
                json::Value data = json::Value::object();
                data.set("host", lan_->host_json(*host));
                data.set("probe", probe);
                return ApiResponse::success(data);
            }
        }
        if (seg3 == "hosts" && !seg4.empty() && seg4 != "connect") {
            if (method == "DELETE" || method == "POST") {
                const std::string action = request.path.size() > 6 ? request.segment(5) : std::string();
                if (method == "DELETE" || action == "remove") {
                    if (!lan_->remove_host(seg4)) {
                        return ApiResponse::failure(ErrorCode::RequestFailed, "远程设备不存在: " + seg4);
                    }
                    json::Value data = json::Value::object();
                    data.set("removed", true);
                    return ApiResponse::success(data);
                }
            }
        }
        if (seg3 == "device-name" && method == "POST") {
            lan_->set_client_device_name(request.body.get_string("name"));
            json::Value data = json::Value::object();
            data.set("device_name", lan_->client_device_name());
            return ApiResponse::success(data);
        }
        if (seg3 == "discover" && method == "POST") {
            // 立即在局域网广播一次探测包；各主机收到后会单播回信标，后续 step() 自动登记/连接
            lan_->discover_now();
            json::Value list = json::Value::array();
            for (const auto& host : lan_->hosts()) list.push_back(lan_->host_json(host));
            json::Value data = json::Value::object();
            data.set("sent", true);
            data.set("discovery_port", static_cast<long long>(lan_->discovery_port()));
            data.set("hosts", list);
            return ApiResponse::success(data);
        }
        auto find_host_or_error = [&](LanClientHost** out) -> ApiResponse {
            const std::string host_id = request.body.get_string("host_id", request.query_value("host_id"));
            LanClientHost* host = lan_->mutable_host(host_id);
            if (host == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "远程设备不存在: " + host_id);
            *out = host;
            return ApiResponse::success();
        };
        if (seg3 == "connect" && method == "POST") {
            const std::string host_id = request.body.get_string("host_id");
            LanClientHost* host = lan_->mutable_host(host_id);
            if (host == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "远程设备不存在: " + host_id);
            const auto started = std::chrono::steady_clock::now();
            LanReply reply = lan_->client_call(host->host, host->port, "GET", "/lan/v1/info", nullptr, "", 2500);
            if (!reply.transport_ok) {
                host->online = false;
                host->last_error = reply.transport_error;
                lan_->save_client();
                ApiResponse failure = ApiResponse::failure(ErrorCode::DeviceOffline, reply.transport_error);
                failure.data.set("online", false);
                failure.data.set("host", lan_->host_json(*host));
                return failure;
            }
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                                     std::chrono::steady_clock::now() - started)
                                     .count();
            host->online = true;
            if (reply.code == 0) {
                host->last_error.clear();
                host->remote_name = reply.data.get_string("name");
                host->last_connected_at = lan_now_seconds();
                lan_->save_client();
                json::Value data = json::Value::object();
                data.set("online", true);
                data.set("latency_ms", elapsed);
                data.set("info", reply.data);
                data.set("host", lan_->host_json(*host));
                return ApiResponse::success(data);
            }
            host->last_error = reply.message;
            lan_->save_client();
            ApiResponse failure = ApiResponse::failure(static_cast<ErrorCode>(reply.code), reply.message);
            failure.data.set("online", true);
            failure.data.set("host", lan_->host_json(*host));
            return failure;
        }
        if (seg3 == "auth" && method == "POST") {
            LanClientHost* host = nullptr;
            ApiResponse found = find_host_or_error(&host);
            if (!found.ok()) return found;
            std::string mode = request.body.get_string("mode", "login");
            if (mode.empty()) mode = "login";
            std::string path;
            json::Value body = json::Value::object();
            if (mode == "login") {
                path = "/lan/v1/auth/login";
                body.set("username", request.body.get_string("username"));
                body.set("password", request.body.get_string("password"));
            } else if (mode == "register") {
                path = "/lan/v1/auth/register";
                body.set("username", request.body.get_string("username"));
                body.set("password", request.body.get_string("password"));
                body.set("display_name", request.body.get_string("display_name"));
            } else if (mode == "guest") {
                path = "/lan/v1/auth/guest";
            } else {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "未知登录方式: " + mode);
            }
            LanReply reply = lan_->client_call(host->host, host->port, "POST", path, &body, "", 6000);
            if (!reply.transport_ok) {
                host->online = false;
                host->authenticated = false;
                host->last_error = reply.transport_error;
                lan_->save_client();
                ApiResponse failure = ApiResponse::failure(ErrorCode::DeviceOffline, reply.transport_error);
                failure.data.set("online", false);
                failure.data.set("host", lan_->host_json(*host));
                return failure;
            }
            host->online = true;
            if (reply.code != 0) {
                host->last_error = reply.message;
                lan_->save_client();
                ApiResponse failure = ApiResponse::failure(static_cast<ErrorCode>(reply.code), reply.message);
                failure.data.set("host", lan_->host_json(*host));
                return failure;
            }
            host->token = reply.data.get_string("token");
            const json::Value& account = reply.data.get("account");
            host->account_id = account.is_object() ? account.get_string("id") : std::string();
            host->username = account.is_object() ? account.get_string("username") : std::string();
            host->display_name = account.is_object() ? account.get_string("display_name") : std::string();
            host->guest = account.is_object() && account.get_bool("guest", false);
            if (const json::Value* scope = reply.data.find("scope"); scope && scope->is_object()) {
                host->scope_json = *scope;
                host->scope = LanScope::from_json(*scope);
            }
            const json::Value& info = reply.data.get("info");
            if (info.is_object() && info.contains("name")) host->remote_name = info.get_string("name");
            host->authenticated = !host->token.empty();
            host->last_error.clear();
            host->last_connected_at = lan_now_seconds();
            host->last_seen_at = host->last_connected_at;
            host->keepalive_at = 0;
            lan_->save_client();
            RM_LOG_INFO("lan", "已登录远程设备 " + host->name + "（账号 " +
                                   (host->guest ? std::string("访客") : host->username) + "）");
            json::Value data = json::Value::object();
            data.set("host", lan_->host_json(*host));
            data.set("guest", host->guest);
            return ApiResponse::success(data);
        }
        if (seg3 == "logout" && method == "POST") {
            LanClientHost* host = nullptr;
            ApiResponse found = find_host_or_error(&host);
            if (!found.ok()) return found;
            if (!host->token.empty()) {
                (void)lan_->client_call(host->host, host->port, "POST", "/lan/v1/auth/logout", nullptr, host->token,
                                        2000);
            }
            host->token.clear();
            host->account_id.clear();
            host->username.clear();
            host->display_name.clear();
            host->guest = false;
            host->authenticated = false;
            host->scope = LanScope{};
            host->scope_json = LanScope{}.to_json();
            host->last_error.clear();
            // 主动退出登录后不再被自动发现逻辑重新以访客身份登录（保留设备条目，可手动重新登录）
            host->auto_discovered = false;
            lan_->save_client();
            json::Value data = json::Value::object();
            data.set("host", lan_->host_json(*host));
            return ApiResponse::success(data);
        }
        if ((seg3 == "status" || seg3 == "library" || seg3 == "plugins" || seg3 == "invoke" ||
             seg3 == "download" || seg3 == "stats") &&
            (method == "GET" || method == "POST")) {
            LanClientHost* host = nullptr;
            ApiResponse found = find_host_or_error(&host);
            if (!found.ok()) return found;
            if (seg3 == "status") {
                json::Value data = json::Value::object();
                if (!host->authenticated || host->token.empty()) {
                    LanReply info = lan_->client_call(host->host, host->port, "GET", "/lan/v1/info", nullptr, "", 2000);
                    if (!info.transport_ok) {
                        host->online = false;
                        host->last_error = info.transport_error;
                        lan_->save_client();
                        data.set("online", false);
                        data.set("authenticated", false);
                        data.set("message", info.transport_error);
                        data.set("host", lan_->host_json(*host));
                        return ApiResponse::success(data);
                    }
                    host->online = true;
                    host->last_error.clear();
                    if (info.code == 0) host->remote_name = info.data.get_string("name");
                    lan_->save_client();
                    data.set("online", true);
                    data.set("authenticated", false);
                    data.set("host", lan_->host_json(*host));
                    data.set("info", info.data);
                    return ApiResponse::success(data);
                }
                LanReply reply = lan_->client_call(host->host, host->port, "GET", "/lan/v1/auth/me", nullptr,
                                                   host->token, 2500);
                if (!reply.transport_ok) {
                    host->online = false;
                    host->last_error = reply.transport_error;
                    lan_->save_client();
                    data.set("online", false);
                    data.set("authenticated", true);
                    data.set("message", reply.transport_error);
                    data.set("host", lan_->host_json(*host));
                    return ApiResponse::success(data);
                }
                host->online = true;
                if (reply.code == 0) {
                    host->last_error.clear();
                    host->last_seen_at = lan_now_seconds();
                    if (const json::Value* scope = reply.data.find("scope"); scope && scope->is_object()) {
                        host->scope_json = *scope;
                        host->scope = LanScope::from_json(*scope);
                    }
                    const std::string display = reply.data.get_string("display_name");
                    if (!display.empty()) host->display_name = display;
                    lan_->save_client();
                    data.set("online", true);
                    data.set("authenticated", true);
                    data.set("host", lan_->host_json(*host));
                    data.set("account", reply.data);
                    return ApiResponse::success(data);
                }
                auth_failure_update(*host, reply);
                data.set("online", true);
                data.set("authenticated", false);
                data.set("message", host->last_error);
                data.set("code", reply.code);
                data.set("host", lan_->host_json(*host));
                return ApiResponse::success(data);
            }

            // 其余都需要已登录远程设备
            if (!host->authenticated || host->token.empty()) {
                return ApiResponse::failure(ErrorCode::Unauthorized,
                                            "未登录该设备的局域网账号，请先登录或使用访客账号");
            }
            auto handle_transport_failure = [&](const LanReply& reply) -> ApiResponse {
                host->online = false;
                host->last_error = reply.transport_error;
                lan_->save_client();
                ApiResponse failure = ApiResponse::failure(ErrorCode::DeviceOffline, reply.transport_error);
                failure.data.set("online", false);
                failure.data.set("host_id", host->id);
                return failure;
            };
            auto handle_reply_failure = [&](const LanReply& reply) -> ApiResponse {
                host->online = true;
                auth_failure_update(*host, reply);
                if (host->authenticated) host->last_error = reply.message;
                lan_->save_client();
                ApiResponse failure = ApiResponse::failure(static_cast<ErrorCode>(reply.code), reply.message);
                failure.data.set("host_id", host->id);
                failure.data.set("online", true);
                if (reply.code == static_cast<int>(ErrorCode::Unauthorized) ||
                    reply.code == static_cast<int>(ErrorCode::DeviceOffline)) {
                    failure.data.set("authenticated", false);
                    failure.data.set("login_required", true);
                }
                return failure;
            };

            if (seg3 == "library" && (method == "GET" || method == "POST")) {
                std::string q = request.body.get_string("q", request.query_value("q"));
                const int offset = parse_query_int(request, "offset", 0);
                int limit = parse_query_int(request, "limit", 50);
                if (limit <= 0) limit = 50;
                if (limit > 200) limit = 200;
                std::string path = "/lan/v1/library?q=" + url_encode_text(q) + "&offset=" + std::to_string(offset) +
                                   "&limit=" + std::to_string(limit);
                LanReply reply = lan_->client_call(host->host, host->port, "GET", path, nullptr, host->token, 10000);
                if (!reply.transport_ok) return handle_transport_failure(reply);
                if (reply.code != 0) return handle_reply_failure(reply);
                host->online = true;
                host->last_error.clear();
                host->last_seen_at = lan_now_seconds();
                lan_->save_client();
                json::Value data = reply.data.is_object() ? reply.data : json::Value::object();
                data.set("host_id", host->id);
                return ApiResponse::success(data);
            }
            if (seg3 == "plugins" && (method == "GET" || method == "POST")) {
                LanReply reply =
                    lan_->client_call(host->host, host->port, "GET", "/lan/v1/plugins", nullptr, host->token, 8000);
                if (!reply.transport_ok) return handle_transport_failure(reply);
                if (reply.code != 0) return handle_reply_failure(reply);
                host->online = true;
                host->last_error.clear();
                lan_->save_client();
                json::Value data = reply.data.is_object() ? reply.data : json::Value::object();
                data.set("host_id", host->id);
                return ApiResponse::success(data);
            }
            if (seg3 == "invoke" && method == "POST") {
                const std::string plugin_id = request.body.get_string("plugin_id");
                const std::string op = request.body.get_string("op");
                if (plugin_id.empty() || op.empty()) {
                    return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 plugin_id 或 op");
                }
                json::Value body = json::Value::object();
                body.set("op", op);
                if (const json::Value* params = request.body.find("params"); params && params->is_object()) {
                    body.set("params", *params);
                }
                const std::string path = "/lan/v1/plugins/" + url_encode_text(plugin_id) + "/invoke";
                LanReply reply =
                    lan_->client_call(host->host, host->port, "POST", path, &body, host->token, 25000);
                if (!reply.transport_ok) return handle_transport_failure(reply);
                if (reply.code != 0) return handle_reply_failure(reply);
                host->online = true;
                host->last_error.clear();
                lan_->save_client();
                json::Value data = reply.data.is_object() ? reply.data : json::Value::object();
                data.set("host_id", host->id);
                return ApiResponse::success(data);
            }
            if (seg3 == "download" && method == "POST") {
                const std::string sha = request.body.get_string("sha");
                if (sha.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少曲目 sha");
                auto started =
                    lan_->start_client_download(host->id, sha, request.body.get_string("title"),
                                                request.body.get_string("filename"), "");
                if (!started.ok()) return ApiResponse::from_status(started.status());
                json::Value data = json::Value::object();
                data.set("download", started.value());
                data.set("items", lan_->client_downloads_json().get("items"));
                return ApiResponse::success(data);
            }
            // 听歌统计同步代理：本机（手机 / 副机）把本地统计推给远端主机合并，
            // 请求体原样转发（device_id 是前端自己生成的稳定设备 id），响应即合并后全量状态。
            if (seg3 == "stats") {
                const std::string path = seg4 == "sync" ? "/lan/v1/stats/sync" : "/lan/v1/stats";
                const json::Value* body = method == "POST" && !request.body.empty() ? &request.body : nullptr;
                LanReply reply = lan_->client_call(host->host, host->port, method, path, body, host->token, 10000);
                if (!reply.transport_ok) return handle_transport_failure(reply);
                if (reply.code != 0) return handle_reply_failure(reply);
                host->online = true;
                host->last_error.clear();
                host->last_seen_at = lan_now_seconds();
                lan_->save_client();
                json::Value data = reply.data.is_object() ? reply.data : json::Value::object();
                data.set("host_id", host->id);
                return ApiResponse::success(data);
            }
        }
        if (seg3 == "downloads") {
            if (seg4.empty() && method == "GET") {
                return ApiResponse::success(lan_->client_downloads_json());
            }
            if (!seg4.empty() && (method == "DELETE" || method == "POST")) {
                if (!lan_->remove_client_download(seg4)) {
                    return ApiResponse::failure(ErrorCode::TaskNotFound, "下载任务不存在: " + seg4);
                }
                json::Value data = json::Value::object();
                data.set("removed", true);
                data.set("items", lan_->client_downloads_json().get("items"));
                return ApiResponse::success(data);
            }
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知局域网客户端接口: " + request.path);
    }

    // ---- 以下为本机管理接口：写操作需要管理员
    if (sub.empty() && method == "GET") return ApiResponse::success(overview_json());

    if (sub == "config" && method == "POST") {
        ApiResponse admin = require_admin();
        if (!admin.ok()) return admin;
        const Status updated = lan_->update_config(request.body);
        if (!updated.ok()) {
            ApiResponse failure = ApiResponse::from_status(updated);
            failure.data = overview_json();
            return failure;
        }
        return ApiResponse::success(overview_json());
    }

    if (sub == "devices") {
        if (seg3.empty() && method == "GET") {
            json::Value list = json::Value::array();
            for (const auto& device : lan_->devices()) list.push_back(device.to_json());
            json::Value data = json::Value::object();
            data.set("items", list);
            data.set("online", static_cast<long long>(lan_->online_device_count()));
            data.set("total", static_cast<long long>(list.size()));
            return ApiResponse::success(data);
        }
        if (!seg3.empty() && seg4 == "disconnect" && method == "POST") {
            ApiResponse admin = require_admin();
            if (!admin.ok()) return admin;
            if (!lan_->kick_device(seg3, "主机管理员手动断开连接")) {
                return ApiResponse::failure(ErrorCode::RequestFailed, "设备不存在: " + seg3);
            }
            RM_LOG_INFO("lan", "管理员断开设备 " + seg3);
            json::Value data = json::Value::object();
            data.set("disconnected", true);
            data.set("device_id", seg3);
            return ApiResponse::success(data);
        }
    }

    if (sub == "records" && method == "GET") {
        const std::string type = request.query_value("type", request.body.get_string("type"));
        int limit = parse_query_int(request, "limit", 100);
        int offset = parse_query_int(request, "offset", 0);
        int total = 0;
        json::Value data = lan_->records_json(type, limit, offset, &total);
        return ApiResponse::success(data);
    }

    if (sub == "accounts") {
        if (seg3.empty() && method == "GET") {
            json::Value data = json::Value::object();
            json::Value accounts = json::Value::array();
            for (const auto& account : lan_->accounts()) accounts.push_back(lan_->account_public_json(account));
            data.set("accounts", accounts);
            data.set("guest", lan_->guest_public_json());
            json::Value plugins = json::Value::array();
            for (const auto& manifest : plugins_.manifests()) {
                json::Value item = json::Value::object();
                item.set("id", manifest.id);
                item.set("name", manifest.name);
                item.set("enabled", plugins_.is_enabled(manifest.id));
                item.set("open", lan_->plugin_opened(manifest.id));
                plugins.push_back(item);
            }
            data.set("plugins", plugins);
            return ApiResponse::success(data);
        }
        if (seg3.empty() && method == "POST") {
            ApiResponse admin = require_admin();
            if (!admin.ok()) return admin;
            LanScope scope;
            if (const json::Value* s = request.body.find("scope"); s && s->is_object()) {
                scope = LanScope::from_json(*s);
            }
            auto created = lan_->create_account(request.body.get_string("username"),
                                                request.body.get_string("password"),
                                                request.body.get_string("display_name"), &scope);
            if (!created.ok()) return ApiResponse::from_status(created.status());
            return ApiResponse::success(lan_->account_public_json(created.value()));
        }
        if (seg3 == "guest" && (method == "POST" || method == "DELETE")) {
            ApiResponse admin = require_admin();
            if (!admin.ok()) return admin;
            const json::Value* scope = request.body.find("scope");
            if (scope == nullptr || !scope->is_object()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 scope（访客访问范围）");
            }
            const Status saved = lan_->set_guest_scope(*scope);
            if (!saved.ok()) return ApiResponse::from_status(saved);
            return ApiResponse::success(lan_->guest_public_json());
        }
        if (!seg3.empty() && method == "POST") {
            ApiResponse admin = require_admin();
            if (!admin.ok()) return admin;
            const Status updated = lan_->update_account(seg3, request.body);
            if (!updated.ok()) return ApiResponse::from_status(updated);
            const LanAccount* account = lan_->find_account(seg3);
            if (account == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "局域网账号不存在");
            return ApiResponse::success(lan_->account_public_json(*account));
        }
        if (!seg3.empty() && method == "DELETE") {
            ApiResponse admin = require_admin();
            if (!admin.ok()) return admin;
            if (seg3 == "guest") {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "访客账号不能删除，可在配置中关闭访客访问");
            }
            const Status removed = lan_->remove_account(seg3);
            if (!removed.ok()) return ApiResponse::from_status(removed);
            json::Value data = json::Value::object();
            data.set("removed", true);
            return ApiResponse::success(data);
        }
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知局域网管理接口: " + request.path);
}

}  // namespace radmusic
