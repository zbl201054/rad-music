#include "radmusic/remote_source.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <string>
#include <utility>
#include <vector>

#include "radmusic/accounts.hpp"
#include "radmusic/crypto.hpp"
#include "radmusic/groupkey.hpp"
#include "radmusic/http.hpp"
#include "radmusic/log.hpp"
#include "radmusic/model.hpp"
#include "radmusic/quality.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <cwctype>
#endif

namespace radmusic {
namespace {

// pluginapi 转发钩子（宿主启动时装配；未装配时全部走 endpoint 直连）
PluginDispatchHook& dispatch_hook() {
    static PluginDispatchHook hook;
    return hook;
}

// 歌单 / 专辑 / 歌手这类 op 会把整份集合抓回来（上千首还要按 id 分批补详情），
// 用搜索用的 15 秒超时必然失败，单列一个宽松上限（宿主单线程，导入期间会阻塞，属预期）。
constexpr int kHeavyOpTimeoutMs = 180000;

// 把插件返回的业务错误码直接映射成宿主错误码（插件与宿主共用 Readme 第 3 节错误码）
Status status_from_code(int64_t code, const std::string& message) {
    if (code == 0) return Status::success();
    if (code >= 1001 && code <= 1032) return Status(static_cast<ErrorCode>(code), message);
    return Status(ErrorCode::RequestFailed, message.empty() ? "插件请求失败" : message);
}

// 从原始 HTTP 响应里取出状态码与 body
bool split_http_response(const std::string& raw, int* status, std::string* body) {
    const size_t header_end = raw.find("\r\n\r\n");
    if (header_end == std::string::npos) return false;
    const std::string head = raw.substr(0, header_end);
    const size_t first_space = head.find(' ');
    if (first_space == std::string::npos) return false;
    const size_t code_begin = first_space + 1;
    int value = 0;
    for (size_t i = code_begin; i < head.size() && head[i] >= '0' && head[i] <= '9'; ++i) {
        value = value * 10 + (head[i] - '0');
    }
    if (value == 0) return false;
    if (status) *status = value;
    if (body) *body = raw.substr(header_end + 4);
    return true;
}

class RemoteSourcePlugin : public ISourcePlugin {
public:
    explicit RemoteSourcePlugin(RemoteSourceOptions options) : options_(std::move(options)) {
        // 以大清单为底（含 icon / access / settings / dir），再用旧的单字段兜底，
        // 保证 make_remote_source({platforms...}) 这种老调用方式仍然可用。
        if (!options_.manifest.id.empty() || !options_.manifest.pakagename.empty()) {
            manifest_ = options_.manifest;
        }
        if (manifest_.id.empty()) manifest_.id = options_.id;
        if (manifest_.pakagename.empty()) manifest_.pakagename = manifest_.id;
        if (manifest_.id.empty()) manifest_.id = manifest_.pakagename;
        if (manifest_.name.empty()) manifest_.name = options_.name;
        manifest_.type = PluginType::Source;
        if (manifest_.platforms.empty()) manifest_.platforms = options_.platforms;
        if (manifest_.capabilities.empty()) manifest_.capabilities = options_.capabilities;
        if (manifest_.quality_levels.empty()) manifest_.quality_levels = options_.quality_levels;
        if (manifest_.permissions.empty()) manifest_.permissions = {"network", "account"};
        if (manifest_.transport.empty()) manifest_.transport = "http";
        if (manifest_.endpoint.empty()) manifest_.endpoint = options_.endpoint;
        if (manifest_.version.empty()) manifest_.version = options_.version;
        if (!options_.settings_schema.present() ? false : !manifest_.settings_schema.present()) {
            manifest_.settings_schema = options_.settings_schema;
        }
        if (manifest_.capabilities.empty()) {
            manifest_.capabilities = {"search", "get_song", "get_url", "get_qualities", "get_lyric"};
        }
    }

    const PluginManifest& manifest() const override { return manifest_; }
    std::vector<std::string> platforms() const override { return manifest_.platforms; }
    bool supports(std::string_view version) const override { return version.empty() || version == "1.0.0"; }
    std::vector<std::string> ops() const override { return manifest_.capabilities; }
    std::vector<QualityLevelSpec> quality_levels() const override { return manifest_.quality_levels; }

