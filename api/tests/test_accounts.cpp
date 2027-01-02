// 宿主账户系统测试：本地账户 / 会话（本机永不失效 + 固定失效日期）/ 插件账户（多账号 + 访问权 + 加密存储）/ 曲库权限 / 插件凭据注入
#include <ctime>
#include <filesystem>
#include <fstream>
#include <memory>
#include <string>

#include "radmusic/accounts.hpp"
#include "radmusic/api.hpp"
#include "radmusic/engine.hpp"
#include "radmusic/plugin.hpp"
#include "radmusic/storage.hpp"
#include "test_framework.hpp"

using namespace radmusic;

namespace {

std::filesystem::path accounts_fresh_root(const std::string& name) {
    const auto root = std::filesystem::path("build") / "tmp_accounts" / name;
    std::error_code ec;
    std::filesystem::remove_all(root, ec);
    std::filesystem::create_directories(root, ec);
    return root;
}

std::string read_all(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary);
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

class FakeAccountSource : public ISourcePlugin {
public:
    FakeAccountSource() {
        manifest_.id = "com.radmusic.netease";
        manifest_.pakagename = manifest_.id;
        manifest_.name = "Fake Netease";
        manifest_.type = PluginType::Source;
        manifest_.transport = "http";
        manifest_.platforms = {"netease"};
        manifest_.capabilities = {"search", "check_login", "login_cookie", "login_qr_start", "login_qr_check", "logout"};
        manifest_.permissions = {"network", "account"};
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
        const json::Value& host = params.get("_host_account");
        const std::string cookie = host.is_object() ? host.get_string("cookie") : std::string();
        if (op == "login_cookie") {
            const std::string text = params.get_string("cookie");
            if (text.find("MUSIC_U=") == std::string::npos) {
                return Result<json::Value>::failure(ErrorCode::InvalidMetadata, "bad cookie");
            }
            json::Value v = json::Value::object();
            v.set("logged_in", true);
            v.set("nickname", std::string("Tester-") + text.substr(text.find("MUSIC_U=") + 8, 3));
            v.set("user_id", std::string("42"));
            v.set("vip", true);
            v.set("credential", text);
            return Result<json::Value>::success(v);
        }
        if (op == "check_login") {
            json::Value v = json::Value::object();
            v.set("logged_in", cookie.find("MUSIC_U=") != std::string::npos);
            v.set("nickname", std::string("Tester"));
            return Result<json::Value>::success(v);
        }
        if (op == "search") {
            json::Value v = json::Value::object();
            v.set("items", json::Value::array());
            return Result<json::Value>::success(v);
        }
        if (op == "login_qr_start") {
            json::Value v = json::Value::object();
            v.set("key", std::string("qrkey"));
            v.set("url", std::string("https://example.invalid/qr"));
            return Result<json::Value>::success(v);
        }
        return Result<json::Value>::success(json::Value::object());
    }

    std::string last_op;
    json::Value last_params = json::Value::object();

private:
    PluginManifest manifest_;
};

ApiResponse call_with_token(ApiDispatcher& api, const std::string& method_and_path, const json::Value& body,
                            const std::string& token) {
    ApiRequest request;
    const size_t space = method_and_path.find(' ');
    std::string target(method_and_path);
    if (space != std::string::npos) {
        request.method = method_and_path.substr(0, space);
        target = method_and_path.substr(space + 1);
    }
    request.path = target;
    request.body = body;
    request.account_token = token;
    return api.handle(request);
}

}  // namespace

