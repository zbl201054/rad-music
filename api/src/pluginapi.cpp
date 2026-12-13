#include "radmusic/pluginapi.hpp"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <random>
#include <string>

#include "radmusic/crypto.hpp"
#include "radmusic/http.hpp"
#include "radmusic/log.hpp"
#include "radmusic/remote_source.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace radmusic {
namespace {

#ifdef _WIN32
using sock_t = SOCKET;
constexpr sock_t kInvalidSocket = INVALID_SOCKET;
void close_socket(sock_t s) { closesocket(s); }
#else
using sock_t = int;
constexpr sock_t kInvalidSocket = -1;
void close_socket(sock_t s) { ::close(s); }
#endif

std::string random_hex(size_t bytes) {
    static std::mutex rng_mutex;
    static std::mt19937_64 rng{std::random_device{}()};
    std::lock_guard<std::mutex> guard(rng_mutex);
    std::string out;
    out.reserve(bytes * 2);
    char buffer[3];
    for (size_t i = 0; i < bytes; ++i) {
        std::snprintf(buffer, sizeof(buffer), "%02x", static_cast<unsigned>(rng() & 0xFF));
        out += buffer;
    }
    return out;
}

bool send_all(sock_t socket, const std::string& data) {
    size_t sent = 0;
    while (sent < data.size()) {
        const int chunk = static_cast<int>(std::min<size_t>(data.size() - sent, 65536));
#ifdef _WIN32
        const int written = ::send(socket, data.data() + sent, chunk, 0);
#else
        const int written = static_cast<int>(::send(socket, data.data() + sent, static_cast<size_t>(chunk), 0));
#endif
        if (written <= 0) return false;
        sent += static_cast<size_t>(written);
    }
    return true;
}

void set_recv_timeout(sock_t socket, int timeout_ms) {
#ifdef _WIN32
    DWORD value = static_cast<DWORD>(timeout_ms);
    setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&value), sizeof(value));
#else
    timeval tv{};
    tv.tv_sec = timeout_ms / 1000;
    tv.tv_usec = (timeout_ms % 1000) * 1000;
    setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
#endif
}

// 错误码直接透传范围：业务错误 1001-1032 + 插件框架 1040-1055
int64_t passthrough_code(int64_t code) {
    if (code >= 1001 && code <= 1032) return code;
    if (code >= 1040 && code <= 1055) return code;
    return 0;
}

int timeout_for_service(const std::string& service, const json::Value& params) {
    if (service == "RUN") {
        const int64_t requested = params.get_int("timeout_ms", 30000);
        return static_cast<int>(std::min<int64_t>(std::max<int64_t>(requested, 1000), 300000) + 2000);
    }
    if (service == "DOWNLOAD" || service == "UPDATE") return 30000;
    if (service == "UPLOAD") return 120000;   // 用户操作，不设硬上限
    return 5000;
}

}  // namespace

PluginApi::PluginApi() = default;

PluginApi::~PluginApi() { stop(); }

