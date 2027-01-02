#include "radmusic/accounts.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cctype>
#include <cstring>
#include <fstream>
#include <random>

#include "radmusic/crypto.hpp"

namespace radmusic {
namespace {

long long now_seconds() {
    return std::chrono::duration_cast<std::chrono::seconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

std::string random_bytes_hex(size_t bytes) {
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

std::string trim(std::string_view text) {
    size_t begin = 0;
    size_t end = text.size();
    while (begin < end && std::isspace(static_cast<unsigned char>(text[begin]))) ++begin;
    while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1]))) --end;
    return std::string(text.substr(begin, end - begin));
}

std::vector<uint8_t> bytes_from_b64(const std::string& text) {
    crypto::Bytes out;
    crypto::base64_decode(text, out);
    return out;
}

std::string bytes_to_b64(const std::vector<uint8_t>& data) {
    return crypto::base64_encode(data.data(), data.size());
}

constexpr const char* kCredentialAad = "radmusic-account-credential-v1";
// 会话有效期：自最近活跃起 30 天（宿主重启后凭落盘会话自动登录）；
// 本机（127.0.0.1 / ::1）发起的会话永不失效，管理员可为单个会话指定固定失效日期。
constexpr long long kSessionTtlSeconds = 30LL * 24 * 3600;

// 判断对端是否本机回环地址（127.x / ::1 / ::ffff:127.x）
bool is_loopback_ip(const std::string& ip) {
    if (ip.empty()) return false;
    if (ip.rfind("127.", 0) == 0) return true;
    if (ip == "::1") return true;
    // IPv4-mapped IPv6（inet_ntop 一般输出点分形式，这里兼容十六进制写法）
    if (ip.rfind("::ffff:", 0) == 0) {
        std::string tail = ip.substr(7);
        if (tail.rfind("127.", 0) == 0) return true;
        if (tail == "7f00:1") return true;
    }
    return false;
}

// 会话是否已失效：固定失效日期优先；本机会话默认永不；远程会话按 30 天活跃窗口
bool session_expired(const SessionInfo& session, long long now) {
    if (session.expires_at > 0) return now > session.expires_at;
    if (session.local) return false;
    return session.last_seen > 0 && now - session.last_seen > kSessionTtlSeconds;
}

// 请求上下文（线程内）：当前本地账户与强制插件账户（单进程单实例）
thread_local std::string g_context_account;
thread_local std::string g_forced_plugin_account;
constexpr const char* kCredentialPrefix = "enc1:";

bool op_is(const std::string& op, const char* name) { return op == name; }
bool op_is_login(const std::string& op) {
    return op_is(op, "login_cookie") || op_is(op, "login_qr_start") || op_is(op, "login_qr_check") ||
           op_is(op, "login_phone");
}

bool plugin_matches(const PluginAccountInfo& item, const std::string& plugin_id) {
    return item.plugin_id == plugin_id || item.platform == plugin_id;
}

}  // namespace

namespace {
AccountStore*& account_store_slot() {
    static AccountStore* store = nullptr;
    return store;
}
}  // namespace

AccountStore* account_store() { return account_store_slot(); }

void set_account_store(AccountStore* store) { account_store_slot() = store; }

AccountStore::AccountStore(const LibraryPaths& paths) : paths_(paths) {}

bool AccountStore::save_accounts_file() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    root.set("require_login", require_login_);
    json::Value list = json::Value::array();
    for (const auto& account : accounts_) {
        json::Value item = json::Value::object();
        item.set("id", account.id);
        item.set("username", account.username);
        item.set("display_name", account.display_name);
        item.set("role", account.role);
        json::Value password = json::Value::object();
        password.set("algo", account.password_algo);
        password.set("iterations", static_cast<long long>(account.password_iterations));
        password.set("salt", account.password_salt);
        password.set("hash", account.password_hash);
        item.set("password", password);
        item.set("created_at", account.created_at);
        item.set("updated_at", account.updated_at);
        item.set("active_plugin_accounts", account.active_plugin_accounts.is_object()
                                              ? account.active_plugin_accounts
                                              : json::Value::object());
        list.push_back(item);
    }
    root.set("accounts", list);

    json::Value plugins = json::Value::array();
    for (const auto& item : plugin_accounts_) {
        json::Value v = json::Value::object();
        v.set("id", item.id);
        v.set("owner", item.owner);
        v.set("plugin_id", item.plugin_id);
        v.set("platform", item.platform);
        v.set("label", item.label);
        // 只写密文；明文 credential 永不落盘
        v.set("credential", item.credential_enc);
        v.set("profile", item.profile.is_object() ? item.profile : json::Value::object());
        json::Value access = json::Value::object();
        access.set("mode", item.access_mode);
        json::Value shared = json::Value::array();
        for (const auto& id : item.shared_with) shared.push_back(id);
        access.set("shared_with", shared);
        v.set("access", access);
        v.set("created_at", item.created_at);
        v.set("updated_at", item.updated_at);
        v.set("last_used_at", item.last_used_at);
        plugins.push_back(v);
    }
    root.set("plugin_accounts", plugins);
    auto written = write_text_file_atomic(accounts_dir(), accounts_file(), root.dump(2));
    return written.ok();
}