TEST_CASE(test_accounts_local_and_sessions) {
    const auto root = accounts_fresh_root("local");
    LibraryPaths paths(root);
    paths.ensure_layout();
    AccountStore store(paths);
    CHECK(store.load().ok());
    CHECK_FALSE(store.initialized());
    CHECK(store.require_login());

    // 非法输入
    CHECK_FALSE(store.create_account("a", "secret1", "").ok());
    CHECK_FALSE(store.create_account("owner", "123", "").ok());

    auto first = store.create_account("owner", "secret1", "所有者");
    CHECK(first.ok());
    CHECK_EQ(first.value().role, std::string("owner"));
    CHECK(store.initialized());
    CHECK_EQ(store.library_owner(), first.value().id);

    // 重名 / 追加账户
    CHECK_FALSE(store.create_account("owner", "secret2", "").ok());
    auto second = store.create_account("alice", "secret2", "Alice", "member");
    CHECK(second.ok());
    CHECK_EQ(second.value().role, std::string("member"));
    auto admin = store.create_account("root2", "secret3", "", "admin");
    CHECK(admin.ok());
    CHECK_EQ(admin.value().role, std::string("admin"));

    // 密码校验（PBKDF2 加盐）
    CHECK(store.verify_password(first.value().id, "secret1"));
    CHECK_FALSE(store.verify_password(first.value().id, "secret2"));
    CHECK(store.verify_login("alice", "secret2").ok());
    CHECK_FALSE(store.verify_login("alice", "wrong").ok());

    // 改密
    CHECK_FALSE(store.change_password(second.value().id, "wrong", "newpass1", true).ok());
    CHECK(store.change_password(second.value().id, "secret2", "newpass1", true).ok());
    CHECK_FALSE(store.verify_password(second.value().id, "secret2"));
    CHECK(store.verify_password(second.value().id, "newpass1"));

    // 会话
    const std::string token = store.create_session(first.value().id);
    CHECK_FALSE(token.empty());
    auto resolved = store.resolve_session(token);
    CHECK(resolved.has_value());
    CHECK_EQ(*resolved, first.value().id);
    CHECK_FALSE(store.resolve_session("bogus").has_value());
    store.destroy_session(token);
    CHECK_FALSE(store.resolve_session(token).has_value());

    // 删除保护：初始所有者 / 曲库所有者不可删
    CHECK_FALSE(store.delete_account(first.value().id).ok());
    CHECK(store.delete_account(admin.value().id).ok());
    CHECK(store.find_account(admin.value().id) == nullptr);

    // 持久化：重新加载后账户与密码仍可用
    AccountStore reloaded(paths);
    CHECK(reloaded.load().ok());
    CHECK_EQ(reloaded.account_count(), static_cast<size_t>(2));
    CHECK(reloaded.verify_login("owner", "secret1").ok());
    CHECK(reloaded.verify_login("alice", "newpass1").ok());
    // 落盘文件不出现明文密码
    const std::string text = read_all(root / "accounts" / "accounts.json");
    CHECK(text.find("secret1") == std::string::npos);
    CHECK(text.find("newpass1") == std::string::npos);
}

