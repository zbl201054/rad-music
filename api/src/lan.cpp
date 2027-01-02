#include "radmusic/lan.hpp"

#include <algorithm>
#include <chrono>
#include <cctype>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <random>
#include <set>
#include <sstream>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netdb.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include "radmusic/crypto.hpp"
#include "radmusic/http.hpp"
#include "radmusic/httpclient.hpp"
#include "radmusic/log.hpp"
#include "radmusic/version.hpp"

namespace radmusic {

long long lan_now_seconds() {
    return std::chrono::duration_cast<std::chrono::seconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

long long lan_now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

namespace {

std::string trim_text(std::string_view text) {
    size_t begin = 0;
    size_t end = text.size();
    while (begin < end && std::isspace(static_cast<unsigned char>(text[begin]))) ++begin;
    while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1]))) --end;
    return std::string(text.substr(begin, end - begin));
}

std::string lower_text(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (unsigned char c : text) out.push_back(static_cast<char>(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c));
    return out;
}

std::string random_hex(size_t bytes) {
    static thread_local std::mt19937_64 rng([] {
        std::random_device rd;
        std::seed_seq seed{rd(), rd(), rd(), rd(), rd(), rd(), rd(), rd()};
        return std::mt19937_64(seed);
    }());
    static const char* kHex = "0123456789abcdef";
    std::string out;
    out.reserve(bytes * 2);
    for (size_t i = 0; i < bytes; ++i) {
        const unsigned char byte = static_cast<unsigned char>(rng() & 0xffu);
        out.push_back(kHex[byte >> 4]);
        out.push_back(kHex[byte & 0x0f]);
    }
    return out;
}

std::vector<uint8_t> random_bytes(size_t bytes) {
    static thread_local std::mt19937_64 rng([] {
        std::random_device rd;
        std::seed_seq seed{rd(), rd(), rd(), rd(), rd(), rd(), rd(), rd()};
        return std::mt19937_64(seed);
    }());
    std::vector<uint8_t> out(bytes);
    for (size_t i = 0; i < bytes; ++i) out[i] = static_cast<uint8_t>(rng() & 0xffu);
    return out;
}

