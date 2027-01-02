// Rad Music API - 局域网开放服务（LAN）
//
// 目标：把当前客户端变成一台「局域网主机」——在独立端口（可自定义，默认 8766）上
// 只暴露 /lan/v1 远程接口，供局域网内其它 Rad Music 客户端：
//   * 注册 / 登录主机上的局域网账号，或使用访客账号；
//   * 查询曲库元数据、下载曲目文件（支持 Range）、取歌词 / 封面；
//   * 调用主机开放出来的插件（仅限主机 open_plugins ∩ 账号访问范围）。
//
// 安全模型：
//   * 局域网端口上的 HttpServer 标记为 lan_only：只允许 /lan/ 开头的路径，/music 本地接口一律 404；
//   * 远程接口全部走独立令牌（X-Rad-Lan-Token / Authorization: Bearer / ?token=），
//     不复用本机账户会话；
//   * 每个账号（含 guest）有独立访问范围 LanScope（元数据 / 下载 / 歌词 / 封面 / 插件白名单）；
//   * 主机后台可查看当前连接设备、账号登录记录、插件访问记录与下载记录，并可断开设备。
//
// 客户端侧（连接其它客户端）：LanService 同时保存远程主机列表、令牌与设备身份，
// 通过 http_roundtrip 代理远程 /lan/v1 调用；远程曲目下载由 step() 分片推进并导入本机曲库。
#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {

// 账号访问范围（每账号一份；访客也有独立一份）
struct LanScope {
    bool library_query = true;       // 曲目元数据查询（列表 / 详情）
    bool library_download = false;   // 曲目文件下载（默认关闭，需要主机显式开放）
    bool library_lyric = true;       // 歌词读取
    bool library_cover = true;       // 封面读取
    bool plugin_use = false;         // 是否允许调用插件
    std::string plugin_mode = "none";  // none / all / selected
    std::vector<std::string> plugin_ids;  // plugin_mode=selected 时允许的插件 id

    json::Value to_json() const;
    static LanScope from_json(const json::Value& v);
    // 结合主机开放清单 open_plugins 判断某插件是否可用
    bool plugin_allowed(const std::vector<std::string>& open_plugins, const std::string& plugin_id) const;
    bool allows_plugin_calls() const { return plugin_use && plugin_mode != "none"; }
};

struct LanAccount {
    std::string id;
    std::string username;
    std::string display_name;
    std::string password_salt;    // base64
    std::string password_hash;    // base64
    int password_iterations = 120000;
    bool enabled = true;
    LanScope scope;
    long long created_at = 0;
    long long updated_at = 0;
    long long last_login_at = 0;
};

struct LanConfig {
    bool enabled = false;
    std::string host = "0.0.0.0";
    uint16_t port = 8766;
    std::string server_name;             // 展示给远程客户端的名称（空 = 主机名 / Rad Music 主机）
    bool allow_register = true;          // 是否允许远程客户端自助注册账号
    bool guest_enabled = true;           // 是否允许访客账号访问
    std::vector<std::string> open_plugins;  // 开放到局域网的全部插件 id（账号范围还要再筛一遍）
};

struct LanDevice {
    std::string id;
    std::string name;
    std::string ip;
    std::string account_id;    // guest 时为 "guest"
    std::string account_name;  // 用户名
    std::string display_name;
    bool guest = false;
    long long connected_at = 0;
    long long last_seen = 0;
    bool online = false;
    bool kicked = false;
    std::string disconnect_reason;
    long long requests = 0;
    long long downloads = 0;
    long long bytes_sent = 0;

    json::Value to_json() const;
};

struct LanSession {
    std::string token;
    std::string account_id;   // guest 时为 "guest"
    bool guest = false;
    std::string device_id;
    std::string device_name;
    std::string ip;
    long long created_at = 0;
    long long last_seen = 0;
    bool kicked = false;
    std::string kick_reason;
};

struct LanReply {
    bool transport_ok = false;   // TCP/HTTP 是否收到响应
    int http_status = 0;
    int code = 0;                // 业务码（响应 JSON 的 code）
    std::string message;
    json::Value data = json::Value::object();
    std::string transport_error;
};

struct LanClientHost {
    std::string id;
    std::string name;
    std::string host;
    uint16_t port = 0;
    std::string token;
    std::string account_id;
    std::string username;
    std::string display_name;
    bool guest = false;
    bool authenticated = false;
    LanScope scope;
    json::Value scope_json = json::Value::object();
    std::string remote_name;
    std::string remote_id;        // 对方主机实例 id（UDP 自动发现 / 定向广播里携带）
    bool auto_discovered = false; // 由局域网自动发现加入（非手动添加）
    bool online = false;
    bool keepalive = true;
    std::string last_error;
    long long added_at = 0;
    long long last_connected_at = 0;
    long long last_seen_at = 0;
    long long keepalive_at = 0;   // 上次客户端心跳时间
};