TEST_CASE(test_accounts_session_expiry) {
    const auto root = accounts_fresh_root("sessions");
    LibraryPaths paths(root);
    paths.ensure_layout();
    AccountStore store(paths);
    CHECK(store.load().ok());
    auto owner = store.create_account("owner", "secret1", "");
    CHECK(owner.ok());
    const std::string owner_id = owner.value().id;

    // 本机（回环地址）发起：local 标记 + 永不失效；远程发起：默认 30 天活跃窗口
    const std::string local_token = store.create_session(owner_id, "127.0.0.1");
    const std::string remote_token = store.create_session(owner_id, "192.168.1.66");
    const std::string v6_token = store.create_session(owner_id, "::1");
    auto local_session = store.find_session(local_token);
    auto remote_session = store.find_session(remote_token);
    auto v6_session = store.find_session(v6_token);
    CHECK(local_session.has_value());
    CHECK(local_session->local);
    CHECK_EQ(local_session->expires_at, 0LL);
    CHECK(remote_session.has_value());
    CHECK_FALSE(remote_session->local);
    CHECK_EQ(remote_session->expires_at, 0LL);
    CHECK(v6_session.has_value());
    CHECK(v6_session->local);
    CHECK_EQ(store.sessions().size(), static_cast<size_t>(3));

    // 重启后本机 / 远程会话都能凭落盘令牌恢复
    {
        AccountStore reloaded(paths);
        CHECK(reloaded.load().ok());
        CHECK(reloaded.resolve_session(local_token).has_value());
        CHECK(reloaded.resolve_session(remote_token).has_value());
    }

    const long long now = static_cast<long long>(std::time(nullptr));
    // 管理员给远程会话指定未来失效日期 → 仍有效且落盘
    CHECK(store.set_session_expiry(remote_token, now + 3600).ok());
    CHECK(store.resolve_session(remote_token).has_value());
    CHECK_EQ(store.find_session(remote_token)->expires_at, now + 3600);

    // 指定过去的失效日期 → 解析时立即清理
    CHECK(store.set_session_expiry(remote_token, now - 1).ok());
    CHECK_FALSE(store.resolve_session(remote_token).has_value());

    // 本机会话改成固定日期再改回默认（0）→ 恢复永不失效
    CHECK(store.set_session_expiry(local_token, now + 60).ok());
    CHECK(store.resolve_session(local_token).has_value());
    CHECK(store.set_session_expiry(local_token, 0).ok());
    CHECK(store.resolve_session(local_token).has_value());
    CHECK_EQ(store.find_session(local_token)->expires_at, 0LL);

    // 不存在的会话返回错误
    CHECK_FALSE(store.set_session_expiry("nope", now + 60).ok());

    // local 标记与固定失效日期都持久化；恢复默认后依旧永不失效
    CHECK(store.set_session_expiry(v6_token, now + 7200).ok());
    AccountStore reloaded(paths);
    CHECK(reloaded.load().ok());
    auto v6 = reloaded.find_session(v6_token);
    CHECK(v6.has_value());
    CHECK(v6->local);
    CHECK_EQ(v6->expires_at, now + 7200);
    CHECK(reloaded.set_session_expiry(v6_token, 0).ok());
    CHECK(reloaded.resolve_session(v6_token).has_value());
}