std::string url_encode_component(std::string_view text) {
    static const char* kHex = "0123456789ABCDEF";
    std::string out;
    for (unsigned char c : text) {
        const bool safe = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                          c == '-' || c == '_' || c == '.' || c == '~';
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

// ---------------------------------------------------------------- UDP 自动发现辅助

const char* const kDiscoveryProbe = "RADMUSIC_LAN_PROBE/1";
const char* const kDiscoveryBeaconPrefix = "RADMUSIC_LAN_BEACON/1 ";

#ifdef _WIN32
using discovery_socket_t = SOCKET;
constexpr discovery_socket_t kInvalidDiscoverySocket = INVALID_SOCKET;
bool ensure_lan_winsock() {
    static const bool ok = []() {
        WSADATA data;
        return WSAStartup(MAKEWORD(2, 2), &data) == 0;
    }();
    return ok;
}
void close_discovery_handle(discovery_socket_t s) {
    if (s != kInvalidDiscoverySocket) closesocket(s);
}
#else
using discovery_socket_t = int;
constexpr discovery_socket_t kInvalidDiscoverySocket = -1;
bool ensure_lan_winsock() { return true; }
void close_discovery_handle(discovery_socket_t s) {
    if (s != kInvalidDiscoverySocket) ::close(s);
}
#endif

discovery_socket_t discovery_handle(std::intptr_t value) { return static_cast<discovery_socket_t>(value); }
std::intptr_t discovery_handle_value(discovery_socket_t s) { return static_cast<std::intptr_t>(s); }

std::string local_host_name() {
    char name[256] = {0};
    if (::gethostname(name, sizeof(name) - 1) == 0 && name[0] != '\0') return std::string(name);
    return std::string();
}

std::string build_discovery_beacon(const std::string& id, const std::string& name, uint16_t port, bool guest) {
    json::Value beacon = json::Value::object();
    beacon.set("id", id);
    beacon.set("name", name);
    beacon.set("port", static_cast<long long>(port));
    beacon.set("guest", guest);
    beacon.set("version", version_string());
    return std::string(kDiscoveryBeaconPrefix) + beacon.dump(-1);
}

// 广播目标：有限广播 + 每个本机 IPv4 所在常见 /24 网段的定向广播 + 回环（同机多实例 / 测试用）
std::vector<std::string> discovery_broadcast_targets(const std::vector<std::string>& local_ips) {
    std::vector<std::string> out;
    std::set<std::string> seen;
    auto add = [&](const std::string& ip) {
        if (seen.insert(ip).second) out.push_back(ip);
    };
    add("255.255.255.255");
    add("127.0.0.1");
    for (const auto& ip : local_ips) {
        const size_t dot = ip.rfind('.');
        if (dot != std::string::npos && dot + 1 < ip.size()) add(ip.substr(0, dot + 1) + "255");
    }
    return out;
}

// 主机名校验：IPv4（0.0.0.0 / a.b.c.d）或 localhost
bool valid_ipv4(const std::string& text) {
    if (text.empty() || text.size() > 15) return false;
    int parts = 0;
    size_t i = 0;
    while (i < text.size()) {
        int value = 0;
        int digits = 0;
        while (i < text.size() && text[i] >= '0' && text[i] <= '9') {
            value = value * 10 + (text[i] - '0');
            ++digits;
            ++i;
            if (digits > 3 || value > 255) return false;
        }
        if (digits == 0) return false;
        ++parts;
        if (i == text.size()) break;
        if (text[i] != '.') return false;
        ++i;
        if (i == text.size()) return false;
    }
    return parts == 4;
}

bool valid_username(const std::string& username, std::string* error) {
    if (username.size() < 2 || username.size() > 32) {
        if (error) *error = "用户名长度需为 2-32 个字符";
        return false;
    }
    for (char ch : username) {
        const unsigned char c = static_cast<unsigned char>(ch);
        if (c < 0x20 || c == 0x7f || std::isspace(c) || ch == '/' || ch == '\\' || ch == ':' || ch == ';' ||
            ch == '"' || ch == '\'' || ch == '@') {
            if (error) *error = "用户名不能包含空白或 / \\ : ; @ 引号等字符";
            return false;
        }
    }
    if (username == "." || username == ".." || username == "guest") {
        if (error) *error = "用户名不合法（guest 为访客保留名）";
        return false;
    }
    return true;
}

json::Value read_json_or_null(const std::filesystem::path& path) {
    std::error_code ec;
    if (!std::filesystem::exists(path, ec) || ec) return json::Value();
    auto text = read_text_file(path);
    if (!text.ok()) return json::Value();
    return json::Value::parse(text.value());
}

std::string display_or_username(const LanAccount& account) {
    return account.display_name.empty() ? account.username : account.display_name;
}

// 解析 HTTP 响应（状态码 / 响应体），仅供客户端代理调用使用
bool parse_http_reply(const std::string& raw, int* status, std::string* body) {
    const size_t sep = raw.find("\r\n\r\n");
    if (sep == std::string::npos) return false;
    const size_t sp = raw.find(' ');
    if (sp == std::string::npos || sp > sep) return false;
    *status = std::atoi(raw.c_str() + sp + 1);
    *body = raw.substr(sep + 4);
    return true;
}

}  // namespace

// ---------------------------------------------------------------- LanScope

json::Value LanScope::to_json() const {
    json::Value v = json::Value::object();
    v.set("library_query", library_query);
    v.set("library_download", library_download);
    v.set("library_lyric", library_lyric);
    v.set("library_cover", library_cover);
    v.set("plugin_use", plugin_use);
    std::string mode = plugin_mode;
    if (mode != "all" && mode != "selected") mode = "none";
    v.set("plugin_mode", mode);
    json::Value ids = json::Value::array();
    for (const auto& id : plugin_ids) ids.push_back(id);
    v.set("plugin_ids", ids);
    return v;
}

LanScope LanScope::from_json(const json::Value& v) {
    LanScope scope;
    if (!v.is_object()) return scope;
    scope.library_query = v.get_bool("library_query", true);
    scope.library_download = v.get_bool("library_download", false);
    scope.library_lyric = v.get_bool("library_lyric", true);
    scope.library_cover = v.get_bool("library_cover", true);
    scope.plugin_use = v.get_bool("plugin_use", false);
    const std::string mode = v.get_string("plugin_mode", "none");
    scope.plugin_mode = (mode == "all" || mode == "selected") ? mode : "none";
    if (const json::Value* ids = v.find("plugin_ids"); ids && ids->is_array()) {
        std::set<std::string> seen;
        for (const auto& item : ids->as_array()) {
            const std::string id = trim_text(item.as_string());
            if (id.empty() || !seen.insert(id).second) continue;
            scope.plugin_ids.push_back(id);
        }
    }
    if (!scope.plugin_use) scope.plugin_mode = "none";
    return scope;
}

bool LanScope::plugin_allowed(const std::vector<std::string>& open_plugins, const std::string& plugin_id) const {
    if (!allows_plugin_calls()) return false;
    if (std::find(open_plugins.begin(), open_plugins.end(), plugin_id) == open_plugins.end()) return false;
    if (plugin_mode == "all") return true;
    return std::find(plugin_ids.begin(), plugin_ids.end(), plugin_id) != plugin_ids.end();
}

// ---------------------------------------------------------------- LanDevice

json::Value LanDevice::to_json() const {
    json::Value v = json::Value::object();
    v.set("id", id);
    v.set("name", name);
    v.set("ip", ip);
    v.set("account_id", account_id);
    v.set("account_name", account_name);
    v.set("account", account_name);
    v.set("display_name", display_name.empty() ? account_name : display_name);
    v.set("guest", guest);
    v.set("connected_at", connected_at);
    v.set("last_seen", last_seen);
    v.set("online", online);
    v.set("kicked", kicked);
    v.set("disconnect_reason", disconnect_reason);
    v.set("requests", requests);
    v.set("downloads", downloads);
    v.set("bytes_sent", bytes_sent);
    return v;
}

// ---------------------------------------------------------------- LanService

LanService::LanService(const LibraryPaths& paths) : paths_(paths) {}

LanService::~LanService() {
    close_discovery_socket();
}

void LanService::set_discovery_port(uint16_t port) {
    if (port == discovery_port_) return;
    close_discovery_socket();
    discovery_port_ = port;
    discovery_bind_warned_ = false;
    discovery_last_probe_ms_ = 0;
    discovery_last_beacon_ms_ = 0;
    discovery_next_open_ms_ = 0;
}

void LanService::set_listener_hooks(std::function<Status(const std::string&, uint16_t)> bind,
                                    std::function<void()> unbind, std::function<uint16_t()> bound_port) {
    listener_bind_ = std::move(bind);
    listener_unbind_ = std::move(unbind);
    listener_port_ = std::move(bound_port);
}

Status LanService::load() {
    std::error_code ec;
    std::filesystem::create_directories(lan_dir(), ec);

    // ---- config
    if (json::Value raw = read_json_or_null(config_file()); raw.is_object()) {
        config_.enabled = raw.get_bool("enabled", false);
        std::string host = raw.get_string("host", "0.0.0.0");
        config_.host = host.empty() ? "0.0.0.0" : host;
        const long long port = raw.get_int("port", 8766);
        if (port >= 1 && port <= 65535) config_.port = static_cast<uint16_t>(port);
        config_.server_name = raw.get_string("server_name");
        config_.allow_register = raw.get_bool("allow_register", true);
        config_.guest_enabled = raw.get_bool("guest_enabled", true);
        config_.open_plugins.clear();
        if (const json::Value* open = raw.find("open_plugins"); open && open->is_array()) {
            for (const auto& item : open->as_array()) {
                const std::string id = trim_text(item.as_string());
                if (!id.empty() && std::find(config_.open_plugins.begin(), config_.open_plugins.end(), id) ==
                                       config_.open_plugins.end()) {
                    config_.open_plugins.push_back(id);
                }
            }
        }
    }

    // ---- accounts + guest scope
    accounts_.clear();
    guest_scope_ = LanScope{};
    if (json::Value raw = read_json_or_null(accounts_file()); raw.is_object()) {
        if (const json::Value* guest = raw.find("guest"); guest && guest->is_object()) {
            if (const json::Value* scope = guest->find("scope")) guest_scope_ = LanScope::from_json(*scope);
        }
        if (const json::Value* list = raw.find("accounts"); list && list->is_array()) {
            for (const auto& item : list->as_array()) {
                if (!item.is_object()) continue;
                LanAccount account;
                account.id = item.get_string("id");
                account.username = item.get_string("username");
                if (account.id.empty() || account.username.empty()) continue;
                account.display_name = item.get_string("display_name");
                account.enabled = item.get_bool("enabled", true);
                if (const json::Value* pw = item.find("password"); pw && pw->is_object()) {
                    account.password_iterations = static_cast<int>(pw->get_int("iterations", 120000));
                    account.password_salt = pw->get_string("salt");
                    account.password_hash = pw->get_string("hash");
                }
                if (const json::Value* scope = item.find("scope"); scope && scope->is_object()) {
                    account.scope = LanScope::from_json(*scope);
                }
                account.created_at = item.get_int("created_at", 0);
                account.updated_at = item.get_int("updated_at", 0);
                account.last_login_at = item.get_int("last_login_at", 0);
                accounts_.push_back(std::move(account));
            }
        }
    }

    // ---- events
    events_.clear();
    event_seq_ = 0;
    if (json::Value raw = read_json_or_null(records_file()); raw.is_object()) {
        if (const json::Value* list = raw.find("events"); list && list->is_array()) {
            for (const auto& item : list->as_array()) {
                if (!item.is_object()) continue;
                events_.push_back(item);
                const long long seq = item.get_int("seq", 0);
                if (seq > event_seq_) event_seq_ = seq;
            }
        }
        if (events_.size() > 600) events_.erase(events_.begin(), events_.begin() + static_cast<std::ptrdiff_t>(events_.size() - 600));
    }

    // ---- client state
    hosts_.clear();
    downloads_.clear();
    download_seq_ = 0;
    client_device_id_.clear();
    client_device_name_.clear();
    if (json::Value raw = read_json_or_null(client_file()); raw.is_object()) {
        client_device_id_ = raw.get_string("device_id");
        client_device_name_ = raw.get_string("device_name");
        auto_discover_ = raw.get_bool("auto_discover", true);
        ignored_discovered_.clear();
        if (const json::Value* ignored = raw.find("ignored"); ignored && ignored->is_array()) {
            for (const auto& item : ignored->as_array()) {
                const std::string key = item.as_string();
                if (!key.empty()) ignored_discovered_.insert(key);
            }
        }
        if (const json::Value* list = raw.find("hosts"); list && list->is_array()) {
            for (const auto& item : list->as_array()) {
                if (!item.is_object()) continue;
                LanClientHost host;
                host.id = item.get_string("id");
                host.name = item.get_string("name");
                host.host = item.get_string("host");
                const long long port = item.get_int("port", 0);
                host.port = (port >= 1 && port <= 65535) ? static_cast<uint16_t>(port) : 0;
                if (host.id.empty() || host.host.empty() || host.port == 0) continue;
                host.token = item.get_string("token");
                host.account_id = item.get_string("account_id");
                host.username = item.get_string("username");
                host.display_name = item.get_string("display_name");
                host.guest = item.get_bool("guest", false);
                host.authenticated = item.get_bool("authenticated", false) && !host.token.empty();
                if (const json::Value* scope = item.find("scope"); scope && scope->is_object()) {
                    host.scope_json = *scope;
                    host.scope = LanScope::from_json(*scope);
                }
                host.remote_name = item.get_string("remote_name");
                host.remote_id = item.get_string("remote_id");
                host.auto_discovered = item.get_bool("auto_discovered", false);
                host.online = false;
                host.keepalive = item.get_bool("keepalive", true);
                host.last_error = item.get_string("last_error");
                host.added_at = item.get_int("added_at", 0);
                host.last_connected_at = item.get_int("last_connected_at", 0);
                host.last_seen_at = item.get_int("last_seen_at", 0);
                hosts_.push_back(std::move(host));
            }
        }
        if (const json::Value* jobs = raw.find("downloads"); jobs && jobs->is_array()) {
            for (const auto& item : jobs->as_array()) {
                if (!item.is_object()) continue;
                LanClientDownload job;
                job.id = item.get_string("id");
                job.host_id = item.get_string("host_id");
                job.sha = item.get_string("sha");
                if (job.id.empty()) continue;
                job.title = item.get_string("title");
                job.filename = item.get_string("filename");
                job.state = item.get_string("state", "failed");
                job.received = item.get_int("received", 0);
                job.total = item.get_int("total", -1);
                job.error = item.get_string("error");
                job.audio_sha = item.get_string("audio_sha");
                job.created_at = item.get_int("created_at", 0);
                job.updated_at = item.get_int("updated_at", 0);
                // 重启后未完成的任务无法续跑：明确标记失败
                if (job.state == "queued" || job.state == "downloading" || job.state == "importing") {
                    job.state = "failed";
                    job.error = "服务重启，下载已中断，请重新开始";
                }
                const long long seq = job.id.rfind("dl_", 0) == 0 ? std::atoll(job.id.c_str() + 3) : 0;
                if (seq > download_seq_) download_seq_ = seq;
                downloads_.push_back(std::move(job));
            }
        }
    }
    if (client_device_id_.empty()) {
        client_device_id_ = "dev_" + random_hex(8);
        save_client();
    }
    if (client_device_name_.empty()) client_device_name_ = "Rad Music 客户端";
    return Status::success();
}

Status LanService::save_config() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    root.set("enabled", config_.enabled);
    root.set("host", config_.host);
    root.set("port", static_cast<long long>(config_.port));
    root.set("server_name", config_.server_name);
    root.set("allow_register", config_.allow_register);
    root.set("guest_enabled", config_.guest_enabled);
    json::Value open = json::Value::array();
    for (const auto& id : config_.open_plugins) open.push_back(id);
    root.set("open_plugins", open);
    std::error_code ec;
    std::filesystem::create_directories(lan_dir(), ec);
    return write_text_file_atomic(lan_dir(), config_file(), root.dump(2));
}

Status LanService::save_accounts() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    json::Value guest = json::Value::object();
    guest.set("scope", guest_scope_.to_json());
    root.set("guest", guest);
    json::Value list = json::Value::array();
    for (const auto& account : accounts_) {
        json::Value item = json::Value::object();
        item.set("id", account.id);
        item.set("username", account.username);
        item.set("display_name", account.display_name);
        item.set("enabled", account.enabled);
        json::Value pw = json::Value::object();
        pw.set("algo", "pbkdf2-sha256");
        pw.set("iterations", static_cast<long long>(account.password_iterations));
        pw.set("salt", account.password_salt);
        pw.set("hash", account.password_hash);
        item.set("password", pw);
        item.set("scope", account.scope.to_json());
        item.set("created_at", account.created_at);
        item.set("updated_at", account.updated_at);
        item.set("last_login_at", account.last_login_at);
        list.push_back(item);
    }
    root.set("accounts", list);
    std::error_code ec;
    std::filesystem::create_directories(lan_dir(), ec);
    return write_text_file_atomic(lan_dir(), accounts_file(), root.dump(2));
}

