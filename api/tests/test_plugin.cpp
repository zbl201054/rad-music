// 插件框架测试（pluginapi.md）：plugindefine.json 解析 / 校验、.rdp 安装（含密码加密包）、
// pluginapi 鉴权与会话转发。
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <thread>

#include "radmusic/archive.hpp"
#include "radmusic/crypto.hpp"
#include "radmusic/http.hpp"
#include "radmusic/plugin.hpp"
#include "radmusic/pluginapi.hpp"
#include "radmusic/remote_source.hpp"
#include "radmusic/rdp.hpp"
#include "test_framework.hpp"

using namespace radmusic;

namespace {

std::filesystem::path fresh_root(const std::string& name) {
    const auto root = std::filesystem::path("build") / "tmp_plugin" / name;
    std::error_code ec;
    std::filesystem::remove_all(root, ec);
    std::filesystem::create_directories(root, ec);
    return root;
}

void write_file(const std::filesystem::path& path, const std::string& content) {
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out.write(content.data(), static_cast<std::streamsize>(content.size()));
}

std::string read_file(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary);
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

// 建一个可安装的插件目录（plugindefine.json + main.py + icon.png + settings/qps.json + panel）
std::filesystem::path make_plugin_tree(const std::filesystem::path& root, const std::string& pkg,
                                       const std::string& version) {
    const std::filesystem::path dir = root / pkg;
    json::Value manifest = json::Value::object();
    manifest.set("name", "测试插件");
    manifest.set("pakagename", pkg);
    manifest.set("api_version", "1");
    manifest.set("version", version);
    manifest.set("developer", "test");
    manifest.set("op", [] {
        json::Value arr = json::Value::array();
        arr.push_back("search");
        arr.push_back("get_song");
        return arr;
    }());
    manifest.set("platform", [] {
        json::Value arr = json::Value::array();
        arr.push_back("example");
        return arr;
    }());
    json::Value level = json::Value::object();
    level.set("id", "lossless");
    level.set("label", "无损");
    level.set("level", "lossless");
    level.set("lossless", true);
    json::Value levels = json::Value::array();
    levels.push_back(level);
    json::Value musicversion = json::Value::object();
    musicversion.set("quality_levels", levels);
    manifest.set("musicversion", musicversion);
    manifest.set("access", [] {
        json::Value arr = json::Value::array();
        arr.push_back("network");
        return arr;
    }());
    manifest.set("settings", [] {
        json::Value arr = json::Value::array();
        arr.push_back("qps");
        return arr;
    }());
    manifest.set("icon", "icon.png");
    manifest.set("sidebar", false);
    write_file(dir / "plugindefine.json", manifest.dump(2));
    write_file(dir / "main.py", "print('stub')\n");
    write_file(dir / "icon.png", std::string("\x89PNG\r\n\x1a\n", 8));
    write_file(dir / "settings" / "qps.json",
               "{\"key\":\"qps\",\"label\":\"QPS\",\"type\":\"int\",\"default\":5}");
    return dir;
}

std::string pack_dir(const std::filesystem::path& dir, const std::filesystem::path& target) {
    std::vector<archive::ZipWriteItem> items;
    std::error_code ec;
    for (const auto& entry : std::filesystem::recursive_directory_iterator(dir, ec)) {
        if (ec) break;
        if (!entry.is_regular_file()) continue;
        archive::ZipWriteItem item;
        item.name = std::filesystem::relative(entry.path(), dir, ec).generic_u8string();
        item.path = entry.path();
        items.push_back(std::move(item));
    }
    std::string error;
    if (!archive::write_zip(target, items, &error)) return error.empty() ? "write_zip failed" : error;
    return std::string();
}

struct HttpResponseData {
    int status = 0;
    json::Value body;
};

HttpResponseData post_json(const std::string& url, const std::string& path, const std::string& body,
                           const std::string& token) {
    std::string host;
    uint16_t port = 80;
    std::string prefix;
    HttpResponseData out;
    if (!parse_endpoint(url, &host, &port, &prefix)) return out;
    std::string raw = "POST " + prefix + path + " HTTP/1.1\r\n";
    raw += "Host: " + host + ":" + std::to_string(port) + "\r\n";
    raw += "Content-Type: application/json; charset=utf-8\r\n";
    if (!token.empty()) raw += "Authorization: Bearer " + token + "\r\n";
    raw += "Content-Length: " + std::to_string(body.size()) + "\r\n";
    raw += "Connection: close\r\n\r\n";
    raw += body;
    auto response = http_roundtrip(host, port, raw, 8000);
    if (!response.ok()) return out;
    const std::string& text = response.value();
    const size_t header_end = text.find("\r\n\r\n");
    if (header_end == std::string::npos) return out;
    const size_t space = text.find(' ');
    if (space != std::string::npos) out.status = std::atoi(text.c_str() + space + 1);
    out.body = json::Value::parse(text.substr(header_end + 4));
    return out;
}

}  // namespace