Status PluginApi::start(const Config& config) {
    if (running_.load()) return Status::success();
    config_ = config;
#ifdef _WIN32
    static bool winsock_ready = false;
    if (!winsock_ready) {
        WSADATA data{};
        if (WSAStartup(MAKEWORD(2, 2), &data) != 0) {
            return Status(ErrorCode::RequestFailed, "pluginapi 初始化 Winsock 失败");
        }
        winsock_ready = true;
    }
#endif
    stopping_.store(false);
    uint16_t port = config_.port;
    for (int attempt = 0; attempt < 16; ++attempt, ++port) {
        const sock_t socket_fd = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (socket_fd == kInvalidSocket) return Status(ErrorCode::RequestFailed, "pluginapi 创建监听套接字失败");
#ifdef _WIN32
        // 与宿主 HTTP 服务同样的约束：独占地址，避免同端口被第二个实例共享（会留下幽灵监听）
        BOOL exclusive = TRUE;
        setsockopt(socket_fd, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&exclusive),
                   sizeof(exclusive));
        SetHandleInformation(reinterpret_cast<HANDLE>(socket_fd), HANDLE_FLAG_INHERIT, 0);
#else
        int reuse = 0;
        setsockopt(socket_fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
#endif
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_port = htons(port);
        addr.sin_addr.s_addr = inet_addr("127.0.0.1");
        if (::bind(socket_fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
            close_socket(socket_fd);
            continue;
        }
        if (::listen(socket_fd, 64) != 0) {
            close_socket(socket_fd);
            continue;
        }
        // 传入端口 0（测试 / 自动分配）时以实际绑定端口为准
        sockaddr_in bound{};
#ifdef _WIN32
        int bound_len = sizeof(bound);
#else
        socklen_t bound_len = sizeof(bound);
#endif
        if (::getsockname(socket_fd, reinterpret_cast<sockaddr*>(&bound), &bound_len) == 0) {
            port_ = ntohs(bound.sin_port);
        } else {
            port_ = port;
        }
        listen_socket_ = static_cast<std::intptr_t>(socket_fd);
        port = port_;
        running_.store(true);
        listener_ = std::thread([this]() { accept_loop(); });
        RM_LOG_INFO("plugins", "pluginapi 已启动：http://127.0.0.1:" + std::to_string(port) + "/v1");
        return Status::success();
    }
    return Status(ErrorCode::RequestFailed, "pluginapi 无法绑定 127.0.0.1 端口（连续 16 个都被占用）");
}

void PluginApi::stop() {
    if (!running_.exchange(false)) return;
    stopping_.store(true);
    if (listen_socket_ != -1) {
        close_socket(static_cast<sock_t>(listen_socket_));
        listen_socket_ = -1;
    }
    if (listener_.joinable()) listener_.join();
    std::lock_guard<std::mutex> guard(mutex_);
    // 唤醒所有等待中的插件请求，避免连接线程一直挂着
    for (auto& job : jobs_) {
        std::lock_guard<std::mutex> job_guard(job->mutex);
        job->done = true;
        job->reply = HostReply(Status(ErrorCode::RequestFailed, "pluginapi 已停止"));
        job->cv.notify_all();
    }
    jobs_.clear();
    sessions_.clear();
    tokens_.clear();
}

std::string PluginApi::url() const { return "http://127.0.0.1:" + std::to_string(port_); }

std::string PluginApi::issue_token(const std::string& pakagename) {
    std::string token = random_hex(24);
    {
        std::lock_guard<std::mutex> guard(mutex_);
        tokens_[pakagename] = token;
    }
    return token;
}

void PluginApi::revoke_token(const std::string& pakagename) {
    std::lock_guard<std::mutex> guard(mutex_);
    tokens_.erase(pakagename);
}

std::shared_ptr<PluginApi::Session> PluginApi::find_session(std::string_view session_id) const {
    auto it = sessions_.find(std::string(session_id));
    return it == sessions_.end() ? nullptr : it->second;
}

std::shared_ptr<PluginApi::Session> PluginApi::find_session_by_plugin(std::string_view pakagename) const {
    for (const auto& kv : sessions_) {
        if (kv.second->info.pakagename == pakagename) return kv.second;
    }
    return nullptr;
}

bool PluginApi::has_session(std::string_view pakagename) const {
    std::lock_guard<std::mutex> guard(mutex_);
    return find_session_by_plugin(pakagename) != nullptr;
}

std::optional<PluginSessionInfo> PluginApi::session_of(std::string_view pakagename) const {
    std::lock_guard<std::mutex> guard(mutex_);
    auto session = find_session_by_plugin(pakagename);
    if (!session) return std::nullopt;
    return session->info;
}

std::vector<PluginSessionInfo> PluginApi::sessions() const {
    std::lock_guard<std::mutex> guard(mutex_);
    std::vector<PluginSessionInfo> out;
    for (const auto& kv : sessions_) out.push_back(kv.second->info);
    return out;
}

void PluginApi::drop_session(std::string_view pakagename) {
    std::lock_guard<std::mutex> guard(mutex_);
    for (auto it = sessions_.begin(); it != sessions_.end();) {
        if (it->second->info.pakagename == pakagename) {
            it = sessions_.erase(it);
        } else {
            ++it;
        }
    }
}

std::vector<std::string> PluginApi::sweep_sessions(int timeout_ms) {
    std::vector<std::string> dropped;
    const auto now = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> guard(mutex_);
    for (auto it = sessions_.begin(); it != sessions_.end();) {
        const auto age = std::chrono::duration_cast<std::chrono::milliseconds>(now - it->second->last_ping).count();
        if (age > timeout_ms) {
            dropped.push_back(it->second->info.pakagename);
            it = sessions_.erase(it);
        } else {
            ++it;
        }
    }
    return dropped;
}

void PluginApi::set_host_handler(HostCallHandler handler) {
    std::lock_guard<std::mutex> guard(mutex_);
    handler_ = std::move(handler);
}

bool PluginApi::has_pending() const {
    std::lock_guard<std::mutex> guard(mutex_);
    return !jobs_.empty();
}

size_t PluginApi::drain() {
    size_t handled = 0;
    for (;;) {
        std::shared_ptr<Job> job;
        HostCallHandler handler;
        {
            std::lock_guard<std::mutex> guard(mutex_);
            if (jobs_.empty()) break;
            job = jobs_.front();
            jobs_.pop_front();
            handler = handler_;
        }
        HostReply reply{Status(ErrorCode::UnsupportedInMode, "宿主未装配 pluginapi 服务")};
        if (handler) {
            try {
                reply = handler(job->call);
            } catch (const std::exception& error) {
                reply = HostReply(Status(ErrorCode::PluginProtocolError,
                                         std::string("宿主处理插件请求异常: ") + error.what()));
            } catch (...) {
                reply = HostReply(Status(ErrorCode::PluginProtocolError, "宿主处理插件请求异常"));
            }
        }
        {
            std::lock_guard<std::mutex> job_guard(job->mutex);
            job->reply = std::move(reply);
            job->done = true;
            job->cv.notify_all();
        }
        ++handled;
    }
    return handled;
}

HostReply PluginApi::service_call(const HostCall& call, int timeout_ms) {
    HostCallHandler handler;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        handler = handler_;
        if (!handler) {
            return HostReply(Status(ErrorCode::UnsupportedInMode, "宿主未装配 pluginapi 服务"));
        }
    }
    auto job = std::make_shared<Job>();
    job->call = call;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        jobs_.push_back(job);
    }
    std::unique_lock<std::mutex> lock(job->mutex);
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    if (!job->cv.wait_until(lock, deadline, [&job]() { return job->done; })) {
        // 主线程还没轮到：请求从队列里摘掉（尽力而为），返回超时
        {
            std::lock_guard<std::mutex> guard(mutex_);
            jobs_.erase(std::remove(jobs_.begin(), jobs_.end(), job), jobs_.end());
        }
        return HostReply(Status(ErrorCode::SourceTimeout, "宿主处理插件请求超时"));
    }
    return job->reply;
}