Status LanService::save_records() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    json::Value list = json::Value::array();
    for (const auto& event : events_) list.push_back(event);
    root.set("events", list);
    std::error_code ec;
    std::filesystem::create_directories(lan_dir(), ec);
    return write_text_file_atomic(lan_dir(), records_file(), root.dump(-1));
}

Status LanService::save_client() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    root.set("device_id", client_device_id_);
    root.set("device_name", client_device_name_);
    root.set("auto_discover", auto_discover_);
    json::Value ignored = json::Value::array();
    for (const auto& key : ignored_discovered_) ignored.push_back(key);
    root.set("ignored", ignored);
    json::Value list = json::Value::array();
    for (const auto& host : hosts_) {
        json::Value item = json::Value::object();
        item.set("id", host.id);
        item.set("name", host.name);
        item.set("host", host.host);
        item.set("port", static_cast<long long>(host.port));
        item.set("token", host.token);
        item.set("account_id", host.account_id);
        item.set("username", host.username);
        item.set("display_name", host.display_name);
        item.set("guest", host.guest);
        item.set("authenticated", host.authenticated);
        item.set("scope", host.scope_json.is_object() ? host.scope_json : host.scope.to_json());
        item.set("remote_name", host.remote_name);
        item.set("remote_id", host.remote_id);
        item.set("auto_discovered", host.auto_discovered);
        item.set("keepalive", host.keepalive);
        item.set("last_error", host.last_error);
        item.set("added_at", host.added_at);
        item.set("last_connected_at", host.last_connected_at);
        item.set("last_seen_at", host.last_seen_at);
        list.push_back(item);
    }
    root.set("hosts", list);
    json::Value jobs = json::Value::array();
    for (const auto& job : downloads_) {
        json::Value item = json::Value::object();
        item.set("id", job.id);
        item.set("host_id", job.host_id);
        item.set("sha", job.sha);
        item.set("title", job.title);
        item.set("filename", job.filename);
        item.set("state", job.state);
        item.set("received", job.received);
        item.set("total", job.total);
        item.set("error", job.error);
        item.set("audio_sha", job.audio_sha);
        item.set("created_at", job.created_at);
        item.set("updated_at", job.updated_at);
        jobs.push_back(item);
    }
    root.set("downloads", jobs);
    std::error_code ec;
    std::filesystem::create_directories(lan_dir(), ec);
    return write_text_file_atomic(lan_dir(), client_file(), root.dump(2));
}

// ---------------------------------------------------------------- 配置 / 监听

void LanService::apply_cli_overrides(bool disable, bool has_port, uint16_t port, bool has_host,
                                     const std::string& host) {
    if (disable) config_.enabled = false;
    if (has_port && port > 0) {
        config_.port = port;
        if (!disable) config_.enabled = true;
    }
    if (has_host && !host.empty()) config_.host = host;
}

bool LanService::start_listener() {
    if (!config_.enabled) return false;
    if (!listener_bind_) return false;
    const Status bound = listener_bind_(config_.host, config_.port);
    if (!bound.ok()) {
        listener_error_ = "无法监听 " + config_.host + ":" + std::to_string(config_.port) + "：" + bound.message;
        RM_LOG_ERROR("lan", "局域网服务启动失败：" + listener_error_);
        return false;
    }
    listener_error_.clear();
    RM_LOG_INFO("lan", "局域网服务已启动：http://" + config_.host + ":" + std::to_string(bound_port()) +
                          "（端口 " + std::to_string(config_.port) + "）");
    return true;
}

void LanService::stop_listener() {
    if (listener_unbind_) listener_unbind_();
}

bool LanService::listener_running() const { return listener_port_ && listener_port_() != 0; }

uint16_t LanService::bound_port() const { return listener_port_ ? listener_port_() : 0; }

Status LanService::update_config(const json::Value& patch) {
    if (!patch.is_object()) return Status(ErrorCode::InvalidMetadata, "配置必须是 JSON 对象");
    LanConfig next = config_;
    if (const json::Value* v = patch.find("enabled")) next.enabled = v->as_bool(next.enabled);
    if (const json::Value* v = patch.find("host"); v && v->is_string()) {
        std::string host = trim_text(v->as_string());
        if (host == "localhost") host = "127.0.0.1";
        if (host.empty()) host = "0.0.0.0";
        if (!valid_ipv4(host)) {
            return Status(ErrorCode::InvalidMetadata, "监听地址需为 IPv4 地址（如 0.0.0.0 / 0.0.0.0 可被局域网访问）");
        }
        next.host = host;
    }
    if (const json::Value* v = patch.find("port")) {
        long long port = -1;
        if (v->is_int()) port = v->as_int();
        else if (v->is_string()) port = std::atoll(trim_text(v->as_string()).c_str());
        if (port < 1 || port > 65535) {
            return Status(ErrorCode::InvalidMetadata, "监听端口需在 1-65535 之间");
        }
        next.port = static_cast<uint16_t>(port);
    }
    if (const json::Value* v = patch.find("server_name"); v && v->is_string()) {
        std::string name = trim_text(v->as_string());
        if (name.size() > 64) name.resize(64);
        next.server_name = name;
    }
    if (const json::Value* v = patch.find("allow_register")) next.allow_register = v->as_bool(next.allow_register);
    if (const json::Value* v = patch.find("guest_enabled")) next.guest_enabled = v->as_bool(next.guest_enabled);
    if (const json::Value* v = patch.find("open_plugins")) {
        if (!v->is_array()) return Status(ErrorCode::InvalidMetadata, "open_plugins 必须是数组");
        next.open_plugins.clear();
        for (const auto& item : v->as_array()) {
            const std::string id = trim_text(item.as_string());
            if (id.empty()) continue;
            if (std::find(next.open_plugins.begin(), next.open_plugins.end(), id) == next.open_plugins.end()) {
                next.open_plugins.push_back(id);
            }
        }
    }

    const bool listener_changed = next.enabled != config_.enabled || next.host != config_.host ||
                                  next.port != config_.port || (next.enabled && !listener_running());
    bool rebound = false;
    if (listener_changed) {
        if (next.enabled) {
            if (listener_bind_ && (next.enabled != config_.enabled || next.host != config_.host ||
                                   next.port != config_.port || !listener_running())) {
                const Status bound = listener_bind_(next.host, next.port);
                if (!bound.ok()) {
                    const std::string message = "无法监听 " + next.host + ":" + std::to_string(next.port) +
                                                "：端口已被占用或无权绑定（" + bound.message + "）";
                    listener_error_ = message;
                    RM_LOG_WARN("lan", "局域网监听端口切换失败：" + message);
                    return Status(ErrorCode::RequestFailed, message);
                }
                rebound = true;
            }
        } else {
            stop_listener();
        }
    }

    const bool was_enabled = config_.enabled;
    const bool port_changed = next.port != config_.port || next.host != config_.host;
    config_ = next;
    listener_error_.clear();
    const Status saved = save_config();
    if (rebound || (config_.enabled && listener_changed)) {
        RM_LOG_INFO("lan", "局域网服务" + std::string(config_.enabled ? "已启动，端口 " + std::to_string(config_.port)
                                                                       : "已关闭"));
    } else if (port_changed || was_enabled != config_.enabled) {
        RM_LOG_INFO("lan", "局域网配置已更新：端口 " + std::to_string(config_.port));
    }
    return saved;
}

std::vector<std::string> LanService::local_ipv4_addresses() {
    std::vector<std::string> out;
    std::set<std::string> seen;
#ifdef _WIN32
    WSADATA wsa;
    const bool wsa_ok = WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
    char hostname[256] = {0};
    if (::gethostname(hostname, sizeof(hostname) - 1) == 0) {
        addrinfo hints;
        std::memset(&hints, 0, sizeof(hints));
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_STREAM;
        addrinfo* result = nullptr;
        if (getaddrinfo(hostname, nullptr, &hints, &result) == 0 && result != nullptr) {
            for (addrinfo* ai = result; ai != nullptr; ai = ai->ai_next) {
                char buffer[64] = {0};
                auto* addr = reinterpret_cast<sockaddr_in*>(ai->ai_addr);
                if (inet_ntop(AF_INET, &addr->sin_addr, buffer, sizeof(buffer)) == nullptr) continue;
                const std::string ip(buffer);
                if (ip.rfind("127.", 0) == 0 || ip == "0.0.0.0") continue;
                if (seen.insert(ip).second) out.push_back(ip);
            }
            freeaddrinfo(result);
        }
    }
    if (wsa_ok) WSACleanup();
#else
    // 不能靠 gethostname() + getaddrinfo()：Android 上 gethostname() 恒为 "localhost"，
    // 解析出来只有 127.0.0.1，被过滤后地址列表为空 —— 管理页不显示局域网 URL，
    // 自动发现也退化成只剩 255.255.255.255（很多手机 Wi-Fi 上发不出去 / 收不到）。
    // 直接枚举网卡接口拿真实 IPv4。
    ifaddrs* list = nullptr;
    if (::getifaddrs(&list) == 0) {
        for (ifaddrs* it = list; it != nullptr; it = it->ifa_next) {
            if (it->ifa_addr == nullptr || it->ifa_addr->sa_family != AF_INET) continue;
            if ((it->ifa_flags & IFF_UP) == 0 || (it->ifa_flags & IFF_LOOPBACK) != 0) continue;
            auto* addr = reinterpret_cast<sockaddr_in*>(it->ifa_addr);
            char buffer[64] = {0};
            if (inet_ntop(AF_INET, &addr->sin_addr, buffer, sizeof(buffer)) == nullptr) continue;
            const std::string ip(buffer);
            if (ip.rfind("127.", 0) == 0 || ip == "0.0.0.0") continue;
            if (seen.insert(ip).second) out.push_back(ip);
        }
        ::freeifaddrs(list);
    }
#endif
    return out;
}