// ---------------------------------------------------------------- 会话持久化
// 会话令牌随 accounts 一样只落在本机数据目录（sessions.json）；宿主重启后凭令牌自动登录，
// 远程会话 30 天未活跃、到过固定失效日期的会话在启动 / 解析时清理，本机会话默认永不失效。
// 明文凭据不落盘，会话令牌只是随机 hex，可随时吊销。

bool AccountStore::save_sessions_file() {
    json::Value root = json::Value::object();
    root.set("version", 1);
    json::Value list = json::Value::array();
    const long long now = now_seconds();
    for (const auto& [token, session] : sessions_) {
        // 落盘前顺手清掉过期会话
        if (session_expired(session, now)) continue;
        json::Value item = json::Value::object();
        item.set("token", session.token);
        item.set("account_id", session.account_id);
        item.set("created_at", session.created_at);
        item.set("last_seen", session.last_seen);
        item.set("local", session.local);
        item.set("expires_at", session.expires_at);
        list.push_back(item);
    }
    root.set("sessions", list);
    auto written = write_text_file_atomic(accounts_dir(), sessions_file(), root.dump(2));
    return written.ok();
}

void AccountStore::load_sessions_file() {
    sessions_.clear();
    std::error_code ec;
    if (!std::filesystem::exists(sessions_file(), ec)) return;
    auto text = read_text_file(sessions_file());
    if (!text.ok()) return;
    json::Value root = json::Value::parse(text.value());
    if (!root.is_object()) return;
    const json::Value* list = root.find("sessions");
    if (!list || !list->is_array()) return;
    const long long now = now_seconds();
    for (const auto& item : list->as_array()) {
        if (!item.is_object()) continue;
        SessionInfo session;
        session.token = item.get_string("token");
        session.account_id = item.get_string("account_id");
        session.created_at = item.get_int("created_at", 0);
        session.last_seen = item.get_int("last_seen", session.created_at);
        session.local = item.get_bool("local", false);
        session.expires_at = item.get_int("expires_at", 0);
        if (session.token.empty() || session.account_id.empty()) continue;
        // 旧版 sessions.json 没有 local / expires_at：local=false + expires_at=0
        // 自然回落到旧的 30 天活跃窗口规则，兼容老数据
        if (session_expired(session, now)) continue;
        if (find_account(session.account_id) == nullptr) continue;
        sessions_[session.token] = std::move(session);
    }
}

bool AccountStore::save_library_file() {
    json::Value v = json::Value::object();
    v.set("owner", library_owner_);
    json::Value shared = json::Value::array();
    for (const auto& id : library_shared_with_) shared.push_back(id);
    v.set("shared_with", shared);
    v.set("updated_at", now_seconds());
    auto written = write_text_file_atomic(paths_.library(), library_file(), v.dump(2));
    return written.ok();
}

Status AccountStore::save() {
    if (!save_accounts_file()) {
        return Status::error(ErrorCode::RequestFailed, "写入账户数据失败");
    }
    return Status::success();
}

