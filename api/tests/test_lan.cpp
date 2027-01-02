// 局域网开放（LAN）测试：配置与监听、账号 / 访客、访问范围、元数据与文件下载、
// 插件调用与记录、设备在线 / 断连 / 踢下线、独立端口隔离、客户端连接与远程下载
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#endif
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "radmusic/api.hpp"
#include "radmusic/cache.hpp"
#include "radmusic/crypto.hpp"
#include "radmusic/download.hpp"
#include "radmusic/engine.hpp"
#include "radmusic/http.hpp"
#include "radmusic/import.hpp"
#include "radmusic/lan.hpp"
#include "radmusic/plugin.hpp"
#include "radmusic/storage.hpp"
#include "test_framework.hpp"

using namespace radmusic;

namespace {

std::filesystem::path lan_fresh_root(const std::string& name) {
    const auto root = std::filesystem::path("build") / "tmp_lan" / name;
    std::error_code ec;
    std::filesystem::remove_all(root, ec);
    std::filesystem::create_directories(root, ec);
    return root;
}

void write_bytes(const std::filesystem::path& path, const std::string& content) {
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out.write(content.data(), static_cast<std::streamsize>(content.size()));
    out.close();
}

#ifdef _WIN32
using test_udp_socket = SOCKET;
constexpr test_udp_socket kBadTestUdp = INVALID_SOCKET;
void test_udp_close(test_udp_socket s) { if (s != INVALID_SOCKET) closesocket(s); }
#else
using test_udp_socket = int;
constexpr test_udp_socket kBadTestUdp = -1;
void test_udp_close(test_udp_socket s) { if (s >= 0) ::close(s); }
#endif

test_udp_socket test_udp_open_loopback(uint16_t* out_port) {
#ifdef _WIN32
    static const bool winsock_ok = []() {
        WSADATA data;
        return WSAStartup(MAKEWORD(2, 2), &data) == 0;
    }();
    if (!winsock_ok) return INVALID_SOCKET;
#endif
    test_udp_socket s = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == kBadTestUdp) return kBadTestUdp;
    sockaddr_in local;
    std::memset(&local, 0, sizeof(local));
    local.sin_family = AF_INET;
    local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    local.sin_port = 0;
    if (::bind(s, reinterpret_cast<sockaddr*>(&local), sizeof(local)) != 0) {
        test_udp_close(s);
        return kBadTestUdp;
    }
    socklen_t len = sizeof(local);
    ::getsockname(s, reinterpret_cast<sockaddr*>(&local), &len);
    if (out_port != nullptr) *out_port = ntohs(local.sin_port);
#ifdef _WIN32
    DWORD timeout = 1500;
    ::setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));
#else
    timeval timeout{};
    timeout.tv_sec = 1;
    timeout.tv_usec = 500000;
    ::setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
#endif
    return s;
}

void test_udp_send(test_udp_socket s, const std::string& ip, uint16_t port, const std::string& payload) {
    sockaddr_in target;
    std::memset(&target, 0, sizeof(target));
    target.sin_family = AF_INET;
    target.sin_port = htons(port);
    if (::inet_pton(AF_INET, ip.c_str(), &target.sin_addr) != 1) return;
    ::sendto(s, payload.data(), static_cast<int>(payload.size()), 0, reinterpret_cast<sockaddr*>(&target),
             sizeof(target));
}

std::string test_udp_recv(test_udp_socket s) {
    char buffer[1400];
    sockaddr_in from;
    socklen_t from_len = sizeof(from);
    const int n = static_cast<int>(::recvfrom(s, buffer, sizeof(buffer) - 1, 0, reinterpret_cast<sockaddr*>(&from),
                                              &from_len));
    if (n <= 0) return std::string();
    return std::string(buffer, static_cast<size_t>(n));
}

void test_send_broadcast_beacon(const std::string& from_ip, uint16_t to_port, const std::string& id,
                                const std::string& name, uint16_t host_port, bool guest) {
    json::Value beacon = json::Value::object();
    beacon.set("id", id);
    beacon.set("name", name);
    beacon.set("port", static_cast<long long>(host_port));
    beacon.set("guest", guest);
    test_udp_socket s = test_udp_open_loopback(nullptr);
    test_udp_send(s, from_ip, to_port, std::string("RADMUSIC_LAN_BEACON/1 ") + beacon.dump(-1));
    test_udp_close(s);
}

Quality lan_lossless() {
    Quality q;
    q.level = QualityLevel::Lossless;
    q.codec = "flac";
    q.lossless = true;
    q.bitrate = 1411;
    q.sample_rate = 44100;
    q.bit_depth = 16;
    q.channels = 2;
    q.quality_id = "lossless";
    return q;
}

std::vector<std::string> split_test_path(std::string_view path) {
    std::vector<std::string> out;
    size_t i = 0;
    while (i < path.size()) {
        while (i < path.size() && path[i] == '/') ++i;
        const size_t start = i;
        while (i < path.size() && path[i] != '/') ++i;
        if (i > start) out.emplace_back(path.substr(start, i - start));
    }
    return out;
}

// 进程内假插件（局域网插件调用测试用）
class FakeLanSource : public ISourcePlugin {
public:
    explicit FakeLanSource(std::string id, std::string platform) : id_(std::move(id)), platform_(std::move(platform)) {
        manifest_.id = id_;
        manifest_.pakagename = id_;
        manifest_.name = "局域网测试源";
        manifest_.description = "fake source for lan tests";
        manifest_.type = PluginType::Source;
        manifest_.platforms = {platform_};
        manifest_.capabilities = {"search", "get_song", "get_url", "export_cookie"};
        manifest_.permissions = {"network"};
        manifest_.version = "1.0.0";
    }
    const PluginManifest& manifest() const override { return manifest_; }
    std::vector<std::string> platforms() const override { return manifest_.platforms; }
    bool supports(std::string_view) const override { return true; }
    std::vector<std::string> ops() const override { return manifest_.capabilities; }
    std::vector<QualityLevelSpec> quality_levels() const override { return {}; }
    Result<BaseInfo> resolve(std::string_view) override {
        return Result<BaseInfo>::failure(ErrorCode::RequestFailed, "not implemented");
    }
    Result<SearchItem> search(std::string_view, const json::Value&) override {
        return Result<SearchItem>::success(SearchItem{});
    }
    Result<std::string> open(std::string_view) override {
        return Result<std::string>::failure(ErrorCode::RequestFailed, "not implemented");
    }
    Result<std::vector<Quality>> qualities(std::string_view) override {
        return Result<std::vector<Quality>>::success({});
    }
    Result<json::Value> request(std::string_view op, const json::Value& params) override {
        last_op = std::string(op);
        last_params = params;
        if (op == "search") {
            json::Value items = json::Value::array();
            json::Value item = json::Value::object();
            item.set("id", std::string("remote-1"));
            item.set("name", std::string("remote hit"));
            items.push_back(item);
            json::Value v = json::Value::object();
            v.set("items", items);
            return Result<json::Value>::success(v);
        }
        if (op == "get_url") {
            json::Value v = json::Value::object();
            v.set("url", std::string("http://example.invalid/song.mp3"));
            return Result<json::Value>::success(v);
        }
        if (op == "export_cookie") {
            json::Value v = json::Value::object();
            v.set("credential", std::string("top-secret-cookie"));
            return Result<json::Value>::success(v);
        }
        return Result<json::Value>::failure(ErrorCode::RequestFailed, "unexpected op");
    }
    std::string last_op;
    json::Value last_params = json::Value::object();

private:
    std::string id_;
    std::string platform_;
    PluginManifest manifest_;
};

struct LanFixture {
    std::filesystem::path root;
    std::unique_ptr<LibraryPaths> paths;
    std::unique_ptr<PluginRegistry> plugins;
    std::unique_ptr<CoreEngine> engine;
    std::unique_ptr<MetaCache> meta;
    std::unique_ptr<LibraryIndex> index;
    std::unique_ptr<CacheManager> cache;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<ImportManager> importer;
    std::unique_ptr<ApiDispatcher> api;
    std::unique_ptr<LanService> lan;

    // 假监听钩子（单元测试用）
    int bind_calls = 0;
    int unbind_calls = 0;
    bool bind_ok = true;
    std::string bind_error = "端口已被占用（测试模拟）";
    uint16_t fake_bound = 0;
    std::string last_bind_host;
    uint16_t last_bind_port = 0;

    explicit LanFixture(const std::string& name) {
        root = lan_fresh_root(name);
        paths = std::make_unique<LibraryPaths>(root);
        paths->ensure_layout();
        plugins = std::make_unique<PluginRegistry>();
        plugins->add_source(std::make_shared<FakeLanSource>("com.radmusic.fake", "fake"));
        engine = std::make_unique<CoreEngine>(*paths, *plugins);
        meta = std::make_unique<MetaCache>(*paths);
        index = std::make_unique<LibraryIndex>(*paths);
        index->load();
        cache = std::make_unique<CacheManager>(*paths, *meta, *index);
        downloads = std::make_unique<DownloadManager>(*paths, *meta, *index, *plugins);
        importer = std::make_unique<ImportManager>(*paths, *meta, *index);
        api = std::make_unique<ApiDispatcher>(*paths, *plugins, *engine, *meta, *index);
        api->set_cache(cache.get());
        api->set_downloads(downloads.get());
        api->set_importer(importer.get());
        lan = std::make_unique<LanService>(*paths);
        lan->load();
        lan->set_discovery_port(0);   // 旧用例不参与 UDP 自动发现，避免受宿主网络环境影响
        api->set_lan(lan.get());
        lan->set_listener_hooks(
            [this](const std::string& host, uint16_t port) -> Status {
                ++bind_calls;
                last_bind_host = host;
                last_bind_port = port;
                if (!bind_ok) return Status(ErrorCode::RequestFailed, bind_error);
                fake_bound = port;
                return Status::success();
            },
            [this]() {
                ++unbind_calls;
                fake_bound = 0;
            },
            [this]() { return fake_bound; });
        lan->set_import_callback([this](const std::string& abs_path, const std::string& filename) {
            ApiResponse imported = api->import_local_file(abs_path, filename);
            return imported.ok() ? Status::success() : Status(imported.code, imported.message);
        });
    }