TEST_CASE(test_plugin_manifest_spec_fields) {
    const std::string text = R"({
      "name": "示例音乐", "pakagename": "com.example.music", "api_version": "1", "version": "1.0.0",
      "developer": "Example", "description": "示例",
      "op": ["search", "get_song", "search"],
      "platform": "example",
      "musicversion": {"quality_levels": [
        {"id": "standard", "label": "标准", "level": "low"},
        {"id": "lossless", "label": "无损", "level": "lossless", "lossless": true}
      ]},
      "access": ["network", "account"],
      "settings": ["qps"],
      "sec": null, "icon": "icon.png", "sidebar": false,
      "limits": {"max_concurrency": 2, "qps": 7},
      "min_host_version": "0.15.0"
    })";
    json::Value parsed = json::Value::parse(text);
    CHECK(parsed.is_object());
    PluginManifest manifest = PluginManifest::from_json(parsed);
    CHECK_EQ(manifest.id, std::string("com.example.music"));
    CHECK_EQ(manifest.pakagename, std::string("com.example.music"));
    CHECK(manifest.type == PluginType::Source);
    CHECK_EQ(manifest.platforms.size(), size_t(1));
    CHECK_EQ(manifest.platforms.front(), std::string("example"));
    CHECK(manifest.has_capability("search"));
    CHECK(manifest.has_capability("get_song"));
    CHECK_EQ(manifest.capabilities.size(), size_t(2));   // 重复项去重
    CHECK(manifest.has_permission("account"));
    CHECK_EQ(manifest.quality_levels.size(), size_t(2));
    CHECK_EQ(manifest.limits.qps, 7);
    CHECK_EQ(manifest.min_host_version, std::string("0.15.0"));
    CHECK(manifest.validate("1", "1.2.0").ok());
    // 宿主版本太低 → 1045
    const Status too_old = manifest.validate("1", "0.10.0");
    CHECK_FALSE(too_old.ok());
    CHECK(too_old.code == ErrorCode::Incompatible);
    // 音源插件声明 ui → 非法
    PluginManifest with_ui = manifest;
    with_ui.ui.panel = "panel.html";
    CHECK_FALSE(with_ui.validate("1", "1.2.0").ok());
    // 功能插件不得声明 platform/musicversion，且必须有入口
    PluginManifest function_plugin;
    function_plugin.id = "com.example.tools";
    function_plugin.pakagename = "com.example.tools";
    function_plugin.name = "工具";
    function_plugin.type = PluginType::Function;
    CHECK_FALSE(function_plugin.validate("1", "1.2.0").ok());   // 没有 functions/ui/sidebar
    function_plugin.functions = {"convert"};
    CHECK(function_plugin.validate("1", "1.2.0").ok());
    function_plugin.platforms = {"example"};
    CHECK_FALSE(function_plugin.validate("1", "1.2.0").ok());
}

TEST_CASE(test_plugin_pakagename_and_semver) {
    CHECK(pakagename_valid("com.example.music"));
    CHECK(pakagename_valid("com.radmusic.netease"));
    CHECK_FALSE(pakagename_valid("netease"));
    CHECK_FALSE(pakagename_valid("Com.Example.Music"));
    CHECK_FALSE(pakagename_valid("com..music"));
    CHECK_FALSE(pakagename_valid(".com.example"));

    CHECK(semver_valid("1.0.0"));
    CHECK(semver_valid("1.2.3-beta.1"));
    CHECK_FALSE(semver_valid("1"));
    CHECK_EQ(semver_compare("1.0.0", "1.0.0"), 0);
    CHECK_EQ(semver_compare("1.0.0", "1.2.0"), -1);
    CHECK_EQ(semver_compare("1.10.0", "1.9.9"), 1);
    CHECK_EQ(semver_compare("1.0.0-beta.1", "1.0.0"), -1);
}