struct LanClientDownload {
    std::string id;
    std::string host_id;
    std::string sha;
    std::string title;
    std::string filename;
    std::string state = "queued";   // queued / downloading / importing / done / failed
    long long received = 0;
    long long total = -1;
    std::string error;
    std::string audio_sha;          // 导入后本机曲库的 sha（可空）
    long long created_at = 0;
    long long updated_at = 0;
};

class LanService {
public:
    explicit LanService(const LibraryPaths& paths);
    ~LanService();
    LanService(const LanService&) = delete;
    LanService& operator=(const LanService&) = delete;

    // 局域网自动发现：主机在 LAN 内周期广播 UDP 信标（含名称 / 端口），客户端监听并自动登记主机；
    // 发现到允许访客的主机时自动以访客身份登录（统计同步等后台功能即可自动使用局域网主机）。
    // 默认端口 8767；传 0 可关闭 UDP 发现（单元测试 / 隔离环境用）。
    static constexpr uint16_t kDefaultDiscoveryPort = 8767;
    void set_discovery_port(uint16_t port);
    uint16_t discovery_port() const { return discovery_port_; }
    void discover_now();   // 立即广播一次探测包（管理页「搜索局域网主机」/ 测试）

    // ---------------- 持久化（<root>/lan/{config,accounts,records,client}.json） ----------------
    Status load();
    Status save_config();
    Status save_accounts();
    Status save_records();
    Status save_client();

    // ---------------- 配置与监听 ----------------
    const LanConfig& config() const { return config_; }
    // 注入监听控制（由 radmusic_server 接到 HttpServer）：bind 成功返回 Ok；unbind 关闭监听；
    // bound_port 返回当前局域网端口（0 = 未监听）
    void set_listener_hooks(std::function<Status(const std::string& host, uint16_t port)> bind,
                            std::function<void()> unbind, std::function<uint16_t()> bound_port);
    // 启动时按当前配置尝试监听（关闭状态不做事；失败记入 listener_error 并写日志）
    bool start_listener();
    void stop_listener();
    bool listener_running() const;
    uint16_t bound_port() const;
    const std::string& listener_error() const { return listener_error_; }
    void set_listener_error(const std::string& error) { listener_error_ = error; }
    // 部分更新配置（patch 字段均可选）：涉及 enabled/host/port 时原子地重绑监听；
    // 绑定失败时不改动现有配置，返回带原因的 Status
    Status update_config(const json::Value& patch);
    // 命令行覆盖（--no-lan / --lan-port / --lan-host）：只改内存配置，不落盘
    void apply_cli_overrides(bool disable, bool has_port, uint16_t port, bool has_host, const std::string& host);
    // 本机可被局域网访问的 IPv4 地址列表
    static std::vector<std::string> local_ipv4_addresses();

    // ---------------- 局域网账号 ----------------
    size_t account_count() const { return accounts_.size(); }
    const LanAccount* find_account(const std::string& id) const;
    const LanAccount* find_account_by_name(const std::string& username) const;
    std::vector<LanAccount> accounts() const { return accounts_; }
    Result<LanAccount> create_account(const std::string& username, const std::string& password,
                                      const std::string& display_name, const LanScope* scope = nullptr);
    Result<LanAccount> verify_login(const std::string& username, const std::string& password);
    // patch: display_name / password / enabled / scope
    Status update_account(const std::string& id, const json::Value& patch);
    Status remove_account(const std::string& id);
    bool verify_account_password(const LanAccount& account, const std::string& password) const;
    const LanScope& guest_scope() const { return guest_scope_; }
    Status set_guest_scope(const json::Value& scope_json);
    json::Value account_public_json(const LanAccount& account) const;
    json::Value guest_public_json() const;

    // ---------------- 远程会话与设备 ----------------
    // 创建会话并登记设备（连接事件 + 日志）；同设备同账号的旧会话会被顶掉
    LanSession open_session(bool guest, const LanAccount* account, const std::string& device_id,
                            const std::string& device_name, const std::string& ip);
    // 校验令牌并刷新设备活跃时间（touch）。失败：Unauthorized / DeviceOffline / LanAccountDisabled
    Status check_session(const std::string& token, LanSession* out);
    // 主动结束会话（退出登录）：设备置离线并记录事件
    void logout_session(const std::string& token, const std::string& reason = std::string());
    // 断开某设备的全部会话（踢下线）：令牌仍可识别但返回 1061「已被主机断开连接」
    bool kick_device(const std::string& device_id, const std::string& reason = std::string());
    std::vector<LanDevice> devices() const;
    json::Value device_by_id(const std::string& device_id) const;
    LanDevice* mutable_device(const std::string& device_id);
    void record_download_bytes(const std::string& device_id, long long bytes);
    // 统计（给管理接口）
    size_t online_device_count() const;
    size_t active_session_count() const;

    // ---------------- 事件记录（登录 / 插件 / 下载 / 设备） ----------------
    void record_event(json::Value event);
    json::Value event_new(const std::string& type, const std::string& action, bool ok,
                          const std::string& message) const;
    json::Value records_json(const std::string& type, int limit, int offset, int* total = nullptr) const;
    size_t event_count() const { return events_.size(); }