    Status enable_lan(uint16_t port = 18766, bool guest = true, bool allow_register = true,
                      const std::vector<std::string>& open_plugins = {}) {
        json::Value patch = json::Value::object();
        patch.set("enabled", true);
        patch.set("host", std::string("0.0.0.0"));
        patch.set("port", static_cast<long long>(port));
        patch.set("guest_enabled", guest);
        patch.set("allow_register", allow_register);
        json::Value open = json::Value::array();
        for (const auto& id : open_plugins) open.push_back(id);
        patch.set("open_plugins", open);
        return lan->update_config(patch);
    }

    // 建一首可下载的本地曲目（文件 / 封面 / 歌词），返回 sha
    std::string add_track(const std::string& name, const std::string& author, const std::string& content,
                          bool with_cover = false, bool with_lyric = true) {
        const std::string sha = crypto::sha256_hex(name + "|" + author + "|" + content);
        const std::string rel = "tracks/" + sha + "/audio.flac";
        write_bytes(root / rel, content);
        if (with_lyric) write_bytes(paths->lyric_file(sha, "lrc"), "[00:01.00]lan lyric line\n");
        BaseInfo base;
        base.platform = "local";
        base.version = "1.0.0";
        base.sha = sha;
        base.location = rel;
        base.name = name;
        base.author = author;
        base.album = "局域网测试专辑";
        base.duration_seconds = 180;
        base.secret = 0;
        base.tag_source = "vorbis";
        base.quality = lan_lossless();
        if (with_cover) {
            const std::string cover = "covers/" + sha + ".jpg";
            write_bytes(root / cover, std::string("\xff\xd8\xff\xe0" "FAKEJPG", 11));
            base.pic = cover;
        }
        (void)meta->put(base);
        return sha;
    }
};

ApiResponse call_lan(LanFixture& f, const std::string& method_and_path,
                     const json::Value& body = json::Value::object(), const std::string& token = std::string(),
                     const std::string& device_id = "dev-test", const std::string& device_name = "测试设备",
                     const std::string& ip = "192.168.1.50") {
    ApiRequest request;
    const size_t space = method_and_path.find(' ');
    std::string target = method_and_path;
    if (space != std::string::npos) {
        request.method = method_and_path.substr(0, space);
        target = method_and_path.substr(space + 1);
    }
    const size_t qmark = target.find('?');
    if (qmark != std::string::npos) {
        const std::string qs = target.substr(qmark + 1);
        target = target.substr(0, qmark);
        size_t i = 0;
        while (i < qs.size()) {
            const size_t amp = qs.find('&', i);
            const std::string pair = qs.substr(i, amp == std::string::npos ? std::string::npos : amp - i);
            const size_t eq = pair.find('=');
            if (eq == std::string::npos) request.query.emplace_back(pair, std::string());
            else request.query.emplace_back(pair.substr(0, eq), pair.substr(eq + 1));
            if (amp == std::string::npos) break;
            i = amp + 1;
        }
    }
    request.path = target;
    request.path_segments = split_test_path(target);
    request.body = body;
    request.lan_token = token;
    request.device_id = device_id;
    request.device_name = device_name;
    request.client_ip = ip;
    return f.api->handle(request);
}

std::string register_user(LanFixture& f, const std::string& username, const std::string& password,
                          const std::string& device_id = "dev-test", const std::string& device_name = "测试设备",
                          const std::string& ip = "192.168.1.50", std::string* account_id = nullptr) {
    json::Value body = json::Value::object();
    body.set("username", username);
    body.set("password", password);
    body.set("display_name", username);
    const ApiResponse resp = call_lan(f, "POST /lan/v1/auth/register", body, "", device_id, device_name, ip);
    CHECK(resp.ok());
    if (account_id != nullptr && resp.data.is_object()) *account_id = resp.data.get("account").get_string("id");
    return resp.ok() ? resp.data.get_string("token") : std::string();
}

std::string login_user(LanFixture& f, const std::string& username, const std::string& password,
                       const std::string& device_id = "dev-test", const std::string& device_name = "测试设备",
                       const std::string& ip = "192.168.1.50") {
    json::Value body = json::Value::object();
    body.set("username", username);
    body.set("password", password);
    const ApiResponse resp = call_lan(f, "POST /lan/v1/auth/login", body, "", device_id, device_name, ip);
    CHECK(resp.ok());
    return resp.ok() ? resp.data.get_string("token") : std::string();
}

std::string guest_login(LanFixture& f, const std::string& device_id = "dev-guest",
                        const std::string& device_name = "访客设备", const std::string& ip = "192.168.1.60") {
    const ApiResponse resp =
        call_lan(f, "POST /lan/v1/auth/guest", json::Value::object(), "", device_id, device_name, ip);
    CHECK(resp.ok());
    return resp.ok() ? resp.data.get_string("token") : std::string();
}

json::Value scope_json(bool query, bool download, bool lyric, bool cover, bool plugin_use, const std::string& mode,
                       const std::vector<std::string>& plugin_ids = {}) {
    json::Value s = json::Value::object();
    s.set("library_query", query);
    s.set("library_download", download);
    s.set("library_lyric", lyric);
    s.set("library_cover", cover);
    s.set("plugin_use", plugin_use);
    s.set("plugin_mode", mode);
    json::Value ids = json::Value::array();
    for (const auto& id : plugin_ids) ids.push_back(id);
    s.set("plugin_ids", ids);
    return s;
}

void set_account_scope(LanFixture& f, const std::string& account_id, const json::Value& scope) {
    json::Value body = json::Value::object();
    body.set("scope", scope);
    const ApiResponse resp = call_lan(f, "POST /music/lan/accounts/" + account_id, body);
    CHECK(resp.ok());
}

// 真实 HTTP 请求（用于独立局域网端口测试）
std::string http_get_raw(uint16_t port, const std::string& raw) {
    HttpClient client;
    if (!client.connect_to("127.0.0.1", port, 2000).ok()) return std::string();
    if (!client.send(raw).ok()) return std::string();
    auto response = client.read_response(4000);
    return response.ok() ? response.value() : std::string();
}

int http_status_of(const std::string& raw) {
    const size_t sp = raw.find(' ');
    return sp == std::string::npos ? 0 : std::atoi(raw.c_str() + sp + 1);
}

std::string http_body_of(const std::string& raw) {
    const size_t sep = raw.find("\r\n\r\n");
    return sep == std::string::npos ? std::string() : raw.substr(sep + 4);
}

std::string http_header_block(const std::string& raw) {
    const size_t sep = raw.find("\r\n\r\n");
    return sep == std::string::npos ? raw : raw.substr(0, sep);
}

std::string post_request(const std::string& path, const std::string& json_body, const std::string& token) {
    std::string req = "POST " + path + " HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n";
    if (!token.empty()) req += "X-Rad-Lan-Token: " + token + "\r\n";
    req += "Content-Type: application/json\r\nContent-Length: " + std::to_string(json_body.size()) + "\r\n\r\n";
    req += json_body;
    return req;
}

}  // namespace