TEST_CASE(test_rdp_install_plain_and_versions) {
    const auto root = fresh_root("plain");
    const std::string pkg = "com.example.music";
    const auto tree = make_plugin_tree(root / "src", pkg, "1.0.0");
    const auto package = root / (pkg + "-1.0.0.rdp");
    CHECK_EQ(pack_dir(tree, package), std::string());
    const auto plugins_dir = root / "plugins";

    auto installed = rdp::install(package, plugins_dir, "");
    CHECK(installed.ok());
    if (!installed.ok()) {
        radtest::note(installed.status().message);
        return;
    }
    CHECK_EQ(installed.value().manifest.id, pkg);
    CHECK_EQ(installed.value().sec_mode, std::string("none"));
    CHECK(std::filesystem::exists(plugins_dir / pkg / "plugindefine.json"));
    CHECK(std::filesystem::exists(plugins_dir / pkg / "main.py"));
    // 注册表由宿主调用 write_registry 生成（安装器只管目录与文件）
    CHECK(rdp::write_registry(plugins_dir, {installed.value().manifest}).ok());
    CHECK(std::filesystem::exists(plugins_dir / "registry.json"));

    // 声明了 settings 但包里缺定义文件 → 1041
    const auto broken_tree = make_plugin_tree(root / "broken", "com.example.broken", "1.0.0");
    std::error_code ec;
    std::filesystem::remove(broken_tree / "settings" / "qps.json", ec);
    const auto broken = root / "com.example.broken-1.0.0.rdp";
    CHECK_EQ(pack_dir(broken_tree, broken), std::string());
    auto broken_result = rdp::install(broken, plugins_dir, "");
    CHECK_FALSE(broken_result.ok());
    CHECK(broken_result.status().code == ErrorCode::InvalidManifest);

    // 同版本重装 → 1044
    auto same = rdp::install(package, plugins_dir, "");
    CHECK_FALSE(same.ok());
    CHECK(same.status().code == ErrorCode::PackageConflict);

    // 升级：1.1.0 覆盖 1.0.0（保留目录、标记 upgraded）
    const auto newer_tree = make_plugin_tree(root / "src2", pkg, "1.1.0");
    const auto newer = root / (pkg + "-1.1.0.rdp");
    CHECK_EQ(pack_dir(newer_tree, newer), std::string());
    auto upgraded = rdp::install(newer, plugins_dir, "");
    CHECK(upgraded.ok());
    if (upgraded.ok()) {
        CHECK(upgraded.value().upgraded);
        CHECK_EQ(upgraded.value().previous_version, std::string("1.0.0"));
        auto manifest = rdp::read_manifest(plugins_dir / pkg, "1");
        CHECK(manifest.ok());
        if (manifest.ok()) CHECK_EQ(manifest.value().version, std::string("1.1.0"));
    }

    // 降级：默认拒绝（1044）
    auto downgrade = rdp::install(package, plugins_dir, "");
    CHECK_FALSE(downgrade.ok());
    CHECK(downgrade.status().code == ErrorCode::PackageConflict);

    // 非 .rdp → 1040
    auto wrong_ext = rdp::install(plugins_dir / "registry.json", plugins_dir, "");
    CHECK_FALSE(wrong_ext.ok());
    CHECK(wrong_ext.status().code == ErrorCode::InvalidPackage);
}