TEST_CASE(test_accounts_plugin_accounts_and_sharing) {
    const auto root = accounts_fresh_root("plugins");
    LibraryPaths paths(root);
    paths.ensure_layout();
    AccountStore store(paths);
    CHECK(store.load().ok());
    auto owner = store.create_account("owner", "secret1", "");
    auto alice = store.create_account("alice", "secret2", "");
    CHECK(owner.ok());
    CHECK(alice.ok());
    const std::string owner_id = owner.value().id;
    const std::string alice_id = alice.value().id;

    // 同一本地账户下可存同一插件的多个账号
    auto a1 = store.add_plugin_account(owner_id, "com.radmusic.netease", "netease", "主号", "MUSIC_U=alpha; __csrf=1",
                                       json::Value::object());
    auto a2 = store.add_plugin_account(owner_id, "com.radmusic.netease", "netease", "小号", "MUSIC_U=beta; __csrf=2",
                                       json::Value::object());
    CHECK(a1.ok());
    CHECK(a2.ok());
    CHECK_EQ(store.plugin_credential(a1.value().id), std::string("MUSIC_U=alpha; __csrf=1"));

    // 新加的账户自动成为当前使用
    const PluginAccountInfo* selected = store.select_plugin_account(owner_id, "com.radmusic.netease");
    CHECK(selected != nullptr);
    CHECK_EQ(selected->id, a2.value().id);
    CHECK(store.set_active_plugin_account(owner_id, "com.radmusic.netease", a1.value().id).ok());
    selected = store.select_plugin_account(owner_id, "com.radmusic.netease");
    CHECK_EQ(selected->id, a1.value().id);

    // 凭据加密落盘：accounts.json 不出现明文 Cookie
    const std::string disk = read_all(root / "accounts" / "accounts.json");
    CHECK(disk.find("MUSIC_U=alpha") == std::string::npos);
    CHECK(disk.find("MUSIC_U=beta") == std::string::npos);
    CHECK(disk.find("enc1:") != std::string::npos);

    // 访问权：默认私有，alice 看不到也用不了
    CHECK_EQ(store.visible_plugin_accounts(alice_id).size(), static_cast<size_t>(0));
    CHECK(store.select_plugin_account(alice_id, "com.radmusic.netease") == nullptr);
    CHECK_FALSE(store.set_plugin_access(a1.value().id, alice_id, "shared", {alice_id}).ok());   // 非所有者不能改
    CHECK(store.set_plugin_access(a1.value().id, owner_id, "shared", {alice_id}).ok());
    CHECK_EQ(store.visible_plugin_accounts(alice_id).size(), static_cast<size_t>(1));
    CHECK(store.select_plugin_account(alice_id, "com.radmusic.netease") != nullptr);
    CHECK_EQ(store.select_plugin_account(alice_id, "com.radmusic.netease")->id, a1.value().id);
    // 取消共享后不可见
    CHECK(store.set_plugin_access(a1.value().id, owner_id, "private", {}).ok());
    CHECK_EQ(store.visible_plugin_accounts(alice_id).size(), static_cast<size_t>(0));
    // 恢复共享供后续插件请求注入测试
    CHECK(store.set_plugin_access(a1.value().id, owner_id, "shared", {alice_id}).ok());

    // 插件参数注入：当前账户的当前插件账户凭据；登录类 op 不携带旧凭据并返回 credential 标记
    store.set_context_account(owner_id);
    json::Value search_params = json::Value::object();
    json::Value augmented = store.augment_plugin_params("com.radmusic.netease", "search", search_params);
    CHECK(augmented.contains("_host_account"));
    const json::Value& host_account = augmented.get("_host_account");
    CHECK(host_account.get_bool("managed"));
    CHECK_EQ(host_account.get_string("cookie"), std::string("MUSIC_U=alpha; __csrf=1"));
    CHECK_EQ(host_account.get_string("plugin_account_id"), a1.value().id);

    json::Value login_params = json::Value::object();
    login_params.set("cookie", std::string("MUSIC_U=new"));
    json::Value login_aug =
        store.augment_plugin_params("com.radmusic.netease", "login_cookie", login_params);
    CHECK_EQ(login_aug.get("_host_account").get_string("cookie"), std::string());
    CHECK(login_aug.get_bool("_return_credential"));

    // 共享账户的本地账户使用它自己的当前选择（未选中时回退到共享给自己的第一个）
    store.set_context_account(alice_id);
    json::Value alice_aug = store.augment_plugin_params("com.radmusic.netease", "search", json::Value::object());
    CHECK_EQ(alice_aug.get("_host_account").get_string("cookie"), std::string("MUSIC_U=alpha; __csrf=1"));

    // 强制插件账户（刷新状态 / 退出）优先于当前选择
    store.set_context_account(owner_id);
    store.set_forced_plugin_account(a2.value().id);
    json::Value forced_aug = store.augment_plugin_params("com.radmusic.netease", "check_login", json::Value::object());
    CHECK_EQ(forced_aug.get("_host_account").get_string("cookie"), std::string("MUSIC_U=beta; __csrf=2"));
    store.set_forced_plugin_account("");

    // 重新加载后解密可用
    AccountStore reloaded(paths);
    CHECK(reloaded.load().ok());
    CHECK_EQ(reloaded.plugin_credential(a1.value().id), std::string("MUSIC_U=alpha; __csrf=1"));
    CHECK_EQ(reloaded.visible_plugin_accounts(alice_id).size(), static_cast<size_t>(1));

    // 删除
    CHECK_FALSE(reloaded.remove_plugin_account(a1.value().id, alice_id).ok());
    CHECK(reloaded.remove_plugin_account(a1.value().id, owner_id).ok());
    CHECK(reloaded.find_plugin_account(a1.value().id) == nullptr);
}