Status AccountStore::load() {
    std::error_code ec;
    std::filesystem::create_directories(accounts_dir(), ec);

    // 加密密钥：首次启动生成并落盘（<root>/accounts/key.bin）
    bool key_ok = false;
    {
        std::ifstream in(key_file(), std::ios::binary);
        if (in) {
            std::array<char, 32> buffer{};
            in.read(buffer.data(), 32);
            if (in.gcount() == 32) {
                std::memcpy(key_, buffer.data(), 32);
                key_ok = true;
            }
        }
    }
    if (!key_ok) {
        const auto fresh = random_bytes(32);
        std::memcpy(key_, fresh.data(), 32);
        auto written = write_text_file_atomic(
            accounts_dir(), key_file(),
            std::string(reinterpret_cast<const char*>(key_), 32));
        if (!written.ok()) {
            return Status::error(ErrorCode::RequestFailed, "写入账户密钥失败");
        }
    }

    accounts_.clear();
    plugin_accounts_.clear();
    require_login_ = true;

    if (std::filesystem::exists(accounts_file(), ec)) {
        auto text = read_text_file(accounts_file());
        if (!text.ok()) return text.status();
        json::Value root = json::Value::parse(text.value());
        if (!root.is_object()) {
            return Status::error(ErrorCode::InvalidMetadata, "accounts.json 损坏，无法解析");
        }
        require_login_ = root.get_bool("require_login", true);
        if (const json::Value* list = root.find("accounts"); list && list->is_array()) {
            for (const auto& item : list->as_array()) {
                if (!item.is_object()) continue;
                LocalAccountInfo account;
                account.id = item.get_string("id");
                account.username = item.get_string("username");
                account.display_name = item.get_string("display_name");
                account.role = item.get_string("role", "member");
                if (const json::Value* password = item.find("password"); password && password->is_object()) {
                    account.password_algo = password->get_string("algo", "pbkdf2-sha256");
                    account.password_iterations = static_cast<int>(password->get_int("iterations", 120000));
                    account.password_salt = password->get_string("salt");
                    account.password_hash = password->get_string("hash");
                }
                account.created_at = item.get_int("created_at", 0);
                account.updated_at = item.get_int("updated_at", 0);
                if (const json::Value* active = item.find("active_plugin_accounts");
                    active && active->is_object()) {
                    account.active_plugin_accounts = *active;
                }
                if (account.id.empty() || account.username.empty()) continue;
                accounts_.push_back(std::move(account));
            }
        }
        if (const json::Value* list = root.find("plugin_accounts"); list && list->is_array()) {
            for (const auto& item : list->as_array()) {
                if (!item.is_object()) continue;
                PluginAccountInfo pa;
                pa.id = item.get_string("id");
                pa.owner = item.get_string("owner");
                pa.plugin_id = item.get_string("plugin_id");
                pa.platform = item.get_string("platform");
                pa.label = item.get_string("label");
                pa.credential_enc = item.get_string("credential");
                pa.credential = decrypt_credential(pa.credential_enc);
                if (const json::Value* profile = item.find("profile"); profile && profile->is_object()) {
                    pa.profile = *profile;
                }
                if (const json::Value* access = item.find("access"); access && access->is_object()) {
                    pa.access_mode = access->get_string("mode", "private");
                    if (const json::Value* shared = access->find("shared_with"); shared && shared->is_array()) {
                        for (const auto& id : shared->as_array()) {
                            if (id.is_string() && !id.as_string().empty()) pa.shared_with.push_back(id.as_string());
                        }
                    }
                }
                pa.created_at = item.get_int("created_at", 0);
                pa.updated_at = item.get_int("updated_at", 0);
                pa.last_used_at = item.get_int("last_used_at", 0);
                if (pa.id.empty() || pa.owner.empty()) continue;
                plugin_accounts_.push_back(std::move(pa));
            }
        }
    }

    // 曲库归属（<root>/library/account.json）
    library_owner_.clear();
    library_shared_with_.clear();
    library_loaded_ = false;
    if (std::filesystem::exists(library_file(), ec)) {
        auto text = read_text_file(library_file());
        if (text.ok()) {
            json::Value lib = json::Value::parse(text.value());
            if (lib.is_object()) {
                library_owner_ = lib.get_string("owner");
                if (const json::Value* shared = lib.find("shared_with"); shared && shared->is_array()) {
                    for (const auto& id : shared->as_array()) {
                        if (id.is_string() && !id.as_string().empty()) library_shared_with_.push_back(id.as_string());
                    }
                }
                library_loaded_ = true;
            }
        }
    }
    // 没有归属信息时：默认归到首个本地账户（老曲库升级后由 owner 接管）
    if (library_owner_.empty() && !accounts_.empty()) {
        library_owner_ = accounts_.front().id;
        save_library_file();
    }

    // 恢复落盘的登录会话（依赖账户已加载：过滤掉账户已删除的会话）
    load_sessions_file();
    return Status::success();
}

std::string AccountStore::encrypt_credential(const std::string& plain) const {
    if (plain.empty()) return std::string();
    std::array<uint8_t, 32> key{};
    std::memcpy(key.data(), key_, 32);
    const auto nonce = random_bytes(12);
    crypto::Bytes aad(kCredentialAad, kCredentialAad + std::char_traits<char>::length(kCredentialAad));
    auto enc = crypto::aes256_gcm_encrypt(key, nonce, crypto::Bytes(plain.begin(), plain.end()), aad);
    if (!enc.ok) return std::string();
    std::vector<uint8_t> blob;
    blob.reserve(nonce.size() + enc.data.size());
    blob.insert(blob.end(), nonce.begin(), nonce.end());
    blob.insert(blob.end(), enc.data.begin(), enc.data.end());
    return std::string(kCredentialPrefix) + bytes_to_b64(blob);
}

std::string AccountStore::decrypt_credential(const std::string& stored) const {
    if (stored.empty()) return std::string();
    const std::string prefix = kCredentialPrefix;
    if (stored.rfind(prefix, 0) != 0) return stored;   // 兼容未加密的旧数据
    const auto blob = bytes_from_b64(stored.substr(prefix.size()));
    if (blob.size() < 12 + 16) return std::string();
    std::array<uint8_t, 32> key{};
    std::memcpy(key.data(), key_, 32);
    crypto::Bytes nonce(blob.begin(), blob.begin() + 12);
    crypto::Bytes cipher(blob.begin() + 12, blob.end());
    crypto::Bytes aad(kCredentialAad, kCredentialAad + std::char_traits<char>::length(kCredentialAad));
    auto dec = crypto::aes256_gcm_decrypt(key, nonce, cipher, aad);
    if (!dec.ok) return std::string();
    return std::string(dec.data.begin(), dec.data.end());
}

// ---------------------------------------------------------------- 本地账户

LocalAccountInfo* AccountStore::mutable_account(const std::string& id) {
    for (auto& item : accounts_) {
        if (item.id == id) return &item;
    }
    return nullptr;
}

PluginAccountInfo* AccountStore::mutable_plugin_account(const std::string& id) {
    for (auto& item : plugin_accounts_) {
        if (item.id == id) return &item;
    }
    return nullptr;
}