TEST_CASE(test_rdp_install_encrypted_password) {
    const auto root = fresh_root("encrypted");
    const std::string pkg = "com.example.secret";
    const std::string password = "s3cret-pass";
    const std::string sec = "0123456789abcdef0123456789abcdef";
    const std::string secsha = crypto::sha256_hex(password + sec);

    // 内层 ZIP：main.py + panel.html（清单与图标不进内层）
    const auto inner_dir = root / "inner";
    write_file(inner_dir / "main.py", "print('secret')\n");
    write_file(inner_dir / "panel.html", "<html></html>");
    const auto inner_zip = root / "inner.zip";
    CHECK_EQ(pack_dir(inner_dir, inner_zip), std::string());
    const std::string inner_bytes = read_file(inner_zip);

    // AES-256-GCM：K = PBKDF2(密码, salt=sec)，AAD 绑定 pakagename+version
    const crypto::Bytes salt(sec.begin(), sec.end());
    crypto::Bytes key = crypto::pbkdf2_hmac_sha256(password, salt, 310000, 32);
    CHECK_EQ(key.size(), size_t(32));
    std::array<uint8_t, 32> key_array{};
    std::copy(key.begin(), key.end(), key_array.begin());
    crypto::Bytes nonce = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12};
    const std::string aad = "RDP1|" + pkg + "|1.0.0";
    auto sealed = crypto::aes256_gcm_encrypt(key_array, nonce, crypto::Bytes(inner_bytes.begin(), inner_bytes.end()),
                                             crypto::Bytes(aad.begin(), aad.end()));
    CHECK(sealed.ok);

    std::string payload("RDP1");
    payload.push_back(static_cast<char>(1));
    payload.push_back(static_cast<char>(1));
    payload.push_back(static_cast<char>((310000 >> 24) & 0xFF));
    payload.push_back(static_cast<char>((310000 >> 16) & 0xFF));
    payload.push_back(static_cast<char>((310000 >> 8) & 0xFF));
    payload.push_back(static_cast<char>(310000 & 0xFF));
    for (uint8_t byte : nonce) payload.push_back(static_cast<char>(byte));
    payload.append(reinterpret_cast<const char*>(sealed.data.data()), sealed.data.size());

    json::Value manifest = json::Value::object();
    manifest.set("name", "加密插件");
    manifest.set("pakagename", pkg);
    manifest.set("api_version", "1");
    manifest.set("version", "1.0.0");
    manifest.set("developer", "test");
    manifest.set("op", [] {
        json::Value arr = json::Value::array();
        arr.push_back("settings");
        return arr;
    }());
    manifest.set("functions", [] {
        json::Value arr = json::Value::array();
        arr.push_back("lyrics");
        return arr;
    }());
    manifest.set("access", json::Value::array());
    manifest.set("ui", [] {
        json::Value ui = json::Value::object();
        ui.set("panel", "panel.html");
        return ui;
    }());
    manifest.set("icon", "icon.png");
    manifest.set("sec", sec);
    manifest.set("secsha", secsha);

    const auto package = root / (pkg + "-1.0.0.rdp");
    std::vector<archive::ZipWriteItem> items;
    items.push_back(archive::ZipWriteItem{"plugindefine.json", manifest.dump(2), {}});
    items.push_back(archive::ZipWriteItem{"icon.png", std::string("\x89PNG\r\n\x1a\n", 8), {}});
    items.push_back(archive::ZipWriteItem{"payload.rdpenc", payload, {}});
    std::string zip_error;
    CHECK(archive::write_zip(package, items, &zip_error));

    const auto plugins_dir = root / "plugins";
    // 没给密码 → 1043
    auto no_password = rdp::install(package, plugins_dir, "");
    CHECK_FALSE(no_password.ok());
    CHECK(no_password.status().code == ErrorCode::SignatureMismatch);
    // 密码错误 → 1043
    auto wrong = rdp::install(package, plugins_dir, "wrong-password");
    CHECK_FALSE(wrong.ok());
    CHECK(wrong.status().code == ErrorCode::SignatureMismatch);
    // 正确密码 → 安装成功，内层文件解出
    auto installed = rdp::install(package, plugins_dir, password);
    if (!installed.ok()) radtest::note(installed.status().message);
    CHECK(installed.ok());
    if (installed.ok()) {
        CHECK(installed.value().verified);
        CHECK_EQ(installed.value().sec_mode, std::string("password"));
        CHECK(std::filesystem::exists(plugins_dir / pkg / "main.py"));
        CHECK(std::filesystem::exists(plugins_dir / pkg / "panel.html"));
        CHECK(std::filesystem::exists(plugins_dir / pkg / "plugindefine.json"));
    }
    // 明文层混入额外文件 → 1042（绕过加密）
    std::vector<archive::ZipWriteItem> unsafe_items = items;
    unsafe_items.push_back(archive::ZipWriteItem{"main.py", "print('bypass')\n", {}});
    const auto unsafe_package = root / (pkg + "-1.0.1.rdp");
    CHECK(archive::write_zip(unsafe_package, unsafe_items, &zip_error));
    auto unsafe = rdp::install(unsafe_package, plugins_dir, password);
    CHECK_FALSE(unsafe.ok());
    CHECK(unsafe.status().code == ErrorCode::UnsafePackage);
}