// ---------------------------------------------------------------- 账号

const LanAccount* LanService::find_account(const std::string& id) const {
    for (const auto& account : accounts_) {
        if (account.id == id) return &account;
    }
    return nullptr;
}

const LanAccount* LanService::find_account_by_name(const std::string& username) const {
    const std::string key = lower_text(trim_text(username));
    for (const auto& account : accounts_) {
        if (lower_text(account.username) == key) return &account;
    }
    return nullptr;
}

bool LanService::verify_account_password(const LanAccount& account, const std::string& password) const {
    crypto::Bytes salt;
    crypto::Bytes expected;
    if (!crypto::base64_decode(account.password_salt, salt) || salt.empty()) return false;
    if (!crypto::base64_decode(account.password_hash, expected) || expected.empty()) return false;
    const auto derived = crypto::pbkdf2_hmac_sha256(
        password, salt, static_cast<uint32_t>(std::max(1, account.password_iterations)), expected.size());
    if (derived.size() != expected.size()) return false;
    return crypto::constant_time_equals(derived.data(), expected.data(), expected.size());
}

Result<LanAccount> LanService::create_account(const std::string& raw_username, const std::string& password,
                                              const std::string& raw_display_name, const LanScope* scope) {
    const std::string username = trim_text(raw_username);
    std::string error;
    if (!valid_username(username, &error)) {
        return Result<LanAccount>::failure(ErrorCode::InvalidMetadata, error);
    }
    if (find_account_by_name(username) != nullptr) {
        return Result<LanAccount>::failure(ErrorCode::InvalidMetadata, "用户名已存在：" + username);
    }
    if (password.size() < 6 || password.size() > 128) {
        return Result<LanAccount>::failure(ErrorCode::InvalidMetadata, "密码长度需为 6-128 个字符");
    }
    LanAccount account;
    account.id = "lacc_" + random_hex(8);
    account.username = username;
    account.display_name = trim_text(raw_display_name);
    if (account.display_name.empty()) account.display_name = username;
    if (account.display_name.size() > 48) account.display_name.resize(48);
    account.enabled = true;
    account.scope = scope != nullptr ? *scope : LanScope{};
    account.password_iterations = 120000;
    const auto salt = random_bytes(16);
    account.password_salt = crypto::base64_encode(salt);
    const auto derived = crypto::pbkdf2_hmac_sha256(
        password, salt, static_cast<uint32_t>(account.password_iterations), 32);
    account.password_hash = crypto::base64_encode(derived);
    const long long now = lan_now_seconds();
    account.created_at = now;
    account.updated_at = now;
    accounts_.push_back(account);
    const Status saved = save_accounts();
    if (!saved.ok()) {
        accounts_.pop_back();
        return Result<LanAccount>(saved);
    }
    RM_LOG_INFO("lan", "新增局域网账号 " + username + "（" + account.id + "）");
    return Result<LanAccount>::success(account);
}

Result<LanAccount> LanService::verify_login(const std::string& username, const std::string& password) {
    const LanAccount* account = find_account_by_name(username);
    if (account == nullptr || !verify_account_password(*account, password)) {
        return Result<LanAccount>::failure(ErrorCode::Unauthorized, "用户名或密码不正确");
    }
    if (!account->enabled) {
        return Result<LanAccount>::failure(ErrorCode::LanAccountDisabled, "账号已被主机停用，请联系主机管理员");
    }
    return Result<LanAccount>::success(*account);
}

Status LanService::update_account(const std::string& id, const json::Value& patch) {
    LanAccount* target = nullptr;
    for (auto& account : accounts_) {
        if (account.id == id) {
            target = &account;
            break;
        }
    }
    if (target == nullptr) return Status(ErrorCode::RequestFailed, "局域网账号不存在：" + id);
    if (!patch.is_object()) return Status(ErrorCode::InvalidMetadata, "更新内容必须是 JSON 对象");
    LanAccount backup = *target;
    if (const json::Value* v = patch.find("display_name"); v && v->is_string()) {
        target->display_name = trim_text(v->as_string());
        if (target->display_name.empty()) target->display_name = target->username;
        if (target->display_name.size() > 48) target->display_name.resize(48);
    }
    if (const json::Value* v = patch.find("enabled")) target->enabled = v->as_bool(target->enabled);
    if (const json::Value* v = patch.find("password"); v && v->is_string() && !v->as_string().empty()) {
        const std::string password = v->as_string();
        if (password.size() < 6 || password.size() > 128) return Status(ErrorCode::InvalidMetadata, "密码长度需为 6-128 个字符");
        const auto salt = random_bytes(16);
        target->password_salt = crypto::base64_encode(salt);
        const auto derived = crypto::pbkdf2_hmac_sha256(
            password, salt, static_cast<uint32_t>(std::max(1, target->password_iterations)), 32);
        target->password_hash = crypto::base64_encode(derived);
    }
    if (const json::Value* v = patch.find("scope")) target->scope = LanScope::from_json(*v);
    target->updated_at = lan_now_seconds();
    const Status saved = save_accounts();
    if (!saved.ok()) {
        *target = backup;
        return saved;
    }
    return Status::success();
}

Status LanService::remove_account(const std::string& id) {
    auto it = std::find_if(accounts_.begin(), accounts_.end(),
                           [&](const LanAccount& account) { return account.id == id; });
    if (it == accounts_.end()) return Status(ErrorCode::RequestFailed, "局域网账号不存在：" + id);
    const std::string username = it->username;
    // 删除账号：会话一并移除，设备置离线
    for (auto sit = sessions_.begin(); sit != sessions_.end();) {
        if (!sit->second.guest && sit->second.account_id == id) {
            const std::string device_id = sit->second.device_id;
            sit = sessions_.erase(sit);
            if (mutable_device(device_id) != nullptr) {
                const bool other = std::any_of(sessions_.begin(), sessions_.end(), [&](const auto& kv) {
                    return kv.second.device_id == device_id && !kv.second.kicked;
                });
                if (!other) mark_device_offline(device_id, "账号已被主机删除", false);
            }
        } else {
            ++sit;
        }
    }
    accounts_.erase(it);
    RM_LOG_INFO("lan", "删除局域网账号 " + username);
    return save_accounts();
}

Status LanService::set_guest_scope(const json::Value& scope_json) {
    guest_scope_ = LanScope::from_json(scope_json);
    return save_accounts();
}

json::Value LanService::account_public_json(const LanAccount& account) const {
    json::Value v = json::Value::object();
    v.set("id", account.id);
    v.set("username", account.username);
    v.set("display_name", display_or_username(account));
    v.set("enabled", account.enabled);
    v.set("guest", false);
    v.set("scope", account.scope.to_json());
    v.set("created_at", account.created_at);
    v.set("updated_at", account.updated_at);
    v.set("last_login_at", account.last_login_at);
    v.set("online", false);
    long long online_count = 0;
    for (const auto& kv : sessions_) {
        if (!kv.second.guest && kv.second.account_id == account.id) ++online_count;
    }
    v.set("sessions", online_count);
    return v;
}

json::Value LanService::guest_public_json() const {
    json::Value v = json::Value::object();
    v.set("id", "guest");
    v.set("username", "guest");
    v.set("display_name", "访客");
    v.set("enabled", config_.guest_enabled);
    v.set("guest", true);
    v.set("scope", guest_scope_.to_json());
    v.set("created_at", 0);
    v.set("updated_at", 0);
    v.set("last_login_at", 0);
    long long online_count = 0;
    for (const auto& kv : sessions_) {
        if (kv.second.guest) ++online_count;
    }
    v.set("sessions", online_count);
    return v;
}

// ---------------------------------------------------------------- 会话 / 设备

void LanService::ensure_device_for_session(const LanSession& session) {
    const long long now = lan_now_seconds();
    LanDevice* existing = mutable_device(session.device_id);
    std::string account_name = session.guest ? "guest" : session.account_id;
    if (!session.guest) {
        if (const LanAccount* account = find_account(session.account_id)) account_name = account->username;
    }
    std::string display = "访客";
    if (!session.guest) {
        if (const LanAccount* account = find_account(session.account_id)) display = display_or_username(*account);
    }
    const bool is_new = existing == nullptr;
    const bool was_online = existing != nullptr && existing->online;
    if (existing == nullptr) {
        LanDevice device;
        device.id = session.device_id;
        device.name = session.device_name.empty() ? "未知设备" : session.device_name;
        device.ip = session.ip;
        device.account_id = session.account_id;
        device.account_name = session.guest ? "guest" : account_name;
        device.display_name = display;
        device.guest = session.guest;
        device.connected_at = now;
        device.last_seen = now;
        device.online = true;
        devices_[device.id] = device;
    } else {
        existing->name = session.device_name.empty() ? existing->name : session.device_name;
        existing->ip = session.ip;
        existing->account_id = session.account_id;
        existing->account_name = session.guest ? "guest" : account_name;
        existing->display_name = display;
        existing->guest = session.guest;
        existing->last_seen = now;
        existing->online = true;
        existing->kicked = false;
        existing->disconnect_reason.clear();
        if (!was_online) existing->connected_at = now;
    }
    if (is_new || !was_online) {
        const std::string who = session.guest ? std::string("访客") : display;
        json::Value ev = event_new("device", "connect", true, "设备已连接：" + who);
        ev.set("account_id", session.account_id);
        ev.set("account", session.guest ? "guest" : account_name);
        ev.set("account_name", display);
        ev.set("guest", session.guest);
        ev.set("device_id", session.device_id);
        ev.set("device_name", session.device_name);
        ev.set("ip", session.ip);
        record_event(ev);
        RM_LOG_INFO("lan", "设备已连接：" + session.device_name + "（" + session.device_id + "，" + session.ip +
                               "，账号 " + who + "）");
    }
}