const LocalAccountInfo* AccountStore::find_account(const std::string& id) const {
    for (const auto& item : accounts_) {
        if (item.id == id) return &item;
    }
    return nullptr;
}

const LocalAccountInfo* AccountStore::find_account_by_name(const std::string& username) const {
    const std::string wanted = trim(username);
    for (const auto& item : accounts_) {
        if (item.username == wanted) return &item;
    }
    return nullptr;
}

std::vector<LocalAccountInfo> AccountStore::accounts() const { return accounts_; }

std::string AccountStore::owner_account_id() const {
    for (const auto& item : accounts_) {
        if (item.role == "owner") return item.id;
    }
    return accounts_.empty() ? std::string() : accounts_.front().id;
}

Result<LocalAccountInfo> AccountStore::create_account(const std::string& raw_username,
                                                      const std::string& password,
                                                      const std::string& raw_display_name,
                                                      const std::string& requested_role) {
    const std::string username = trim(raw_username);
    if (username.size() < 2 || username.size() > 48) {
        return Result<LocalAccountInfo>::failure(ErrorCode::InvalidMetadata, "用户名长度需为 2-48 个字符");
    }
    for (char ch : username) {
        const unsigned char c = static_cast<unsigned char>(ch);
        if (c < 0x20 || c == 0x7f || std::isspace(c) || ch == '/' || ch == '\\' || ch == ':' || ch == ';' ||
            ch == '"' || ch == '\'') {
            return Result<LocalAccountInfo>::failure(ErrorCode::InvalidMetadata,
                                                     "用户名不能包含空白或 / \\ : ; 引号等字符");
        }
    }
    if (username == "." || username == "..") {
        return Result<LocalAccountInfo>::failure(ErrorCode::InvalidMetadata, "用户名不合法");
    }
    if (find_account_by_name(username) != nullptr) {
        return Result<LocalAccountInfo>::failure(ErrorCode::InvalidMetadata, "用户名已存在: " + username);
    }
    if (password.size() < 6 || password.size() > 128) {
        return Result<LocalAccountInfo>::failure(ErrorCode::InvalidMetadata, "密码长度需为 6-128 个字符");
    }
    LocalAccountInfo account;
    account.id = "acc_" + random_bytes_hex(8);
    account.username = username;
    account.display_name = trim(raw_display_name);
    if (account.display_name.empty()) account.display_name = username;
    if (account.display_name.size() > 64) account.display_name.resize(64);
    const bool first = accounts_.empty();
    if (first) {
        account.role = "owner";
    } else if (requested_role == "admin") {
        account.role = "admin";
    } else {
        account.role = "member";
    }
    const auto salt = random_bytes(16);
    account.password_salt = bytes_to_b64(salt);
    const auto derived = crypto::pbkdf2_hmac_sha256(password, salt, static_cast<uint32_t>(account.password_iterations), 32);
    account.password_hash = crypto::base64_encode(derived);
    const long long now = now_seconds();
    account.created_at = now;
    account.updated_at = now;
    account.active_plugin_accounts = json::Value::object();
    accounts_.push_back(account);
    if (first) ensure_library_owner(account.id);
    auto saved = save();
    if (!saved.ok()) {
        accounts_.pop_back();
        return Result<LocalAccountInfo>(saved);
    }
    return Result<LocalAccountInfo>::success(account);
}

bool AccountStore::verify_password(const std::string& account_id, const std::string& password) const {
    const LocalAccountInfo* account = find_account(account_id);
    if (account == nullptr) return false;
    const auto salt = bytes_from_b64(account->password_salt);
    const auto expected = bytes_from_b64(account->password_hash);
    if (salt.empty() || expected.empty()) return false;
    const auto derived = crypto::pbkdf2_hmac_sha256(
        password, salt, static_cast<uint32_t>(std::max(1, account->password_iterations)), expected.size());
    if (derived.size() != expected.size()) return false;
    return crypto::constant_time_equals(derived.data(), expected.data(), expected.size());
}

Result<LocalAccountInfo> AccountStore::verify_login(const std::string& username, const std::string& password) {
    const LocalAccountInfo* account = find_account_by_name(username);
    if (account == nullptr || !verify_password(account->id, password)) {
        return Result<LocalAccountInfo>::failure(ErrorCode::Unauthorized, "用户名或密码不正确");
    }
    return Result<LocalAccountInfo>::success(*account);
}

Status AccountStore::change_password(const std::string& account_id, const std::string& old_password,
                                     const std::string& new_password, bool require_old) {
    LocalAccountInfo* account = mutable_account(account_id);
    if (account == nullptr) {
        return Status::error(ErrorCode::RequestFailed, "本地账户不存在");
    }
    if (require_old && !verify_password(account_id, old_password)) {
        return Status::error(ErrorCode::Unauthorized, "原密码不正确");
    }
    if (new_password.size() < 6 || new_password.size() > 128) {
        return Status::error(ErrorCode::InvalidMetadata, "新密码长度需为 6-128 个字符");
    }
    const auto salt = random_bytes(16);
    account->password_salt = bytes_to_b64(salt);
    const auto derived = crypto::pbkdf2_hmac_sha256(
        new_password, salt, static_cast<uint32_t>(std::max(1, account->password_iterations)), 32);
    account->password_hash = crypto::base64_encode(derived);
    account->updated_at = now_seconds();
    return save();
}