TEST_CASE(test_lan_scope_and_config) {
    LanFixture f("scope_config");
    CHECK_FALSE(f.lan->config().enabled);
    CHECK_EQ(f.lan->config().port, static_cast<uint16_t>(8766));

    // 非法端口 / 地址
    {
        json::Value patch = json::Value::object();
        patch.set("port", 0);
        CHECK(f.lan->update_config(patch).code == ErrorCode::InvalidMetadata);
        patch.set("port", 70000);
        CHECK(f.lan->update_config(patch).code == ErrorCode::InvalidMetadata);
        json::Value host_patch = json::Value::object();
        host_patch.set("host", std::string("not a host"));
        CHECK(f.lan->update_config(host_patch).code == ErrorCode::InvalidMetadata);
    }

    // 启用：绑定到自定义端口
    CHECK(f.enable_lan(18901).ok());
    CHECK(f.lan->config().enabled);
    CHECK_EQ(f.lan->config().port, static_cast<uint16_t>(18901));
    CHECK_EQ(f.bind_calls, 1);
    CHECK_EQ(f.last_bind_port, static_cast<uint16_t>(18901));
    CHECK(f.lan->listener_running());
    CHECK_EQ(f.lan->bound_port(), static_cast<uint16_t>(18901));

    // 改端口：重新绑定；失败时不改配置且保留旧监听
    json::Value patch = json::Value::object();
    patch.set("port", 18902);
    CHECK(f.lan->update_config(patch).ok());
    CHECK_EQ(f.bind_calls, 2);
    CHECK_EQ(f.lan->config().port, static_cast<uint16_t>(18902));
    f.bind_ok = false;
    patch.set("port", 18903);
    const Status failed = f.lan->update_config(patch);
    CHECK(failed.code == ErrorCode::RequestFailed);
    CHECK(failed.message.find("18903") != std::string::npos);
    CHECK_EQ(f.lan->config().port, static_cast<uint16_t>(18902));   // 回滚
    CHECK(f.lan->listener_error().find("18903") != std::string::npos);
    CHECK(f.lan->listener_running());
    f.bind_ok = true;

    // 关闭：解绑
    json::Value disable = json::Value::object();
    disable.set("enabled", false);
    CHECK(f.lan->update_config(disable).ok());
    CHECK_EQ(f.unbind_calls, 1);
    CHECK_FALSE(f.lan->listener_running());
    CHECK_FALSE(f.lan->config().enabled);

    // 持久化：重新加载后端口与开关仍在
    LanService reloaded(*f.paths);
    CHECK(reloaded.load().ok());
    CHECK_FALSE(reloaded.config().enabled);
    CHECK_EQ(reloaded.config().port, static_cast<uint16_t>(18902));

    // 访问范围解析与插件白名单判定
    LanScope def;
    CHECK(def.library_query);
    CHECK_FALSE(def.library_download);
    CHECK(def.library_lyric);
    CHECK(def.library_cover);
    CHECK_FALSE(def.plugin_use);
    CHECK(def.plugin_mode == "none");
    CHECK(def.to_json().get_bool("library_query"));

    json::Value raw = json::Value::object();
    raw.set("library_query", false);
    raw.set("library_download", true);
    raw.set("plugin_use", true);
    raw.set("plugin_mode", std::string("selected"));
    json::Value ids = json::Value::array();
    ids.push_back("com.a");
    ids.push_back("com.b");
    ids.push_back("com.a");
    ids.push_back("");
    raw.set("plugin_ids", ids);
    const LanScope selected = LanScope::from_json(raw);
    CHECK_FALSE(selected.library_query);
    CHECK(selected.library_download);
    CHECK_EQ(selected.plugin_ids.size(), static_cast<size_t>(2));
    const std::vector<std::string> open = {"com.a", "com.c"};
    CHECK(selected.plugin_allowed(open, "com.a"));
    CHECK_FALSE(selected.plugin_allowed(open, "com.b"));   // 不在主机开放清单
    CHECK_FALSE(selected.plugin_allowed(open, "com.c"));   // 不在账号清单

    json::Value all_raw = raw;
    all_raw.set("plugin_mode", std::string("all"));
    const LanScope all_scope = LanScope::from_json(all_raw);
    CHECK(all_scope.plugin_allowed(open, "com.c"));
    CHECK_FALSE(all_scope.plugin_allowed(open, "com.x"));
}

TEST_CASE(test_lan_auth_records_and_account_management) {
    LanFixture f("auth");
    CHECK(f.enable_lan(18766).ok());

    // 公开信息
    {
        const ApiResponse info = call_lan(f, "GET /lan/v1/info");
        CHECK(info.ok());
        CHECK_EQ(info.data.get_string("name"), std::string("Rad Music 主机"));
        CHECK(info.data.get_bool("guest_enabled"));
        CHECK(info.data.get_bool("allow_register"));
    }

    // 注册 → 自动登录，默认范围：可查询元数据但不可下载、不可调用插件
    std::string alice_id;
    json::Value reg = json::Value::object();
    reg.set("username", std::string("alice"));
    reg.set("password", std::string("secret1"));
    reg.set("display_name", std::string("爱丽丝"));
    const ApiResponse registered = call_lan(f, "POST /lan/v1/auth/register", reg);
    CHECK(registered.ok());
    const std::string first_token = registered.data.get_string("token");
    CHECK(!first_token.empty());
    alice_id = registered.data.get("account").get_string("id");
    CHECK_EQ(registered.data.get("account").get_string("display_name"), std::string("爱丽丝"));
    CHECK(registered.data.get("scope").get_bool("library_query"));
    CHECK_FALSE(registered.data.get("scope").get_bool("library_download"));
    CHECK_FALSE(registered.data.get("scope").get_bool("plugin_use"));

    // 重复用户名 / 弱密码
    CHECK(call_lan(f, "POST /lan/v1/auth/register", reg).code == ErrorCode::InvalidMetadata);
    {
        json::Value weak = json::Value::object();
        weak.set("username", std::string("bob"));
        weak.set("password", std::string("123"));
        CHECK(call_lan(f, "POST /lan/v1/auth/register", weak).code == ErrorCode::InvalidMetadata);
    }

    // 未授权访问：无令牌 / 无效令牌
    {
        const ApiResponse missing = call_lan(f, "GET /lan/v1/library");
        CHECK(missing.code == ErrorCode::Unauthorized);
        CHECK(missing.message.find("未授权访问") != std::string::npos);
        const ApiResponse bogus = call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), "not-a-real-token");
        CHECK(bogus.code == ErrorCode::Unauthorized);
        CHECK(bogus.message.find("未授权访问") != std::string::npos);
    }

    // 登录：密码错误 → 1051；正确 → 新令牌并顶掉同设备旧会话
    {
        json::Value login = json::Value::object();
        login.set("username", std::string("alice"));
        login.set("password", std::string("wrong-pass"));
        const ApiResponse wrong = call_lan(f, "POST /lan/v1/auth/login", login, "", "dev-test", "测试设备");
        CHECK(wrong.code == ErrorCode::Unauthorized);
        CHECK(wrong.message.find("用户名或密码不正确") != std::string::npos);
        login.set("password", std::string("secret1"));
        const ApiResponse ok = call_lan(f, "POST /lan/v1/auth/login", login, "", "dev-test", "测试设备");
        CHECK(ok.ok());
        CHECK(ok.data.get_string("token") != first_token);
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), first_token).code == ErrorCode::Unauthorized);
    }

    // 当前账号信息
    {
        const std::string token = login_user(f, "alice", "secret1");
        const ApiResponse me = call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token);
        CHECK(me.ok());
        CHECK_EQ(me.data.get_string("username"), std::string("alice"));
        CHECK_EQ(me.data.get_string("display_name"), std::string("爱丽丝"));
        CHECK(me.data.get("scope").get_bool("library_lyric"));
    }

    // 访客登录（默认可用）
    {
        const ApiResponse guest = call_lan(f, "POST /lan/v1/auth/guest", json::Value::object(), "", "dev-guest",
                                           "访客平板", "192.168.1.61");
        CHECK(guest.ok());
        CHECK(guest.data.get("account").get_bool("guest"));
        CHECK_EQ(guest.data.get("account").get_string("display_name"), std::string("访客"));
        CHECK(guest.data.get("scope").get_bool("library_query"));
        CHECK_FALSE(guest.data.get("scope").get_bool("library_download"));
    }

    // 关闭访客 / 关闭自助注册
    {
        json::Value patch = json::Value::object();
        patch.set("guest_enabled", false);
        patch.set("allow_register", false);
        CHECK(f.lan->update_config(patch).ok());
        CHECK(call_lan(f, "POST /lan/v1/auth/guest").code == ErrorCode::PermissionDenied);
        json::Value reg2 = json::Value::object();
        reg2.set("username", std::string("newbie"));
        reg2.set("password", std::string("secret1"));
        const ApiResponse denied = call_lan(f, "POST /lan/v1/auth/register", reg2);
        CHECK(denied.code == ErrorCode::PermissionDenied);
        CHECK(denied.message.find("自助注册") != std::string::npos);
        patch.set("guest_enabled", true);
        patch.set("allow_register", true);
        CHECK(f.lan->update_config(patch).ok());
    }

    // 账号管理：停用 → 1060；改密；重新启用
    {
        const std::string token = login_user(f, "alice", "secret1");
        json::Value patch = json::Value::object();
        patch.set("enabled", false);
        CHECK(call_lan(f, "POST /music/lan/accounts/" + alice_id, patch).ok());
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token).code ==
              ErrorCode::LanAccountDisabled);
        json::Value login = json::Value::object();
        login.set("username", std::string("alice"));
        login.set("password", std::string("secret1"));
        CHECK(call_lan(f, "POST /lan/v1/auth/login", login).code == ErrorCode::LanAccountDisabled);

        json::Value reset = json::Value::object();
        reset.set("enabled", true);
        reset.set("password", std::string("newpass1"));
        CHECK(call_lan(f, "POST /music/lan/accounts/" + alice_id, reset).ok());
        CHECK(call_lan(f, "POST /lan/v1/auth/login", login).code == ErrorCode::Unauthorized);   // 旧密码失效
        login.set("password", std::string("newpass1"));
        CHECK(call_lan(f, "POST /lan/v1/auth/login", login).ok());
    }

    // 管理端新增 / 删除账号
    {
        json::Value create = json::Value::object();
        create.set("username", std::string("carol"));
        create.set("password", std::string("secret2"));
        create.set("scope", scope_json(true, true, false, true, false, "none"));
        const ApiResponse created = call_lan(f, "POST /music/lan/accounts", create);
        CHECK(created.ok());
        const std::string carol_id = created.data.get_string("id");
        CHECK(created.data.get("scope").get_bool("library_download"));
        CHECK(login_user(f, "carol", "secret2").size() > 8);
        CHECK(call_lan(f, "DELETE /music/lan/accounts/" + carol_id).ok());
        json::Value login = json::Value::object();
        login.set("username", std::string("carol"));
        login.set("password", std::string("secret2"));
        CHECK(call_lan(f, "POST /lan/v1/auth/login", login).code == ErrorCode::Unauthorized);
        CHECK(call_lan(f, "DELETE /music/lan/accounts/guest").code == ErrorCode::InvalidMetadata);
    }

    // 退出登录：令牌立即失效，并写入退出记录
    {
        const std::string token = login_user(f, "alice", "newpass1");
        CHECK(call_lan(f, "POST /lan/v1/auth/logout", json::Value::object(), token).ok());
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token).code == ErrorCode::Unauthorized);
    }

    // 账号登录记录：包含成功 / 失败 / 注册 / 访客 / 退出
    {
        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=login&limit=100");
        CHECK(records.ok());
        const json::Value& items = records.data.get("items");
        CHECK(items.is_array());
        CHECK(records.data.get_int("total") >= 10);
        bool saw_register = false;
        bool saw_login_fail = false;
        bool saw_login_ok = false;
        bool saw_guest = false;
        bool saw_logout = false;
        bool saw_disabled = false;
        for (const auto& item : items.as_array()) {
            const std::string action = item.get_string("action");
            if (action == "register" && item.get_bool("ok")) saw_register = true;
            if (action == "login" && !item.get_bool("ok") &&
                item.get_string("message").find("用户名或密码不正确") != std::string::npos) {
                saw_login_fail = true;
            }
            if (action == "login" && item.get_bool("ok")) saw_login_ok = true;
            if (action == "guest" && item.get_bool("ok")) saw_guest = true;
            if (action == "logout" && item.get_bool("ok")) saw_logout = true;
            if (action == "login" && !item.get_bool("ok") &&
                item.get_string("message").find("停用") != std::string::npos) {
                saw_disabled = true;
            }
        }
        CHECK(saw_register);
        CHECK(saw_login_fail);
        CHECK(saw_login_ok);
        CHECK(saw_guest);
        CHECK(saw_logout);
        CHECK(saw_disabled);
        // 记录落盘，重启后仍可查看
        LanService reloaded(*f.paths);
        CHECK(reloaded.load().ok());
        int total = 0;
        reloaded.records_json("login", 10, 0, &total);
        CHECK(total >= 10);
    }
}