LanSession LanService::open_session(bool guest, const LanAccount* account, const std::string& device_id_in,
                                    const std::string& device_name, const std::string& ip) {
    LanSession session;
    session.token = random_hex(24);
    session.guest = guest;
    session.account_id = guest ? "guest" : (account != nullptr ? account->id : std::string());
    session.device_id = trim_text(device_id_in);
    if (session.device_id.empty()) session.device_id = "dev_" + random_hex(6);
    if (session.device_id.size() > 64) session.device_id.resize(64);
    session.device_name = trim_text(device_name);
    if (session.device_name.empty()) session.device_name = "未知设备";
    if (session.device_name.size() > 64) session.device_name.resize(64);
    session.ip = ip;
    const long long now = lan_now_seconds();
    session.created_at = now;
    session.last_seen = now;

    // 同一设备的旧会话顶掉（重新登录 / 切换账号）
    for (auto it = sessions_.begin(); it != sessions_.end();) {
        if (it->second.device_id == session.device_id) it = sessions_.erase(it);
        else ++it;
    }
    sessions_[session.token] = session;
    ensure_device_for_session(session);
    if (!guest && account != nullptr) {
        for (auto& item : accounts_) {
            if (item.id == account->id) {
                item.last_login_at = now;
                save_accounts();
                break;
            }
        }
    }
    return session;
}

Status LanService::check_session(const std::string& token, LanSession* out) {
    if (token.empty()) {
        return Status(ErrorCode::Unauthorized, "未授权访问：缺少访问令牌，请先登录账号或使用访客账号");
    }
    auto it = sessions_.find(token);
    if (it == sessions_.end()) {
        return Status(ErrorCode::Unauthorized, "未授权访问：访问令牌无效或已过期，请重新登录");
    }
    LanSession& session = it->second;
    if (session.kicked) {
        const std::string reason = session.kick_reason.empty() ? std::string("已被主机断开连接") : session.kick_reason;
        return Status(ErrorCode::DeviceOffline, "设备已被主机断开连接：" + reason + "，请重新登录");
    }
    const long long now = lan_now_seconds();
    if (now - session.last_seen > kSessionTtlSec) {
        sessions_.erase(it);
        return Status(ErrorCode::Unauthorized, "未授权访问：登录已过期，请重新登录");
    }
    if (!session.guest) {
        const LanAccount* account = find_account(session.account_id);
        if (account == nullptr) {
            sessions_.erase(it);
            return Status(ErrorCode::Unauthorized, "账号不存在或已被主机删除，请重新登录");
        }
        if (!account->enabled) {
            return Status(ErrorCode::LanAccountDisabled, "账号已被主机停用，请联系主机管理员");
        }
    }
    session.last_seen = now;
    LanDevice* device = mutable_device(session.device_id);
    if (device != nullptr) {
        const bool was_online = device->online;
        device->last_seen = now;
        device->requests += 1;
        device->online = true;
        device->kicked = false;
        if (!was_online) {
            device->connected_at = now;
            device->disconnect_reason.clear();
            json::Value ev = event_new("device", "reconnect", true, "设备重新连接");
            ev.set("account_id", session.account_id);
            ev.set("account", session.guest ? "guest" : session.account_id);
            ev.set("account_name", device->display_name);
            ev.set("guest", session.guest);
            ev.set("device_id", device->id);
            ev.set("device_name", device->name);
            ev.set("ip", session.ip);
            record_event(ev);
            RM_LOG_INFO("lan", "设备重新连接：" + device->name + "（" + device->id + "）");
        }
    }
    if (out != nullptr) *out = session;
    return Status::success();
}

void LanService::mark_device_offline(const std::string& device_id, const std::string& reason, bool kicked) {
    LanDevice* device = mutable_device(device_id);
    if (device == nullptr) return;
    const bool was_online = device->online;
    device->online = false;
    device->kicked = kicked;
    device->disconnect_reason = reason;
    if (kicked) {
        for (auto& kv : sessions_) {
            if (kv.second.device_id == device_id) {
                kv.second.kicked = true;
                kv.second.kick_reason = reason;
            }
        }
    }
    json::Value ev = event_new("device", "disconnect", true, reason);
    ev.set("account_id", device->account_id);
    ev.set("account", device->guest ? "guest" : device->account_name);
    ev.set("account_name", device->display_name);
    ev.set("guest", device->guest);
    ev.set("device_id", device->id);
    ev.set("device_name", device->name);
    ev.set("ip", device->ip);
    record_event(ev);
    if (was_online) {
        RM_LOG_WARN("lan", "设备已断开：" + device->name + "（" + device_id + "）：" + reason);
    }
}

void LanService::logout_session(const std::string& token, const std::string& reason) {
    auto it = sessions_.find(token);
    if (it == sessions_.end()) return;
    const std::string device_id = it->second.device_id;
    sessions_.erase(it);
    const bool other = std::any_of(sessions_.begin(), sessions_.end(), [&](const auto& kv) {
        return kv.second.device_id == device_id && !kv.second.kicked;
    });
    if (!other) mark_device_offline(device_id, reason.empty() ? "用户退出登录" : reason, false);
}

bool LanService::kick_device(const std::string& device_id, const std::string& reason_in) {
    LanDevice* device = mutable_device(device_id);
    if (device == nullptr) return false;
    const std::string reason = reason_in.empty() ? "已被主机断开连接" : reason_in;
    mark_device_offline(device_id, reason, true);
    return true;
}

std::vector<LanDevice> LanService::devices() const {
    std::vector<LanDevice> out;
    out.reserve(devices_.size());
    for (const auto& kv : devices_) out.push_back(kv.second);
    std::sort(out.begin(), out.end(), [](const LanDevice& a, const LanDevice& b) {
        if (a.online != b.online) return a.online;
        return a.last_seen > b.last_seen;
    });
    return out;
}

json::Value LanService::device_by_id(const std::string& device_id) const {
    auto it = devices_.find(device_id);
    return it == devices_.end() ? json::Value() : it->second.to_json();
}

LanDevice* LanService::mutable_device(const std::string& device_id) {
    auto it = devices_.find(device_id);
    return it == devices_.end() ? nullptr : &it->second;
}

void LanService::record_download_bytes(const std::string& device_id, long long bytes) {
    LanDevice* device = mutable_device(device_id);
    if (device == nullptr) return;
    device->bytes_sent += bytes;
    device->downloads += 1;
}

size_t LanService::online_device_count() const {
    size_t count = 0;
    for (const auto& kv : devices_) {
        if (kv.second.online) ++count;
    }
    return count;
}

size_t LanService::active_session_count() const { return sessions_.size(); }

// ---------------------------------------------------------------- 事件记录

json::Value LanService::event_new(const std::string& type, const std::string& action, bool ok,
                                  const std::string& message) const {
    json::Value ev = json::Value::object();
    ev.set("ts", lan_now_ms());
    ev.set("type", type);
    ev.set("action", action);
    ev.set("ok", ok);
    ev.set("message", message);
    return ev;
}

void LanService::record_event(json::Value event) {
    if (!event.is_object()) return;
    event.set("seq", ++event_seq_);
    if (!event.find("ts")) event.set("ts", lan_now_ms());
    events_.push_back(std::move(event));
    if (events_.size() > 600) {
        events_.erase(events_.begin(), events_.begin() + static_cast<std::ptrdiff_t>(events_.size() - 600));
    }
    save_records();
}

json::Value LanService::records_json(const std::string& type, int limit, int offset, int* total) const {
    if (limit <= 0) limit = 100;
    if (limit > 500) limit = 500;
    if (offset < 0) offset = 0;
    json::Value items = json::Value::array();
    int matched = 0;
    // 最新在前
    for (auto it = events_.rbegin(); it != events_.rend(); ++it) {
        const json::Value& ev = *it;
        if (!type.empty() && type != "all" && ev.get_string("type") != type) continue;
        if (matched >= offset && static_cast<int>(items.size()) < limit) items.push_back(ev);
        ++matched;
    }
    if (total != nullptr) *total = matched;
    json::Value out = json::Value::object();
    out.set("items", items);
    out.set("total", static_cast<long long>(matched));
    out.set("offset", static_cast<long long>(offset));
    out.set("limit", static_cast<long long>(limit));
    out.set("returned", static_cast<long long>(items.size()));
    return out;
}

// ---------------------------------------------------------------- 权限

bool LanService::plugin_opened(const std::string& plugin_id) const {
    return std::find(config_.open_plugins.begin(), config_.open_plugins.end(), plugin_id) !=
           config_.open_plugins.end();
}

bool LanService::plugin_allowed(const LanScope& scope, const std::string& plugin_id) const {
    return scope.plugin_allowed(config_.open_plugins, plugin_id);
}

// ---------------------------------------------------------------- 客户端侧

void LanService::set_client_device_name(const std::string& name) {
    const std::string trimmed = trim_text(name);
    if (trimmed.empty()) return;
    client_device_name_ = trimmed.size() > 48 ? trimmed.substr(0, 48) : trimmed;
    save_client();
}