    // ---------------- 权限判断 ----------------
    bool plugin_opened(const std::string& plugin_id) const;
    bool plugin_allowed(const LanScope& scope, const std::string& plugin_id) const;

    // ---------------- 客户端侧：连接其它客户端 ----------------
    const std::string& client_device_id() const { return client_device_id_; }
    const std::string& client_device_name() const { return client_device_name_; }
    void set_client_device_name(const std::string& name);
    std::vector<LanClientHost> hosts() const { return hosts_; }
    LanClientHost* mutable_host(const std::string& id);
    json::Value host_json(const LanClientHost& host) const;
    Result<LanClientHost> add_host(const std::string& name, const std::string& host, uint16_t port);
    bool remove_host(const std::string& id);
    // 远程调用（自动附带设备身份头与可选令牌）
    LanReply client_call(const std::string& host, uint16_t port, const std::string& method,
                         const std::string& path, const json::Value* body, const std::string& token,
                         int timeout_ms = 5000);
    // 客户端下载任务：start 后由 step() 分片拉取并导入本机曲库
    void set_import_callback(std::function<Status(const std::string& abs_path, const std::string& filename)> callback) {
        import_file_ = std::move(callback);
    }
    Result<json::Value> start_client_download(const std::string& host_id, const std::string& sha,
                                              const std::string& title, const std::string& filename_hint,
                                              const std::string& token);
    json::Value client_downloads_json() const;
    bool remove_client_download(const std::string& job_id);

    // 周期推进（宿主 idle hook 调用）：设备离线检测、客户端心跳、远程下载分片
    void step();

    // 设备在线判定窗口（秒）：超过该时长没有请求视为断连
    static constexpr long long kDeviceOnlineWindowSec = 25;
    static constexpr long long kSessionTtlSec = 12 * 3600;

private:
    std::filesystem::path lan_dir() const { return paths_.root / "lan"; }
    std::filesystem::path config_file() const { return lan_dir() / "config.json"; }
    std::filesystem::path accounts_file() const { return lan_dir() / "accounts.json"; }
    std::filesystem::path records_file() const { return lan_dir() / "records.json"; }
    std::filesystem::path client_file() const { return lan_dir() / "client.json"; }
    std::filesystem::path client_download_dir() const { return lan_dir() / "downloads"; }

    void ensure_device_for_session(const LanSession& session);
    void touch_device_locked(const std::string& device_id, const LanSession& session, const std::string& ip);
    void mark_device_offline(const std::string& device_id, const std::string& reason, bool kicked);
    void step_client_keepalive(long long now);
    void step_client_downloads();

    // UDP 自动发现（单线程非阻塞，由 step() 在 idle hook 里驱动，不开后台线程）
    void ensure_discovery_socket();
    void close_discovery_socket();
    void poll_discovery(long long now_ms);
    void send_discovery_packet(const std::string& payload, const std::string& dest_ip, uint16_t dest_port);
    void send_discovery_broadcast(const std::string& payload);
    void send_discovery_beacon(const std::string& dest_ip, uint16_t dest_port);
    void send_discovery_probe();
    void handle_discovery_packet(const std::string& packet, const std::string& from_ip, uint16_t from_port,
                                 long long now_ms);
    void handle_discovery_beacon(const json::Value& beacon, const std::string& from_ip, long long now_ms);
    void step_auto_discovery(long long now_sec, long long now_ms);
    std::string discovery_server_name() const;

    const LibraryPaths& paths_;
    LanConfig config_;
    LanScope guest_scope_;
    std::vector<LanAccount> accounts_;
    std::map<std::string, LanSession> sessions_;
    std::map<std::string, LanDevice> devices_;
    std::vector<json::Value> events_;
    long long event_seq_ = 0;

    std::function<Status(const std::string&, uint16_t)> listener_bind_;
    std::function<void()> listener_unbind_;
    std::function<uint16_t()> listener_port_;
    std::string listener_error_;

    // 客户端侧
    std::string client_device_id_;
    std::string client_device_name_;
    std::vector<LanClientHost> hosts_;
    std::vector<LanClientDownload> downloads_;
    long long download_seq_ = 0;
    std::function<Status(const std::string&, const std::string&)> import_file_;

    // UDP 自动发现状态（内存态，不落盘）
    uint16_t discovery_port_ = kDefaultDiscoveryPort;
    std::intptr_t discovery_socket_ = -1;
    long long discovery_last_probe_ms_ = 0;
    long long discovery_last_beacon_ms_ = 0;
    long long discovery_next_open_ms_ = 0;
    bool discovery_bind_warned_ = false;
    bool auto_discover_ = true;
    std::set<std::string> ignored_discovered_;
    std::map<std::string, long long> host_beacon_ms_;
    std::map<std::string, bool> host_beacon_guest_;
    std::map<std::string, long long> host_auth_retry_ms_;
};

// 便于测试 / 复用：当前 Unix 秒
long long lan_now_seconds();
long long lan_now_ms();

}  // namespace radmusic