TEST_CASE(test_lan_library_scope_and_download) {
    LanFixture f("library");
    CHECK(f.enable_lan(18767).ok());
    const std::string content1 = "FAKEFLAC-AUDIO-CONTENT-0123456789";
    const std::string sha1 = f.add_track("夜曲", "周杰伦", content1, true, true);
    const std::string sha2 = f.add_track("稻香", "周杰伦", "FAKEFLAC-TRACK-TWO", false, false);
    CHECK_EQ(sha1.size(), static_cast<size_t>(64));

    std::string alice_id;
    const std::string token = register_user(f, "alice", "secret1", "dev-a", "书房电脑", "192.168.1.21", &alice_id);

    // 元数据查询（默认允许）
    {
        const ApiResponse list = call_lan(f, "GET /lan/v1/library?q=夜曲", json::Value::object(), token);
        CHECK(list.ok());
        CHECK_EQ(list.data.get_int("total"), 1);
        const json::Value& item = list.data.get("items")[0];
        CHECK_EQ(item.get_string("name"), std::string("夜曲"));
        CHECK_EQ(item.get_string("author"), std::string("周杰伦"));
        CHECK(item.get_bool("has_file"));
        CHECK_FALSE(item.get_bool("downloadable"));   // 默认未开放下载
        CHECK(item.get_bool("has_cover"));
        CHECK(item.get_bool("has_lyric"));
        CHECK(item.get_string("cover_url") == "/lan/v1/library/" + sha1 + "/cover");
        CHECK_FALSE(item.contains("download_url"));

        const ApiResponse all = call_lan(f, "GET /lan/v1/library?limit=10", json::Value::object(), token);
        CHECK(all.ok());
        CHECK_EQ(all.data.get_int("total"), 2);

        const ApiResponse detail = call_lan(f, "GET /lan/v1/library/" + sha1, json::Value::object(), token);
        CHECK(detail.ok());
        CHECK_EQ(detail.data.get_string("album"), std::string("局域网测试专辑"));
        CHECK(detail.data.get_string("download_filename").find("夜曲") == 0);
        CHECK(detail.data.get_string("download_filename").find(".flac") != std::string::npos);

        const ApiResponse missing = call_lan(f, "GET /lan/v1/library/" + std::string(64, 'a'), json::Value::object(),
                                             token);
        CHECK(missing.code == ErrorCode::FileNotFound);
    }

    // 下载被拒（权限不足 1062），并记录失败的下载事件
    {
        const ApiResponse denied = call_lan(f, "GET /lan/v1/library/" + sha1 + "/download", json::Value::object(),
                                            token);
        CHECK(denied.code == ErrorCode::LanAccessDenied);
        CHECK(denied.message.find("权限不足") != std::string::npos);
        CHECK(denied.message.find("下载") != std::string::npos);
        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=download&limit=10");
        CHECK(records.ok());
        CHECK_EQ(records.data.get_int("total"), 1);
        const json::Value& rec = records.data.get("items")[0];
        CHECK_FALSE(rec.get_bool("ok"));
        CHECK_EQ(rec.get_string("sha"), sha1);
        CHECK_EQ(rec.get_string("account"), std::string("alice"));
        CHECK_EQ(rec.get_string("device_name"), std::string("书房电脑"));
    }

    // 歌词 / 封面：默认允许；返回内部文件路径（HTTP 层流式发送）
    {
        const ApiResponse lyric = call_lan(f, "GET /lan/v1/library/" + sha1 + "/lyric", json::Value::object(), token);
        CHECK(lyric.ok());
        CHECK(lyric.data.get_string("lrc").find("lan lyric line") != std::string::npos);
        const ApiResponse no_lyric =
            call_lan(f, "GET /lan/v1/library/" + sha2 + "/lyric", json::Value::object(), token);
        CHECK(no_lyric.code == ErrorCode::LyricUnavailable);
        const ApiResponse cover = call_lan(f, "GET /lan/v1/library/" + sha1 + "/cover", json::Value::object(), token);
        CHECK(cover.ok());
        CHECK(cover.data.get_string("_mime") == "image/jpeg");
        CHECK_FALSE(cover.data.get_string("_file_path").empty());
        const ApiResponse no_cover =
            call_lan(f, "GET /lan/v1/library/" + sha2 + "/cover", json::Value::object(), token);
        CHECK(no_cover.code == ErrorCode::FileNotFound);
    }

    // 开放下载：同一账号拿到 download_url 并能取到文件路径 / 文件信息
    {
        set_account_scope(f, alice_id, scope_json(true, true, true, true, false, "none"));
        const ApiResponse detail = call_lan(f, "GET /lan/v1/library/" + sha1, json::Value::object(), token);
        CHECK(detail.ok());
        CHECK(detail.data.get_bool("downloadable"));
        CHECK(detail.data.get_string("download_url") == "/lan/v1/library/" + sha1 + "/download");

        const ApiResponse download =
            call_lan(f, "GET /lan/v1/library/" + sha1 + "/download", json::Value::object(), token);
        CHECK(download.ok());
        CHECK(std::filesystem::path(download.data.get_string("_file_path")).lexically_normal() ==
              (f.root / "tracks" / sha1 / "audio.flac").lexically_normal());
        CHECK(download.data.get_string("_filename").find("夜曲") == 0);
        CHECK(download.data.get_string("_mime") == "audio/flac");
        CHECK_EQ(download.data.get_int("size"), static_cast<long long>(content1.size()));

        // 设备统计：下载次数与发送字节
        json::Value dev = f.lan->device_by_id("dev-a");
        CHECK(dev.is_object());
        CHECK_EQ(dev.get_int("downloads"), 1);
        CHECK_EQ(dev.get_int("bytes_sent"), static_cast<long long>(content1.size()));

        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=download&limit=10");
        CHECK_EQ(records.data.get_int("total"), 2);
        CHECK(records.data.get("items")[0].get_bool("ok"));
        CHECK_EQ(records.data.get("items")[0].get_string("title"), std::string("夜曲"));
    }

    // 下载失败：音频文件丢失 → 1018 + 失败记录
    {
        std::error_code ec;
        std::filesystem::remove(f.root / "tracks" / sha2 / "audio.flac", ec);
        const ApiResponse failed =
            call_lan(f, "GET /lan/v1/library/" + sha2 + "/download", json::Value::object(), token);
        CHECK(failed.code == ErrorCode::DownloadFailed);
        CHECK(failed.message.find("下载失败") != std::string::npos);
        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=download&limit=1");
        CHECK_FALSE(records.data.get("items")[0].get_bool("ok"));
        CHECK(records.data.get("items")[0].get_string("message").find("音频文件不存在") != std::string::npos);
    }

    // 访客：默认仅元数据；主机开放访客下载后可用
    {
        const std::string guest_token = guest_login(f);
        const ApiResponse list =
            call_lan(f, "GET /lan/v1/library?limit=10", json::Value::object(), guest_token, "dev-guest", "访客设备",
                     "192.168.1.60");
        CHECK(list.ok());
        const ApiResponse denied =
            call_lan(f, "GET /lan/v1/library/" + sha1 + "/download", json::Value::object(), guest_token,
                     "dev-guest", "访客设备", "192.168.1.60");
        CHECK(denied.code == ErrorCode::LanAccessDenied);

        json::Value guest_patch = json::Value::object();
        guest_patch.set("scope", scope_json(true, true, false, false, false, "none"));
        CHECK(call_lan(f, "POST /music/lan/accounts/guest", guest_patch).ok());
        const ApiResponse ok_download =
            call_lan(f, "GET /lan/v1/library/" + sha1 + "/download", json::Value::object(), guest_token,
                     "dev-guest", "访客设备", "192.168.1.60");
        CHECK(ok_download.ok());
        const ApiResponse lyric_denied =
            call_lan(f, "GET /lan/v1/library/" + sha1 + "/lyric", json::Value::object(), guest_token, "dev-guest",
                     "访客设备", "192.168.1.60");
        CHECK(lyric_denied.code == ErrorCode::LanAccessDenied);
        // 恢复访客默认范围（供后续测试数据干净）
        guest_patch.set("scope", scope_json(true, false, true, true, false, "none"));
        CHECK(call_lan(f, "POST /music/lan/accounts/guest", guest_patch).ok());
    }

    // 关闭元数据查询：列表与详情均 1062；下载仍需单独授权
    {
        set_account_scope(f, alice_id, scope_json(false, true, true, true, false, "none"));
        const ApiResponse list = call_lan(f, "GET /lan/v1/library", json::Value::object(), token);
        CHECK(list.code == ErrorCode::LanAccessDenied);
        const ApiResponse detail = call_lan(f, "GET /lan/v1/library/" + sha1, json::Value::object(), token);
        CHECK(detail.code == ErrorCode::LanAccessDenied);
        const ApiResponse download =
            call_lan(f, "GET /lan/v1/library/" + sha1 + "/download", json::Value::object(), token);
        CHECK(download.ok());
    }
}