    Result<BaseInfo> resolve(std::string_view item_id) override {
        json::Value params = json::Value::object();
        params.set("id", std::string(item_id));
        auto reply = call("get_song", params);
        if (!reply.ok()) return Result<BaseInfo>(reply.status());
        json::Value song = reply.value();
        if (song.is_object() && song.find("song")) song = song.get("song");
        if (!song.is_object()) {
            return Result<BaseInfo>::failure(ErrorCode::InvalidMetadata, "插件 get_song 返回格式不正确");
        }
        return Result<BaseInfo>::success(base_from_json(song, std::string(item_id)));
    }

    Result<SearchItem> search(std::string_view keyword, const json::Value& options) override {
        auto items = search_all(keyword, options);
        if (!items.ok()) return Result<SearchItem>(items.status());
        if (items.value().empty()) return Result<SearchItem>::success(SearchItem{});
        SearchItem first = items.value().front();
        return Result<SearchItem>::success(std::move(first));
    }

    Result<std::vector<SearchItem>> search_all(std::string_view keyword, const json::Value& options) override {
        json::Value params = json::Value::object();
        params.set("keyword", std::string(keyword));
        params.set("page", static_cast<long long>(options.get_int("page", 1)));
        params.set("page_size", static_cast<long long>(options.get_int("page_size", 20)));
        params.set("type", options.get_string("type", "song"));
        auto reply = call("search", params);
        if (!reply.ok()) return Result<std::vector<SearchItem>>(reply.status());

        const json::Value& data = reply.value();
        const json::Value* items = &data;
        if (data.is_object()) {
            if (const json::Value* found = data.find("items")) items = found;
            else if (const json::Value* found = data.find("songs")) items = found;
            else if (const json::Value* found = data.find("results")) items = found;
        }
        if (!items->is_array()) {
            return Result<std::vector<SearchItem>>::failure(ErrorCode::InvalidMetadata,
                                                            "插件 search 返回格式不正确（需要 items 数组）");
        }
        std::vector<SearchItem> out;
        out.reserve(items->as_array().size());
        for (const json::Value& raw : items->as_array()) {
            out.push_back(search_item_from_json(raw));
        }
        return Result<std::vector<SearchItem>>::success(std::move(out));
    }

    Result<std::string> open(std::string_view item_id) override {
        json::Value params = json::Value::object();
        params.set("id", std::string(item_id));
        auto reply = call("get_url", params);
        if (!reply.ok()) return Result<std::string>(reply.status());
        const json::Value& value = reply.value();
        std::string url;
        if (value.is_string()) {
            url = value.as_string();
        } else if (value.is_object()) {
            url = value.get_string("url", value.get_string("location"));
        }
        if (url.empty()) return Result<std::string>::failure(ErrorCode::PlatformError, "插件未返回播放地址");
        return Result<std::string>::success(url);
    }

    Result<json::Value> request(std::string_view op, const json::Value& params) override {
        auto reply = call(op, params);
        if (!reply.ok()) return reply;
        json::Value value = reply.value();
        if (op == "get_qualities" && value.is_object()) {
            if (const json::Value* list = value.find("qualities"); list && list->is_array()) return *list;
        }
        return Result<json::Value>::success(std::move(value));
    }

    Result<std::vector<Quality>> qualities(std::string_view item_id) override {
        json::Value params = json::Value::object();
        params.set("id", std::string(item_id));
        auto reply = request("get_qualities", params);
        if (!reply.ok()) return Result<std::vector<Quality>>(reply.status());
        std::vector<Quality> out;
        const json::Value& value = reply.value();
        if (value.is_array()) {
            for (const json::Value& item : value.as_array()) out.push_back(Quality::from_json(item));
        }
        return Result<std::vector<Quality>>::success(std::move(out));
    }

    // 一次 JSON-RPC 调用，返回插件回包里的 data
    Result<json::Value> call(std::string_view op, const json::Value& params) {
        // 歌单 / 专辑这类「一把抓全量」的 op 天然慢（上千首要分批补详情），
        // 沿用 15 秒的搜索超时会被截断成「插件请求失败」，所以单独放宽。
        int timeout_ms = options_.timeout_ms;
        if (op == "get_playlist" || op == "get_album" || op == "get_artist") {
            if (timeout_ms < kHeavyOpTimeoutMs) timeout_ms = kHeavyOpTimeoutMs;
        }
        return plugin_request(options_.id, options_.endpoint, op, params, timeout_ms, start_hint());
    }