LanClientHost* LanService::mutable_host(const std::string& id) {
    for (auto& host : hosts_) {
        if (host.id == id) return &host;
    }
    return nullptr;
}

json::Value LanService::host_json(const LanClientHost& host) const {
    json::Value v = json::Value::object();
    v.set("id", host.id);
    v.set("name", host.name);
    v.set("host", host.host);
    v.set("port", static_cast<long long>(host.port));
    v.set("address", host.host + ":" + std::to_string(host.port));
    v.set("online", host.online);
    v.set("authenticated", host.authenticated);
    v.set("guest", host.guest);
    v.set("username", host.username);
    v.set("display_name", host.display_name);
    v.set("account_id", host.account_id);
    v.set("scope", host.scope_json.is_object() ? host.scope_json : host.scope.to_json());
    v.set("remote_name", host.remote_name);
    v.set("remote_id", host.remote_id);
    v.set("auto_discovered", host.auto_discovered);
    v.set("last_error", host.last_error);
    v.set("added_at", host.added_at);
    v.set("last_connected_at", host.last_connected_at);
    v.set("last_seen_at", host.last_seen_at);
    v.set("has_token", !host.token.empty());
    return v;
}

Result<LanClientHost> LanService::add_host(const std::string& raw_name, const std::string& raw_host, uint16_t port) {
    std::string host = trim_text(raw_host);
    const std::string lower = lower_text(host);
    if (lower.rfind("http://", 0) == 0) host = host.substr(7);
    if (lower.rfind("https://", 0) == 0) host = host.substr(8);
    while (!host.empty() && (host.back() == '/' || host.back() == ' ')) host.pop_back();
    if (host.empty() || host.size() > 128) {
        return Result<LanClientHost>::failure(ErrorCode::InvalidMetadata, "设备地址不能为空");
    }
    for (char ch : host) {
        const unsigned char c = static_cast<unsigned char>(ch);
        if (std::isspace(c) || ch == '/' || ch == '\\' || ch == '?' || ch == '#' || ch == '@') {
            return Result<LanClientHost>::failure(ErrorCode::InvalidMetadata, "设备地址格式不正确（填写 IP 或主机名）");
        }
    }
    if (port == 0) {
        return Result<LanClientHost>::failure(ErrorCode::InvalidMetadata, "端口需在 1-65535 之间");
    }
    for (const auto& existing : hosts_) {
        if (lower_text(existing.host) == lower_text(host) && existing.port == port) {
            return Result<LanClientHost>::failure(ErrorCode::InvalidMetadata, "该设备已在列表中：" + host + ":" +
                                                                              std::to_string(port));
        }
    }
    LanClientHost entry;
    entry.id = "host_" + random_hex(6);
    entry.name = trim_text(raw_name);
    entry.host = host;
    entry.port = port;
    if (entry.name.empty()) entry.name = host + ":" + std::to_string(port);
    if (entry.name.size() > 48) entry.name.resize(48);
    entry.added_at = lan_now_seconds();
    // 手动重新添加：解除之前「删除后不再自动发现」的屏蔽
    ignored_discovered_.erase(lower_text(host) + ":" + std::to_string(port));
    hosts_.push_back(entry);
    save_client();
    RM_LOG_INFO("lan", "已添加远程设备：" + entry.name + "（" + entry.host + ":" + std::to_string(entry.port) + "）");
    return Result<LanClientHost>::success(entry);
}

bool LanService::remove_host(const std::string& id) {
    auto it = std::find_if(hosts_.begin(), hosts_.end(), [&](const LanClientHost& host) { return host.id == id; });
    if (it == hosts_.end()) return false;
    for (auto jit = downloads_.begin(); jit != downloads_.end();) {
        if (jit->host_id == id && (jit->state == "queued" || jit->state == "downloading")) {
            jit->state = "failed";
            jit->error = "远程设备已移除，下载中断";
            jit->updated_at = lan_now_seconds();
        }
        ++jit;
    }
    // 记住被删除的地址 / 主机实例 id：还在广播的同一台主机不要马上又被自动发现加回来
    ignored_discovered_.insert(lower_text(it->host) + ":" + std::to_string(it->port));
    if (!it->remote_id.empty()) ignored_discovered_.insert("id:" + lower_text(it->remote_id));
    host_beacon_ms_.erase(it->id);
    host_beacon_guest_.erase(it->id);
    host_auth_retry_ms_.erase(it->id);
    hosts_.erase(it);
    save_client();
    return true;
}

LanReply LanService::client_call(const std::string& host, uint16_t port, const std::string& method,
                                 const std::string& path, const json::Value* body, const std::string& token,
                                 int timeout_ms) {
    LanReply reply;
    const std::string host_header = host + ":" + std::to_string(port);
    std::string request = method + " " + (path.empty() ? std::string("/") : path) + " HTTP/1.1\r\n";
    request += "Host: " + host_header + "\r\n";
    request += "Connection: close\r\n";
    request += "Accept: application/json\r\n";
    request += "X-Rad-Device-Id: " + client_device_id_ + "\r\n";
    request += "X-Rad-Device-Name: " + url_encode_component(client_device_name_) + "\r\n";
    if (!token.empty()) request += "X-Rad-Lan-Token: " + token + "\r\n";
    std::string payload;
    if (body != nullptr) {
        payload = body->dump(-1);
        request += "Content-Type: application/json\r\n";
        request += "Content-Length: " + std::to_string(payload.size()) + "\r\n";
    } else if (method == "POST") {
        payload = "{}";
        request += "Content-Type: application/json\r\n";
        request += "Content-Length: 2\r\n";
    }
    request += "\r\n";
    request += payload;

    auto raw = http_roundtrip(host, port, request, timeout_ms);
    if (!raw.ok()) {
        reply.transport_ok = false;
        reply.transport_error = "设备已断连：无法连接 " + host_header + "（" + raw.status().message +
                                "）。对方设备可能已离线、关闭了局域网开放，或与当前网络不在同一局域网";
        return reply;
    }
    int status = 0;
    std::string response_body;
    if (!parse_http_reply(raw.value(), &status, &response_body)) {
        reply.transport_ok = false;
        reply.transport_error = "设备响应异常：无法解析来自 " + host_header + " 的 HTTP 响应";
        return reply;
    }
    reply.transport_ok = true;
    reply.http_status = status;
    json::ParseError parse_error;
    json::Value parsed = json::Value::parse(response_body, &parse_error);
    if (parsed.is_object() && parsed.contains("code")) {
        reply.code = static_cast<int>(parsed.get_int("code", 0));
        reply.message = parsed.get_string("message");
        if (const json::Value* data = parsed.find("data")) reply.data = *data;
    } else {
        reply.code = status == 200 ? 1011 : (status == 404 ? 1011 : 1011);
        reply.message = response_body.size() > 200 ? response_body.substr(0, 200) : response_body;
    }
    return reply;
}

Result<json::Value> LanService::start_client_download(const std::string& host_id, const std::string& sha,
                                                      const std::string& title, const std::string& filename_hint,
                                                      const std::string& token_override) {
    LanClientHost* host = mutable_host(host_id);
    if (host == nullptr) return Result<json::Value>::failure(ErrorCode::RequestFailed, "远程设备不存在");
    const std::string token = token_override.empty() ? host->token : token_override;
    if (token.empty()) {
        return Result<json::Value>::failure(ErrorCode::Unauthorized, "未登录该设备的局域网账号，请先登录或使用访客账号");
    }
    if (sha.empty() || sha.size() > 80) {
        return Result<json::Value>::failure(ErrorCode::InvalidMetadata, "缺少有效的曲目 sha");
    }
    for (const auto& job : downloads_) {
        if (job.host_id == host_id && job.sha == sha &&
            (job.state == "queued" || job.state == "downloading" || job.state == "importing")) {
            json::Value existing = json::Value::object();
            existing.set("started", false);
            existing.set("already_running", true);
            existing.set("job_id", job.id);
            return Result<json::Value>::success(existing);
        }
    }
    std::string filename = trim_text(filename_hint);
    for (char& ch : filename) {
        const unsigned char c = static_cast<unsigned char>(ch);
        if (c < 0x20 || ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' || ch == '"' || ch == '<' ||
            ch == '>' || ch == '|') {
            ch = '_';
        }
    }
    if (filename.empty() || filename == "." || filename == "..") filename = sha + ".bin";
    if (filename.size() > 120) {
        const size_t dot = filename.find_last_of('.');
        const std::string ext = (dot != std::string::npos && filename.size() - dot <= 8) ? filename.substr(dot) : "";
        filename = filename.substr(0, 100) + ext;
    }
    LanClientDownload job;
    job.id = "dl_" + std::to_string(++download_seq_) + "_" + random_hex(3);
    job.host_id = host_id;
    job.sha = sha;
    job.title = title;
    job.filename = filename;
    job.state = "queued";
    job.created_at = lan_now_seconds();
    job.updated_at = job.created_at;
    downloads_.push_back(job);
    save_client();
    RM_LOG_INFO("lan", "开始远程下载：" + title + "（sha=" + sha + "，来自 " + host->name + "）");
    json::Value out = json::Value::object();
    out.set("started", true);
    out.set("already_running", false);
    out.set("job_id", job.id);
    return Result<json::Value>::success(out);
}

