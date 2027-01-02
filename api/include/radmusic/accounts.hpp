// Rad Music API - 宿主账户系统（本地账户 / 插件账户 / 曲库权限）
//
// 设计目标（账号设置项）：
//   * 本地账户：用户名 + 密码（PBKDF2-HMAC-SHA256），首个注册的账户为 owner；
//     默认启动后要求注册 / 登录（require_login = true）。
//   * 插件账户：整合全部插件的账号功能，凭据统一下发与回收 —— 插件不再自行保存
//     Cookie / Token，宿主把凭据 AES-256-GCM 加密后存在 <root>/accounts/accounts.json，
//     每次调用插件时通过 params._host_account 下发当前选中的插件账户凭据。
//   * 一个本地账户下可保存同一插件的多个插件账户，并可设置「当前使用」；
//     插件账户属于创建它的本地账户，可设置访问权（私有 / 共享给指定本地账户）。
//   * 曲库归属：<root>/library/account.json 记录 owner 与 shared_with，
//     曲库所有者可把曲库开放给其它本地账户。
#pragma once

#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {

struct LocalAccountInfo {
    std::string id;
    std::string username;
    std::string display_name;
    std::string role = "member";   // owner / admin / member
    std::string password_algo = "pbkdf2-sha256";
    int password_iterations = 120000;
    std::string password_salt;     // base64
    std::string password_hash;     // base64
    long long created_at = 0;
    long long updated_at = 0;
    json::Value active_plugin_accounts = json::Value::object();

    bool is_admin() const { return role == "owner" || role == "admin"; }
};

struct PluginAccountInfo {
    std::string id;
    std::string owner;             // 本地账户 id
    std::string plugin_id;         // 插件 pakagename（如 com.radmusic.netease）
    std::string platform;          // 平台名（netease / bilibili …）
    std::string label;
    std::string credential_enc;    // 落盘密文（enc1:...）
    std::string credential;        // 运行时明文（不落盘、不出接口）
    json::Value profile = json::Value::object();
    std::string access_mode = "private";   // private / shared
    std::vector<std::string> shared_with;  // 允许使用的其它本地账户 id
    long long created_at = 0;
    long long updated_at = 0;
    long long last_used_at = 0;
};

struct SessionInfo {
    std::string token;
    std::string account_id;
    long long created_at = 0;
    long long last_seen = 0;
    bool local = false;             // 本机（127.0.0.1 / ::1）发起：默认永不失效
    long long expires_at = 0;       // 0 = 跟随默认策略（本机永不 / 远程 30 天活跃）；>0 = 管理员指定的固定失效时间
};

class AccountStore {
public:
    explicit AccountStore(const LibraryPaths& paths);

    // 读取 <root>/accounts/accounts.json 与 <root>/library/account.json；
    // 文件缺失按首次启动处理（非错误）
    Status load();
    Status save();

    // ---------------- 本地账户 ----------------
    bool initialized() const { return !accounts_.empty(); }
    bool require_login() const { return require_login_; }
    void set_require_login(bool value) { require_login_ = value; }
    size_t account_count() const { return accounts_.size(); }

    // 首个账户自动成为 owner；之后 role 缺省为 member（"admin" 可显式指定）
    Result<LocalAccountInfo> create_account(const std::string& username, const std::string& password,
                                            const std::string& display_name,
                                            const std::string& role = std::string());
    Result<LocalAccountInfo> verify_login(const std::string& username, const std::string& password);
    bool verify_password(const std::string& account_id, const std::string& password) const;
    // require_old=true 时校验旧密码（本人改密）；管理员重置传 false
    Status change_password(const std::string& account_id, const std::string& old_password,
                           const std::string& new_password, bool require_old);
    // patch: display_name / role（role 合规性由调用方保证）
    Status update_account(const std::string& account_id, const std::string& display_name,
                          const std::string& role);
    Status delete_account(const std::string& account_id);
    const LocalAccountInfo* find_account(const std::string& id) const;
    const LocalAccountInfo* find_account_by_name(const std::string& username) const;
    std::vector<LocalAccountInfo> accounts() const;
    std::string owner_account_id() const;

    // ---------------- 会话（持久化到 <root>/accounts/sessions.json，重启后自动登录） ----------------
    // 默认策略：本机（127.0.0.1）发起的会话永不失效；远程会话按 last_seen 起 30 天有效。
    // 管理员可用 set_session_expiry 把某个会话改成固定失效日期（或改回默认策略）；
    // 过期 / 账户已删除的会话在启动加载与解析时清理。
    std::string create_session(const std::string& account_id, const std::string& client_ip = std::string());
    std::optional<std::string> resolve_session(const std::string& token);
    void destroy_session(const std::string& token);
    void drop_sessions_of(const std::string& account_id);
    // 管理端：会话总览 / 查询单个 / 修改失效日期（expires_at = 0 恢复默认策略）
    std::vector<SessionInfo> sessions() const;
    std::optional<SessionInfo> find_session(const std::string& token) const;
    Status set_session_expiry(const std::string& token, long long expires_at);