    std::string start_hint() const {
        return "python plugins/" + (manifest_.platforms.empty() ? std::string("plugin") : manifest_.platforms.front()) +
               "/main.py";
    }

    BaseInfo base_from_json(const json::Value& value, const std::string& fallback_id) {
        BaseInfo base = BaseInfo::from_json(value);
        if (base.platform.empty() && !manifest_.platforms.empty()) base.platform = manifest_.platforms.front();
        if (base.item_id.empty()) base.item_id = fallback_id;
        if (base.name.empty()) base.name = fallback_id;
        if (base.version.empty()) base.version = options_.version;
        if (base.sha.empty()) base.sha = crypto::sha256_hex(base.platform + ":" + base.item_id);
        base.secret = 0;
        if (base.location.rfind("http://", 0) != 0 && base.location.rfind("https://", 0) != 0) {
            base.location = "http://plugin.invalid/" + base.platform + "/" + base.item_id;
        }
        return base;
    }

    SearchItem search_item_from_json(const json::Value& raw) {
        SearchItem item;
        if (!raw.is_object()) return item;
        item.title = raw.get_string("name", raw.get_string("title"));
        if (const json::Value* artists = raw.find("artists"); artists && artists->is_array()) {
            for (const json::Value& artist : artists->as_array()) item.artists.push_back(artist.as_string());
        } else if (const json::Value* artist = raw.find("artist"); artist && artist->is_string()) {
            item.artists.push_back(artist->as_string());
        }
        item.album = raw.get_string("album");
        if (const json::Value* seconds = raw.find("duration_seconds"); seconds && seconds->is_number()) {
            item.duration_seconds = static_cast<int>(seconds->as_double());
        } else if (const json::Value* duration = raw.find("duration"); duration && duration->is_number()) {
            const double value = duration->as_double();
            item.duration_seconds = static_cast<int>(value > 1000.0 ? std::lround(value / 1000.0) : std::lround(value));
        }

        const std::string platform = manifest_.platforms.empty() ? manifest_.id : manifest_.platforms.front();
        std::string item_id = raw.get_string("id", raw.get_string("item_id"));
        if (item_id.empty()) return item;

        SourceEntry entry;
        entry.platform = platform;
        entry.item_id = item_id;
        entry.available = raw.get_bool("available", true);
        entry.reason = raw.get_string("reason");
        if (const json::Value* qualities = raw.find("qualities"); qualities && qualities->is_array()) {
            for (const json::Value& quality_json : qualities->as_array()) {
                Quality quality = Quality::from_json(quality_json);
                if (quality.is_known()) entry.qualities.push_back(quality);
            }
        }
        if (!entry.qualities.empty()) {
            entry.quality = entry.qualities.front();
            for (const Quality& candidate : entry.qualities) {
                if (entry.quality < candidate) entry.quality = candidate;
            }
        }

        entry.base = base_from_json(raw, item_id);
        entry.base.name = item.title.empty() ? entry.base.name : item.title;
        entry.base.author = item.artists.empty() ? entry.base.author : item.artists.front();
        entry.base.album = item.album;
        entry.base.duration_seconds = item.duration_seconds;
        if (entry.base.pic.empty()) entry.base.pic = raw.get_string("pic");
        entry.base.quality = entry.quality;

        item.group_key = group_key(item.title, item.artists.empty() ? std::string() : item.artists.front(),
                                   item.duration_seconds);
        item.folded = true;
        item.best_source = platform;
        item.sources.push_back(std::move(entry));
        if (item.group_key.empty()) item.group_key = item_id;
        return item;
    }