json::Value LanService::client_downloads_json() const {
    json::Value items = json::Value::array();
    for (auto it = downloads_.rbegin(); it != downloads_.rend(); ++it) {
        const auto& job = *it;
        json::Value v = json::Value::object();
        v.set("id", job.id);
        v.set("host_id", job.host_id);
        std::string host_name;
        for (const auto& host : hosts_) {
            if (host.id == job.host_id) host_name = host.name;
        }
        v.set("host_name", host_name);
        v.set("sha", job.sha);
        v.set("title", job.title);
        v.set("filename", job.filename);
        v.set("state", job.state);
        v.set("received", job.received);
        v.set("total", job.total);
        v.set("percent", job.total > 0 ? std::min(100.0, static_cast<double>(job.received) * 100.0 / job.total) : 0.0);
        v.set("error", job.error);
        v.set("audio_sha", job.audio_sha);
        v.set("created_at", job.created_at);
        v.set("updated_at", job.updated_at);
        items.push_back(v);
    }
    json::Value out = json::Value::object();
    out.set("items", items);
    out.set("total", static_cast<long long>(items.size()));
    return out;
}

bool LanService::remove_client_download(const std::string& job_id) {
    auto it = std::find_if(downloads_.begin(), downloads_.end(),
                           [&](const LanClientDownload& job) { return job.id == job_id; });
    if (it == downloads_.end()) return false;
    std::error_code ec;
    std::filesystem::remove(client_download_dir() / (it->id + "_" + it->filename), ec);
    downloads_.erase(it);
    save_client();
    return true;
}

void LanService::step_client_keepalive(long long now) {
    for (auto& host : hosts_) {
        if (host.token.empty() || !host.authenticated || !host.keepalive) continue;
        if (now - host.keepalive_at < 8) continue;
        host.keepalive_at = now;
        const bool was_online = host.online;
        LanReply reply = client_call(host.host, host.port, "GET", "/lan/v1/auth/me", nullptr, host.token, 900);
        if (!reply.transport_ok) {
            host.online = false;
            if (host.last_error != reply.transport_error) {
                host.last_error = reply.transport_error;
                if (was_online) RM_LOG_WARN("lan", "远程设备断连：" + host.name + "（" + host.host + ":" +
                                                      std::to_string(host.port) + "）");
            }
            save_client();
            continue;
        }
        host.online = true;
        host.last_seen_at = now;
        if (reply.code == 0) {
            host.last_error.clear();
            if (reply.data.is_object()) {
                if (const json::Value* scope = reply.data.find("scope"); scope && scope->is_object()) {
                    host.scope_json = *scope;
                    host.scope = LanScope::from_json(*scope);
                }
                const std::string display = reply.data.get_string("display_name");
                if (!display.empty()) host.display_name = display;
            }
        } else if (reply.code == static_cast<int>(ErrorCode::Unauthorized) ||
                   reply.code == static_cast<int>(ErrorCode::DeviceOffline) ||
                   reply.code == static_cast<int>(ErrorCode::LanAccountDisabled)) {
            host.authenticated = false;
            host.token.clear();
            host.last_error = reply.message.empty() ? "登录已失效，请重新登录" : reply.message;
            RM_LOG_WARN("lan", "远程设备会话失效：" + host.name + "：" + host.last_error);
        } else {
            host.last_error = reply.message;
        }
        save_client();
    }
}

void LanService::step_client_downloads() {
    const long long now = lan_now_seconds();
    for (auto& job : downloads_) {
        if (job.state != "queued" && job.state != "downloading") continue;
        LanClientHost* host = mutable_host(job.host_id);
        auto fail = [&](const std::string& message) {
            job.state = "failed";
            job.error = message;
            job.updated_at = now;
            std::error_code ec;
            std::filesystem::remove(client_download_dir() / (job.id + "_" + job.filename), ec);
            save_client();
            RM_LOG_WARN("lan", "远程下载失败：" + job.title + "：" + message);
        };
        if (host == nullptr) {
            fail("远程设备已移除，下载中断");
            return;
        }
        if (host->token.empty()) {
            fail("未登录该设备的局域网账号，下载中断");
            return;
        }
        std::error_code ec;
        std::filesystem::create_directories(client_download_dir(), ec);
        if (ec) {
            fail("无法创建下载临时目录：" + ec.message());
            return;
        }
        // 临时文件保留目标扩展名（导入器按扩展名识别音频容器）
        const std::filesystem::path part = client_download_dir() / (job.id + "_" + job.filename);
        const std::string url = "http://" + host->host + ":" + std::to_string(host->port) + "/lan/v1/library/" +
                                url_encode_component(job.sha) + "/download?token=" + url_encode_component(host->token);
        long long received = job.received;
        long long total = job.total;
        std::string error;
        const bool ok = http_fetch_file(url, part, &received, &total, &error, 2 * 1024 * 1024);
        job.received = received > 0 ? received : 0;
        if (total > 0 || (total == 0 && job.total <= 0)) job.total = total;
        job.updated_at = now;
        if (!ok) {
            host->online = true;   // 有响应但下载失败：区分服务端错误与断连
            std::string message = error.empty() ? std::string("远程设备返回错误") : error;
            if (message.find("HTTP 403") != std::string::npos) {
                message += "（权限不足：当前账号未开放曲目下载，或登录已失效）";
            } else if (message.find("HTTP 401") != std::string::npos) {
                message += "（未授权访问：登录已失效，请重新登录该设备）";
            } else if (message.find("HTTP 404") != std::string::npos) {
                message += "（曲目文件不存在，可能已被主机移除）";
            } else if (message.find("HTTP 5") != std::string::npos) {
                message += "（主机处理下载失败，请稍后重试）";
            }
            fail("下载失败：" + message);
            return;
        }
        host->online = true;
        host->last_seen_at = now;
        const bool complete = job.total > 0 ? job.received >= job.total : (job.total < 0 && job.received > 0);
        if (!complete) {
            job.state = "downloading";
            save_client();
            return;   // 每轮只推进一片，避免长下载阻塞核心线程
        }
        job.state = "importing";
        save_client();
        if (!import_file_) {
            fail("已下载完成，但本机导入模块未装配");
            return;
        }
        const Status imported = import_file_(part.u8string(), job.filename);
        if (!imported.ok()) {
            fail("下载完成但导入本机曲库失败：" + imported.message);
            return;
        }
        job.state = "done";
        job.error.clear();
        job.updated_at = lan_now_seconds();
        std::filesystem::remove(part, ec);
        save_client();
        RM_LOG_INFO("lan", "远程下载完成并已导入曲库：" + job.title + "（" + job.filename + "）");
        return;   // 每轮最多完成一个任务
    }
}

// ---------------------------------------------------------------- UDP 自动发现实现

std::string LanService::discovery_server_name() const {
    if (!config_.server_name.empty()) return config_.server_name;
    const std::string host = local_host_name();
    return host.empty() ? std::string("Rad Music 主机") : host;
}

void LanService::close_discovery_socket() {
    if (discovery_socket_ < 0) return;
    close_discovery_handle(discovery_handle(discovery_socket_));
    discovery_socket_ = -1;
}

void LanService::ensure_discovery_socket() {
    if (discovery_port_ == 0) return;
    if (discovery_socket_ >= 0) return;
    const long long now_ms = lan_now_ms();
    if (now_ms < discovery_next_open_ms_) return;
    if (!ensure_lan_winsock()) {
        discovery_next_open_ms_ = now_ms + 30000;
        return;
    }
    discovery_socket_t socket = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (socket == kInvalidDiscoverySocket) {
        discovery_next_open_ms_ = now_ms + 10000;
        return;
    }
    int enable = 1;
    ::setsockopt(socket, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&enable), sizeof(enable));
    ::setsockopt(socket, SOL_SOCKET, SO_BROADCAST, reinterpret_cast<const char*>(&enable), sizeof(enable));
#ifdef _WIN32
    u_long nonblocking = 1;
    ::ioctlsocket(socket, FIONBIO, &nonblocking);
#else
    const int flags = ::fcntl(socket, F_GETFL, 0);
    if (flags >= 0) ::fcntl(socket, F_SETFL, flags | O_NONBLOCK);
#endif
    sockaddr_in address;
    std::memset(&address, 0, sizeof(address));
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_ANY);
    address.sin_port = htons(discovery_port_);
    if (::bind(socket, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
        if (!discovery_bind_warned_) {
            discovery_bind_warned_ = true;
            RM_LOG_WARN("lan", "UDP 自动发现端口 " + std::to_string(discovery_port_) +
                                  " 绑定失败（自动发现暂不可用，不影响局域网开放）");
        }
        close_discovery_handle(socket);
        discovery_next_open_ms_ = now_ms + 30000;
        return;
    }
    discovery_socket_ = discovery_handle_value(socket);
    discovery_bind_warned_ = false;
    discovery_next_open_ms_ = 0;
}

void LanService::send_discovery_packet(const std::string& payload, const std::string& dest_ip, uint16_t dest_port) {
    if (discovery_socket_ < 0 || payload.empty() || dest_port == 0) return;
    sockaddr_in target;
    std::memset(&target, 0, sizeof(target));
    target.sin_family = AF_INET;
    target.sin_port = htons(dest_port);
    if (::inet_pton(AF_INET, dest_ip.c_str(), &target.sin_addr) != 1) return;
    ::sendto(discovery_handle(discovery_socket_), payload.data(), static_cast<int>(payload.size()), 0,
             reinterpret_cast<sockaddr*>(&target), sizeof(target));
}

void LanService::send_discovery_broadcast(const std::string& payload) {
    if (discovery_socket_ < 0) return;
    const auto targets = discovery_broadcast_targets(LanService::local_ipv4_addresses());
    for (const auto& ip : targets) send_discovery_packet(payload, ip, discovery_port_);
}

void LanService::send_discovery_beacon(const std::string& dest_ip, uint16_t dest_port) {
    const uint16_t port = bound_port();
    if (port == 0) return;
    const std::string payload = build_discovery_beacon(client_device_id_, discovery_server_name(), port,
                                                       config_.guest_enabled);
    send_discovery_packet(payload, dest_ip, dest_port);
}