Status AccountStore::update_account(const std::string& account_id, const std::string& raw_display_name,
                                    const std::string& role) {
    LocalAccountInfo* account = mutable_account(account_id);
    if (account == nullptr) {
        return Status::error(ErrorCode::RequestFailed, "本地账户不存在");
    }
    bool changed = false;
    const std::string display_name = trim(raw_display_name);
    if (!display_name.empty() && display_name != account->display_name) {
        account->display_name = display_name.size() > 64 ? display_name.substr(0, 64) : display_name;
        changed = true;
    }
    if (!role.empty() && role != account->role) {
        if (account->role == "owner") {
            return Status::error(ErrorCode::PermissionDenied, "初始所有者账户不能修改角色");
        }
        if (role != "admin" && role != "member") {
            return Status::error(ErrorCode::InvalidMetadata, "角色只能是 admin 或 member");
        }
        account->role = role;
        changed = true;
    }
    if (!changed) return Status::success();
    account->updated_at = now_seconds();
    return save();
}

Status AccountStore::delete_account(const std::string& account_id) {
    const LocalAccountInfo* account = find_account(account_id);
    if (account == nullptr) {
        return Status::error(ErrorCode::RequestFailed, "本地账户不存在");
    }
    if (account->role == "owner") {
        return Status::error(ErrorCode::PermissionDenied, "初始所有者账户不能删除");
    }
    if (library_owner_ == account_id) {
        return Status::error(ErrorCode::PermissionDenied, "曲库所有者账户不能删除");
    }
    accounts_.erase(std::remove_if(accounts_.begin(), accounts_.end(),
                                   [&](const LocalAccountInfo& item) { return item.id == account_id; }),
                    accounts_.end());
    plugin_accounts_.erase(std::remove_if(plugin_accounts_.begin(), plugin_accounts_.end(),
                                          [&](const PluginAccountInfo& item) { return item.owner == account_id; }),
                           plugin_accounts_.end());
    for (auto& item : accounts_) {
        if (item.active_plugin_accounts.is_object()) {
            std::vector<std::string> drop;
            for (const auto& kv : item.active_plugin_accounts.as_object()) {
                const std::string pid = kv.second.is_string() ? kv.second.as_string() : std::string();
                const PluginAccountInfo* pa = find_plugin_account(pid);
                if (pid.empty() || pa == nullptr || pa->owner == account_id) drop.push_back(kv.first);
            }
            for (const auto& key : drop) item.active_plugin_accounts.erase(key);
        }
    }
    for (auto& item : plugin_accounts_) {
        item.shared_with.erase(std::remove(item.shared_with.begin(), item.shared_with.end(), account_id),
                               item.shared_with.end());
    }
    library_shared_with_.erase(
        std::remove(library_shared_with_.begin(), library_shared_with_.end(), account_id),
        library_shared_with_.end());
    drop_sessions_of(account_id);
    if (last_active_account_ == account_id) last_active_account_.clear();
    Status saved = save();
    save_library_file();
    return saved;
}

// ---------------------------------------------------------------- 会话

std::string AccountStore::create_session(const std::string& account_id, const std::string& client_ip) {
    SessionInfo session;
    session.token = random_bytes_hex(24);
    session.account_id = account_id;
    session.created_at = now_seconds();
    session.last_seen = session.created_at;
    // 本机发起：默认永不失效；远程：30 天活跃窗口
    session.local = is_loopback_ip(client_ip);
    if (!session.local) session.expires_at = 0;
    sessions_[session.token] = session;
    save_sessions_file();   // 重启后自动登录：令牌即刻落盘（失败只影响免登录，不影响本次会话）
    return session.token;
}

std::optional<std::string> AccountStore::resolve_session(const std::string& token) {
    if (token.empty()) return std::nullopt;
    auto it = sessions_.find(token);
    if (it == sessions_.end()) return std::nullopt;
    if (find_account(it->second.account_id) == nullptr) {
        sessions_.erase(it);
        return std::nullopt;
    }
    // 过期会话（固定失效日期 / 远程 30 天未活跃）就地清理
    if (session_expired(it->second, now_seconds())) {
        sessions_.erase(it);
        save_sessions_file();
        return std::nullopt;
    }
    it->second.last_seen = now_seconds();
    return it->second.account_id;
}

void AccountStore::destroy_session(const std::string& token) {
    if (sessions_.erase(token) > 0) save_sessions_file();
}

void AccountStore::drop_sessions_of(const std::string& account_id) {
    bool changed = false;
    for (auto it = sessions_.begin(); it != sessions_.end();) {
        if (it->second.account_id == account_id) {
            it = sessions_.erase(it);
            changed = true;
        } else {
            ++it;
        }
    }
    if (changed) save_sessions_file();
}

std::vector<SessionInfo> AccountStore::sessions() const {
    std::vector<SessionInfo> out;
    out.reserve(sessions_.size());
    for (const auto& [token, session] : sessions_) out.push_back(session);
    std::sort(out.begin(), out.end(), [](const SessionInfo& a, const SessionInfo& b) {
        return a.last_seen > b.last_seen;
    });
    return out;
}