    RemoteSourceOptions options_;
    PluginManifest manifest_;
};

}  // namespace

bool parse_endpoint(const std::string& endpoint, std::string* host, uint16_t* port, std::string* path_prefix) {
    const std::string prefix = "http://";
    if (endpoint.rfind(prefix, 0) != 0) return false;
    std::string rest = endpoint.substr(prefix.size());
    std::string path;
    const size_t slash = rest.find('/');
    if (slash != std::string::npos) {
        path = rest.substr(slash);
        rest = rest.substr(0, slash);
        while (!path.empty() && path.back() == '/') path.pop_back();
    }
    std::string host_part = rest;
    uint16_t port_part = 80;
    const size_t colon = rest.rfind(':');
    if (colon != std::string::npos) {
        host_part = rest.substr(0, colon);
        const int parsed = std::atoi(rest.substr(colon + 1).c_str());
        if (parsed <= 0 || parsed > 65535) return false;
        port_part = static_cast<uint16_t>(parsed);
    }
    if (host_part.empty()) return false;
    if (host) *host = host_part;
    if (port) *port = port_part;
    if (path_prefix) *path_prefix = path;
    return true;
}

// 通用的一次插件 JSON-RPC 调用（播放源插件与功能插件共用同一套协议）：
//   POST <endpoint>/request  {"op": ..., "params": {...}}  →  {"code": 0, "data": {...}}
// start_hint 只在「插件进程没起来」时拼进错误文案，告诉用户该手动启动哪个脚本。
Result<json::Value> remote_plugin_call(const std::string& endpoint, std::string_view op,
                                       const json::Value& params, int timeout_ms,
                                       const std::string& start_hint) {
    std::string host;
    uint16_t port = 80;
    std::string prefix;
    if (!parse_endpoint(endpoint, &host, &port, &prefix)) {
        return Result<json::Value>::failure(ErrorCode::PluginDisabled, "插件 endpoint 不合法: " + endpoint);
    }
    json::Value request = json::Value::object();
    request.set("op", std::string(op));
    request.set("params", params);
    const std::string body = request.dump();
    std::string raw = "POST " + prefix + "/request HTTP/1.1\r\n";
    raw += "Host: " + host + ":" + std::to_string(port) + "\r\n";
    raw += "Content-Type: application/json; charset=utf-8\r\n";
    raw += "Content-Length: " + std::to_string(body.size()) + "\r\n";
    raw += "Connection: close\r\n\r\n";
    raw += body;

    auto response = http_roundtrip(host, port, raw, timeout_ms);
    if (!response.ok()) {
        std::string message = "插件进程未响应（" + endpoint + "）";
        if (!start_hint.empty()) message += "。请先启动插件：" + start_hint;
        return Result<json::Value>::failure(ErrorCode::PluginDisabled, message);
    }
    int http_status = 0;
    std::string payload;
    if (!split_http_response(response.value(), &http_status, &payload)) {
        return Result<json::Value>::failure(ErrorCode::RequestFailed, "插件返回的 HTTP 响应无法解析");
    }
    if (http_status != 200) {
        return Result<json::Value>::failure(ErrorCode::RequestFailed,
                                            "插件返回 HTTP " + std::to_string(http_status));
    }
    json::Value reply = json::Value::parse(payload);
    if (reply.is_null()) {
        return Result<json::Value>::failure(ErrorCode::RequestFailed, "插件返回的不是合法 JSON");
    }
    const int64_t code = reply.get_int("code", 0);
    const std::string message = reply.get_string("message");
    if (code != 0) {
        Status status = status_from_code(
            code, message.empty() ? ("插件请求失败: " + std::string(op)) : message);
        if (status.code == ErrorCode::PluginDisabled) status.message += "（" + endpoint + "）";
        return Result<json::Value>(status);
    }
    if (const json::Value* data = reply.find("data")) return Result<json::Value>::success(*data);
    return Result<json::Value>::success(json::Value::object());
}

bool remote_source_ping(const std::string& endpoint, int timeout_ms) {
    std::string host;
    uint16_t port = 80;
    std::string prefix;
    if (!parse_endpoint(endpoint, &host, &port, &prefix)) return false;
    const std::string raw = "GET " + prefix + "/health HTTP/1.1\r\nHost: " + host + ":" + std::to_string(port) +
                            "\r\nConnection: close\r\n\r\n";
    auto response = http_roundtrip(host, port, raw, timeout_ms);
    if (!response.ok()) return false;
    int status = 0;
    return split_http_response(response.value(), &status, nullptr) && status == 200;
}

void set_plugin_dispatch_hook(PluginDispatchHook hook) { dispatch_hook() = std::move(hook); }

namespace {
thread_local bool g_plugin_account_bypass = false;
}
bool plugin_account_bypass() { return g_plugin_account_bypass; }
void set_plugin_account_bypass(bool bypass) { g_plugin_account_bypass = bypass; }

Result<json::Value> plugin_request(const std::string& pakagename, const std::string& endpoint,
                                   std::string_view op, const json::Value& params, int timeout_ms,
                                   const std::string& start_hint) {
    // 宿主账户系统：把当前本地账户选中的插件账户凭据通过 params._host_account 下发给插件，
    // 插件不再自己保存 Cookie / Token（宿主托管模式）。未装配账户系统时原样透传。
    json::Value forwarded_params = params;
    if (!g_plugin_account_bypass) {
        if (AccountStore* store = account_store(); store != nullptr) {
            forwarded_params = store->augment_plugin_params(pakagename, op, params);
        }
    }
    // 优先走 pluginapi（插件注册了会话就说明它是新协议插件）；
    // 插件没注册（旧插件 / 进程刚起来还没注册）时退回 endpoint 直连。
    if (auto hook = dispatch_hook(); hook && !pakagename.empty()) {
        auto forwarded = hook(pakagename, op, forwarded_params, timeout_ms);
        if (forwarded.status().code != ErrorCode::NotReady) return forwarded;
    }
    return remote_plugin_call(endpoint, op, forwarded_params, timeout_ms, start_hint);
}

std::shared_ptr<ISourcePlugin> make_remote_source(RemoteSourceOptions options) {
    if (options.platforms.empty()) return nullptr;
    return std::make_shared<RemoteSourcePlugin>(std::move(options));
}

#ifdef _WIN32
namespace {
std::wstring widen_utf8(const std::string& text) {
    if (text.empty()) return std::wstring();
    const int size = MultiByteToWideChar(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()), nullptr, 0);
    if (size <= 0) return std::wstring();
    std::wstring out(static_cast<size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()), out.data(), size);
    return out;
}