TEST_CASE(test_lan_plugin_permissions_and_records) {
    LanFixture f("plugins");
    CHECK(f.enable_lan(18768, true, true, {}).ok());   // 先不开放任何插件

    std::string bob_id;
    const std::string token = register_user(f, "bob", "secret1", "dev-b", "客厅平板", "192.168.1.22", &bob_id);
    set_account_scope(f, bob_id, scope_json(true, false, true, true, true, "all"));

    // 主机未开放插件：清单为空，调用 → 1053 权限不足
    {
        const ApiResponse list = call_lan(f, "GET /lan/v1/plugins", json::Value::object(), token, "dev-b", "客厅平板");
        CHECK(list.ok());
        CHECK_EQ(list.data.get_int("total"), 0);

        json::Value invoke = json::Value::object();
        invoke.set("op", std::string("search"));
        json::Value params = json::Value::object();
        params.set("keyword", std::string("hello"));
        invoke.set("params", params);
        const ApiResponse denied = call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, token,
                                            "dev-b", "客厅平板");
        CHECK(denied.code == ErrorCode::PermissionDenied);
        CHECK(denied.message.find("未在主机端开放") != std::string::npos);
    }

    // 主机开放插件后：清单按账号范围过滤；敏感 op 被禁；正常 op 调用成功
    {
        json::Value patch = json::Value::object();
        json::Value open = json::Value::array();
        open.push_back("com.radmusic.fake");
        patch.set("open_plugins", open);
        CHECK(f.lan->update_config(patch).ok());

        const ApiResponse list = call_lan(f, "GET /lan/v1/plugins", json::Value::object(), token, "dev-b", "客厅平板");
        CHECK(list.ok());
        CHECK_EQ(list.data.get_int("total"), 1);
        const json::Value& plugin = list.data.get("items")[0];
        CHECK_EQ(plugin.get_string("id"), std::string("com.radmusic.fake"));
        const json::Value& ops = plugin.get("ops");
        bool has_search = false;
        bool has_export = false;
        for (const auto& op : ops.as_array()) {
            if (op.as_string() == "search") has_search = true;
            if (op.as_string() == "export_cookie") has_export = true;
        }
        CHECK(has_search);
        CHECK_FALSE(has_export);   // 敏感 op 不下发

        json::Value invoke = json::Value::object();
        json::Value params = json::Value::object();
        params.set("keyword", std::string("hello"));
        invoke.set("params", params);

        invoke.set("op", std::string("export_cookie"));
        const ApiResponse blocked = call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, token,
                                             "dev-b", "客厅平板");
        CHECK(blocked.code == ErrorCode::PermissionDenied);
        CHECK(blocked.message.find("不允许从局域网调用") != std::string::npos);

        invoke.set("op", std::string("unknown_op"));
        CHECK(call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, token, "dev-b", "客厅平板").code ==
              ErrorCode::UnsupportedCapability);

        invoke.set("op", std::string("search"));
        const ApiResponse ok = call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, token,
                                        "dev-b", "客厅平板");
        CHECK(ok.ok());
        CHECK_EQ(ok.data.get_string("plugin_id"), std::string("com.radmusic.fake"));
        CHECK_EQ(ok.data.get("result").get("items")[0].get_string("name"), std::string("remote hit"));
        CHECK(ok.data.get("result").is_object());
        CHECK_FALSE(ok.data.get("result").contains("credential"));

        // 插件访问记录：成功与失败都带账号 / 插件 / op / 耗时
        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=plugin&limit=20");
        CHECK(records.ok());
        CHECK(records.data.get_int("total") >= 4);
        bool saw_ok = false;
        bool saw_blocked = false;
        for (const auto& rec : records.data.get("items").as_array()) {
            if (rec.get_bool("ok") && rec.get_string("op") == "search") {
                saw_ok = true;
                CHECK_EQ(rec.get_string("plugin_id"), std::string("com.radmusic.fake"));
                CHECK_EQ(rec.get_string("account"), std::string("bob"));
                CHECK_EQ(rec.get_string("device_name"), std::string("客厅平板"));
                CHECK(rec.contains("duration_ms"));
            }
            if (!rec.get_bool("ok") && rec.get_string("op") == "export_cookie") saw_blocked = true;
        }
        CHECK(saw_ok);
        CHECK(saw_blocked);
    }

    // 主机开放了不存在的插件：通过范围后 1048
    {
        json::Value patch = json::Value::object();
        json::Value open = json::Value::array();
        open.push_back("com.radmusic.fake");
        open.push_back("no.such.plugin");
        patch.set("open_plugins", open);
        CHECK(f.lan->update_config(patch).ok());
        std::string dave_id;
        const std::string dave_token = register_user(f, "dave", "secret1", "dev-d", "手机", "192.168.1.23", &dave_id);
        set_account_scope(f, dave_id, scope_json(true, false, true, true, true, "selected", {"no.such.plugin"}));
        json::Value invoke = json::Value::object();
        invoke.set("op", std::string("search"));
        CHECK(call_lan(f, "POST /lan/v1/plugins/no.such.plugin/invoke", invoke, dave_token, "dev-d", "手机").code ==
              ErrorCode::PluginNotFound);
    }

    // 账号级白名单：未授权的插件不可见、调用 → 1062；未开放插件功能 → 1062
    {
        std::string erin_id;
        const std::string erin_token = register_user(f, "erin", "secret1", "dev-e", "平板", "192.168.1.24", &erin_id);
        json::Value invoke = json::Value::object();
        invoke.set("op", std::string("search"));
        CHECK(call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, erin_token, "dev-e", "平板").code ==
              ErrorCode::LanAccessDenied);

        set_account_scope(f, erin_id, scope_json(true, false, true, true, true, "selected", {"com.radmusic.other"}));
        const ApiResponse list = call_lan(f, "GET /lan/v1/plugins", json::Value::object(), erin_token, "dev-e",
                                          "平板");
        CHECK(list.ok());
        CHECK_EQ(list.data.get_int("total"), 0);
        const ApiResponse denied = call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, erin_token,
                                            "dev-e", "平板");
        CHECK(denied.code == ErrorCode::LanAccessDenied);
        CHECK(denied.message.find("无权调用") != std::string::npos);
    }

    // 访客默认没有插件权限
    {
        const std::string guest_token = guest_login(f);
        json::Value invoke = json::Value::object();
        invoke.set("op", std::string("search"));
        CHECK(call_lan(f, "POST /lan/v1/plugins/com.radmusic.fake/invoke", invoke, guest_token, "dev-guest",
                       "访客设备").code == ErrorCode::LanAccessDenied);
    }
}