std::optional<SessionInfo> AccountStore::find_session(const std::string& token) const {
    auto it = sessions_.find(token);
    if (it == sessions_.end()) return std::nullopt;
    return it->second;
}

Status AccountStore::set_session_expiry(const std::string& token, long long expires_at) {
    auto it = sessions_.find(token);
    if (it == sessions_.end()) {
        return Status::error(ErrorCode::RequestFailed, "会话不存在或已失效");
    }
    // expires_at = 0 恢复默认策略（本机永不 / 远程 30 天活跃）；>0 为固定失效时间
    it->second.expires_at = expires_at > 0 ? expires_at : 0;
    save_sessions_file();
    return Status::success();
}

// ---------------------------------------------------------------- 插件账户

bool AccountStore::can_use_plugin_account(const std::string& account_id, const PluginAccountInfo& item) const {
    if (account_id.empty()) return false;
    if (item.owner == account_id) return true;
    if (item.access_mode != "shared") return false;
    return std::find(item.shared_with.begin(), item.shared_with.end(), account_id) != item.shared_with.end();
}

const PluginAccountInfo* AccountStore::find_plugin_account(const std::string& id) const {
    for (const auto& item : plugin_accounts_) {
        if (item.id == id) return &item;
    }
    return nullptr;
}

std::vector<PluginAccountInfo> AccountStore::visible_plugin_accounts(const std::string& account_id) const {
    std::vector<PluginAccountInfo> out;
    for (const auto& item : plugin_accounts_) {
        if (can_use_plugin_account(account_id, item)) out.push_back(item);
    }
    return out;
}

std::string AccountStore::plugin_credential(const std::string& id) const {
    const PluginAccountInfo* item = find_plugin_account(id);
    return item ? item->credential : std::string();
}

Result<PluginAccountInfo> AccountStore::add_plugin_account(const std::string& owner, const std::string& plugin_id,
                                                           const std::string& platform, const std::string& raw_label,
                                                           const std::string& credential,
                                                           const json::Value& profile) {
    if (find_account(owner) == nullptr) {
        return Result<PluginAccountInfo>::failure(ErrorCode::RequestFailed, "本地账户不存在");
    }
    PluginAccountInfo item;
    item.id = "pacct_" + random_bytes_hex(8);
    item.owner = owner;
    item.plugin_id = plugin_id;
    item.platform = platform;
    item.label = trim(raw_label);
    if (item.label.empty()) {
        const json::Value& p = profile;
        const std::string name = p.get_string("nickname", p.get_string("uname"));
        item.label = name.empty() ? (platform + " 账号") : name;
    }
    if (item.label.size() > 64) item.label.resize(64);
    item.credential = credential;
    item.credential_enc = encrypt_credential(credential);
    item.profile = profile.is_object() ? profile : json::Value::object();
    item.access_mode = "private";
    const long long now = now_seconds();
    item.created_at = now;
    item.updated_at = now;
    item.last_used_at = now;
    plugin_accounts_.push_back(item);

    if (LocalAccountInfo* account = mutable_account(owner)) {
        if (!account->active_plugin_accounts.is_object()) account->active_plugin_accounts = json::Value::object();
        account->active_plugin_accounts.set(plugin_id, item.id);
        account->updated_at = now;
    }
    auto saved = save();
    if (!saved.ok()) {
        plugin_accounts_.pop_back();
        return Result<PluginAccountInfo>(saved);
    }
    return Result<PluginAccountInfo>::success(item);
}

Status AccountStore::update_plugin_account(const std::string& id, const std::string& raw_label,
                                           const std::string& credential, bool update_credential) {
    PluginAccountInfo* item = mutable_plugin_account(id);
    if (item == nullptr) return Status::error(ErrorCode::RequestFailed, "插件账户不存在");
    const std::string label = trim(raw_label);
    if (!label.empty() && label != item->label) {
        item->label = label.size() > 64 ? label.substr(0, 64) : label;
    }
    if (update_credential) {
        item->credential = credential;
        item->credential_enc = encrypt_credential(credential);
    }
    item->updated_at = now_seconds();
    return save();
}

Status AccountStore::update_plugin_profile(const std::string& id, const json::Value& profile) {
    PluginAccountInfo* item = mutable_plugin_account(id);
    if (item == nullptr) return Status::error(ErrorCode::RequestFailed, "插件账户不存在");
    if (profile.is_object()) {
        json::Value merged = item->profile.is_object() ? item->profile : json::Value::object();
        for (const auto& kv : profile.as_object()) merged.set(kv.first, kv.second);
        item->profile = merged;
    }
    item->last_used_at = now_seconds();
    item->updated_at = item->last_used_at;
    return save();
}