std::wstring quote_arg(const std::wstring& arg) {
    if (arg.find_first_of(L" \t\"") == std::wstring::npos) return arg;
    std::wstring out = L"\"";
    for (const wchar_t ch : arg) {
        if (ch == L'"') {
            out += L"\\\"";
        } else {
            out += ch;
        }
    }
    out += L"\"";
    return out;
}
}  // namespace
#endif

// ---------------------------------------------------------------- 插件进程记账
//
// 宿主主线程单线程推进，插件只在「启动时拉起」和「退出时收尾」两处碰到，不需要锁。
namespace {
#ifdef _WIN32
struct PluginChild {
    HANDLE process = nullptr;
    unsigned long pid = 0;
    std::string command;
    std::string endpoint;  // 退出时先礼貌通知（POST /shutdown），叫不动再硬杀
};
#else
struct PluginChild {
    int pid = 0;
    std::string command;
    std::string endpoint;
};
#endif

// 宿主拉起的插件进程
std::vector<PluginChild>& plugin_children() {
    static std::vector<PluginChild> children;
    return children;
}

// 启动时「认领」的插件：进程不是我们拉起的，只能请求它自己退出
std::vector<std::string>& adopted_plugins() {
    static std::vector<std::string> endpoints;
    return endpoints;
}

bool request_plugin_exit(const std::string& endpoint, int timeout_ms) {
    std::string host;
    uint16_t port = 80;
    std::string prefix;
    if (!parse_endpoint(endpoint, &host, &port, &prefix)) return false;
    const std::string body = "{}";
    const std::string raw = "POST " + prefix + "/shutdown HTTP/1.1\r\nHost: " + host + ":" +
                            std::to_string(port) + "\r\nContent-Type: application/json\r\nContent-Length: " +
                            std::to_string(body.size()) + "\r\nConnection: close\r\n\r\n" + body;
    auto response = http_roundtrip(host, port, raw, timeout_ms);
    if (!response.ok()) return false;
    int status = 0;
    return split_http_response(response.value(), &status, nullptr) && status == 200;
}
}  // namespace