TEST_CASE(test_lan_devices_heartbeat_and_kick) {
    LanFixture f("devices");
    CHECK(f.enable_lan(18769).ok());

    const std::string token =
        register_user(f, "dave", "secret1", "dev-a", "客厅平板", "192.168.1.20");

    // 设备上线：当前连接设备列表可见
    {
        const ApiResponse devices = call_lan(f, "GET /music/lan/devices");
        CHECK(devices.ok());
        CHECK_EQ(devices.data.get_int("online"), 1);
        CHECK_EQ(devices.data.get_int("total"), 1);
        const json::Value& dev = devices.data.get("items")[0];
        CHECK_EQ(dev.get_string("id"), std::string("dev-a"));
        CHECK_EQ(dev.get_string("name"), std::string("客厅平板"));
        CHECK_EQ(dev.get_string("ip"), std::string("192.168.1.20"));
        CHECK_EQ(dev.get_string("account"), std::string("dave"));
        CHECK(dev.get_bool("online"));
        CHECK_FALSE(dev.get_bool("guest"));
        CHECK(dev.get_int("connected_at") > 0);
    }

    // 心跳刷新请求数与 last_seen
    {
        const long long before = f.lan->devices()[0].requests;
        const ApiResponse ping = call_lan(f, "POST /lan/v1/ping", json::Value::object(), token, "dev-a", "客厅平板");
        CHECK(ping.ok());
        CHECK(ping.data.get_bool("online"));
        CHECK(f.lan->devices()[0].requests > before);
    }

    // 同设备重新登录：旧令牌失效，新令牌接管设备
    {
        const std::string token2 = login_user(f, "dave", "secret1", "dev-a", "客厅平板", "192.168.1.20");
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token, "dev-a", "客厅平板").code ==
              ErrorCode::Unauthorized);
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token2, "dev-a", "客厅平板").ok());
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(1));
    }

    // 管理员断开设备：设备离线，令牌继续请求返回 1061「已被主机断开连接」
    {
        const std::string token3 = login_user(f, "dave", "secret1", "dev-a", "客厅平板", "192.168.1.20");
        const ApiResponse kicked = call_lan(f, "POST /music/lan/devices/dev-a/disconnect");
        CHECK(kicked.ok());
        CHECK(kicked.data.get_bool("disconnected"));
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(0));
        const ApiResponse me = call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token3, "dev-a", "客厅平板");
        CHECK(me.code == ErrorCode::DeviceOffline);
        CHECK(me.message.find("已被主机断开连接") != std::string::npos);
        CHECK_FALSE(call_lan(f, "POST /music/lan/devices/no-such/disconnect").ok());
    }

    // 被断开后重新登录 → 设备重新上线
    {
        const std::string token4 = login_user(f, "dave", "secret1", "dev-a", "客厅平板", "192.168.1.20");
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(1));
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token4, "dev-a", "客厅平板").ok());

        // 退出登录：设备离线，原因记为退出登录
        CHECK(call_lan(f, "POST /lan/v1/auth/logout", json::Value::object(), token4, "dev-a", "客厅平板").ok());
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(0));
        const json::Value dev = f.lan->device_by_id("dev-a");
        CHECK(dev.get_string("disconnect_reason").find("退出") != std::string::npos);
    }

    // 心跳超时（无请求超过在线窗口）：step() 判定设备断连并记录事件
    {
        const std::string token5 = login_user(f, "dave", "secret1", "dev-a", "客厅平板", "192.168.1.20");
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(1));
        LanDevice* dev = f.lan->mutable_device("dev-a");
        CHECK(dev != nullptr);
        dev->last_seen -= (LanService::kDeviceOnlineWindowSec + 10);
        f.lan->step();
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(0));
        CHECK(f.lan->device_by_id("dev-a").get_string("disconnect_reason").find("心跳超时") != std::string::npos);
        // 令牌仍有效；下一次请求让设备重新上线
        CHECK(call_lan(f, "GET /lan/v1/auth/me", json::Value::object(), token5, "dev-a", "客厅平板").ok());
        CHECK_EQ(f.lan->online_device_count(), static_cast<size_t>(1));
    }

    // 设备事件记录：连接 / 断开 / 重连
    {
        const ApiResponse records = call_lan(f, "GET /music/lan/records?type=device&limit=100");
        CHECK(records.ok());
        bool saw_connect = false;
        bool saw_disconnect = false;
        bool saw_reconnect = false;
        for (const auto& rec : records.data.get("items").as_array()) {
            const std::string action = rec.get_string("action");
            if (action == "connect") saw_connect = true;
            if (action == "disconnect") saw_disconnect = true;
            if (action == "reconnect") saw_reconnect = true;
        }
        CHECK(saw_connect);
        CHECK(saw_disconnect);
        CHECK(saw_reconnect);
    }
}