void LanService::send_discovery_probe() {
    send_discovery_broadcast(std::string(kDiscoveryProbe));
}

void LanService::discover_now() {
    if (discovery_port_ == 0) return;
    ensure_discovery_socket();
    if (discovery_socket_ < 0) return;
    discovery_last_probe_ms_ = lan_now_ms();
    send_discovery_probe();
}

void LanService::handle_discovery_beacon(const json::Value& beacon, const std::string& from_ip, long long now_ms) {
    const std::string id = beacon.get_string("id");
    const long long port_value = beacon.get_int("port", 0);
    if (id.empty() || id == client_device_id_ || port_value < 1 || port_value > 65535 || from_ip.empty()) return;
    const uint16_t port = static_cast<uint16_t>(port_value);
    const std::string name = trim_text(beacon.get_string("name"));
    const bool guest = beacon.get_bool("guest", false);

    LanClientHost* match = nullptr;
    for (auto& host : hosts_) {
        if (!host.remote_id.empty() && host.remote_id == id) {
            match = &host;
            break;
        }
        if (host.remote_id.empty() && host.host == from_ip && host.port == port) {
            match = &host;
            break;
        }
    }
    if (match == nullptr) {
        if (!auto_discover_) return;
        const std::string addr_key = lower_text(from_ip) + ":" + std::to_string(port);
        if (ignored_discovered_.count(addr_key) || ignored_discovered_.count("id:" + lower_text(id))) return;
        LanClientHost entry;
        entry.id = "host_" + random_hex(6);
        entry.name = name.empty() ? (from_ip + ":" + std::to_string(port)) : name;
        if (entry.name.size() > 60) entry.name.resize(60);
        entry.host = from_ip;
        entry.port = port;
        entry.remote_id = id;
        entry.auto_discovered = true;
        entry.remote_name = name;
        entry.online = true;
        entry.added_at = lan_now_seconds();
        entry.last_seen_at = entry.added_at;
        hosts_.push_back(entry);
        save_client();
        RM_LOG_INFO("lan", "局域网自动发现主机：" + entry.name + "（" + from_ip + ":" + std::to_string(port) + "）");
        match = &hosts_.back();
    } else {
        bool changed = false;
        if (match->remote_id != id) {
            match->remote_id = id;
            changed = true;
        }
        if (match->remote_id == id) {
            // 自动发现的主机 / 手动填 IP 的主机：对方换了地址或端口时跟着更新；填主机名的保持不动
            if ((match->auto_discovered || valid_ipv4(match->host)) && match->host != from_ip) {
                match->host = from_ip;
                changed = true;
            }
            if (match->port != port) {
                match->port = port;
                changed = true;
            }
        }
        if (!name.empty() && match->remote_name != name) {
            match->remote_name = name;
            if (match->auto_discovered) match->name = name.size() > 60 ? name.substr(0, 60) : name;
            changed = true;
        }
        if (!match->online) {
            match->online = true;
            match->last_error.clear();
            changed = true;
        }
        if (changed) save_client();
    }
    host_beacon_ms_[match->id] = now_ms;
    host_beacon_guest_[match->id] = guest;
}

void LanService::handle_discovery_packet(const std::string& packet, const std::string& from_ip, uint16_t from_port,
                                         long long now_ms) {
    if (packet.rfind(kDiscoveryProbe, 0) == 0) {
        // 有客户端在找主机：当前开了局域网开放就立即单播回一个信标（比等周期广播快）
        const uint16_t port = bound_port();
        if (port == 0 || from_ip.empty() || from_port == 0) return;
        const std::string payload = build_discovery_beacon(client_device_id_, discovery_server_name(), port,
                                                           config_.guest_enabled);
        send_discovery_packet(payload, from_ip, from_port);
        return;
    }
    const std::string prefix(kDiscoveryBeaconPrefix);
    if (packet.compare(0, prefix.size(), prefix) == 0) {
        json::ParseError error;
        const json::Value beacon = json::Value::parse(packet.substr(prefix.size()), &error);
        if (!beacon.is_object()) return;
        handle_discovery_beacon(beacon, from_ip, now_ms);
    }
}

void LanService::step_auto_discovery(long long now_sec, long long now_ms) {
    for (auto& host : hosts_) {
        if (!host.auto_discovered || host.authenticated) continue;
        const auto beacon_it = host_beacon_ms_.find(host.id);
        if (beacon_it == host_beacon_ms_.end()) continue;
        if (now_ms - beacon_it->second > 12000) {
            if (host.online) {
                host.online = false;
                host.last_error = "设备已停止广播（可能离线或关闭了局域网开放）";
                save_client();
                RM_LOG_WARN("lan", "自动发现的主机已离线：" + host.name + "（" + host.host + ":" +
                                       std::to_string(host.port) + "）");
            }
            continue;
        }
        if (!host.online) {
            host.online = true;
            save_client();
        }
        const auto guest_it = host_beacon_guest_.find(host.id);
        if (guest_it == host_beacon_guest_.end() || !guest_it->second) continue;
        const auto retry_it = host_auth_retry_ms_.find(host.id);
        if (retry_it != host_auth_retry_ms_.end() && now_ms < retry_it->second) continue;

        json::Value body = json::Value::object();
        const LanReply reply = client_call(host.host, host.port, "POST", "/lan/v1/auth/guest", &body, "", 1500);
        if (reply.transport_ok && reply.code == 0) {
            const std::string token = reply.data.get_string("token");
            if (!token.empty()) {
                host.token = token;
                const json::Value& account = reply.data.get("account");
                host.account_id = account.is_object() ? account.get_string("id") : std::string();
                host.username = account.is_object() ? account.get_string("username") : std::string();
                host.display_name = account.is_object() ? account.get_string("display_name") : std::string();
                host.guest = account.is_object() && account.get_bool("guest", false);
                if (const json::Value* scope = reply.data.find("scope"); scope && scope->is_object()) {
                    host.scope_json = *scope;
                    host.scope = LanScope::from_json(*scope);
                }
                const json::Value& info = reply.data.get("info");
                if (info.is_object() && info.contains("name")) host.remote_name = info.get_string("name");
                host.authenticated = true;
                host.online = true;
                host.last_error.clear();
                host.last_connected_at = now_sec;
                host.last_seen_at = now_sec;
                host.keepalive_at = 0;
                host_auth_retry_ms_.erase(host.id);
                save_client();
                RM_LOG_INFO("lan", "已自动以访客身份连接局域网主机：" + host.name + "（" + host.host + ":" +
                                       std::to_string(host.port) + "）");
                continue;
            }
        }
        const long long backoff_ms = reply.transport_ok ? 60000 : 4000;
        host_auth_retry_ms_[host.id] = now_ms + backoff_ms;
        const std::string message =
            reply.transport_ok ? (reply.message.empty() ? std::string("访客登录被拒绝") : reply.message)
                               : reply.transport_error;
        if (!reply.transport_ok) host.online = false;
        if (host.last_error != message) {
            host.last_error = message;
            save_client();
        }
    }
}

void LanService::poll_discovery(long long now_ms) {
    if (discovery_port_ == 0) return;
    ensure_discovery_socket();
    if (discovery_socket_ < 0) return;
    const discovery_socket_t socket = discovery_handle(discovery_socket_);
    for (int i = 0; i < 32; ++i) {
        char buffer[1400];
        sockaddr_in from;
        socklen_t from_len = sizeof(from);
        const int received = static_cast<int>(::recvfrom(socket, buffer, sizeof(buffer) - 1, 0,
                                                         reinterpret_cast<sockaddr*>(&from), &from_len));
        if (received <= 0) break;
        char ip_text[64] = {0};
        if (::inet_ntop(AF_INET, &from.sin_addr, ip_text, sizeof(ip_text)) == nullptr) continue;
        handle_discovery_packet(std::string(buffer, static_cast<size_t>(received)), ip_text, ntohs(from.sin_port),
                                now_ms);
    }
    if (bound_port() != 0 && now_ms - discovery_last_beacon_ms_ >= 2000) {
        discovery_last_beacon_ms_ = now_ms;
        const std::string payload = build_discovery_beacon(client_device_id_, discovery_server_name(), bound_port(),
                                                           config_.guest_enabled);
        send_discovery_broadcast(payload);
    }
    if (auto_discover_ && now_ms - discovery_last_probe_ms_ >= 4000) {
        discovery_last_probe_ms_ = now_ms;
        send_discovery_probe();
    }
    step_auto_discovery(lan_now_seconds(), now_ms);
}

void LanService::step() {
    const long long now = lan_now_seconds();
    // 1) 设备心跳超时 → 判定断连（记录事件 + 日志）
    std::vector<std::string> stale;
    for (const auto& kv : devices_) {
        if (kv.second.online && now - kv.second.last_seen > kDeviceOnlineWindowSec) stale.push_back(kv.first);
    }
    for (const auto& device_id : stale) {
        mark_device_offline(device_id, "设备超过 " + std::to_string(kDeviceOnlineWindowSec) +
                                           " 秒无请求，心跳超时，判定为设备断连",
                            false);
    }
    // 2) 过期会话清理
    for (auto it = sessions_.begin(); it != sessions_.end();) {
        if (now - it->second.last_seen > kSessionTtlSec) it = sessions_.erase(it);
        else ++it;
    }
    // 3) 客户端心跳与远程下载
    step_client_keepalive(now);
    step_client_downloads();
    // 4) 局域网自动发现（UDP 探测 / 信标 / 自动访客登录）
    poll_discovery(lan_now_ms());
}

}  // namespace radmusic