TEST_CASE(test_pluginapi_auth_register_and_call) {
    PluginApi api;
    PluginApi::Config config;
    config.port = 0;   // 由系统分配，避免与真实宿主 8730 冲突
    config.host_version = "1.2.0";
    const Status started = api.start(config);
    CHECK(started.ok());
    if (!started.ok()) {
        radtest::note(started.message);
        return;
    }
    CHECK(api.port() != 0);

    const std::string pkg = "com.example.pluginapi";
    const std::string token = api.issue_token(pkg);

    // 错误 token → 1051
    json::Value bad = json::Value::object();
    bad.set("api_version", "1");
    bad.set("pakagename", pkg);
    bad.set("token", "not-the-token");
    auto rejected = post_json(api.url(), "/v1/register", bad.dump(), "");
    CHECK(rejected.body.is_object());
    CHECK_EQ(rejected.body.get_int("code", -1), static_cast<int64_t>(ErrorCode::Unauthorized));
    CHECK_FALSE(api.has_session(pkg));

    // 正确 token → 拿到 session（回调为空也允许：插件只用宿主数据时不必开 DISPATCH 端口）
    json::Value body = json::Value::object();
    body.set("api_version", "1");
    body.set("pakagename", pkg);
    body.set("token", token);
    auto registered = post_json(api.url(), "/v1/register", body.dump(), "");
    CHECK(registered.body.is_object());
    CHECK_EQ(registered.body.get_int("code", -1), static_cast<int64_t>(0));
    const std::string session = registered.body.find("data") ? registered.body.get("data").get_string("session")
                                                            : std::string();
    CHECK(!session.empty());
    CHECK(api.has_session(pkg));

    // 主线程 drain：把插件请求交给宿主实现
    std::atomic<bool> running{true};
    std::thread drainer([&api, &running]() {
        while (running.load()) {
            api.drain();
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
    });
    api.set_host_handler([](const HostCall& call) -> HostReply {
        if (call.service == "REGISTER") {
            json::Value data = json::Value::object();
            data.set("permissions", json::Value::array());
            return HostReply(data);
        }
        if (call.service == "GET") {
            json::Value data = json::Value::object();
            data.set("state", "playing");
            return HostReply(data);
        }
        if (call.service == "NOTICE") {
            // 权限被拒时也要把 requires_consent 透出来（pluginapi.md 11.2）
            json::Value data = json::Value::object();
            data.set("permission", "notify");
            data.set("requires_consent", true);
            return HostReply(Status(ErrorCode::PermissionDenied, "需要用户同意：消息提示"), data);
        }
        return HostReply(Status(ErrorCode::UnsupportedInMode, "测试未实现"));
    });

    json::Value call = json::Value::object();
    call.set("api_version", "1");
    call.set("id", "req-1");
    call.set("session", session);
    call.set("service", "GET");
    call.set("op", "music");
    json::Value params = json::Value::object();
    params.set("action", "status");
    call.set("params", params);
    auto answered = post_json(api.url(), "/v1/call", call.dump(), token);
    CHECK_EQ(answered.body.get_int("code", -1), static_cast<int64_t>(0));
    if (const json::Value* data = answered.body.find("data")) {
        CHECK_EQ(data->get_string("state"), std::string("playing"));
    }

    // 缺 token 但带了会话 → 1052（会话失效/被替换）
    auto anonymous = post_json(api.url(), "/v1/call", call.dump(), "");
    CHECK_EQ(anonymous.body.get_int("code", -1), static_cast<int64_t>(ErrorCode::SessionExpired));
    // 既没有 token 也没有会话 → 1051
    json::Value bare = json::Value::object();
    bare.set("api_version", "1");
    bare.set("service", "GET");
    bare.set("op", "music");
    auto untokened = post_json(api.url(), "/v1/call", bare.dump(), "");
    CHECK_EQ(untokened.body.get_int("code", -1), static_cast<int64_t>(ErrorCode::Unauthorized));

    // 权限被拒：code=1053 且 data 带 requires_consent
    json::Value notice = json::Value::object();
    notice.set("api_version", "1");
    notice.set("session", session);
    notice.set("service", "NOTICE");
    notice.set("params", json::Value::object());
    auto denied = post_json(api.url(), "/v1/call", notice.dump(), token);
    CHECK_EQ(denied.body.get_int("code", -1), static_cast<int64_t>(ErrorCode::PermissionDenied));
    if (const json::Value* data = denied.body.find("data")) {
        CHECK(data->get_bool("requires_consent"));
        CHECK_EQ(data->get_string("permission"), std::string("notify"));
    }

    // 未注册会话的 dispatch → 1055
    auto dispatched = api.dispatch("com.example.missing", "search", json::Value::object(), 1000);
    CHECK_FALSE(dispatched.ok());
    CHECK(dispatched.status().code == ErrorCode::NotReady);

    running.store(false);
    drainer.join();
    api.stop();
    CHECK_FALSE(api.running());
}