Result<json::Value> PluginApi::register_plugin(const json::Value& body, json::Value* out_data) {
    const std::string api_version = body.get_string("api_version", "1");
    if (api_version != config_.api_version) {
        return Result<json::Value>::failure(ErrorCode::Incompatible,
                                            "pluginapi api_version=" + api_version + " 不受支持");
    }
    const std::string pakagename = body.get_string("pakagename");
    if (pakagename.empty()) {
        return Result<json::Value>::failure(ErrorCode::InvalidManifest, "register 缺少 pakagename");
    }
    const std::string token = body.get_string("token");
    {
        std::lock_guard<std::mutex> guard(mutex_);
        auto it = tokens_.find(pakagename);
        if (it == tokens_.end() || it->second.empty() || it->second != token) {
            return Result<json::Value>::failure(ErrorCode::Unauthorized,
                                                "pluginapi token 无效（插件未由本宿主启动？）");
        }
    }
    const std::string callback = body.get_string("callback");
    if (!callback.empty()) {
        std::string host;
        uint16_t port = 0;
        std::string prefix;
        const bool parsed = parse_endpoint(callback, &host, &port, &prefix);
        const bool loopback = host == "127.0.0.1" || host == "localhost" || host == "[::1]";
        if (!parsed || !loopback || port == 0) {
            return Result<json::Value>::failure(ErrorCode::InvalidMetadata,
                                                "callback 必须是回环 http 地址: " + callback);
        }
    }

    auto session = std::make_shared<Session>();
    session->info.pakagename = pakagename;
    session->info.session = "sess-" + random_hex(8);
    session->info.callback = callback;
    session->info.pid = static_cast<int>(body.get_int("pid", 0));
    if (const json::Value* runtime = body.find("runtime"); runtime && runtime->is_object()) {
        session->info.runtime = runtime->get_string("language");
        const std::string version = runtime->get_string("version");
        if (!version.empty()) session->info.runtime += " " + version;
    }
    session->token = token;
    session->last_ping = std::chrono::steady_clock::now();

    {
        std::lock_guard<std::mutex> guard(mutex_);
        // 同一 pakagename 重复注册：新会话替换旧会话（旧会话之后的请求会拿到 1052）
        for (auto it = sessions_.begin(); it != sessions_.end();) {
            if (it->second->info.pakagename == pakagename) {
                RM_LOG_INFO("plugins", "插件重复注册，替换旧会话：" + pakagename);
                it = sessions_.erase(it);
            } else {
                ++it;
            }
        }
        sessions_[session->info.session] = session;
    }

    // 注册响应里的 permissions / settings / ui / dirs 由主线程填（涉及清单与设置存储）
    HostCall call;
    call.pakagename = pakagename;
    call.session = session->info.session;
    call.service = "REGISTER";
    call.params = json::Value::object();
    auto info = service_call(call, 5000);
    json::Value data = json::Value::object();
    data.set("session", session->info.session);
    data.set("host_version", config_.host_version);
    data.set("api_version", config_.api_version);
    if (info.ok() && info.data.is_object()) {
        json::Value merged = info.data;
        for (const auto& kv : merged.as_object()) data.set(kv.first, kv.second);
        if (session->info.callback.empty()) {
            const std::string plugin_callback = merged.get_string("callback");
            if (!plugin_callback.empty()) session->info.callback = plugin_callback;
        }
        if (const json::Value* limits = merged.find("limits"); limits && limits->is_object()) {
            const int64_t qps = limits->get_int("qps", 0);
            const int64_t concurrency = limits->get_int("max_concurrency", 0);
            if (qps > 0) session->max_qps = static_cast<int>(qps);
            if (concurrency > 0) session->max_concurrency = static_cast<int>(concurrency);
        }
    }
    RM_LOG_INFO("plugins", "插件已注册 pluginapi：" + pakagename + "（" + session->info.session + "）");
    if (out_data) *out_data = data;
    return Result<json::Value>::success(data);
}