Status AccountStore::set_plugin_access(const std::string& id, const std::string& requester,
                                       const std::string& mode, const std::vector<std::string>& shared_with) {
    PluginAccountInfo* item = mutable_plugin_account(id);
    if (item == nullptr) return Status::error(ErrorCode::RequestFailed, "插件账户不存在");
    if (item->owner != requester) {
        return Status::error(ErrorCode::PermissionDenied, "只有插件账户的所有者可以修改访问权限");
    }
    if (mode != "private" && mode != "shared") {
        return Status::error(ErrorCode::InvalidMetadata, "访问权限只能是 private 或 shared");
    }
    std::vector<std::string> clean;
    for (const auto& account_id : shared_with) {
        if (account_id.empty() || account_id == item->owner) continue;
        if (find_account(account_id) == nullptr) continue;
        if (std::find(clean.begin(), clean.end(), account_id) == clean.end()) clean.push_back(account_id);
    }
    item->access_mode = mode;
    item->shared_with = clean;
    item->updated_at = now_seconds();
    return save();
}

Status AccountStore::remove_plugin_account(const std::string& id, const std::string& requester) {
    const PluginAccountInfo* item = find_plugin_account(id);
    if (item == nullptr) return Status::error(ErrorCode::RequestFailed, "插件账户不存在");
    if (item->owner != requester) {
        return Status::error(ErrorCode::PermissionDenied, "只有插件账户的所有者可以删除");
    }
    for (auto& account : accounts_) {
        if (!account.active_plugin_accounts.is_object()) continue;
        if (account.active_plugin_accounts.get_string(item->plugin_id) == id) {
            account.active_plugin_accounts.erase(item->plugin_id);
        }
    }
    plugin_accounts_.erase(std::remove_if(plugin_accounts_.begin(), plugin_accounts_.end(),
                                          [&](const PluginAccountInfo& pa) { return pa.id == id; }),
                           plugin_accounts_.end());
    return save();
}

Status AccountStore::set_active_plugin_account(const std::string& account_id, const std::string& plugin_id,
                                               const std::string& plugin_account_id) {
    LocalAccountInfo* account = mutable_account(account_id);
    if (account == nullptr) return Status::error(ErrorCode::RequestFailed, "本地账户不存在");
    const PluginAccountInfo* item = find_plugin_account(plugin_account_id);
    if (item == nullptr || !plugin_matches(*item, plugin_id) || !can_use_plugin_account(account_id, *item)) {
        return Status::error(ErrorCode::PermissionDenied, "无权使用该插件账户");
    }
    if (!account->active_plugin_accounts.is_object()) account->active_plugin_accounts = json::Value::object();
    account->active_plugin_accounts.set(item->plugin_id, plugin_account_id);
    account->updated_at = now_seconds();
    return save();
}

const PluginAccountInfo* AccountStore::select_plugin_account(const std::string& account_id,
                                                             const std::string& plugin_id) const {
    const LocalAccountInfo* account = find_account(account_id);
    if (account != nullptr && account->active_plugin_accounts.is_object()) {
        const std::string active = account->active_plugin_accounts.get_string(plugin_id);
        if (!active.empty()) {
            const PluginAccountInfo* item = find_plugin_account(active);
            if (item != nullptr && plugin_matches(*item, plugin_id) && can_use_plugin_account(account_id, *item)) {
                return item;
            }
        }
    }
    const PluginAccountInfo* fallback = nullptr;
    for (const auto& item : plugin_accounts_) {
        if (!plugin_matches(item, plugin_id) || !can_use_plugin_account(account_id, item)) continue;
        if (item.owner == account_id) return &item;   // 自己的账户优先
        if (fallback == nullptr) fallback = &item;
    }
    return fallback;
}

json::Value AccountStore::augment_plugin_params(const std::string& plugin_id, std::string_view op_view,
                                                const json::Value& params) const {
    json::Value out = params.is_object() ? params : json::Value::object();
    const std::string op(op_view);
    const std::string forced = forced_plugin_account();
    const std::string ctx = context_account();
    const PluginAccountInfo* item = forced.empty() ? nullptr : find_plugin_account(forced);
    if (item == nullptr || !can_use_plugin_account(ctx, *item)) {
        item = select_plugin_account(ctx, plugin_id);
    }
    const bool login_op = op_is_login(op);
    std::string cookie;
    if (item != nullptr && !login_op) cookie = item->credential;
    json::Value account = json::Value::object();
    account.set("managed", true);
    account.set("account_id", ctx);
    account.set("plugin_account_id", item != nullptr ? item->id : std::string());
    account.set("label", item != nullptr ? item->label : std::string());
    account.set("cookie", cookie);
    out.set("_host_account", account);
    if (op_is(op, "login_cookie") || op_is(op, "login_qr_check") || op_is(op, "login_phone")) {
        out.set("_return_credential", true);
    }
    return out;
}

void AccountStore::set_context_account(const std::string& account_id) {
    if (!account_id.empty()) {
        last_active_account_ = account_id;
    }
    g_context_account = account_id;
}

std::string AccountStore::context_account() const {
    if (!g_context_account.empty() && find_account(g_context_account) != nullptr) {
        return g_context_account;
    }
    if (!last_active_account_.empty() && find_account(last_active_account_) != nullptr) {
        return last_active_account_;
    }
    if (!accounts_.empty()) return accounts_.front().id;
    return std::string();
}

std::string AccountStore::forced_plugin_account() const { return g_forced_plugin_account; }