TEST_CASE(test_accounts_library_sharing) {
    const auto root = accounts_fresh_root("library");
    LibraryPaths paths(root);
    paths.ensure_layout();
    AccountStore store(paths);
    CHECK(store.load().ok());
    auto owner = store.create_account("owner", "secret1", "");
    auto bob = store.create_account("bob", "secret2", "");
    CHECK(owner.ok());
    CHECK(bob.ok());
    CHECK_EQ(store.library_owner(), owner.value().id);
    CHECK_EQ(store.library_access_level(owner.value().id), std::string("owner"));
    CHECK_EQ(store.library_access_level(bob.value().id), std::string("none"));
    // 非所有者 / 非管理员不能改
    CHECK_FALSE(store.set_library_sharing(bob.value().id, {bob.value().id}).ok());
    CHECK(store.set_library_sharing(owner.value().id, {bob.value().id, "acc_missing"}).ok());
    CHECK_EQ(store.library_access_level(bob.value().id), std::string("shared"));
    // 文件落盘与重载
    CHECK(std::filesystem::exists(root / "library" / "account.json"));
    AccountStore reloaded(paths);
    CHECK(reloaded.load().ok());
    CHECK_EQ(reloaded.library_owner(), owner.value().id);
    CHECK_EQ(reloaded.library_access_level(bob.value().id), std::string("shared"));
    // 撤销开放
    CHECK(reloaded.set_library_sharing(owner.value().id, {}).ok());
    CHECK_EQ(reloaded.library_access_level(bob.value().id), std::string("none"));
    // 删除被共享账户会清理共享列表
    CHECK(reloaded.set_library_sharing(owner.value().id, {bob.value().id}).ok());
    CHECK(reloaded.delete_account(bob.value().id).ok());
    CHECK(reloaded.library_shared_with().empty());
}

