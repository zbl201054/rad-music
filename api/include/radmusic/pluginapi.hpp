// Rad music API - pluginapi 服务（pluginapi.md 第 8 章）
//
// 插件与宿主之间唯一的数据通道：
//   * 插件 → 宿主：插件进程 POST /v1/call（带会话 token），本服务做鉴权、限流，
//     再把业务请求排队交给宿主主线程执行（宿主核心是单线程，插件api 线程不直接碰曲库/播放器）；
//   * 宿主 → 插件： PluginApi::dispatch() 把 op 请求 POST 到插件注册时给出的 callback（DISPATCH）。
//
// 隔离：监听线程 + 每连接工作线程都在宿主主线程之外，异常与超时被包装成错误码返回，
// 插件崩溃不会波及宿主，主线程也不会被插件的慢请求卡住（有超时）。
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "radmusic/error.hpp"
#include "radmusic/json.hpp"

namespace radmusic {

struct PluginSessionInfo {
    std::string pakagename;
    std::string session;
    std::string callback;      // 插件注册的 DISPATCH 地址（只允许回环）
    int pid = 0;
    std::string runtime;       // language/version，仅日志用
};

// 插件请求宿主做的一件事（已通过鉴权，交由主线程执行）
struct HostCall {
    std::string pakagename;
    std::string session;
    std::string service;       // GET / ACCESS / UPLOAD / DOWNLOAD / UPDATE / PUSH / NOTICE / OPEN / RUN / REGISTER
    std::string op;
    json::Value params;
};

// 主线程的回复：失败时 data 仍会下发（权限被拒要带 requires_consent / permission / reason）
struct HostReply {
    Status status;
    json::Value data = json::Value::object();

    HostReply() = default;
    explicit HostReply(json::Value value) : data(std::move(value)) {}
    HostReply(Status s, json::Value value = json::Value::object())
        : status(std::move(s)), data(std::move(value)) {}
    bool ok() const { return status.ok(); }
};

using HostCallHandler = std::function<HostReply(const HostCall&)>;

class PluginApi {
public:
    struct Config {
        std::string host = "127.0.0.1";
        uint16_t port = 8730;
        std::string host_version = "1.0.0";
        std::string api_version = "1";
    };

    PluginApi();
    ~PluginApi();
    PluginApi(const PluginApi&) = delete;
    PluginApi& operator=(const PluginApi&) = delete;

    // 绑定回环端口并启动监听线程；端口被占用时自动递增（最多 16 次）
    Status start(const Config& config);
    void stop();
    bool running() const { return running_.load(); }
    uint16_t port() const { return port_; }
    std::string url() const;

    // 插件进程启动前下发的一次性 token（重启后更换）
    std::string issue_token(const std::string& pakagename);
    void revoke_token(const std::string& pakagename);

    bool has_session(std::string_view pakagename) const;
    std::optional<PluginSessionInfo> session_of(std::string_view pakagename) const;
    std::vector<PluginSessionInfo> sessions() const;
    // 主动清理会话（插件退出 / 崩溃 / 卸载）
    void drop_session(std::string_view pakagename);
    // 心跳超时清扫：返回本轮被判为「未响应」的插件（由宿主标记 crashed）
    std::vector<std::string> sweep_sessions(int timeout_ms = 30000);

    // 宿主 → 插件（DISPATCH）。未注册返回 NotReady(1055)，超时 1010，响应非法 1050
    Result<json::Value> dispatch(const std::string& pakagename, std::string_view op,
                                 const json::Value& params, int timeout_ms);

    // 主线程安装的服务实现；未安装时插件请求统一返回 1054（当前模式不支持）
    void set_host_handler(HostCallHandler handler);
    // 主线程空闲时调用：把排队的插件请求跑掉（返回本次处理数量）
    size_t drain();
    bool has_pending() const;

private:
    struct Job {
        HostCall call;
        std::mutex mutex;
        std::condition_variable cv;
        bool done = false;
        HostReply reply;
    };

    struct Session {
        PluginSessionInfo info;
        std::string token;
        std::chrono::steady_clock::time_point last_ping;
        int inflight = 0;
        int window_second = -1;
        int window_count = 0;
        int max_qps = 20;
        int max_concurrency = 4;
    };

    void accept_loop();
    void handle_connection(std::intptr_t raw_socket);
    // 返回 true 表示连接已处理完（无论成功失败）
    bool handle_request(const std::string& raw, std::string* response, int* status);
    HostReply service_call(const HostCall& call, int timeout_ms);
    Result<json::Value> register_plugin(const json::Value& body, json::Value* out_data);
    std::shared_ptr<Session> find_session(std::string_view session_id) const;
    std::shared_ptr<Session> find_session_by_plugin(std::string_view pakagename) const;

    Config config_;
    uint16_t port_ = 0;
    std::atomic<bool> running_{false};
    std::atomic<bool> stopping_{false};
    std::thread listener_;
    std::intptr_t listen_socket_ = -1;

    mutable std::mutex mutex_;
    std::map<std::string, std::shared_ptr<Session>> sessions_;   // key = session id
    std::map<std::string, std::string> tokens_;                  // pakagename → token
    std::deque<std::shared_ptr<Job>> jobs_;
    HostCallHandler handler_;
};

}  // namespace radmusic