Result<json::Value> PluginApi::dispatch(const std::string& pakagename, std::string_view op,
                                        const json::Value& params, int timeout_ms) {
    PluginSessionInfo info;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        auto session = find_session_by_plugin(pakagename);
        if (!session) {
            return Result<json::Value>::failure(ErrorCode::NotReady, "插件进程未就绪: " + pakagename);
        }
        info = session->info;
    }
    if (info.callback.empty()) {
        return Result<json::Value>::failure(ErrorCode::NotReady, "插件未提供 DISPATCH 回调: " + pakagename);
    }

    std::string host;
    uint16_t port = 80;
    std::string prefix;
    if (!parse_endpoint(info.callback, &host, &port, &prefix)) {
        return Result<json::Value>::failure(ErrorCode::PluginProtocolError,
                                            "插件 callback 不合法: " + info.callback);
    }
    json::Value envelope = json::Value::object();
    envelope.set("api_version", config_.api_version);
    envelope.set("id", "req-" + random_hex(6));
    envelope.set("session", info.session);
    envelope.set("service", "DISPATCH");
    envelope.set("op", std::string(op));
    envelope.set("params", params);
    const std::string body = envelope.dump();

    std::string raw = "POST " + prefix + " HTTP/1.1\r\n";
    raw += "Host: " + host + ":" + std::to_string(port) + "\r\n";
    raw += "Content-Type: application/json; charset=utf-8\r\n";
    raw += "Content-Length: " + std::to_string(body.size()) + "\r\n";
    raw += "Connection: close\r\n\r\n";
    raw += body;

    auto response = http_roundtrip(host, port, raw, timeout_ms);
    if (!response.ok()) {
        return Result<json::Value>::failure(ErrorCode::SourceTimeout,
                                            "插件未响应 op=" + std::string(op) + "（" + info.callback + "）");
    }
    const std::string& text = response.value();
    const size_t header_end = text.find("\r\n\r\n");
    if (header_end == std::string::npos) {
        return Result<json::Value>::failure(ErrorCode::PluginProtocolError, "插件返回的 HTTP 响应无法解析");
    }
    int status = 0;
    {
        const size_t first_space = text.find(' ');
        if (first_space != std::string::npos) {
            status = std::atoi(text.c_str() + first_space + 1);
        }
    }
    if (status != 0 && status != 200) {
        return Result<json::Value>::failure(ErrorCode::RequestFailed,
                                            "插件返回 HTTP " + std::to_string(status));
    }
    json::Value reply = json::Value::parse(text.substr(header_end + 4));
    if (reply.is_null()) {
        return Result<json::Value>::failure(ErrorCode::PluginProtocolError, "插件返回的不是合法 JSON");
    }
    const int64_t code = reply.get_int("code", 0);
    if (code != 0) {
        const std::string message = reply.get_string("message");
        const int64_t mapped = passthrough_code(code);
        if (mapped != 0) {
            return Result<json::Value>(Status(static_cast<ErrorCode>(mapped),
                                              message.empty() ? ("插件请求失败: " + std::string(op)) : message));
        }
        return Result<json::Value>::failure(ErrorCode::RequestFailed,
                                            message.empty() ? ("插件请求失败: " + std::string(op)) : message);
    }
    if (const json::Value* data = reply.find("data")) return Result<json::Value>::success(*data);
    return Result<json::Value>::success(json::Value::object());
}