TEST_CASE(test_accounts_api_flow) {
    const auto root = accounts_fresh_root("api");
    LibraryPaths paths(root);
    paths.ensure_layout();
    PluginRegistry plugins;
    auto fake = std::make_shared<FakeAccountSource>();
    plugins.add_source(fake);
    CoreEngine engine(paths, plugins);
    MetaCache meta(paths);
    LibraryIndex index(paths);

    AccountStore store(paths);
    CHECK(store.load().ok());
    set_account_store(&store);
    ApiDispatcher api(paths, plugins, engine, meta, index);
    api.set_accounts(&store);

    // 首次启动：未注册前所有业务接口都被拦截
    const ApiResponse library_before = call_with_token(api, "GET /music/library", json::Value::object(), "");
    CHECK(library_before.code == ErrorCode::Unauthorized);
    const ApiResponse status0 = call_with_token(api, "GET /music/accounts/status", json::Value::object(), "");
    CHECK(status0.ok());
    CHECK_FALSE(status0.data.get_bool("initialized", true));
    CHECK(status0.data.get_bool("require_login", false));
    CHECK_FALSE(status0.data.get_bool("authenticated", true));

    // 注册首个账户 → 成为所有者并直接拿到会话
    json::Value reg = json::Value::object();
    reg.set("username", std::string("owner"));
    reg.set("password", std::string("secret1"));
    reg.set("display_name", std::string("Owner"));
    const ApiResponse reg_resp = call_with_token(api, "POST /music/accounts/register", reg, "");
    CHECK(reg_resp.ok());
    const std::string owner_token = reg_resp.data.get_string("token");
    CHECK_FALSE(owner_token.empty());
    const std::string owner_id = reg_resp.data.get("account").get_string("id");
    CHECK_EQ(reg_resp.data.get("account").get_string("role"), std::string("owner"));

    // 带令牌访问曲库成功
    const ApiResponse library_ok = call_with_token(api, "GET /music/library", json::Value::object(), owner_token);
    CHECK(library_ok.ok());

    // 错误密码登录失败；正确登录拿到新会话
    json::Value login = json::Value::object();
    login.set("username", std::string("owner"));
    login.set("password", std::string("wrong"));
    CHECK(call_with_token(api, "POST /music/accounts/login", login, "").code == ErrorCode::Unauthorized);
    login.set("password", std::string("secret1"));
    const ApiResponse login_ok = call_with_token(api, "POST /music/accounts/login", login, "");
    CHECK(login_ok.ok());
    CHECK_FALSE(login_ok.data.get_string("token").empty());
    // 未带令牌访问业务接口被拦截
    CHECK(call_with_token(api, "GET /music/accounts", json::Value::object(), "").code == ErrorCode::Unauthorized);

    // 管理员新增本地账户 alice
    json::Value create = json::Value::object();
    create.set("username", std::string("alice"));
    create.set("password", std::string("secret2"));
    create.set("role", std::string("member"));
    const ApiResponse created = call_with_token(api, "POST /music/accounts/create", create, owner_token);
    CHECK(created.ok());
    const std::string alice_id = created.data.get("account").get_string("id");
    json::Value alice_login = json::Value::object();
    alice_login.set("username", std::string("alice"));
    alice_login.set("password", std::string("secret2"));
    const ApiResponse alice_login_resp = call_with_token(api, "POST /music/accounts/login", alice_login, "");
    CHECK(alice_login_resp.ok());
    const std::string alice_token = alice_login_resp.data.get_string("token");

    // 曲库未向 alice 开放 → 1053；所有者开放后可以访问
    CHECK(call_with_token(api, "GET /music/library", json::Value::object(), alice_token).code ==
          ErrorCode::PermissionDenied);
    json::Value share_lib = json::Value::object();
    json::Value shared = json::Value::array();
    shared.push_back(alice_id);
    share_lib.set("shared_with", shared);
    CHECK(call_with_token(api, "POST /music/accounts/library", share_lib, owner_token).ok());
    CHECK(call_with_token(api, "GET /music/library", json::Value::object(), alice_token).ok());

    // 所有者用 Cookie 登录插件账号（由宿主保存凭据）
    json::Value login_cookie = json::Value::object();
    login_cookie.set("plugin_id", std::string("com.radmusic.netease"));
    login_cookie.set("label", std::string("主号"));
    login_cookie.set("cookie", std::string("MUSIC_U=alpha; __csrf=1"));
    const ApiResponse plugin_login =
        call_with_token(api, "POST /music/accounts/plugins/login-cookie", login_cookie, owner_token);
    CHECK(plugin_login.ok());
    const std::string plugin_account_id = plugin_login.data.get("account").get_string("id");
    CHECK_FALSE(plugin_account_id.empty());
    CHECK_EQ(plugin_login.data.get("account").get("profile").get_string("nickname"), std::string("Tester-alp"));
    CHECK(plugin_login.data.get("account").get_string("credential").empty());   // 凭据不回传前端
    // 插件调用时宿主注入凭据
    CHECK_EQ(fake->last_op, std::string("login_cookie"));
    CHECK(fake->last_params.get("_host_account").get_bool("managed", false));
    // 再加一个同插件的第二个账号
    json::Value login_cookie2 = json::Value::object();
    login_cookie2.set("plugin_id", std::string("com.radmusic.netease"));
    login_cookie2.set("label", std::string("小号"));
    login_cookie2.set("cookie", std::string("MUSIC_U=beta; __csrf=2"));
    const ApiResponse plugin_login2 =
        call_with_token(api, "POST /music/accounts/plugins/login-cookie", login_cookie2, owner_token);
    CHECK(plugin_login2.ok());
    const std::string plugin_account2_id = plugin_login2.data.get("account").get_string("id");
    CHECK_NE(plugin_account_id, plugin_account2_id);

    // 列表：owner 看到两个；alice 还看不到
    const ApiResponse owner_list = call_with_token(api, "GET /music/accounts/plugins", json::Value::object(), owner_token);
    CHECK(owner_list.ok());
    CHECK_EQ(owner_list.data.get("items").size(), static_cast<size_t>(2));
    const ApiResponse alice_list0 =
        call_with_token(api, "GET /music/accounts/plugins", json::Value::object(), alice_token);
    CHECK(alice_list0.ok());
    CHECK_EQ(alice_list0.data.get("items").size(), static_cast<size_t>(0));

    // 所有者把主号共享给 alice；alice 非所有者不能修改访问权 / 删除
    json::Value access = json::Value::object();
    access.set("mode", std::string("shared"));
    json::Value grant = json::Value::array();
    grant.push_back(alice_id);
    access.set("shared_with", grant);
    CHECK(call_with_token(api, "POST /music/accounts/plugins/" + plugin_account_id + "/access", access, owner_token).ok());
    CHECK(call_with_token(api, "POST /music/accounts/plugins/" + plugin_account_id + "/access", access, alice_token)
              .code == ErrorCode::PermissionDenied);
    CHECK(call_with_token(api, "DELETE /music/accounts/plugins/" + plugin_account_id, json::Value::object(), alice_token)
              .code == ErrorCode::PermissionDenied);
    const ApiResponse alice_list1 =
        call_with_token(api, "GET /music/accounts/plugins", json::Value::object(), alice_token);
    CHECK(alice_list1.ok());
    CHECK_EQ(alice_list1.data.get("items").size(), static_cast<size_t>(1));
    CHECK(alice_list1.data.get("items").as_array().front().get_bool("shared", false));

    // alice 触发插件请求：宿主自动下发主号（共享）凭据
    json::Value req_body = json::Value::object();
    req_body.set("source", std::string("netease"));
    req_body.set("op", std::string("search"));
    json::Value search_params = json::Value::object();
    search_params.set("keyword", std::string("hello"));
    req_body.set("params", search_params);
    const ApiResponse search_resp = call_with_token(api, "POST /music/request", req_body, alice_token);
    CHECK(search_resp.ok());
    CHECK_EQ(fake->last_params.get("_host_account").get_string("cookie"), std::string("MUSIC_U=alpha; __csrf=1"));
    // 响应不包含 credential 字段
    CHECK(search_resp.data.get("result").contains("credential") == false);

    // 刷新登录态（强制使用指定插件账户凭据）
    const ApiResponse check_resp =
        call_with_token(api, "POST /music/accounts/plugins/" + plugin_account_id + "/check", json::Value::object(),
                        owner_token);
    CHECK(check_resp.ok());
    CHECK_EQ(fake->last_params.get("_host_account").get_string("cookie"), std::string("MUSIC_U=alpha; __csrf=1"));
    CHECK(check_resp.data.get("login").get_bool("logged_in", false));

    // 登出后令牌失效
    CHECK(call_with_token(api, "POST /music/accounts/logout", json::Value::object(), alice_token).ok());
    CHECK(call_with_token(api, "GET /music/accounts", json::Value::object(), alice_token).code ==
          ErrorCode::Unauthorized);

    // 关闭登录要求后无需令牌即可访问（回退到最近活跃 / 所有者）
    json::Value disable = json::Value::object();
    disable.set("require_login", false);
    CHECK(call_with_token(api, "POST /music/accounts/settings", disable, owner_token).ok());
    CHECK(call_with_token(api, "GET /music/library", json::Value::object(), "").ok());
    CHECK(call_with_token(api, "GET /music/accounts/status", json::Value::object(), "").data.get_bool("authenticated", false));
    set_account_store(nullptr);
}