bool spawn_plugin_process(const std::vector<std::string>& command, const std::string& cwd,
                          const std::string& endpoint,
                          const std::vector<std::pair<std::string, std::string>>& env,
                          const std::string& log_dir) {
    if (command.empty()) return false;
#ifdef _WIN32
    std::wstring line;
    for (size_t i = 0; i < command.size(); ++i) {
        if (i > 0) line += L' ';
        line += quote_arg(widen_utf8(command[i]));
    }
    std::wstring workdir = widen_utf8(cwd);

    // 环境变量：以当前进程环境为底，叠加 pluginapi 下发的键（大小写不敏感，后者覆盖前者）
    std::wstring env_block;
    const wchar_t* env_pointer = nullptr;
    if (!env.empty()) {
        std::vector<std::pair<std::wstring, std::wstring>> vars;
        auto upsert = [&vars](const std::wstring& key, const std::wstring& value) {
            std::wstring upper = key;
            for (auto& ch : upper) ch = static_cast<wchar_t>(towupper(ch));
            for (auto& kv : vars) {
                if (kv.first == upper) {
                    kv.second = value;
                    return;
                }
            }
            vars.emplace_back(upper, value);
        };
        if (LPWCH current = GetEnvironmentStringsW()) {
            for (LPWCH p = current; *p;) {
                std::wstring entry(p);
                p += entry.size() + 1;
                const size_t eq = entry.find(L'=');
                // 跳过 "=C:=C://..." 这类特殊条目（以 = 开头）
                if (eq == std::wstring::npos || eq == 0) continue;
                upsert(entry.substr(0, eq), entry.substr(eq + 1));
            }
            FreeEnvironmentStringsW(current);
        }
        for (const auto& kv : env) upsert(widen_utf8(kv.first), widen_utf8(kv.second));
        // 环境块格式：KEY=VALUE\0 ... \0
        for (const auto& kv : vars) {
            std::wstring original_key = kv.first;
            // 复原键名大小写没有意义（Windows 环境变量本身不区分大小写），直接写大写
            env_block += original_key;
            env_block += L'=';
            env_block += kv.second;
            env_block += L'\0';
        }
        env_block += L'\0';
        env_pointer = env_block.c_str();
    }

    // 插件一律后台运行，不显示控制台窗口。
    // 坑：CREATE_NO_WINDOW 与 DETACHED_PROCESS 同时传时，前者会被系统直接忽略
    //（见 MSDN「Process Creation Flags」），python.exe 于是会闪出/常驻一个黑框。
    // 这里只用 CREATE_NO_WINDOW，再补 SW_HIDE，并把标准输入输出接到 NUL 与日志文件：
    // 子进程既不继承宿主控制台，也不会被系统补一个可见控制台。
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    std::vector<HANDLE> owned_handles;
    auto track = [&owned_handles](HANDLE handle) {
        if (handle != INVALID_HANDLE_VALUE && handle != nullptr) owned_handles.push_back(handle);
        return handle;
    };
    auto open_null = [&]() {
        return track(CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE,
                                 FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING,
                                 FILE_ATTRIBUTE_NORMAL, nullptr));
    };
    const std::wstring log_root = log_dir.empty() ? workdir : widen_utf8(log_dir);
    auto open_log = [&](const wchar_t* name) -> HANDLE {
        if (log_root.empty()) return INVALID_HANDLE_VALUE;
        std::error_code create_ec;
        std::filesystem::create_directories(std::filesystem::path(log_root), create_ec);
        std::wstring path = log_root;
        if (path.back() != L'\\' && path.back() != L'/') path += L'\\';
        path += name;
        // 插件自己的日志写 plugin.log，这里只接 Python 的 print / traceback，
        // 追加写、共享读，方便排障时不留一堆黑窗口。
        return track(CreateFileW(path.c_str(), FILE_APPEND_DATA,
                                 FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS,
                                 FILE_ATTRIBUTE_NORMAL, nullptr));
    };

    const HANDLE nul = open_null();
    HANDLE out = open_log(L"stdout.log");
    HANDLE err = open_log(L"stderr.log");
    // 日志建不出来（目录只读等）也不能退回继承宿主的控制台句柄
    if (out == INVALID_HANDLE_VALUE) out = nul;
    if (err == INVALID_HANDLE_VALUE) err = nul;

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE;
    const bool redirect = nul != INVALID_HANDLE_VALUE;
    if (redirect) {
        startup.dwFlags |= STARTF_USESTDHANDLES;
        startup.hStdInput = nul;
        startup.hStdOutput = out;
        startup.hStdError = err;
    }

    PROCESS_INFORMATION process{};
    DWORD flags = CREATE_NO_WINDOW;
    if (env_pointer != nullptr) flags |= CREATE_UNICODE_ENVIRONMENT;
    const BOOL ok = CreateProcessW(nullptr, line.data(), nullptr, nullptr,
                                   redirect ? TRUE : FALSE, flags, const_cast<wchar_t*>(env_pointer),
                                   workdir.empty() ? nullptr : workdir.c_str(), &startup, &process);
    const DWORD error = ok ? 0 : GetLastError();
    // 父进程这边已经不需要这些句柄了；子进程拿到的是自己的副本
    for (HANDLE handle : owned_handles) CloseHandle(handle);
    if (!ok) {
        RM_LOG_WARN("plugins", "拉起插件进程失败：CreateProcessW error=" + std::to_string(error) +
                                   "，command=" + command.front());
    }
    if (ok) {
        CloseHandle(process.hThread);
        // 句柄要留着（别立刻关）：宿主退出时靠它结束插件进程
        PluginChild child;
        child.process = process.hProcess;
        child.pid = static_cast<unsigned long>(process.dwProcessId);
        child.endpoint = endpoint;
        for (size_t i = 0; i < command.size(); ++i) {
            if (i > 0) child.command += ' ';
            child.command += command[i];
        }
        plugin_children().push_back(std::move(child));
        RM_LOG_INFO("plugins", "已拉起插件进程 pid=" + std::to_string(process.dwProcessId) + "：" + command.front());
    }
    return ok != FALSE;