void PluginApi::accept_loop() {
    const sock_t listen_socket = static_cast<sock_t>(listen_socket_);
    while (!stopping_.load()) {
        fd_set read_set;
        FD_ZERO(&read_set);
        FD_SET(listen_socket, &read_set);
        timeval timeout{};
        timeout.tv_sec = 0;
        timeout.tv_usec = 200000;
#ifdef _WIN32
        const int ready = ::select(0, &read_set, nullptr, nullptr, &timeout);
#else
        const int ready = ::select(listen_socket + 1, &read_set, nullptr, nullptr, &timeout);
#endif
        if (ready <= 0) continue;
        sockaddr_in peer{};
#ifdef _WIN32
        int peer_len = sizeof(peer);
        const sock_t client = ::accept(listen_socket, reinterpret_cast<sockaddr*>(&peer), &peer_len);
#else
        socklen_t peer_len = sizeof(peer);
        const sock_t client = ::accept(listen_socket, reinterpret_cast<sockaddr*>(&peer), &peer_len);
#endif
        if (client == kInvalidSocket) continue;
        set_recv_timeout(client, 60000);
        std::thread([this, client]() {
            handle_connection(static_cast<std::intptr_t>(client));
        }).detach();
    }
}

void PluginApi::handle_connection(std::intptr_t raw_socket) {
    const sock_t client = static_cast<sock_t>(raw_socket);
    std::string request;
    char buffer[8192];
    std::string response = HttpResponse::json(
                              [&] {
                                  json::Value v = json::Value::object();
                                  v.set("code", static_cast<long long>(ErrorCode::RequestFailed));
                                  v.set("message", "bad request");
                                  return v;
                              }())
                              .to_string();
    int status = 400;
    for (;;) {
        const int got = ::recv(client, buffer, sizeof(buffer), 0);
        if (got <= 0) break;
        request.append(buffer, static_cast<size_t>(got));
        std::string payload;
        int local_status = 0;
        if (handle_request(request, &payload, &local_status)) {
            response = payload;
            status = local_status;
            break;
        }
        if (request.size() > 8u * 1024 * 1024) break;   // 插件请求体上限
    }
    send_all(client, response);
    close_socket(client);
    (void)status;
}