TEST_CASE(test_lan_http_listener_isolation_and_download) {
    LanFixture f("http");
    const std::string content = "FAKEFLAC-HTTP-BODY-0123456789-ABCDEF";
    const std::string sha = f.add_track("夜曲", "周杰伦", content, true, true);

    // 宿主机房配置：开放下载的账号在启动前建好
    LanScope download_scope;
    download_scope.library_download = true;
    auto eve = f.lan->create_account("eve", "secret1", "Eve", &download_scope);
    CHECK(eve.ok());

    HttpServer server("127.0.0.1", 0, *f.api);
    CHECK(server.start().ok());
    // 找一个空闲端口用于局域网监听（临时起一个服务拿系统分配端口后释放）
    uint16_t lan_port = 0;
    {
        HttpServer probe("127.0.0.1", 0, *f.api);
        CHECK(probe.start().ok());
        lan_port = probe.port();
        probe.stop();
    }
    CHECK(lan_port != 0 && lan_port != server.port());
    f.lan->set_listener_hooks(
        [&server](const std::string& host, uint16_t port) { return server.bind_lan_listener(host, port); },
        [&server]() { server.close_lan_listener(); }, [&server]() { return server.lan_port(); });
    json::Value patch = json::Value::object();
    patch.set("enabled", true);
    patch.set("host", std::string("127.0.0.1"));
    patch.set("port", static_cast<long long>(lan_port));
    patch.set("allow_register", true);
    patch.set("guest_enabled", true);
    const Status updated = f.lan->update_config(patch);
    CHECK(updated.ok());
    CHECK(server.lan_listening());
    CHECK_EQ(server.lan_port(), lan_port);
    CHECK(f.lan->listener_running());

    std::thread loop([&server]() { server.serve_forever(30); });
    std::this_thread::sleep_for(std::chrono::milliseconds(100));

    // 1) 局域网端口隔离：/music 本机管理接口 403
    {
        const std::string raw = http_get_raw(lan_port, "GET /music/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        CHECK_EQ(http_status_of(raw), 403);
        const json::Value body = json::Value::parse(http_body_of(raw));
        CHECK(body.is_object());
        CHECK_EQ(body.get_int("code"), static_cast<int>(ErrorCode::PermissionDenied));
        CHECK(body.get_string("message").find("局域网") != std::string::npos);
        // 静态网页路径同样被拒
        const std::string static_try =
            http_get_raw(lan_port, "GET /index.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        CHECK_EQ(http_status_of(static_try), 403);
    }

    // 2) 免登录 info
    {
        const std::string raw = http_get_raw(lan_port, "GET /lan/v1/info HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        CHECK_EQ(http_status_of(raw), 200);
        const json::Value body = json::Value::parse(http_body_of(raw));
        CHECK_EQ(body.get_int("code"), 0);
        CHECK(body.get("data").get_bool("guest_enabled"));
    }

    // 3) 未带令牌访问曲库 → 401 JSON（未授权访问提示清晰）
    {
        const std::string raw = http_get_raw(lan_port, "GET /lan/v1/library HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        CHECK_EQ(http_status_of(raw), 401);
        const json::Value body = json::Value::parse(http_body_of(raw));
        CHECK_EQ(body.get_int("code"), static_cast<int>(ErrorCode::Unauthorized));
        CHECK(body.get_string("message").find("未授权访问") != std::string::npos);
    }

    // 4) 远程注册 + 登录已有账号（带下载权限）
    {
        const std::string raw = http_get_raw(
            lan_port, post_request("/lan/v1/auth/register", "{\"username\":\"frank\",\"password\":\"secret1\"}", ""));
        CHECK_EQ(http_status_of(raw), 200);
        const json::Value body = json::Value::parse(http_body_of(raw));
        CHECK_EQ(body.get_int("code"), 0);
        CHECK(!body.get("data").get_string("token").empty());

        std::string login_req = post_request("/lan/v1/auth/login", "{\"username\":\"eve\",\"password\":\"secret1\"}", "");
        login_req = "POST /lan/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
                    "Content-Type: application/json\r\nX-Rad-Device-Id: dev-http\r\n"
                    "X-Rad-Device-Name: HTTP%E6%B5%8B%E8%AF%95\r\nContent-Length: " +
                    std::to_string(std::string("{\"username\":\"eve\",\"password\":\"secret1\"}").size()) +
                    "\r\n\r\n{\"username\":\"eve\",\"password\":\"secret1\"}";
        const std::string login_raw = http_get_raw(lan_port, login_req);
        const json::Value login_body = json::Value::parse(http_body_of(login_raw));
        CHECK_EQ(login_body.get_int("code"), 0);
        const std::string token = login_body.get("data").get_string("token");
        CHECK(!token.empty());

        // 5) 元数据
        const std::string list_raw = http_get_raw(
            lan_port, "GET /lan/v1/library?limit=5 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
                      "X-Rad-Lan-Token: " + token + "\r\nX-Rad-Device-Id: dev-http\r\nX-Rad-Device-Name: HTTP%E6%B5%8B%E8%AF%95\r\n\r\n");
        CHECK_EQ(http_status_of(list_raw), 200);
        const json::Value list_body = json::Value::parse(http_body_of(list_raw));
        CHECK_EQ(list_body.get_int("code"), 0);
        CHECK_EQ(list_body.get("data").get_int("total"), 1);
        CHECK_EQ(list_body.get("data").get("items")[0].get_string("name"), std::string("夜曲"));

        // 6) 完整下载：200、内容一致、带附件文件名
        const std::string full_raw = http_get_raw(
            lan_port, "GET /lan/v1/library/" + sha + "/download HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
                      "X-Rad-Lan-Token: " + token + "\r\nX-Rad-Device-Id: dev-http\r\n\r\n");
        CHECK_EQ(http_status_of(full_raw), 200);
        CHECK_EQ(http_body_of(full_raw), content);
        const std::string headers = http_header_block(full_raw);
        CHECK(headers.find("Content-Disposition: attachment") != std::string::npos);
        CHECK(headers.find("filename*=UTF-8''") != std::string::npos);
        CHECK(headers.find("audio/flac") != std::string::npos);

        // 7) Range 断点下载：206 + 指定片段
        const std::string range_raw = http_get_raw(
            lan_port, "GET /lan/v1/library/" + sha + "/download HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
                      "X-Rad-Lan-Token: " + token + "\r\nRange: bytes=0-3\r\n\r\n");
        CHECK_EQ(http_status_of(range_raw), 206);
        CHECK_EQ(http_body_of(range_raw), content.substr(0, 4));
        CHECK(http_header_block(range_raw).find("Content-Range") != std::string::npos);

        // 8) 封面按图片 MIME 发送
        const std::string cover_raw = http_get_raw(
            lan_port, "GET /lan/v1/library/" + sha + "/cover HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n"
                      "X-Rad-Lan-Token: " + token + "\r\n\r\n");
        CHECK_EQ(http_status_of(cover_raw), 200);
        CHECK(http_header_block(cover_raw).find("image/jpeg") != std::string::npos);
        CHECK(http_body_of(cover_raw).size() == 11);

        // 9) 设备名 URL 解码入库
        bool found_device = false;
        for (const auto& dev : f.lan->devices()) {
            if (dev.id == "dev-http" && dev.name == "HTTP测试") found_device = true;
        }
        CHECK(found_device);
    }

    server.stop();
    loop.join();

    // 关闭监听后，端口释放、监听状态归零
    server.close_lan_listener();
    CHECK_FALSE(server.lan_listening());
    CHECK_EQ(server.lan_port(), static_cast<uint16_t>(0));
    CHECK_FALSE(f.lan->listener_running());
}

TEST_CASE(test_lan_client_connect_proxy_and_download) {
    // ---- 主机端（被连接的客户端）
    LanFixture host("client_host");
    const std::string content = "FAKEFLAC-REMOTE-DOWNLOAD-" + std::string(4096, 'Z');
    const std::string sha = host.add_track("夜曲", "周杰伦", content, true, true);
    json::Value host_patch = json::Value::object();
    host_patch.set("enabled", true);
    host_patch.set("host", std::string("127.0.0.1"));
    host_patch.set("port", 18980);
    host_patch.set("allow_register", true);
    host_patch.set("guest_enabled", true);
    host_patch.set("server_name", std::string("书房主机"));
    json::Value open = json::Value::array();
    open.push_back("com.radmusic.fake");
    host_patch.set("open_plugins", open);
    CHECK(host.lan->update_config(host_patch).ok());
    host.lan->set_guest_scope(scope_json(true, true, true, true, true, "all"));
    // 受限账号：无元数据查询、无下载
    LanScope limited_scope;
    limited_scope.library_query = false;
    limited_scope.library_download = false;
    limited_scope.plugin_use = false;
    auto limited = host.lan->create_account("limited", "secret1", "受限用户", &limited_scope);
    CHECK(limited.ok());

    HttpServer host_server("127.0.0.1", 0, *host.api);
    CHECK(host_server.start().ok());
    CHECK(host_server.bind_lan_listener("127.0.0.1", 0).ok());
    const uint16_t lan_port = host_server.lan_port();
    CHECK(lan_port != 0);
    std::thread host_loop([&host_server]() { host_server.serve_forever(30); });
    std::this_thread::sleep_for(std::chrono::milliseconds(100));

    // ---- 调用方（本机客户端）
    LanFixture client("client_side");
    CHECK(client.lan->client_device_name() == "Rad Music 客户端");

    // 1) 添加远程设备（自动探测在线）
    std::string host_id;
    {
        json::Value body = json::Value::object();
        body.set("name", std::string("书房主机"));
        body.set("host", std::string("127.0.0.1"));
        body.set("port", static_cast<long long>(lan_port));
        const ApiResponse added = call_lan(client, "POST /music/lan/client/hosts", body);
        CHECK(added.ok());
        host_id = added.data.get("host").get_string("id");
        CHECK(!host_id.empty());
        CHECK(added.data.get("host").get_bool("online"));
        CHECK(added.data.get("probe").get_bool("online"));
        CHECK_EQ(added.data.get("probe").get("info").get_string("name"), std::string("书房主机"));
        // 重复地址
        CHECK(call_lan(client, "POST /music/lan/client/hosts", body).code == ErrorCode::InvalidMetadata);
        // 非法端口
        json::Value bad = body;
        bad.set("port", 0);
        CHECK(call_lan(client, "POST /music/lan/client/hosts", bad).code == ErrorCode::InvalidMetadata);
    }

    // 2) 添加不可达设备：探测显示离线；connect 返回 1061 设备断连提示
    std::string dead_id;
    {
        uint16_t dead_port = 0;
        {
            HttpServer probe("127.0.0.1", 0, *client.api);
            CHECK(probe.start().ok());
            dead_port = probe.port();
            probe.stop();
        }
        json::Value body = json::Value::object();
        body.set("name", std::string("离线设备"));
        body.set("host", std::string("127.0.0.1"));
        body.set("port", static_cast<long long>(dead_port));
        const ApiResponse added = call_lan(client, "POST /music/lan/client/hosts", body);
        if (added.ok() && !added.data.get("probe").get_bool("online")) dead_id = added.data.get("host").get_string("id");
        if (!dead_id.empty()) {
            json::Value connect = json::Value::object();
            connect.set("host_id", dead_id);
            const ApiResponse failed = call_lan(client, "POST /music/lan/client/connect", connect);
            CHECK(failed.code == ErrorCode::DeviceOffline);
            CHECK(failed.message.find("设备已断连") != std::string::npos);
            CHECK(call_lan(client, "DELETE /music/lan/client/hosts/" + dead_id).ok());
        }
    }

    // 3) 未登录时调用曲库 → 1051 提示先登录 / 访客
    {
        json::Value body = json::Value::object();
        body.set("host_id", host_id);
        const ApiResponse denied = call_lan(client, "POST /music/lan/client/library", body);
        CHECK(denied.code == ErrorCode::Unauthorized);
        CHECK(denied.message.find("请先登录") != std::string::npos);
    }

    // 4) 访客登录 → 浏览元数据 → 调用插件 → 下载曲目并导入本机曲库
    {
        json::Value auth = json::Value::object();
        auth.set("host_id", host_id);
        auth.set("mode", std::string("guest"));
        const ApiResponse logged = call_lan(client, "POST /music/lan/client/auth", auth);
        CHECK(logged.ok());
        CHECK(logged.data.get("host").get_bool("authenticated"));
        CHECK(logged.data.get("host").get_bool("guest"));
        CHECK(logged.data.get("host").get("scope").get_bool("library_download"));

        json::Value lib = json::Value::object();
        lib.set("host_id", host_id);
        lib.set("q", std::string("夜曲"));
        const ApiResponse list = call_lan(client, "POST /music/lan/client/library", lib);
        CHECK(list.ok());
        CHECK_EQ(list.data.get_int("total"), 1);
        const json::Value& item = list.data.get("items")[0];
        CHECK_EQ(item.get_string("name"), std::string("夜曲"));
        CHECK(item.get_bool("downloadable"));
        const std::string filename = item.get_string("download_filename");
        CHECK(!filename.empty());

        json::Value plugins_body = json::Value::object();
        plugins_body.set("host_id", host_id);
        const ApiResponse plugins = call_lan(client, "POST /music/lan/client/plugins", plugins_body);
        CHECK(plugins.ok());
        CHECK_EQ(plugins.data.get_int("total"), 1);
        CHECK_EQ(plugins.data.get("items")[0].get_string("id"), std::string("com.radmusic.fake"));

        json::Value invoke = json::Value::object();
        invoke.set("host_id", host_id);
        invoke.set("plugin_id", std::string("com.radmusic.fake"));
        invoke.set("op", std::string("search"));
        json::Value params = json::Value::object();
        params.set("keyword", std::string("夜曲"));
        invoke.set("params", params);
        const ApiResponse invoked = call_lan(client, "POST /music/lan/client/invoke", invoke);
        CHECK(invoked.ok());
        CHECK_EQ(invoked.data.get("result").get("items")[0].get_string("name"), std::string("remote hit"));

        json::Value download = json::Value::object();
        download.set("host_id", host_id);
        download.set("sha", sha);
        download.set("title", std::string("夜曲"));
        download.set("filename", filename);
        const ApiResponse started = call_lan(client, "POST /music/lan/client/download", download);
        CHECK(started.ok());
        CHECK(started.data.get("download").get_bool("started"));

        std::string state;
        std::string error;
        for (int i = 0; i < 200; ++i) {
            client.lan->step();
            const json::Value jobs = client.lan->client_downloads_json();
            const json::Value& job = jobs.get("items")[0];
            state = job.get_string("state");
            error = job.get_string("error");
            if (state == "done" || state == "failed") break;
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
        }
        CHECK_EQ(state, std::string("done"));
        if (state != "done") ::radtest::note("下载任务错误：" + error);
        CHECK_EQ(error, std::string());
        CHECK(client.meta->count() >= 1);   // 已导入本机曲库

        // 下载任务列表接口
        const ApiResponse jobs = call_lan(client, "GET /music/lan/client/downloads");
        CHECK(jobs.ok());
        CHECK_EQ(jobs.data.get_int("total"), 1);
        CHECK_EQ(jobs.data.get("items")[0].get_string("state"), std::string("done"));

        // 主机侧设备记录：访客设备在线，下载记录有据可查
        CHECK_EQ(host.lan->online_device_count(), static_cast<size_t>(1));
        const json::Value records = host.lan->records_json("download", 10, 0, nullptr);
        CHECK(records.get_int("total") >= 1);
    }

    // 5) 注册 / 登录 / 退出 / 密码错误提示 / 权限不足透传
    {
        json::Value logout = json::Value::object();
        logout.set("host_id", host_id);
        CHECK(call_lan(client, "POST /music/lan/client/logout", logout).ok());

        json::Value auth = json::Value::object();
        auth.set("host_id", host_id);
        auth.set("mode", std::string("register"));
        auth.set("username", std::string("grace"));
        auth.set("password", std::string("secret1"));
        auth.set("display_name", std::string("Grace"));
        const ApiResponse registered = call_lan(client, "POST /music/lan/client/auth", auth);
        CHECK(registered.ok());
        CHECK(registered.data.get("host").get_bool("authenticated"));
        CHECK_FALSE(registered.data.get("host").get_bool("guest"));
        CHECK_EQ(registered.data.get("host").get_string("username"), std::string("grace"));

        // 退出后密码错误登录 → 透传 1051 文案
        CHECK(call_lan(client, "POST /music/lan/client/logout", logout).ok());
        json::Value bad_login = json::Value::object();
        bad_login.set("host_id", host_id);
        bad_login.set("mode", std::string("login"));
        bad_login.set("username", std::string("grace"));
        bad_login.set("password", std::string("wrong"));
        const ApiResponse failed = call_lan(client, "POST /music/lan/client/auth", bad_login);
        CHECK(failed.code == ErrorCode::Unauthorized);
        CHECK(failed.message.find("用户名或密码不正确") != std::string::npos);

        // 受限账号：元数据 / 下载均 1062 权限不足
        json::Value limit_login = bad_login;
        limit_login.set("username", std::string("limited"));
        limit_login.set("password", std::string("secret1"));
        const ApiResponse limited_logged = call_lan(client, "POST /music/lan/client/auth", limit_login);
        CHECK(limited_logged.ok());
        json::Value lib = json::Value::object();
        lib.set("host_id", host_id);
        const ApiResponse denied = call_lan(client, "POST /music/lan/client/library", lib);
        CHECK(denied.code == ErrorCode::LanAccessDenied);
        CHECK(denied.message.find("权限不足") != std::string::npos);
        CHECK(denied.message.find("元数据") != std::string::npos);

        // 权限不足的下载：任务失败并给出明确原因
        json::Value download = json::Value::object();
        download.set("host_id", host_id);
        download.set("sha", sha);
        download.set("filename", std::string("夜曲.flac"));
        const ApiResponse started = call_lan(client, "POST /music/lan/client/download", download);
        CHECK(started.ok());
        std::string state;
        std::string error;
        for (int i = 0; i < 100; ++i) {
            client.lan->step();
            const json::Value jobs = client.lan->client_downloads_json();
            const json::Value& job = jobs.get("items")[0];
            state = job.get_string("state");
            error = job.get_string("error");
            if (state == "done" || state == "failed") break;
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
        }
        CHECK_EQ(state, std::string("failed"));
        CHECK(error.find("下载失败") != std::string::npos);
        CHECK(error.find("权限不足") != std::string::npos);
    }

    // 6) 主机离线：状态查询显示离线，曲库调用返回 1061 设备断连提示
    host_server.stop();
    host_loop.join();
    {
        json::Value status = json::Value::object();
        status.set("host_id", host_id);
        const ApiResponse st = call_lan(client, "POST /music/lan/client/status", status);
        CHECK(st.ok());
        CHECK_FALSE(st.data.get_bool("online"));
        CHECK(st.data.get_string("message").find("设备已断连") != std::string::npos);

        json::Value lib = json::Value::object();
        lib.set("host_id", host_id);
        const ApiResponse failed = call_lan(client, "POST /music/lan/client/library", lib);
        CHECK(failed.code == ErrorCode::DeviceOffline);
        CHECK(failed.message.find("设备已断连") != std::string::npos);
    }

    // 7) 客户端持久化：重新加载后设备列表 / 任务记录仍在（任务不会自动重跑）
    {
        LanService reloaded(*client.paths);
        CHECK(reloaded.load().ok());
        CHECK_EQ(reloaded.hosts().size(), static_cast<size_t>(1));
        CHECK_EQ(reloaded.hosts()[0].port, lan_port);
        CHECK_EQ(reloaded.client_device_id(), client.lan->client_device_id());
    }
}

TEST_CASE(test_lan_auto_discovery) {
    // 1) 主机收到 UDP 探测包后立刻单播回信标（含名称 / 当前局域网端口）
    {
        LanFixture beacon_host("discover_beacon_host");
        beacon_host.lan->set_discovery_port(19101);
        CHECK(beacon_host.enable_lan(18767, true, true).ok());
        json::Value patch = json::Value::object();
        patch.set("server_name", std::string("书桌主机"));
        CHECK(beacon_host.lan->update_config(patch).ok());
        beacon_host.lan->step();   // 打开发现 socket，周期探测可忽略

        test_udp_socket probe_socket = test_udp_open_loopback(nullptr);
        CHECK(probe_socket != kBadTestUdp);
        if (probe_socket != kBadTestUdp) {
            test_udp_send(probe_socket, "127.0.0.1", 19101, "RADMUSIC_LAN_PROBE/1");
            beacon_host.lan->step();   // 读探测包并单播回信标
            const std::string reply = test_udp_recv(probe_socket);
            CHECK(reply.rfind("RADMUSIC_LAN_BEACON/1 ", 0) == 0);
            json::ParseError parse_error;
            const json::Value parsed =
                json::Value::parse(reply.substr(std::string("RADMUSIC_LAN_BEACON/1 ").size()), &parse_error);
            CHECK(parsed.is_object());
            CHECK_EQ(parsed.get_string("name"), std::string("书桌主机"));
            CHECK_EQ(parsed.get_int("port"), 18767);
            CHECK(parsed.get_bool("guest"));
            CHECK(!parsed.get_string("id").empty());
            test_udp_close(probe_socket);
        }
    }

    // 2) 客户端收到信标 → 自动登记主机 → 自动访客登录 → 统计代理可用；删除后不再被自动加回
    LanFixture host("discover_client_host");
    host.lan->set_discovery_port(0);
    json::Value host_patch = json::Value::object();
    host_patch.set("enabled", true);
    host_patch.set("host", std::string("127.0.0.1"));
    host_patch.set("port", 18981);
    host_patch.set("allow_register", true);
    host_patch.set("guest_enabled", true);
    host_patch.set("server_name", std::string("书房主机"));
    CHECK(host.lan->update_config(host_patch).ok());
    host.lan->set_guest_scope(scope_json(true, false, true, true, false, "none"));

    HttpServer host_server("127.0.0.1", 0, *host.api);
    CHECK(host_server.start().ok());
    CHECK(host_server.bind_lan_listener("127.0.0.1", 0).ok());
    const uint16_t lan_port = host_server.lan_port();
    CHECK(lan_port != 0);
    std::thread host_loop([&host_server]() { host_server.serve_forever(30); });
    std::this_thread::sleep_for(std::chrono::milliseconds(100));

    LanFixture client("discover_client_side");
    client.lan->set_discovery_port(19102);
    client.lan->step();   // 绑定发现端口

    test_send_broadcast_beacon("127.0.0.1", 19102, "disc-host-001", "书房主机", lan_port, true);
    std::string host_id;
    bool authenticated = false;
    for (int i = 0; i < 150; ++i) {
        client.lan->step();
        const auto hosts = client.lan->hosts();
        if (!hosts.empty()) {
            host_id = hosts[0].id;
            if (hosts[0].authenticated) {
                authenticated = true;
                CHECK(hosts[0].auto_discovered);
                CHECK(hosts[0].guest);
                CHECK(hosts[0].online);
                CHECK_EQ(hosts[0].name, std::string("书房主机"));
                CHECK_EQ(hosts[0].host, std::string("127.0.0.1"));
                CHECK_EQ(hosts[0].port, lan_port);
                CHECK_EQ(hosts[0].remote_id, std::string("disc-host-001"));
                break;
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    CHECK(authenticated);
    CHECK(!host_id.empty());
    CHECK_EQ(client.lan->hosts().size(), static_cast<size_t>(1));

    // 自动访客连接后：本机统计代理可以直接走这台主机（统计同步无需手动选主机）
    if (!host_id.empty()) {
        json::Value stats = json::Value::object();
        stats.set("host_id", host_id);
        const ApiResponse sync = call_lan(client, "POST /music/lan/client/stats", stats);
        CHECK(sync.ok());

        // 持久化包含自动发现 / 对端实例 id 信息
        {
            LanService reloaded(*client.paths);
            CHECK(reloaded.load().ok());
            CHECK_EQ(reloaded.hosts().size(), static_cast<size_t>(1));
            CHECK(reloaded.hosts()[0].auto_discovered);
            CHECK_EQ(reloaded.hosts()[0].remote_id, std::string("disc-host-001"));
        }

        // 用户主动删除：记住屏蔽，同一主机再次广播也不会被自动加回来
        CHECK(call_lan(client, "DELETE /music/lan/client/hosts/" + host_id).ok());
        test_send_broadcast_beacon("127.0.0.1", 19102, "disc-host-001", "书房主机", lan_port, true);
        for (int i = 0; i < 8; ++i) {
            client.lan->step();
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
        }
        CHECK(client.lan->hosts().empty());
    }

    // 3) 主机未开启局域网开放时不回应探测包
    {
        LanFixture closed_host("discover_closed_host");
        closed_host.lan->set_discovery_port(19103);
        closed_host.lan->step();
        test_udp_socket probe_socket = test_udp_open_loopback(nullptr);
        if (probe_socket != kBadTestUdp) {
            test_udp_send(probe_socket, "127.0.0.1", 19103, "RADMUSIC_LAN_PROBE/1");
            closed_host.lan->step();
            CHECK(test_udp_recv(probe_socket).empty());
            test_udp_close(probe_socket);
        }
    }

    host_server.stop();
    host_loop.join();
}