void AccountStore::set_forced_plugin_account(const std::string& plugin_account_id) {
    g_forced_plugin_account = plugin_account_id;
}

// ---------------------------------------------------------------- 曲库归属

void AccountStore::ensure_library_owner(const std::string& account_id) {
    if (account_id.empty() || find_account(account_id) == nullptr) return;
    if (library_owner_.empty()) {
        library_owner_ = account_id;
        save_library_file();
    }
}

std::string AccountStore::library_access_level(const std::string& account_id) const {
    if (account_id.empty()) return "none";
    if (library_owner_.empty()) return "owner";   // 尚未归属（首次注册前由调用方阻止）
    if (account_id == library_owner_) return "owner";
    if (std::find(library_shared_with_.begin(), library_shared_with_.end(), account_id) !=
        library_shared_with_.end()) {
        return "shared";
    }
    return "none";
}

Status AccountStore::set_library_sharing(const std::string& requester,
                                         const std::vector<std::string>& shared_with) {
    const LocalAccountInfo* account = find_account(requester);
    if (account == nullptr) return Status::error(ErrorCode::PermissionDenied, "未登录");
    const bool allowed = requester == library_owner_ || account->is_admin();
    if (!allowed) {
        return Status::error(ErrorCode::PermissionDenied, "只有曲库所有者或管理员可以修改曲库开放范围");
    }
    std::vector<std::string> clean;
    for (const auto& id : shared_with) {
        if (id.empty() || id == library_owner_) continue;
        if (find_account(id) == nullptr) continue;
        if (std::find(clean.begin(), clean.end(), id) == clean.end()) clean.push_back(id);
    }
    library_shared_with_ = clean;
    return save_library_file() ? Status::success()
                               : Status::error(ErrorCode::RequestFailed, "写入曲库权限失败");
}

// ---------------------------------------------------------------- JSON 视图

json::Value AccountStore::account_public_json(const LocalAccountInfo& account) const {
    json::Value v = json::Value::object();
    v.set("id", account.id);
    v.set("username", account.username);
    v.set("display_name", account.display_name);
    v.set("role", account.role);
    v.set("is_admin", account.is_admin());
    v.set("created_at", account.created_at);
    v.set("updated_at", account.updated_at);
    return v;
}

json::Value AccountStore::public_account_json(const LocalAccountInfo& account) const {
    json::Value v = account_public_json(account);
    int owned = 0;
    for (const auto& item : plugin_accounts_) {
        if (item.owner == account.id) ++owned;
    }
    v.set("plugin_accounts", static_cast<long long>(owned));
    v.set("is_library_owner", account.id == library_owner_);
    return v;
}

json::Value AccountStore::plugin_account_json(const PluginAccountInfo& item, const std::string& viewer) const {
    json::Value v = json::Value::object();
    v.set("id", item.id);
    v.set("plugin_id", item.plugin_id);
    v.set("platform", item.platform);
    v.set("label", item.label);
    v.set("owner", item.owner);
    const LocalAccountInfo* owner = find_account(item.owner);
    v.set("owner_username", owner ? owner->username : std::string());
    v.set("owner_display_name", owner ? owner->display_name : std::string());
    v.set("is_owner", item.owner == viewer);
    bool active = false;
    if (const LocalAccountInfo* account = find_account(viewer); account && account->active_plugin_accounts.is_object()) {
        active = account->active_plugin_accounts.get_string(item.plugin_id) == item.id;
    }
    v.set("is_active", active);
    v.set("profile", item.profile.is_object() ? item.profile : json::Value::object());
    json::Value access = json::Value::object();
    access.set("mode", item.access_mode);
    json::Value shared = json::Value::array();
    for (const auto& id : item.shared_with) shared.push_back(id);
    access.set("shared_with", shared);
    v.set("access", access);
    v.set("shared", item.owner != viewer);
    v.set("credential_present", !item.credential.empty());
    v.set("created_at", item.created_at);
    v.set("updated_at", item.updated_at);
    v.set("last_used_at", item.last_used_at);
    return v;
}

json::Value AccountStore::library_info_json(const std::string& viewer) const {
    json::Value v = json::Value::object();
    v.set("owner", library_owner_);
    const LocalAccountInfo* owner = find_account(library_owner_);
    v.set("owner_username", owner ? owner->username : std::string());
    v.set("owner_display_name", owner ? owner->display_name : std::string());
    json::Value shared = json::Value::array();
    for (const auto& id : library_shared_with_) shared.push_back(id);
    v.set("shared_with", shared);
    json::Value shared_accounts = json::Value::array();
    for (const auto& id : library_shared_with_) {
        if (const LocalAccountInfo* a = find_account(id)) shared_accounts.push_back(account_public_json(*a));
    }
    v.set("shared_accounts", shared_accounts);
    const LocalAccountInfo* viewer_account = find_account(viewer);
    const bool can_manage = !viewer.empty() &&
                            (viewer == library_owner_ || (viewer_account && viewer_account->is_admin()));
    v.set("can_manage", can_manage);
    const std::string level = library_access_level(viewer);
    v.set("access_level", level);
    v.set("has_access", level != "none");
    return v;
}

}  // namespace radmusic