bool PluginApi::handle_request(const std::string& raw, std::string* response, int* status) {
    // 先判断「请求是否收全」：头没到齐、或 body 不足 Content-Length 都继续读，
    // 否则一个大 JSON（插件上传/推送）会被误判成 400。
    const size_t header_end = raw.find("\r\n\r\n");
    if (header_end == std::string::npos) return false;
    size_t length = 0;
    {
        const std::string head = raw.substr(0, header_end);
        size_t pos = 0;
        while (pos < head.size()) {
            const size_t line_end = head.find("\r\n", pos);
            const std::string line = head.substr(pos, line_end == std::string::npos ? std::string::npos : line_end - pos);
            const size_t colon = line.find(':');
            if (colon != std::string::npos) {
                std::string name = line.substr(0, colon);
                for (char& ch : name) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
                if (name == "content-length") {
                    const std::string value = line.substr(colon + 1);
                    for (char ch : value) {
                        if (ch >= '0' && ch <= '9') length = length * 10 + static_cast<size_t>(ch - '0');
                    }
                }
            }
            if (line_end == std::string::npos) break;
            pos = line_end + 2;
        }
    }
    if (raw.size() < header_end + 4 + length) return false;

    HttpRequest request;
    size_t header_bytes = 0;
    int error_status = 400;
    std::string error;
    if (!parse_http_request(raw, &request, &header_bytes, &error_status, &error)) {
        *status = error_status;
        json::Value body = json::Value::object();
        body.set("code", static_cast<long long>(ErrorCode::InvalidMetadata));
        body.set("message", error);
        *response = HttpResponse::json(body, error_status).to_string();
        return true;
    }
    const std::string path = request.path;
    auto reply = [&](const HostReply& reply_value, const std::string& id) {
        json::Value body = json::Value::object();
        body.set("api_version", config_.api_version);
        if (!id.empty()) body.set("id", id);
        body.set("code", static_cast<long long>(reply_value.status.ok() ? 0
                                                                     : static_cast<int>(reply_value.status.code)));
        body.set("message", reply_value.status.ok() ? std::string("ok")
                                                    : reply_value.status.response_message());
        if (!reply_value.data.is_null() && (!reply_value.data.is_object() || reply_value.data.size() > 0)) {
            body.set("data", reply_value.data);
        } else if (reply_value.status.ok()) {
            body.set("data", json::Value::object());
        }
        *status = 200;
        *response = HttpResponse::json(body).to_string();
        return true;
    };

    if (path == "/v1/health" || path == "/health") {
        json::Value data = json::Value::object();
        data.set("ok", true);
        data.set("port", static_cast<long long>(port_));
        data.set("api_version", config_.api_version);
        json::Value body = json::Value::object();
        body.set("code", static_cast<long long>(0));
        body.set("message", "ok");
        body.set("data", data);
        *status = 200;
        *response = HttpResponse::json(body).to_string();
        return true;
    }

    json::Value payload = json::Value::parse(request.body);
    if (payload.is_null() && request.method == "POST") {
        return reply(HostReply(Status(ErrorCode::InvalidMetadata, "请求不是合法 JSON")), std::string());
    }
    const std::string request_id = payload.get_string("id");

    if (path == "/v1/register") {
        json::Value data = json::Value::object();
        auto result = register_plugin(payload, &data);
        if (!result.ok()) return reply(HostReply(result.status(), data), request_id);
        return reply(HostReply(data), request_id);
    }

    // 其余接口都要会话：Header 里的 Bearer token 优先，其次 envelope 的 token/session
    std::string token;
    const std::string authorization = request.header("Authorization");
    if (authorization.rfind("Bearer ", 0) == 0) token = authorization.substr(7);
    if (token.empty()) token = payload.get_string("token");
    std::string session_id = payload.get_string("session");
    if (session_id.empty()) session_id = request.header("X-Plugin-Session");

    std::shared_ptr<Session> session;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        session = find_session(session_id);
        if (session) {
            if (token.empty() || token != session->token) session.reset();
        }
        // 会话无效但 token 有效（插件注册响应丢失后重试）：按 token 找会话
        if (!session && !token.empty()) {
            for (const auto& kv : sessions_) {
                if (kv.second->token == token) {
                    session = kv.second;
                    session_id = kv.first;
                    break;
                }
            }
        }
    }
    if (!session) {
        const bool session_expired = !session_id.empty();
        return reply(HostReply(Status(session_expired ? ErrorCode::SessionExpired : ErrorCode::Unauthorized,
                                      session_expired ? "pluginapi 会话已失效（插件重启或旧会话被替换）"
                                                      : "pluginapi 鉴权失败或未注册")),
                     request_id);
    }

    if (path == "/v1/ping") {
        {
            std::lock_guard<std::mutex> guard(mutex_);
            session->last_ping = std::chrono::steady_clock::now();
        }
        json::Value data = json::Value::object();
        data.set("ok", true);
        return reply(HostReply(data), request_id);
    }
    if (path == "/v1/unregister") {
        drop_session(session->info.pakagename);
        return reply(HostReply(json::Value::object()), request_id);
    }
    if (path != "/v1/call") {
        *status = 404;
        json::Value body = json::Value::object();
        body.set("code", static_cast<long long>(ErrorCode::UnsupportedCapability));
        body.set("message", "未知 pluginapi 路径: " + path);
        *response = HttpResponse::json(body, 404).to_string();
        return true;
    }

    // 限流：每会话 QPS + 并发（limits 由宿主的 REGISTER 响应给出，未给则用默认值）
    {
        std::lock_guard<std::mutex> guard(mutex_);
        const auto now = std::chrono::steady_clock::now();
        const int second = static_cast<int>(
            std::chrono::duration_cast<std::chrono::seconds>(now.time_since_epoch()).count());
        if (session->window_second != second) {
            session->window_second = second;
            session->window_count = 0;
        }
        ++session->window_count;
        if (session->max_qps > 0 && session->window_count > session->max_qps) {
            return reply(HostReply(Status(ErrorCode::RateLimited, "插件 QPS 超限")), request_id);
        }
        if (session->max_concurrency > 0 && session->inflight >= session->max_concurrency) {
            return reply(HostReply(Status(ErrorCode::RateLimited, "插件并发超限")), request_id);
        }
        ++session->inflight;
    }
    struct InflightGuard {
        PluginApi* api;
        std::shared_ptr<Session> session;
        ~InflightGuard() {
            std::lock_guard<std::mutex> guard(api->mutex_);
            if (session->inflight > 0) --session->inflight;
        }
    } guard{this, session};

    HostCall call;
    call.pakagename = session->info.pakagename;
    call.session = session->info.session;
    call.service = payload.get_string("service");
    call.op = payload.get_string("op");
    if (const json::Value* params = payload.find("params"); params && params->is_object()) {
        call.params = *params;
    }
    if (call.service.empty()) {
        return reply(HostReply(Status(ErrorCode::InvalidMetadata, "缺少 service")), request_id);
    }
    const int timeout_ms = timeout_for_service(call.service, call.params);
    return reply(service_call(call, timeout_ms), request_id);
}
}  // namespace radmusic