#else
    (void)command;
    (void)cwd;
    (void)endpoint;
    return false;
#endif
}

void remember_adopted_plugin(const std::string& endpoint) {
    if (endpoint.empty()) return;
    auto& list = adopted_plugins();
    if (std::find(list.begin(), list.end(), endpoint) != list.end()) return;
    list.push_back(endpoint);
}

int live_plugin_processes() {
#ifdef _WIN32
    int alive = 0;
    for (const auto& child : plugin_children()) {
        if (child.process != nullptr && WaitForSingleObject(child.process, 0) == WAIT_TIMEOUT) ++alive;
    }
    return alive;
#else
    return 0;
#endif
}

void shutdown_plugin_processes(int grace_ms) {
    // 1) 先礼貌通知所有已知插件（认领来的 + 自己拉起的）：能自己收尾的会立刻退出，
    //    比硬杀干净（写完 cookie / 日志、放掉端口）。这个超时给得很短，不能在这里吃掉整个预算。
    constexpr int kExitRequestMs = 150;
    for (const auto& endpoint : adopted_plugins()) {
        if (request_plugin_exit(endpoint, kExitRequestMs)) {
            RM_LOG_INFO("plugins", "已请求插件退出：" + endpoint);
        }
    }
    adopted_plugins().clear();

    auto& children = plugin_children();
    for (const auto& child : children) {
        if (child.endpoint.empty()) continue;
        if (request_plugin_exit(child.endpoint, kExitRequestMs)) {
            RM_LOG_INFO("plugins", "已请求插件退出：" + child.endpoint);
        }
    }

    // 2) 统一等待：grace_ms 是总预算而不是每个进程的上限。
    //    以前是「每个进程各等 grace_ms」串行累加，3 个插件最坏要 4.5 秒，
    //    而桌面壳只等 1.5 秒就把宿主杀掉 → 后面那些插件没人管，变成孤儿 python.exe。
    const auto deadline = std::chrono::steady_clock::now() +
                          std::chrono::milliseconds(grace_ms > 0 ? grace_ms : 0);
    for (auto& child : children) {
#ifdef _WIN32
        if (child.process == nullptr) continue;
        bool exited = false;
        while (std::chrono::steady_clock::now() < deadline) {
            const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(
                                  deadline - std::chrono::steady_clock::now()).count();
            const DWORD slice = static_cast<DWORD>(left < 50 ? (left > 0 ? left : 1) : 50);
            if (WaitForSingleObject(child.process, slice) != WAIT_TIMEOUT) {
                exited = true;
                break;
            }
        }
        if (exited) {
            RM_LOG_INFO("plugins", "插件进程已自行退出 pid=" + std::to_string(child.pid));
        } else {
            TerminateProcess(child.process, 0);
            WaitForSingleObject(child.process, 500);
            RM_LOG_WARN("plugins", "已结束插件进程 pid=" + std::to_string(child.pid) + "：" + child.command);
        }
        CloseHandle(child.process);
        child.process = nullptr;
#endif
    }
    children.clear();
}

}  // namespace radmusic