    // ---------------- 插件账户 ----------------
    // 当前本地账户可见的插件账户：自己的 + 别人共享给自己的
    std::vector<PluginAccountInfo> visible_plugin_accounts(const std::string& account_id) const;
    const PluginAccountInfo* find_plugin_account(const std::string& id) const;
    bool can_use_plugin_account(const std::string& account_id, const PluginAccountInfo& item) const;

    // 新增插件账户（owner 为本地账户 id），自动设为该账户在此插件上的当前账户
    Result<PluginAccountInfo> add_plugin_account(const std::string& owner, const std::string& plugin_id,
                                                 const std::string& platform, const std::string& label,
                                                 const std::string& credential,
                                                 const json::Value& profile);
    Status update_plugin_account(const std::string& id, const std::string& label,
                                 const std::string& credential, bool update_credential);
    Status update_plugin_profile(const std::string& id, const json::Value& profile);
    Status set_plugin_access(const std::string& id, const std::string& requester,
                             const std::string& mode, const std::vector<std::string>& shared_with);
    Status remove_plugin_account(const std::string& id, const std::string& requester);
    std::string plugin_credential(const std::string& id) const;
    // 把某插件账户设为当前账户（仅对调用者是可见账户时生效）
    Status set_active_plugin_account(const std::string& account_id, const std::string& plugin_id,
                                     const std::string& plugin_account_id);
    // 当前本地账户在某插件上应使用的账户：显式选中 → 自己的第一个 → 共享给自己的第一个
    const PluginAccountInfo* select_plugin_account(const std::string& account_id,
                                                   const std::string& plugin_id) const;
    // 插件调用参数增强：附加 _host_account（含凭据）与 _return_credential
    json::Value augment_plugin_params(const std::string& plugin_id, std::string_view op,
                                      const json::Value& params) const;

    // 请求上下文：当前本地账户（线程内），空则回退到最近活跃账户
    void set_context_account(const std::string& account_id);
    std::string context_account() const;
    // 强制下一条插件请求使用某个指定插件账户的凭据（刷新登录态 / 重新验证 / 退出用）
    void set_forced_plugin_account(const std::string& plugin_account_id);
    std::string forced_plugin_account() const;

    // ---------------- 曲库归属与共享 ----------------
    std::string library_owner() const { return library_owner_; }
    // 首次创建本地账户时把曲库归到该账户（已有 owner 则不覆盖）
    void ensure_library_owner(const std::string& account_id);
    // owner / shared / none
    std::string library_access_level(const std::string& account_id) const;
    const std::vector<std::string>& library_shared_with() const { return library_shared_with_; }
    Status set_library_sharing(const std::string& requester, const std::vector<std::string>& shared_with);
    bool account_exists(const std::string& account_id) const { return find_account(account_id) != nullptr; }

    // ---------------- 序列化（不包含任何明文凭据） ----------------
    json::Value public_account_json(const LocalAccountInfo& account) const;
    json::Value plugin_account_json(const PluginAccountInfo& item, const std::string& viewer) const;
    json::Value library_info_json(const std::string& viewer) const;
    json::Value account_public_json(const LocalAccountInfo& account) const;

    // 加密 / 解密（测试与迁移用）
    std::string encrypt_credential(const std::string& plain) const;
    std::string decrypt_credential(const std::string& stored) const;

private:
    bool save_accounts_file();
    bool save_sessions_file();
    void load_sessions_file();
    bool save_library_file();
    LocalAccountInfo* mutable_account(const std::string& id);
    PluginAccountInfo* mutable_plugin_account(const std::string& id);

    const LibraryPaths& paths_;
    std::filesystem::path accounts_dir() const { return paths_.root / "accounts"; }
    std::filesystem::path accounts_file() const { return accounts_dir() / "accounts.json"; }
    std::filesystem::path key_file() const { return accounts_dir() / "key.bin"; }
    std::filesystem::path sessions_file() const { return accounts_dir() / "sessions.json"; }
    std::filesystem::path library_file() const { return paths_.library() / "account.json"; }

    std::vector<LocalAccountInfo> accounts_;
    std::vector<PluginAccountInfo> plugin_accounts_;
    std::map<std::string, SessionInfo> sessions_;
    bool require_login_ = true;
    std::string library_owner_;
    std::vector<std::string> library_shared_with_;
    bool library_loaded_ = false;
    unsigned char key_[32] = {0};
    std::string last_active_account_;
};

// 进程级单例（服务启动时装配；未装配时 augment 不做任何事）
AccountStore* account_store();
void set_account_store(AccountStore* store);

}  // namespace radmusic
