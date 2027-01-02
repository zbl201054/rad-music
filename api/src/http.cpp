#include "radmusic/http.hpp"
#include "radmusic/httpclient.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <future>
#include <mutex>
#include <thread>
#include <type_traits>
#include <unordered_map>

#include "radmusic/log.hpp"
#include <filesystem>
#include <fstream>
#include <iterator>
#include <system_error>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>   // SetHandleInformation（winsock2 之后包含才安全）
using socket_t = SOCKET;
constexpr socket_t kInvalidSocket = INVALID_SOCKET;
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
using socket_t = int;
constexpr socket_t kInvalidSocket = -1;
#endif

namespace radmusic {
namespace {

#ifdef _WIN32
struct WinsockGuard {
    WinsockGuard() {
        WSADATA data;
        ok = (WSAStartup(MAKEWORD(2, 2), &data) == 0);
    }
    ~WinsockGuard() {
        if (ok) WSACleanup();
    }
    bool ok = false;
};

bool ensure_winsock() {
    static WinsockGuard guard;
    return guard.ok;
}

void close_socket(socket_t s) {
    if (s != kInvalidSocket) closesocket(s);
}

int last_socket_error() { return WSAGetLastError(); }
#else
bool ensure_winsock() { return true; }
void close_socket(socket_t s) {
    if (s != kInvalidSocket) ::close(s);
}
int last_socket_error() { return errno; }
#endif

std::string lower_ascii(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (unsigned char c : text) out.push_back(static_cast<char>(std::tolower(c)));
    return out;
}

std::string trim(std::string_view text) {
    size_t begin = 0;
    size_t end = text.size();
    while (begin < end && (text[begin] == ' ' || text[begin] == '\t')) ++begin;
    while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\r')) --end;
    return std::string(text.substr(begin, end - begin));
}

int hex_value(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// 从 URL 里取主机名（去掉端口）
std::string url_host(const std::string& url) {
    size_t s = url.find("://");
    if (s == std::string::npos) return {};
    s += 3;
    size_t e = url.find('/', s);
    if (e == std::string::npos) e = url.size();
    std::string host = url.substr(s, e - s);
    const size_t at = host.rfind('@');       // 忽略 userinfo
    if (at != std::string::npos) host = host.substr(at + 1);
    if (!host.empty() && host.front() == '[') {   // [::1]:8765
        const size_t close = host.find(']');
        if (close != std::string::npos) host = host.substr(1, close - 1);
        return host;
    }
    const size_t colon = host.rfind(':');
    if (colon != std::string::npos) host = host.substr(0, colon);
    return host;
}

// 内网 / 回环地址（代理类接口的 SSRF 防护）
bool is_private_host(const std::string& host) {
    if (host.empty()) return true;
    const std::string h = lower_ascii(host);
    if (h == "localhost" || h == "::1" || h == "[::1]" || h.rfind("127.", 0) == 0 ||
        h.rfind("10.", 0) == 0 || h.rfind("192.168.", 0) == 0 || h.rfind("169.254.", 0) == 0 ||
        h.rfind("0.", 0) == 0) {
        return true;
    }
    if (h.rfind("172.", 0) == 0) {
        const std::string sub = h.substr(4);
        const size_t d = sub.find('.');
        if (d != std::string::npos) {
            bool ok = true;
            int v = 0;
            for (char c : sub.substr(0, d)) {
                if (c < '0' || c > '9') { ok = false; break; }
                v = v * 10 + (c - '0');
            }
            if (ok && v >= 16 && v <= 31) return true;
        }
    }
    return false;
}

}  // namespace

// ---------------------------------------------------------------- 解析

std::string url_decode(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '+') {
            out.push_back(' ');
            continue;
        }
        if (text[i] == '%' && i + 2 < text.size()) {
            const int hi = hex_value(text[i + 1]);
            const int lo = hex_value(text[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        }
        out.push_back(text[i]);
    }
    return out;
}

std::vector<std::pair<std::string, std::string>> parse_query(std::string_view query_string) {
    std::vector<std::pair<std::string, std::string>> out;
    size_t i = 0;
    while (i < query_string.size()) {
        const size_t amp = query_string.find('&', i);
        const std::string_view pair =
            query_string.substr(i, amp == std::string_view::npos ? std::string_view::npos : amp - i);
        if (!pair.empty()) {
            const size_t eq = pair.find('=');
            if (eq == std::string_view::npos) {
                out.emplace_back(url_decode(pair), std::string());
            } else {
                out.emplace_back(url_decode(pair.substr(0, eq)), url_decode(pair.substr(eq + 1)));
            }
        }
        if (amp == std::string_view::npos) break;
        i = amp + 1;
    }
    return out;
}

std::string HttpRequest::header(std::string_view name, std::string def) const {
    const std::string want = lower_ascii(name);
    for (const auto& kv : headers) {
        if (lower_ascii(kv.first) == want) return kv.second;
    }
    return def;
}

bool HttpRequest::has_header(std::string_view name) const {
    const std::string want = lower_ascii(name);
    for (const auto& kv : headers) {
        if (lower_ascii(kv.first) == want) return true;
    }
    return false;
}

std::string HttpRequest::query_value(std::string_view name, std::string def) const {
    for (const auto& kv : query) {
        if (kv.first == name) return kv.second;
    }
    return def;
}

bool parse_http_request(std::string_view raw, HttpRequest* out, size_t* header_bytes,
                        int* error_status, std::string* error) {
    auto fail = [&](int status, const std::string& message) {
        if (error_status) *error_status = status;
        if (error) *error = message;
        return false;
    };
    if (out == nullptr) return fail(500, "内部错误：out 为空");

    HttpRequest request;
    const size_t header_end = raw.find("\r\n\r\n");
    if (header_end == std::string_view::npos) return fail(400, "请求头不完整（缺少 CRLFCRLF）");

    const std::string_view head = raw.substr(0, header_end);
    size_t line_start = 0;
    bool first_line = true;

    while (line_start <= head.size()) {
        const size_t line_end = head.find("\r\n", line_start);
        const std::string_view line =
            head.substr(line_start, line_end == std::string_view::npos ? std::string_view::npos : line_end - line_start);

        if (first_line) {
            first_line = false;
            const size_t sp1 = line.find(' ');
            const size_t sp2 = (sp1 == std::string_view::npos) ? std::string_view::npos : line.find(' ', sp1 + 1);
            if (sp1 == std::string_view::npos || sp2 == std::string_view::npos) {
                return fail(400, "请求行非法");
            }
            request.method = std::string(line.substr(0, sp1));
            request.target = std::string(line.substr(sp1 + 1, sp2 - sp1 - 1));
            request.version = trim(line.substr(sp2 + 1));
            if (request.version.rfind("HTTP/", 0) != 0) return fail(400, "HTTP 版本非法");
            if (request.target.empty()) return fail(400, "request-target 为空");

            const size_t qmark = request.target.find('?');
            if (qmark == std::string::npos) {
                request.path = url_decode(request.target);
            } else {
                request.path = url_decode(request.target.substr(0, qmark));
                request.query = parse_query(std::string_view(request.target).substr(qmark + 1));
            }
            if (request.path.empty() || request.path[0] != '/') request.path = "/" + request.path;
        } else if (!line.empty()) {
            const size_t colon = line.find(':');
            if (colon == std::string_view::npos) return fail(400, "请求头行缺少冒号");
            std::string name = trim(line.substr(0, colon));
            if (name.empty()) return fail(400, "请求头名为空");
            request.headers.emplace_back(std::move(name), trim(line.substr(colon + 1)));
        }

        if (line_end == std::string_view::npos) break;
        line_start = line_end + 2;
    }

    if (request.method.empty()) return fail(400, "缺少请求方法");

    // Content-Length（不支持 chunked）
    if (request.has_header("transfer-encoding")) {
        const std::string te = lower_ascii(request.header("transfer-encoding"));
        if (te.find("chunked") != std::string::npos) {
            return fail(411, "不支持 chunked 传输编码，请使用 Content-Length");
        }
    }
    const std::string length_header = request.header("content-length");
    if (!length_header.empty()) {
        size_t value = 0;
        for (char c : length_header) {
            if (c < '0' || c > '9') return fail(400, "Content-Length 非法");
            value = value * 10 + static_cast<size_t>(c - '0');
        }
        request.content_length = value;
    }

    const std::string connection = lower_ascii(request.header("connection"));
    request.keep_alive = (request.version == "HTTP/1.1") ? (connection != "close") : (connection == "keep-alive");

    const bool has_body = request.content_length > 0;
    if (has_body) {
        const size_t body_start = header_end + 4;
        if (raw.size() < body_start + request.content_length) {
            return fail(400, "请求体不完整（Content-Length 与实际字节数不符）");
        }
        request.body = std::string(raw.substr(body_start, request.content_length));
    }

    if (header_bytes) *header_bytes = header_end + 4;
    if (error_status) *error_status = 200;
    if (error) error->clear();
    *out = std::move(request);
    return true;
}

// ---------------------------------------------------------------- 响应

const char* http_reason_phrase(int status) {
    switch (status) {
        case 200: return "OK";
        case 201: return "Created";
        case 202: return "Accepted";
        case 204: return "No Content";
        case 206: return "Partial Content";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 408: return "Request Timeout";
        case 411: return "Length Required";
        case 413: return "Payload Too Large";
        case 415: return "Unsupported Media Type";
        case 416: return "Range Not Satisfiable";
        case 500: return "Internal Server Error";
        case 501: return "Not Implemented";
        case 503: return "Service Unavailable";
        default: return "OK";
    }
}

void HttpResponse::set_header(std::string name, std::string value) {
    for (auto& kv : headers) {
        if (lower_ascii(kv.first) == lower_ascii(name)) {
            kv.second = std::move(value);
            return;
        }
    }
    headers.emplace_back(std::move(name), std::move(value));
}

std::string HttpResponse::to_string() const {
    std::string out;
    out.reserve(body.size() + 256);
    out += "HTTP/1.1 ";
    out += std::to_string(status);
    out += ' ';
    out += reason.empty() ? http_reason_phrase(status) : reason;
    out += "\r\n";

    bool has_content_type = false;
    bool has_content_length = false;
    bool has_connection = false;
    for (const auto& kv : headers) {
        const std::string name = lower_ascii(kv.first);
        if (name == "content-type") has_content_type = true;
        if (name == "content-length") has_content_length = true;
        if (name == "connection") has_connection = true;
        out += kv.first;
        out += ": ";
        out += kv.second;
        out += "\r\n";
    }
    // CORS：允许浏览器跨域调用（网页前端 + OPTIONS 预检）
    out += "Access-Control-Allow-Origin: *\r\n";
    out += "Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n";
    out += "Access-Control-Allow-Headers: Content-Type, Range, Authorization, X-Rad-Account-Token, X-Rad-Lan-Token, X-Rad-Device-Id, X-Rad-Device-Name\r\n";
    out += "Access-Control-Expose-Headers: Content-Disposition, Content-Length, Content-Range, Accept-Ranges\r\n";
    if (!has_content_type) out += "Content-Type: application/json; charset=utf-8\r\n";
    if (!has_content_length) {
        out += "Content-Length: ";
        out += std::to_string(has_body_file() ? body_length : body.size());
        out += "\r\n";
    }
    if (!has_connection) out += "Connection: close\r\n";
    out += "\r\n";
    out += body;
    return out;
}

HttpResponse HttpResponse::json(const json::Value& body_value, int status_value) {
    HttpResponse response;
    response.status = status_value;
    response.reason = http_reason_phrase(status_value);
    response.set_header("Content-Type", "application/json; charset=utf-8");
    response.body = body_value.dump(-1);
    return response;
}

HttpResponse HttpResponse::text(std::string body_value, int status_value) {
    HttpResponse response;
    response.status = status_value;
    response.reason = http_reason_phrase(status_value);
    response.set_header("Content-Type", "text/plain; charset=utf-8");
    response.body = std::move(body_value);
    return response;
}

HttpResponse to_http_response(const ApiResponse& response) {
    return HttpResponse::json(response.to_json(), 200);
}

// 局域网远程接口（/lan/）业务错误对应的 HTTP 状态码：便于第三方客户端 / 下载器按状态判断，
// 响应体仍然是统一的 {code, message, data}。
int lan_http_status(ErrorCode code) {
    switch (code) {
        case ErrorCode::Unauthorized: return 401;
        case ErrorCode::PermissionDenied:
        case ErrorCode::LanAccessDenied:
        case ErrorCode::DeviceOffline:
        case ErrorCode::LanAccountDisabled:
        case ErrorCode::PluginDisabled: return 403;
        case ErrorCode::FileNotFound:
        case ErrorCode::PluginNotFound:
        case ErrorCode::TaskNotFound: return 404;
        case ErrorCode::DownloadFailed: return 409;
        case ErrorCode::RateLimited: return 429;
        case ErrorCode::RequestFailed: return 500;
        default: return 400;
    }
}

namespace {

// 依据扩展名推断音频 MIME
std::string audio_mime_for(const std::string& path) {
    const size_t dot = path.find_last_of('.');
    const std::string ext = (dot == std::string::npos) ? std::string() : lower_ascii(path.substr(dot));
    if (ext == ".mp3") return "audio/mpeg";
    if (ext == ".flac") return "audio/flac";
    if (ext == ".wav") return "audio/wav";
    if (ext == ".m4a") return "audio/mp4";
    if (ext == ".aac") return "audio/aac";
    if (ext == ".ogg" || ext == ".opus") return "audio/ogg";
    if (ext == ".ape") return "audio/x-ape";
    if (ext == ".wma") return "audio/x-ms-wma";
    if (ext == ".aif" || ext == ".aiff") return "audio/aiff";
    return "application/octet-stream";
}

// 动态壁纸（GIF / MP4 / 静态图）MIME：<video> 对 Content-Type 很敏感，认不出就不播
std::string wallpaper_mime_for(const std::string& path) {
    const size_t dot = path.find_last_of('.');
    const std::string ext = (dot == std::string::npos) ? std::string() : lower_ascii(path.substr(dot));
    if (ext == ".mp4" || ext == ".m4v") return "video/mp4";
    if (ext == ".webm") return "video/webm";
    if (ext == ".gif") return "image/gif";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".webp") return "image/webp";
    return "application/octet-stream";
}

// 发送本地音频文件；支持 Range（<audio> 拖动进度需要 206 Partial Content）
HttpResponse make_file_response(const std::string& file_path, const std::string& range_header,
                                std::string mime, const char* not_found);

HttpResponse make_audio_response(const std::string& file_path, const std::string& range_header) {
    return make_file_response(file_path, range_header, audio_mime_for(file_path), "音频文件不可读");
}

// 动态壁纸：文件名带内容 hash，可以放心长缓存
HttpResponse make_wallpaper_response(const std::string& file_path, const std::string& range_header) {
    HttpResponse response = make_file_response(file_path, range_header,
                                              wallpaper_mime_for(file_path), "壁纸文件不可读");
    if (response.status == 200 || response.status == 206) {
        response.set_header("Cache-Control", "public, max-age=31536000, immutable");
    }
    return response;
}

// 通用磁盘文件响应：支持单段 Range（音频拖动、<video> 循环都要 206）。
// mime 由调用方按扩展名给定，not_found 是 404 时的中文提示。
HttpResponse make_file_response(const std::string& file_path, const std::string& range_header,
                                std::string mime, const char* not_found) {
    // file_path 为 UTF-8 字节：转成 path 后所有文件操作都走 Windows 宽字符 API，
    // 否则中文等非 ASCII 文件名会因窄编码 fopen 失败而返回 404。
    const std::filesystem::path file = std::filesystem::path(file_path);
    std::error_code ec;
    const auto total = std::filesystem::file_size(file, ec);
    if (ec) {
        return HttpResponse::json(
            ApiResponse::failure(ErrorCode::FileNotFound, not_found).to_json(), 404);
    }

    size_t start = 0;
    size_t end = (total == 0) ? 0 : static_cast<size_t>(total) - 1;
    bool partial = false;

    if (!range_header.empty() && range_header.rfind("bytes=", 0) == 0 && total > 0) {
        std::string spec = range_header.substr(6);
        if (const size_t comma = spec.find(','); comma != std::string::npos) spec = spec.substr(0, comma);
        const size_t dash = spec.find('-');
        if (dash != std::string::npos) {
            const std::string first = spec.substr(0, dash);
            const std::string last = spec.substr(dash + 1);
            const auto digits = [](const std::string& s, size_t* out) {
                if (s.empty()) return false;
                size_t value = 0;
                for (char c : s) {
                    if (c < '0' || c > '9') return false;
                    value = value * 10 + static_cast<size_t>(c - '0');
                }
                *out = value;
                return true;
            };
            size_t s = 0;
            size_t e = static_cast<size_t>(total) - 1;
            if (first.empty()) {
                size_t n = 0;
                if (digits(last, &n) && n > 0) {
                    start = (n >= static_cast<size_t>(total)) ? 0 : static_cast<size_t>(total) - n;
                    end = static_cast<size_t>(total) - 1;
                    partial = true;
                }
            } else if (digits(first, &s) && s < static_cast<size_t>(total)) {
                if (last.empty() || !digits(last, &e)) e = static_cast<size_t>(total) - 1;
                if (e >= static_cast<size_t>(total)) e = static_cast<size_t>(total) - 1;
                if (s <= e) {
                    start = s;
                    end = e;
                    partial = true;
                }
            }
        }
    }

    const size_t length = (total == 0) ? 0 : (end - start + 1);
    HttpResponse response;
    response.status = partial ? 206 : 200;
    response.reason = http_reason_phrase(response.status);
    response.set_header("Content-Type", mime);
    response.set_header("Accept-Ranges", "bytes");
    response.set_header("Content-Length", std::to_string(static_cast<unsigned long long>(length)));
    if (partial) {
        response.set_header("Content-Range", "bytes " + std::to_string(start) + "-" +
                                                  std::to_string(end) + "/" + std::to_string(total));
    }

    if (length > 0) {
        std::ifstream probe(file, std::ios::binary);
        if (!probe) {
            return HttpResponse::json(
                ApiResponse::failure(ErrorCode::FileNotFound, not_found).to_json(), 404);
        }
        // 不预读：交给 send_response 按块发送。拖动进度条 / 后台连续切歌时，
        // 单线程服务端也不会为了拼一个完整响应把几十 MB 压在内存里。
        response.body_file = file;
        response.body_offset = start;
        response.body_length = length;
    }
    return response;
}

// 发送本地封面文件（covers/<hash>.<ext>）；整文件发送，带短缓存
HttpResponse make_cover_response(const std::string& file_path) {
    const std::filesystem::path file = std::filesystem::path(file_path);
    std::error_code ec;
    const auto total = std::filesystem::file_size(file, ec);
    if (ec) {
        return HttpResponse::json(
            ApiResponse::failure(ErrorCode::FileNotFound, "封面文件不可读").to_json(), 404);
    }
    HttpResponse response;
    response.status = 200;
    response.reason = http_reason_phrase(200);
    const size_t dot = file_path.find_last_of('.');
    const std::string ext =
        (dot == std::string::npos) ? std::string() : lower_ascii(file_path.substr(dot));
    if (ext == ".png") response.set_header("Content-Type", "image/png");
    else if (ext == ".webp") response.set_header("Content-Type", "image/webp");
    else if (ext == ".gif") response.set_header("Content-Type", "image/gif");
    else if (ext == ".bmp") response.set_header("Content-Type", "image/bmp");
    else response.set_header("Content-Type", "image/jpeg");
    response.set_header("Cache-Control", "public, max-age=86400");
    response.set_header("Content-Length", std::to_string(static_cast<unsigned long long>(total)));
    if (total > 0) {
        std::ifstream probe(file, std::ios::binary);
        if (!probe) {
            return HttpResponse::json(
                ApiResponse::failure(ErrorCode::FileNotFound, "封面文件不可读").to_json(), 404);
        }
        response.body_file = file;
        response.body_offset = 0;
        response.body_length = static_cast<std::size_t>(total);
    }
    return response;
}

// 发送导出产物（exports/<name>）作为附件下载；文件名用 RFC 5987 的 filename* 支持中文
HttpResponse make_export_download_response(const std::string& file_path) {
    const std::filesystem::path file = std::filesystem::path(file_path);
    std::error_code ec;
    const auto total = std::filesystem::file_size(file, ec);
    if (ec) {
        return HttpResponse::json(
            ApiResponse::failure(ErrorCode::FileNotFound, "导出文件不可读").to_json(), 404);
    }
    const std::string name = file.filename().u8string();
    std::string ascii;
    std::string encoded;
    static const char* kHex = "0123456789ABCDEF";
    for (unsigned char c : name) {
        if (c < 0x80 && c != '"' && c != '\\' && c >= 0x20) {
            ascii.push_back(static_cast<char>(c));
            encoded.push_back(static_cast<char>(c));
        } else {
            ascii.push_back('_');
            encoded.push_back('%');
            encoded.push_back(kHex[(c >> 4) & 0xF]);
            encoded.push_back(kHex[c & 0xF]);
        }
    }
    HttpResponse response;
    response.status = 200;
    response.reason = http_reason_phrase(200);
    const size_t dot = name.find_last_of('.');
    const std::string ext = (dot == std::string::npos) ? std::string() : lower_ascii(name.substr(dot));
    response.set_header("Content-Type", ext == ".rdl" ? "application/json; charset=utf-8"
                                                      : "application/octet-stream");
    response.set_header("Content-Disposition",
                        "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" + encoded);
    response.set_header("Content-Length", std::to_string(static_cast<unsigned long long>(total)));
    if (total > 0) {
        std::ifstream probe(file, std::ios::binary);
        if (!probe) {
            return HttpResponse::json(
                ApiResponse::failure(ErrorCode::FileNotFound, "导出文件不可读").to_json(), 404);
        }
        response.body_file = file;
        response.body_offset = 0;
        response.body_length = static_cast<std::size_t>(total);
    }
    return response;
}

// 静态页面白名单：只放行这些前端资源扩展名
bool static_extension_allowed(const std::string& ext) {
    static const char* kAllowed[] = {".html", ".css",  ".js",   ".mjs", ".svg", ".png",
                                     ".jpg",  ".jpeg", ".webp", ".ico", ".json", ".map",
                                     ".webmanifest", ".woff", ".woff2", ".ttf",
                                     ".rlan"};
    for (const char* item : kAllowed) {
        if (ext == item) return true;
    }
    return false;
}

std::string static_mime_for(const std::string& ext) {
    if (ext == ".html") return "text/html; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".js" || ext == ".mjs") return "text/javascript; charset=utf-8";
    if (ext == ".json" || ext == ".map" || ext == ".webmanifest" || ext == ".rlan")
        return "application/json; charset=utf-8";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".webp") return "image/webp";
    if (ext == ".ico") return "image/x-icon";
    if (ext == ".woff") return "font/woff";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".ttf") return "font/ttf";
    return "application/octet-stream";
}

// 请求体（含上传）的硬上限；超过则直接拒绝，避免把超大 body 读进内存
const size_t kMaxRequestBodyBytes = 512u * 1024u * 1024u;

// 从已读到的头部块里取 Content-Length（未声明或非数字返回 0）。
// 用于在正式解析之前就知道还需要收多少字节的 body。
size_t declared_content_length(const std::string& raw, size_t header_end) {
    const std::string lower = lower_ascii(raw.substr(0, header_end));
    const size_t pos = lower.find("content-length:");
    if (pos == std::string::npos) return 0;
    size_t i = pos + std::strlen("content-length:");
    while (i < lower.size() && (lower[i] == ' ' || lower[i] == '\t')) ++i;
    size_t value = 0;
    while (i < lower.size() && lower[i] >= '0' && lower[i] <= '9') {
        value = value * 10 + static_cast<size_t>(lower[i] - '0');
        ++i;
    }
    return value;
}

// 尝试把请求当作网页 UI 静态资源返回。
// 默认只服务根目录一级的文件（不下钻子目录），因此 /music/... 会安全地落到 API 路由；
// 唯一例外是内置语言包 /langs/<name>.rlan——放在子目录里免得和根目录几十个前端文件混在一起。
// 未命中或不允许的路径返回 false，由调用方继续按 API 处理。
bool try_static_response(const std::string& root, const std::string& raw_path, HttpResponse* out) {
    if (root.empty() || out == nullptr) return false;

    std::string path = url_decode(raw_path);
    if (path.empty() || path[0] != '/') return false;
    if (path.find('\\') != std::string::npos) return false;
    // v0.21：除根目录一级文件外，允许内置语言包 /langs/ 与前端模块目录 /ui/、/core/（仅单层文件名）
    static const char* const kSubDirs[] = {"/langs/", "/ui/", "/core/"};
    bool in_subdir = false;
    for (const char* prefix : kSubDirs) {
        if (path.rfind(prefix, 0) == 0) {
            in_subdir = true;
            const std::string name = path.substr(std::strlen(prefix));
            if (name.empty() || name.find('/') != std::string::npos) return false;
            if (name[0] == '.') return false;
            break;
        }
    }
    if (!in_subdir && path.size() > 1 && path.find('/', 1) != std::string::npos) {
        return false;  // 仅一级
    }
    if (path.size() > 1 && path[1] == '.') return false;                          // 隐藏文件
    if (path == "/") path = "/index.html";

    const size_t dot = path.find_last_of('.');
    const std::string ext =
        (dot == std::string::npos) ? std::string() : lower_ascii(path.substr(dot));
    if (!static_extension_allowed(ext)) return false;

    const std::filesystem::path file = std::filesystem::path(root) / path.substr(1);
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file, ec) || ec) {
        // 缺 favicon 时静默返回 204，避免浏览器控制台反复报错
        if (path == "/favicon.ico") {
            *out = HttpResponse();
            out->status = 204;
            out->reason = http_reason_phrase(204);
            return true;
        }
        return false;
    }

    std::ifstream in(file, std::ios::binary);
    if (!in) return false;
    std::string body((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    *out = HttpResponse::text(std::move(body), 200);
    out->set_header("Content-Type", static_mime_for(ext));
    out->set_header("Cache-Control", "no-cache");
    return true;
}

}  // namespace

// ---------------------------------------------------------------- 客户端

struct HttpClient::Impl {
    socket_t socket = kInvalidSocket;
};

HttpClient::HttpClient() : impl_(new Impl()) { ensure_winsock(); }

HttpClient::~HttpClient() { close(); }

Status HttpClient::connect_to(const std::string& host, uint16_t port, int timeout_ms) {
    if (!ensure_winsock()) return Status(ErrorCode::RequestFailed, "Winsock 初始化失败");
    close();

    addrinfo hints;
    std::memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;

    addrinfo* result = nullptr;
    const std::string port_text = std::to_string(port);
    if (getaddrinfo(host.c_str(), port_text.c_str(), &hints, &result) != 0 || result == nullptr) {
        return Status(ErrorCode::RequestFailed, "无法解析主机: " + host);
    }

    // 非阻塞 connect + select 等超时：阻塞式 connect 在对方防火墙静默丢包（手机连电脑
    // 时最常见）会卡住系统默认的 SYN 重传时间（约 1~2 分钟）。局域网客户端调用是在
    // 服务的 core 线程里同步执行的，一旦卡住整个服务端（包括本机 UI）都会「没反应」。
    const int budget_ms = timeout_ms > 0 ? timeout_ms : 3000;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(budget_ms);
    int last_error = 0;
    bool timed_out = false;
    Status status = Status(ErrorCode::RequestFailed, "无法连接: " + host + ":" + port_text);
    for (addrinfo* ai = result; ai != nullptr; ai = ai->ai_next) {
        const socket_t s = ::socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (s == kInvalidSocket) continue;
        bool connected = false;
#ifdef _WIN32
        u_long nonblocking = 1;
        ::ioctlsocket(s, FIONBIO, &nonblocking);
#else
        const int flags = ::fcntl(s, F_GETFL, 0);
        if (flags >= 0) ::fcntl(s, F_SETFL, flags | O_NONBLOCK);
#endif
        const int rc = ::connect(s, ai->ai_addr, static_cast<int>(ai->ai_addrlen));
        if (rc == 0) {
            connected = true;
        } else {
            const int err = last_socket_error();
#ifdef _WIN32
            const bool pending = (err == WSAEWOULDBLOCK || err == WSAEINPROGRESS);
#else
            const bool pending = (err == EINPROGRESS || err == EWOULDBLOCK || err == EINTR);
#endif
            if (pending) {
                for (;;) {
                    const auto now = std::chrono::steady_clock::now();
                    const long long remaining_ms =
                        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
                    if (remaining_ms <= 0) {
                        timed_out = true;
                        break;
                    }
                    fd_set write_set;
                    fd_set error_set;
                    FD_ZERO(&write_set);
                    FD_ZERO(&error_set);
                    FD_SET(s, &write_set);
                    FD_SET(s, &error_set);
                    timeval tv;
                    tv.tv_sec = static_cast<long>(remaining_ms / 1000);
                    tv.tv_usec = static_cast<long>((remaining_ms % 1000) * 1000);
                    const int ready = ::select(static_cast<int>(s) + 1, nullptr, &write_set, &error_set, &tv);
                    if (ready > 0) {
                        int so_error = 0;
#ifdef _WIN32
                        int so_len = sizeof(so_error);
#else
                        socklen_t so_len = sizeof(so_error);
#endif
                        if (::getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&so_error), &so_len) != 0) {
                            so_error = last_socket_error();
                        }
                        if (so_error == 0) connected = true;
                        else last_error = so_error;
                        break;
                    }
                    if (ready == 0) {
                        timed_out = true;
                        break;
                    }
#ifndef _WIN32
                    if (last_socket_error() == EINTR) continue;
#endif
                    break;
                }
            } else {
                last_error = err;
            }
        }
        if (connected) {
            // 恢复阻塞模式：send() 是阻塞写法，读超时由 read_response 的 select 控制。
#ifdef _WIN32
            u_long blocking = 0;
            ::ioctlsocket(s, FIONBIO, &blocking);
#else
            const int restore = ::fcntl(s, F_GETFL, 0);
            if (restore >= 0) ::fcntl(s, F_SETFL, restore & ~O_NONBLOCK);
#endif
            impl_->socket = s;
            status = Status::success();
            break;
        }
        close_socket(s);
    }
    freeaddrinfo(result);

    if (!status.ok()) {
        if (timed_out) {
            return Status(ErrorCode::RequestFailed,
                          "连接 " + host + ":" + port_text + " 超时（" + std::to_string(budget_ms) + " ms）");
        }
        if (last_error != 0) {
            return Status(ErrorCode::RequestFailed,
                          "无法连接 " + host + ":" + port_text + "（错误码 " + std::to_string(last_error) + "）");
        }
    }
    return status;
}

Status HttpClient::send(std::string_view raw) {
    if (!connected()) return Status(ErrorCode::RequestFailed, "未连接");
    size_t sent = 0;
    while (sent < raw.size()) {
        const int n = ::send(impl_->socket, raw.data() + sent, static_cast<int>(raw.size() - sent), 0);
        if (n <= 0) return Status(ErrorCode::RequestFailed, "发送失败（错误码 " + std::to_string(last_socket_error()) + "）");
        sent += static_cast<size_t>(n);
    }
    return Status::success();
}

Result<std::string> HttpClient::read_response(int timeout_ms) {
    if (!connected()) return Result<std::string>::failure(ErrorCode::RequestFailed, "未连接");

    std::string raw;
    char buffer[4096];
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    size_t expected_total = 0;

    for (;;) {
        // 头部读完则算出总长度（Content-Length）
        if (expected_total == 0) {
            const size_t header_end = raw.find("\r\n\r\n");
            if (header_end != std::string::npos) {
                size_t content_length = 0;
                const std::string lower = lower_ascii(raw.substr(0, header_end));
                const size_t pos = lower.find("content-length:");
                if (pos != std::string::npos) {
                    size_t i = pos + 15;
                    while (i < lower.size() && (lower[i] == ' ' || lower[i] == '\t')) ++i;
                    while (i < lower.size() && lower[i] >= '0' && lower[i] <= '9') {
                        content_length = content_length * 10 + static_cast<size_t>(lower[i] - '0');
                        ++i;
                    }
                }
                expected_total = header_end + 4 + content_length;
            }
        }
        if (expected_total > 0 && raw.size() >= expected_total) {
            return Result<std::string>::success(raw.substr(0, expected_total));
        }

        fd_set read_set;
        FD_ZERO(&read_set);
        FD_SET(impl_->socket, &read_set);
        timeval tv;
        tv.tv_sec = 0;
        tv.tv_usec = 100 * 1000;
        const int ready = ::select(static_cast<int>(impl_->socket) + 1, &read_set, nullptr, nullptr, &tv);
        if (ready > 0) {
            const int n = ::recv(impl_->socket, buffer, sizeof(buffer), 0);
            if (n == 0) {
                if (!raw.empty()) return Result<std::string>::success(raw);
                return Result<std::string>::failure(ErrorCode::RequestFailed, "连接被关闭且没有响应");
            }
            if (n < 0) return Result<std::string>::failure(ErrorCode::RequestFailed, "读取失败");
            raw.append(buffer, static_cast<size_t>(n));
            continue;
        }
        if (std::chrono::steady_clock::now() >= deadline) {
            if (!raw.empty()) return Result<std::string>::success(raw);
            return Result<std::string>::failure(ErrorCode::RequestFailed, "读取响应超时");
        }
    }
}

void HttpClient::close() {
    if (impl_ && impl_->socket != kInvalidSocket) {
        close_socket(impl_->socket);
        impl_->socket = kInvalidSocket;
    }
}

bool HttpClient::connected() const { return impl_ && impl_->socket != kInvalidSocket; }

Result<std::string> http_roundtrip(const std::string& host, uint16_t port, std::string_view raw_request,
                                   int timeout_ms) {
    HttpClient client;
    Status status = client.connect_to(host, port, timeout_ms);
    if (!status.ok()) return Result<std::string>(status);
    status = client.send(raw_request);
    if (!status.ok()) return Result<std::string>(status);
    return client.read_response(timeout_ms);
}

// ---------------------------------------------------------------- 服务端

// socket 句柄默认是「可继承」的，而服务端 spawn 插件子进程时开了句柄继承
// （bInheritHandles=TRUE，为了重定向 stdout/stderr）。结果插件会把 8765 的监听 socket
// 一起继承走：服务端被结束后，端口还挂在 LISTENING，却没有任何进程 accept —— 新实例
// 和桌面壳都连不上（表现为「服务端 20 秒内没有监听端口」，netstat 里还能看到一条
// 没有对应进程的 LISTENING）。这里逐个 socket 清掉继承标志，从根上断掉这条泄漏。
void make_socket_uninheritable(socket_t s) {
#ifdef _WIN32
    if (s == kInvalidSocket) return;
    ::SetHandleInformation(reinterpret_cast<HANDLE>(s), HANDLE_FLAG_INHERIT, 0);
#else
    (void)s;
#endif
}

struct PendingConnection {
    socket_t socket = kInvalidSocket;
    std::string ip;
    bool lan_only = false;
};

struct HttpServer::Impl {
    std::string host;
    uint16_t port = 0;
    uint16_t bound_port = 0;
    ApiDispatcher* dispatcher = nullptr;
    socket_t listen_socket = kInvalidSocket;
    std::atomic<bool> stopped{false};
    std::atomic<size_t> served{0};
    std::atomic<uint16_t> last_status{0};
    int io_timeout_ms = 5000;
    std::string static_root;    // 非空时提供网页 UI（仅白名单静态文件）
    std::function<void()> idle_hook;                       // 后台任务驱动（如下载队列）
    int idle_interval_ms = 300;
    std::chrono::steady_clock::time_point idle_last{};

    // ---- 多线程模型（serve_forever 使用；poll_once 仍走同步路径，便于测试逐次驱动）
    //
    //   main 线程：只负责 accept（select + accept），每来一个连接就丢给连接线程池；
    //   worker 线程池：每个连接一个线程，读请求 / 流式发响应（音频、封面、静态资源）都在这里，
    //                 互相之间不阻塞，也不会卡住 accept；
    //   core 线程：唯一允许碰 ApiDispatcher / 各状态模块（索引、下载、迁移、pluginapi drain）的
    //              线程 —— 保持「单线程无锁」的既有约定，worker 把需要访问状态的调用排队到
    //              core 上执行并等待结果（core 上不跑任何 socket 阻塞 I/O）。
    //
    // 这样播放（/music/audio 的文件流）由各自的 worker 线程长期持有，加载 / 搜索等插件网络
    // 调用在 core 上排队，互不干扰；空闲钩子（下载队列 / 插件回调 drain）也由 core 按节拍驱动，
    // 不再受长连接阻塞。
    std::mutex core_mutex;
    std::condition_variable core_cv;
    std::deque<std::function<void()>> core_queue;
    std::thread core_thread;
    std::thread::id core_tid;
    std::atomic<bool> core_started{false};
    bool core_stop = false;

    std::mutex pool_mutex;
    std::condition_variable pool_cv;
    std::deque<PendingConnection> pool_queue;
    std::vector<std::thread> pool_threads;
    bool pool_stop = false;

    // 局域网独立监听（第二监听 socket）：只接 /lan/ 请求；重绑时旧 socket 延迟到主循环里关闭，
    // 避免 select 正在使用已被关闭的 fd。所有访问都在 lan_mutex 保护下。
    std::mutex lan_mutex;
    socket_t lan_listen_socket = kInvalidSocket;
    uint16_t lan_bound_port = 0;
    std::vector<socket_t> retired_lan_sockets;

    // 已解析过的本地音频路径（sha → 绝对路径）。命中时不经过 core 线程，seek / 并发预取
    // 不会排在耗时的 /music/load 后面；未命中再回落到 dispatcher->audio_path_for。
    std::mutex audio_cache_mutex;
    std::unordered_map<std::string, std::string> audio_path_cache;

    template <typename F>
    auto core(F&& fn) -> decltype(fn()) {
        if (!core_started.load(std::memory_order_acquire) || std::this_thread::get_id() == core_tid) {
            return fn();
        }
        using R = decltype(fn());
        std::promise<R> promise;
        std::future<R> future = promise.get_future();
        {
            std::lock_guard<std::mutex> lock(core_mutex);
            if (!core_started.load(std::memory_order_relaxed)) return fn();
            core_queue.emplace_back([&promise, fn = std::forward<F>(fn)]() mutable {
                try {
                    if constexpr (std::is_void_v<R>) {
                        fn();
                        promise.set_value();
                    } else {
                        promise.set_value(fn());
                    }
                } catch (...) {
                    promise.set_exception(std::current_exception());
                }
            });
        }
        core_cv.notify_one();
        return future.get();
    }

    void handle_client(socket_t client, bool threaded, bool lan_only = false,
                       const std::string& client_ip = std::string());
    Result<std::string> resolve_audio_path(const std::string& sha, bool threaded);
    void remember_audio_path(const std::string& sha, const std::string& path);

    void start_pools();
    void stop_pools();
    void enqueue_client(socket_t client, bool lan_only = false, const std::string& ip = std::string());
    void worker_loop();
    void core_loop();
};

// 带超时的 recv：>0 收到字节；0 对端关闭；-1 超时；-2 错误
int recv_with_timeout(socket_t socket, char* buffer, size_t size, int timeout_ms) {
    fd_set read_set;
    FD_ZERO(&read_set);
    FD_SET(socket, &read_set);
    timeval tv;
    tv.tv_sec = timeout_ms / 1000;
    tv.tv_usec = (timeout_ms % 1000) * 1000;
    const int ready = ::select(static_cast<int>(socket) + 1, &read_set, nullptr, nullptr, &tv);
    if (ready == 0) return -1;
    if (ready < 0) return -2;
    int n = ::recv(socket, buffer, static_cast<int>(size), 0);
    if (n == 0) return 0;
    if (n < 0) return -2;
    return n;
}

#ifdef MSG_NOSIGNAL
constexpr int kSendFlags = MSG_NOSIGNAL;   // 对端提前断开（切歌 / 拖动进度）时别触发 SIGPIPE
#else
constexpr int kSendFlags = 0;
#endif

// 把一段字节完整写进 socket；对端关闭 / 出错返回 false
bool send_bytes(socket_t socket, const char* data, size_t len) {
    size_t off = 0;
    while (off < len) {
        const size_t remain = len - off;
        const int chunk = static_cast<int>(std::min<size_t>(remain, 1u << 20));
        const int n = ::send(socket, data + off, chunk, kSendFlags);
#ifdef _WIN32
        if (n <= 0) return false;
#else
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
#endif
        off += static_cast<size_t>(n);
    }
    return true;
}

void configure_client_socket(socket_t client) {
    // 本地回环小包（JSON / 封面 / Range 探测）关掉 Nagle，避免 40ms 级延迟累积
    int one = 1;
    setsockopt(client, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof(one));
}

HttpServer::HttpServer(std::string host, uint16_t port, ApiDispatcher& dispatcher) : impl_(new Impl()) {
    impl_->host = std::move(host);
    impl_->port = port;
    impl_->dispatcher = &dispatcher;
    ensure_winsock();
}

HttpServer::~HttpServer() {
    stop();
    if (impl_) {
        {
            std::lock_guard<std::mutex> lock(impl_->lan_mutex);
            if (impl_->lan_listen_socket != kInvalidSocket) {
                close_socket(impl_->lan_listen_socket);
                impl_->lan_listen_socket = kInvalidSocket;
            }
            for (socket_t old : impl_->retired_lan_sockets) close_socket(old);
            impl_->retired_lan_sockets.clear();
            impl_->lan_bound_port = 0;
        }
        if (impl_->listen_socket != kInvalidSocket) {
            close_socket(impl_->listen_socket);
            impl_->listen_socket = kInvalidSocket;
        }
    }
}

Status HttpServer::start() {
    if (!ensure_winsock()) return Status(ErrorCode::RequestFailed, "Winsock 初始化失败");
    if (impl_->listen_socket != kInvalidSocket) return Status::success();

    addrinfo hints;
    std::memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;
    hints.ai_flags = AI_PASSIVE;

    addrinfo* result = nullptr;
    const std::string port_text = std::to_string(impl_->port);
    const char* node = impl_->host.empty() || impl_->host == "0.0.0.0" ? nullptr : impl_->host.c_str();
    if (getaddrinfo(node, port_text.c_str(), &hints, &result) != 0 || result == nullptr) {
        return Status(ErrorCode::RequestFailed, "无法解析监听地址: " + impl_->host);
    }

    socket_t s = kInvalidSocket;
#ifdef _WIN32
    const int kAddrInUse = WSAEADDRINUSE;
#else
    const int kAddrInUse = EADDRINUSE;
#endif
    bool addr_in_use = false;
    int bind_error = 0;   // 失败原因要在这里记下来：close_socket 会把 WSAGetLastError 冲掉
    auto attempt_bind = [&]() -> bool {
        for (addrinfo* ai = result; ai != nullptr; ai = ai->ai_next) {
            s = ::socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
            if (s == kInvalidSocket) continue;
            make_socket_uninheritable(s);
            int yes = 1;
#ifdef _WIN32
            // Windows 的 SO_REUSEADDR 语义是「允许重复绑定同一端口」：两个服务端会同时
            // LISTENING，新连接落到谁那儿不确定（接口时好时坏）。这里改用排他绑定，
            // 第二个实例直接失败，由桌面壳走「复用已有实例」这条路。
            setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
                       reinterpret_cast<const char*>(&yes), sizeof(yes));
#else
            setsockopt(s, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&yes), sizeof(yes));
#endif
            if (::bind(s, ai->ai_addr, static_cast<int>(ai->ai_addrlen)) == 0 && ::listen(s, 16) == 0) {
                return true;
            }
            bind_error = last_socket_error();
            addr_in_use = (bind_error == kAddrInUse);
            close_socket(s);
            s = kInvalidSocket;
        }
        return false;
    };

    bool bound = attempt_bind();
    // 自重启（含迁移后切换数据根）时，旧进程可能尚未释放端口：仅当错误为「地址占用」时
    // 有限重试（最多 ~5s），避免切换瞬间新进程绑定失败、导致无人监听。
    for (int retry = 0; !bound && addr_in_use && retry < 25; ++retry) {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
        bound = attempt_bind();
    }
    freeaddrinfo(result);

    if (!bound) {
        const int code = bind_error;
        std::string hint;
        if (code == kAddrInUse) {
            hint = "：端口已被占用。可能还有另一个 Rad Music 服务端在运行，"
                   "或上次的插件进程（python.exe）还握着这个端口 —— 结束它们后重试";
        }
        return Status(ErrorCode::RequestFailed,
                      "监听失败: " + impl_->host + ":" + port_text + "（错误码 " +
                          std::to_string(code) + "）" + hint);
    }

    // 取回实际端口（port=0 时由系统分配）
    sockaddr_in addr;
    std::memset(&addr, 0, sizeof(addr));
#ifdef _WIN32
    int addr_len = sizeof(addr);
#else
    socklen_t addr_len = sizeof(addr);
#endif
    if (getsockname(s, reinterpret_cast<sockaddr*>(&addr), &addr_len) == 0) {
        impl_->bound_port = ntohs(addr.sin_port);
    } else {
        impl_->bound_port = impl_->port;
    }

    impl_->listen_socket = s;
    impl_->stopped = false;
    return Status::success();
}

void HttpServer::stop() {
    if (impl_) impl_->stopped = true;
}

bool HttpServer::running() const {
    return impl_ && impl_->listen_socket != kInvalidSocket && !impl_->stopped.load();
}

uint16_t HttpServer::port() const { return impl_ ? impl_->bound_port : 0; }

std::string HttpServer::bound_address() const {
    if (!impl_) return std::string();
    return impl_->host + ":" + std::to_string(impl_->bound_port);
}

size_t HttpServer::served_requests() const { return impl_ ? impl_->served.load() : 0; }

uint16_t HttpServer::last_status() const { return impl_ ? impl_->last_status.load() : 0; }

void HttpServer::set_io_timeout_ms(int timeout_ms) {
    if (impl_) impl_->io_timeout_ms = timeout_ms <= 0 ? 5000 : timeout_ms;
}

int HttpServer::io_timeout_ms() const { return impl_ ? impl_->io_timeout_ms : 5000; }

void HttpServer::set_static_root(std::string dir) {
    if (impl_) impl_->static_root = std::move(dir);
}

std::string HttpServer::static_root() const { return impl_ ? impl_->static_root : std::string(); }

void HttpServer::Impl::handle_client(socket_t client, bool threaded, bool lan_only,
                                     const std::string& client_ip) {
    // HEAD 请求：只回响应头，不回 body（<video>/<img> 探测资源、代理与下载工具会发 HEAD）。
    // 路由上和 GET 一致，所以解析完直接把方法改写成 GET，发送时再掐掉 body。
    bool header_only = false;
    auto send_response = [&](const HttpResponse& response) {
        std::string raw = response.to_string();
        if (header_only) {
            // 保留 Content-Length（仍是资源的真实长度），只截掉空行之后的 body
            const size_t sep = raw.find("\r\n\r\n");
            if (sep != std::string::npos) raw.resize(sep + 4);
        }
        const bool header_sent = send_bytes(client, raw.data(), raw.size());
        // 大文件：头部发完再按块读发，绝不把整个音频 / 视频读进内存。
        // 客户端提前断开（拖动进度条、切歌）时 read/send 会失败，直接停就行。
        if (!header_only && header_sent && response.has_body_file()) {
            std::ifstream file(response.body_file, std::ios::binary);
            if (file) {
                file.seekg(static_cast<std::streamoff>(response.body_offset), std::ios::beg);
                std::vector<char> chunk(128 * 1024);
                std::uint64_t remain = response.body_length;
                while (remain > 0) {
                    const size_t want = static_cast<size_t>(
                        std::min<std::uint64_t>(remain, static_cast<std::uint64_t>(chunk.size())));
                    file.read(chunk.data(), static_cast<std::streamsize>(want));
                    const std::streamsize got = file.gcount();
                    if (got <= 0) break;
                    if (!send_bytes(client, chunk.data(), static_cast<size_t>(got))) return;
                    remain -= static_cast<std::uint64_t>(got);
                }
            }
        }
        last_status = static_cast<uint16_t>(response.status);
    };

    auto read_more = [&](std::string& buffer) -> int {
        char chunk[64 * 1024];  // 一次尽量多收：上传音频时减少 recv 次数
        const int n = recv_with_timeout(client, chunk, sizeof(chunk), io_timeout_ms);
        if (n > 0) buffer.append(chunk, static_cast<size_t>(n));
        return n;
    };

    // 1) 读请求头，并按 Content-Length 把 body 一起读满（限制 64 KiB 头；超时视为请求不完整）。
    //    必须读满再解析：body 会跨多次 recv 到达（上传文件时必然如此），
    //    否则 parse_http_request 会以「请求体不完整」为由拒掉整个请求。
    std::string buffer;
    bool header_timeout = false;
    size_t expected_total = 0;
    for (;;) {
        const size_t header_end = buffer.find("\r\n\r\n");
        if (header_end == std::string::npos) {
            // 头还没收完：只对头部本身设上限（body 会远大于它）
            if (buffer.size() > 64 * 1024) {
                send_response(HttpResponse::text("请求头过大", 413));
                close_socket(client);
                ++served;
                return;
            }
        } else {
            if (header_end + 4 > 64 * 1024) {
                send_response(HttpResponse::text("请求头过大", 413));
                close_socket(client);
                ++served;
                return;
            }
            if (expected_total == 0) {
                const size_t body_length = declared_content_length(buffer, header_end);
                if (body_length > kMaxRequestBodyBytes) {
                    send_response(HttpResponse::text("请求体过大", 413));
                    close_socket(client);
                    ++served;
                    return;
                }
                expected_total = header_end + 4 + body_length;
            }
            if (buffer.size() >= expected_total) break;
        }
        const int n = read_more(buffer);
        if (n < 0) {
            header_timeout = true;
            break;
        }
        if (n == 0) break;
    }

    if (header_timeout) {
        send_response(HttpResponse::text("请求头读取超时或不完整", 408));
    } else if (buffer.find("\r\n\r\n") != std::string::npos) {
        HttpRequest request;
        size_t header_bytes = 0;
        int error_status = 400;
        std::string error;
        if (!parse_http_request(buffer, &request, &header_bytes, &error_status, &error)) {
            send_response(HttpResponse::json(ApiResponse::failure(ErrorCode::RequestFailed, error).to_json(),
                                             error_status));
        } else {
            // OPTIONS 预检：浏览器 CORS 预检请求，直接返回空响应（含 CORS 头）
            if (request.method == "OPTIONS") {
                HttpResponse preflight;
                preflight.status = 204;
                preflight.reason = "No Content";
                send_response(preflight);
                close_socket(client);
                ++served;
                return;
            }
            // HEAD：路由按 GET 走，body 在 send_response 里被掐掉（只回头）。
            // 之前没处理 HEAD，媒体地址会掉进 JSON 路由回一句「未知接口」，探测工具直接判成坏资源。
            if (request.method == "HEAD") {
                header_only = true;
                request.method = "GET";
            }
            // 局域网独立端口：只开放 /lan/ 远程接口。本机 /music 管理接口、静态页面一律拒绝，
            // 防止把主机控制权通过局域网端口暴露出去。
            if (lan_only && request.path.rfind("/lan/", 0) != 0 && request.path != "/lan") {
                HttpResponse denied = HttpResponse::json(
                    ApiResponse::failure(ErrorCode::PermissionDenied,
                                         "该端口为局域网专用端口，仅提供 /lan/v1 接口；本机管理接口不可从局域网访问")
                        .to_json(),
                    403);
                send_response(denied);
                close_socket(client);
                ++served;
                return;
            }
            // 静态网页 UI（设置 static_root 后生效）：/ → index.html、/app.js、/styles.css…
            if (request.method == "GET") {
                HttpResponse static_response;
                if (try_static_response(static_root, request.path, &static_response)) {
                    send_response(static_response);
                    close_socket(client);
                    ++served;
                    return;
                }
            }
            // GET /music/audio/{sha}：发送本地音频文件（支持 Range，供 <audio> 播放/拖动进度）
            if (request.method == "GET" && request.path.rfind("/music/audio/", 0) == 0) {
                const std::string sha = request.path.substr(std::strlen("/music/audio/"));
                auto resolved = resolve_audio_path(sha, threaded);
                if (!resolved.ok()) {
                    send_response(HttpResponse::json(ApiResponse::failure(resolved.status().code,
                                                                          resolved.status().message)
                                                         .to_json(),
                                                     404));
                } else {
                    send_response(make_audio_response(resolved.value(), request.header("range")));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/wallpaper/{name}：动态壁纸（GIF / MP4），带 Range 供 <video> 循环与拖动
            if (request.method == "GET" && request.path.rfind("/music/wallpaper/", 0) == 0 &&
                request.path.size() > std::strlen("/music/wallpaper/")) {
                const std::string name = request.path.substr(std::strlen("/music/wallpaper/"));
                auto resolved = core([&]() { return dispatcher->wallpaper_path_for(name); });
                if (!resolved.ok()) {
                    send_response(HttpResponse::json(ApiResponse::failure(resolved.status().code,
                                                                          resolved.status().message)
                                                         .to_json(),
                                                     404));
                } else {
                    send_response(make_wallpaper_response(resolved.value(), request.header("range")));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/share/download?name=<file>：导出产物（.rdm 等）以附件下载
            if (request.method == "GET" && request.path == "/music/share/download") {
                const std::string name = request.query_value("name");
                auto resolved = core([&]() { return dispatcher->export_file_for(name); });
                if (!resolved.ok()) {
                    send_response(HttpResponse::json(ApiResponse::failure(resolved.status().code,
                                                                          resolved.status().message)
                                                         .to_json(),
                                                     404));
                } else {
                    send_response(make_export_download_response(resolved.value()));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/skin/backup?name=<file>：把某份皮肤备份的字节发回去（前端还原时用）
            if (request.method == "GET" && request.path == "/music/skin/backup") {
                const std::string name = request.query_value("name");
                auto resolved = core([&]() { return dispatcher->skin_backup_path_for(name); });
                if (!resolved.ok()) {
                    send_response(HttpResponse::json(ApiResponse::failure(resolved.status().code,
                                                                          resolved.status().message)
                                                         .to_json(),
                                                     404));
                } else {
                    send_response(make_export_download_response(resolved.value()));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/stream?u=<encoded remote url>：跨域音频流同源代理。把跨域 CDN 地址经本机
            // 服务端中转成同源地址，使 Web Audio 能安全接管音频图（EQ 可用），并透传 Range 实现 seek。
            if (request.method == "GET" && request.path == "/music/stream") {
                auto refused = [&](const std::string& msg) {
                    send_response(HttpResponse::json(
                        ApiResponse::failure(ErrorCode::InvalidMetadata, msg).to_json(), 400));
                    close_socket(client);
                    ++served;
                    return true;
                };
                const std::string remote = request.query_value("u");
                if (remote.empty()) { refused("缺少远程音频地址参数 u"); return; }
                if (!is_remote_url(remote)) { refused("仅支持 http(s) 远程地址"); return; }
                const std::string rhost = [&]() {
                    size_t s = remote.find("://");
                    if (s == std::string::npos) return std::string();
                    s += 3;
                    size_t e = remote.find('/', s);
                    if (e == std::string::npos) e = remote.size();
                    std::string h = remote.substr(s, e - s);
                    const size_t c = h.rfind(':');
                    if (c != std::string::npos) h = h.substr(0, c);
                    return h;
                }();
                auto blocked = [](const std::string& host) {
                    if (host.empty()) return true;
                    const std::string h = lower_ascii(host);
                    if (h == "localhost" || h == "::1" || h == "[::1]" || h.rfind("127.", 0) == 0 ||
                        h.rfind("10.", 0) == 0 || h.rfind("192.168.", 0) == 0 ||
                        h.rfind("169.254.", 0) == 0 || h.rfind("0.", 0) == 0) {
                        return true;
                    }
                    if (h.rfind("172.", 0) == 0) {
                        const std::string sub = h.substr(4);
                        const size_t d = sub.find('.');
                        if (d != std::string::npos) {
                            bool ok = true;
                            int v = 0;
                            for (char c : sub.substr(0, d)) {
                                if (c < '0' || c > '9') { ok = false; break; }
                                v = v * 10 + (c - '0');
                            }
                            if (ok && v >= 16 && v <= 31) return true;
                        }
                    }
                    return false;
                };
                if (blocked(rhost)) { refused("不允许代理到本地/内网地址"); return; }
                // 流式转发 + 独立线程：上游每来一块就写回浏览器，不再把整首歌缓冲进内存后才回
                // 第一个字节；同时把转发放到线程里，主循环立刻回去处理 /music/load、歌词、封面
                // 等其它请求。旧实现同步跑在单线程主循环里，播放期间其余接口全部无响应，
                // 歌单连播时表现就是「卡死」。
                const std::vector<std::pair<std::string, std::string>> req_hdrs = {
                    {"Range", request.header("range")}};
                const bool head_only = header_only;
                std::thread([client, remote, req_hdrs, head_only]() {
                    auto write_all = [&](const char* data, size_t len) -> bool {
                        return send_bytes(client, data, len);
                    };
                    bool headers_sent = false;
                    auto on_headers = [&](int upstream_status,
                                          const std::vector<std::pair<std::string, std::string>>& upstream_headers) -> bool {
                        const int status_code = upstream_status > 0 ? upstream_status : 200;
                        std::string raw = "HTTP/1.1 " + std::to_string(status_code) + " " +
                                          http_reason_phrase(status_code) + "\r\n";
                        bool has_type = false;
                        bool has_length = false;
                        for (const auto& h : upstream_headers) {
                            const std::string lower = lower_ascii(h.first);
                            if (lower == "connection" || lower == "transfer-encoding") continue;
                            if (lower == "content-type") has_type = true;
                            if (lower == "content-length") has_length = true;
                            raw += h.first + ": " + h.second + "\r\n";
                        }
                        if (!has_type) raw += "Content-Type: application/octet-stream\r\n";
                        // 上游没给长度（chunked 等）时以 Connection: close 定界；HEAD 只回头
                        if (!has_length && head_only) raw += "Content-Length: 0\r\n";
                        raw += "Accept-Ranges: bytes\r\n";
                        raw += "Access-Control-Allow-Origin: *\r\n";
                        raw += "Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n";
                        raw += "Access-Control-Allow-Headers: Content-Type\r\n";
                        raw += "Connection: close\r\n\r\n";
                        headers_sent = write_all(raw.data(), raw.size());
                        return headers_sent;
                    };
                    auto on_body = [&](const char* data, size_t len) -> bool {
                        if (head_only) return false;
                        return write_all(data, len);
                    };
                    std::string err;
                    const bool proxy_ok = http_proxy_stream_streaming(remote, req_hdrs, on_headers, on_body, &err);
                    if (!proxy_ok && !headers_sent) {
                        HttpResponse failure = HttpResponse::json(ApiResponse::failure(
                            ErrorCode::RequestFailed, "音频代理失败: " + err).to_json(), 502);
                        std::string raw = failure.to_string();
                        if (head_only) {
                            const size_t sep = raw.find("\r\n\r\n");
                            if (sep != std::string::npos) raw.resize(sep + 4);
                        }
                        write_all(raw.data(), raw.size());
                    }
                    close_socket(client);
                }).detach();
                ++served;
                return;
            }

            // GET /music/img?u=<encoded url>：远程封面同源代理。
            // 安卓 WebView 里 CDN 封面偶发整片加载不出来（防盗链 / 明文 HTTP 被拦 / UA 被拒），
            // 前端直连失败后改走这里：服务端带正常 UA 取图并按魔数回正确的 Content-Type。
            if (request.method == "GET" && request.path == "/music/img") {
                const std::string remote = request.query_value("u");
                if (remote.empty() || !is_remote_url(remote) || is_private_host(url_host(remote))) {
                    send_response(HttpResponse::json(
                        ApiResponse::failure(ErrorCode::InvalidMetadata, "图片地址非法").to_json(), 400));
                    close_socket(client);
                    ++served;
                    return;
                }
                std::string bytes;
                std::string mime;
                std::string error;
                const bool image_ok = core([&]() { return dispatcher->fetch_remote_image(remote, &bytes, &mime, &error); });
                if (image_ok) {
                    HttpResponse resp;
                    resp.status = 200;
                    resp.reason = http_reason_phrase(200);
                    resp.set_header("Content-Type", mime);
                    resp.set_header("Cache-Control", "public, max-age=86400");
                    resp.set_header("Access-Control-Allow-Origin", "*");
                    resp.body = std::move(bytes);
                    send_response(resp);
                } else {
                    send_response(HttpResponse::json(
                        ApiResponse::failure(ErrorCode::RequestFailed, "图片代理失败: " + error).to_json(), 502));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/cover/{covers/<hash>.<ext>}：发送本地封面（曲库条目的海报）
            if (request.method == "GET" && request.path.rfind("/music/cover/", 0) == 0) {
                const std::string name = request.path.substr(std::strlen("/music/cover/"));
                auto resolved = core([&]() { return dispatcher->cover_path_for(name); });
                if (!resolved.ok()) {
                    send_response(HttpResponse::json(ApiResponse::failure(resolved.status().code,
                                                                          resolved.status().message)
                                                         .to_json(),
                                                     404));
                } else {
                    send_response(make_cover_response(resolved.value()));
                }
                close_socket(client);
                ++served;
                return;
            }
            // GET /music/plugins/{id}/panel：发送功能插件的面板 HTML（ui.panel），宿主以 text/html 提供
            if (request.method == "GET" && request.path.rfind("/music/plugins/", 0) == 0) {
                const std::string tail = request.path.substr(std::strlen("/music/plugins/"));  // "<id>/panel"
                // GET /music/plugins/{id}/sidebar-icon：插件侧边栏图标（plugindefine.json 的 sidebar.icon）
                const std::string sidebar_icon_marker = "/sidebar-icon";
                if (tail.size() > sidebar_icon_marker.size() &&
                    tail.compare(tail.size() - sidebar_icon_marker.size(), sidebar_icon_marker.size(), sidebar_icon_marker) == 0) {
                    const std::string icon_id = tail.substr(0, tail.size() - sidebar_icon_marker.size());
                    std::string mime;
                    auto icon = core([&]() { return dispatcher->plugin_sidebar_icon_content(icon_id, &mime); });
                    if (icon.ok()) {
                        HttpResponse icon_resp;
                        icon_resp.status = 200;
                        icon_resp.reason = "OK";
                        icon_resp.body = icon.value();
                        icon_resp.set_header("Content-Type", mime);
                        icon_resp.set_header("Cache-Control", "public, max-age=86400");
                        icon_resp.set_header("X-Content-Type-Options", "nosniff");
                        icon_resp.set_header("Access-Control-Allow-Origin", "*");
                        send_response(icon_resp);
                    } else {
                        send_response(HttpResponse::json(
                            ApiResponse::failure(icon.status().code, icon.status().message).to_json(), 404));
                    }
                    close_socket(client);
                    ++served;
                    return;
                }
                // GET /music/plugins/{id}/icon：插件图标（plugindefine.json 的 icon，二进制）
                const std::string icon_marker = "/icon";
                if (tail.size() > icon_marker.size() &&
                    tail.compare(tail.size() - icon_marker.size(), icon_marker.size(), icon_marker) == 0) {
                    const std::string icon_id = tail.substr(0, tail.size() - icon_marker.size());
                    std::string mime;
                    auto icon = core([&]() { return dispatcher->plugin_icon_content(icon_id, &mime); });
                    if (icon.ok()) {
                        HttpResponse icon_resp;
                        icon_resp.status = 200;
                        icon_resp.reason = "OK";
                        icon_resp.body = icon.value();
                        icon_resp.set_header("Content-Type", mime);
                        icon_resp.set_header("Cache-Control", "public, max-age=86400");
                        icon_resp.set_header("Access-Control-Allow-Origin", "*");
                        send_response(icon_resp);
                    } else {
                        send_response(HttpResponse::json(
                            ApiResponse::failure(icon.status().code, icon.status().message).to_json(), 404));
                    }
                    close_socket(client);
                    ++served;
                    return;
                }
                const std::string marker = "/panel";
                if (tail.size() > marker.size() &&
                    tail.compare(tail.size() - marker.size(), marker.size(), marker) == 0) {
                    const std::string id = tail.substr(0, tail.size() - marker.size());
                    auto content = core([&]() { return dispatcher->plugin_panel_content(id); });
                    if (content.ok()) {
                        HttpResponse panel_resp;
                        panel_resp.status = 200;
                        panel_resp.reason = "OK";
                        panel_resp.body = content.value();
                        panel_resp.set_header("Content-Type", "text/html; charset=utf-8");
                        panel_resp.set_header("Access-Control-Allow-Origin", "*");
                        send_response(panel_resp);
                    } else {
                        send_response(HttpResponse::json(
                            ApiResponse::failure(content.status().code, content.status().message).to_json(), 404));
                    }
                    close_socket(client);
                    ++served;
                    return;
                }
            }
            // 2) body 已随第 1 步的 Content-Length 一起读满；此处只做路由级体积上限校验
            //    （默认 8 MiB；上传导入放宽到硬上限）
            const auto request_started = std::chrono::steady_clock::now();
            // 原始字节上传（音频 / .rdl 歌单 / .rdm 音频包 / 皮肤备份）：跳过 JSON 解析，直接交给导入分流
            const bool is_share_import = (request.method == "POST" && request.path == "/music/share/import");
            // 用户数据备份（.rdmbak）原始字节导入：?dry_run=1 只解析清单
            const bool is_backup_import = (request.method == "POST" && request.path == "/music/backup/import");
            const bool is_skin_backup = (request.method == "POST" && request.path == "/music/skin/backup");
            // 动态壁纸上传：POST /music/wallpaper?filename=xxx.mp4，body 是原始字节
            const bool is_wallpaper_upload = (request.method == "POST" && request.path == "/music/wallpaper");
            // .rdp 插件包导入：POST /music/plugins/import?filename=xxx.rdp&password=...，body 是原始字节
            const bool is_plugin_import = (request.method == "POST" && request.path == "/music/plugins/import");
            const bool is_upload =
                (request.method == "POST" && request.path == "/music/import/upload") || is_share_import ||
                is_backup_import || is_skin_backup || is_wallpaper_upload || is_plugin_import;
            const size_t max_body = is_upload ? kMaxRequestBodyBytes : (8u * 1024u * 1024u);
            if (request.content_length > max_body) {
                send_response(HttpResponse::text("请求体过大", 413));
            } else {
                request.body = buffer.substr(header_bytes, request.content_length);

                // POST /music/import/upload：原始字节上传 → 暂存 → 导入（不按 JSON 解析）
                // POST /music/share/import：原始字节 → .rdl 歌单 / .rdm 音频包 / 普通音频分流
                if (is_upload) {
                    const std::string filename = request.query_value("filename", "upload.bin");
                    const std::string password = request.query_value("password", "");
                    // 原始字节上传绕过 JSON 路由：在这里补上账户登录态 / 曲库权限校验
                    const std::string upload_token = request.header("x-rad-account-token").empty()
                        ? request.query_value("token", "")
                        : request.header("x-rad-account-token");
                    const bool library_write = !(is_skin_backup || is_wallpaper_upload || is_plugin_import);
                    ApiResponse uploaded_auth = core([&]() {
                        return dispatcher->authorize_upload(upload_token, library_write);
                    });
                    if (!uploaded_auth.ok()) {
                        send_response(to_http_response(uploaded_auth));
                        close_socket(client);
                        ++served;
                        return;
                    }
                    ApiResponse uploaded;
                    if (is_plugin_import) {
                        const std::string allow = request.query_value("allow_downgrade", "");
                        const bool allow_downgrade = allow == "1" || allow == "true" || allow == "yes";
                        uploaded = core([&]() { return dispatcher->plugin_import_upload(filename, request.body, password,
                                                                          allow_downgrade); });
                    } else if (is_skin_backup) {
                        uploaded = core([&]() { return dispatcher->skin_backup_upload(filename, request.body); });
                    } else if (is_wallpaper_upload) {
                        uploaded = core([&]() { return dispatcher->wallpaper_upload(filename, request.body); });
                    } else if (is_share_import) {
                        uploaded = core([&]() { return dispatcher->share_import(filename, request.body, password); });
                    } else if (is_backup_import) {
                        const std::string dry = request.query_value("dry_run", "");
                        const bool dry_run = dry == "1" || dry == "true" || dry == "yes";
                        uploaded = core([&]() { return dispatcher->backup_import(filename, request.body, dry_run); });
                    } else {
                        uploaded = core([&]() { return dispatcher->import_upload(filename, request.body); });
                    }
                    send_response(to_http_response(uploaded));
                    close_socket(client);
                    ++served;
                    return;
                }

                // 3) 转成 ApiRequest 并派发（path_segments 由 ApiDispatcher::handle 内部补齐）
                ApiRequest api_request;
                api_request.method = request.method;
                api_request.path = request.path;
                api_request.query = request.query;
                api_request.account_token = request.header("x-rad-account-token");
                if (api_request.account_token.empty()) api_request.account_token = request.query_value("token", "");
                api_request.client_ip = client_ip;
                api_request.device_id = request.header("x-rad-device-id");
                api_request.device_name = url_decode(request.header("x-rad-device-name"));
                api_request.lan_token = request.header("x-rad-lan-token");
                if (api_request.lan_token.empty()) {
                    const std::string auth = request.header("authorization");
                    if (auth.size() > 7 && lower_ascii(auth.substr(0, 7)) == "bearer ") {
                        api_request.lan_token = auth.substr(7);
                    }
                }
                if (api_request.lan_token.empty()) api_request.lan_token = request.query_value("token", "");

                if (!request.body.empty()) {
                    json::ParseError parse_error;
                    json::Value parsed = json::Value::parse(request.body, &parse_error);
                    if (!parsed.is_object() && !parsed.is_array()) {
                        send_response(HttpResponse::json(
                            ApiResponse::failure(ErrorCode::InvalidMetadata,
                                                 "请求体不是合法 JSON: " + parse_error.message)
                                .to_json(),
                            400));
                        close_socket(client);
                        return;
                    }
                    api_request.body = parsed;
                }

                const ApiResponse api_response = core([&]() { return dispatcher->handle(api_request); });
                // 局域网文件类响应（/lan/v1/library/{sha}/download|cover）：业务层只做鉴权 /
                // 权限校验并解析出文件路径，真正的字节流在这里按 worker 线程发送（支持 Range，不占 core）。
                const bool lan_download_route =
                    request.method == "GET" && request.path.rfind("/lan/v1/library/", 0) == 0 &&
                    request.path.size() > 9 &&
                    request.path.compare(request.path.size() - 9, 9, "/download") == 0;
                const bool lan_cover_route =
                    request.method == "GET" && request.path.rfind("/lan/v1/library/", 0) == 0 &&
                    request.path.size() > 6 &&
                    request.path.compare(request.path.size() - 6, 6, "/cover") == 0;
                if (lan_download_route || lan_cover_route) {
                    if (api_response.ok()) {
                        const std::string file_path = api_response.data.get_string("_file_path");
                        const std::string filename = api_response.data.get_string("_filename");
                        const std::string mime = api_response.data.get_string("_mime", "application/octet-stream");
                        if (!file_path.empty()) {
                            HttpResponse file_response =
                                make_file_response(file_path, request.header("range"), mime, "文件不存在或已被移除");
                            if (file_response.status == 404) {
                                ApiResponse missing = ApiResponse::failure(
                                    ErrorCode::DownloadFailed,
                                    lan_download_route ? "下载失败：音频文件不存在或已被移动"
                                                       : "封面文件不存在或已被移动");
                                send_response(HttpResponse::json(missing.to_json(), 404));
                            } else {
                                if (lan_download_route) {
                                    // RFC 5987：filename* 支持中文文件名，filename 给老客户端兜底 ASCII 名
                                    std::string encoded;
                                    static const char* kHex = "0123456789ABCDEF";
                                    for (unsigned char c : filename) {
                                        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                                            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
                                            encoded.push_back(static_cast<char>(c));
                                        } else {
                                            encoded.push_back('%');
                                            encoded.push_back(kHex[c >> 4]);
                                            encoded.push_back(kHex[c & 0x0f]);
                                        }
                                    }
                                    const size_t dot = filename.find_last_of('.');
                                    const std::string ext = (dot != std::string::npos) ? filename.substr(dot) : "";
                                    file_response.set_header(
                                        "Content-Disposition",
                                        "attachment; filename=\"track" + ext + "\"; filename*=UTF-8''" + encoded);
                                }
                                file_response.set_header("Cache-Control", "no-store");
                                send_response(file_response);
                            }
                        } else {
                            send_response(HttpResponse::json(
                                ApiResponse::failure(ErrorCode::DownloadFailed, "文件解析失败").to_json(), 500));
                        }
                    } else {
                        int http_status = 200;
                        if (api_response.code == ErrorCode::Unauthorized) http_status = 401;
                        else if (api_response.code == ErrorCode::PermissionDenied ||
                                 api_response.code == ErrorCode::LanAccessDenied) http_status = 403;
                        else if (api_response.code == ErrorCode::FileNotFound) http_status = 404;
                        else if (api_response.code == ErrorCode::DownloadFailed) http_status = 404;
                        else if (api_response.code == ErrorCode::LanAccountDisabled ||
                                 api_response.code == ErrorCode::DeviceOffline) http_status = 403;
                        send_response(HttpResponse::json(api_response.to_json(), http_status));
                    }
                    close_socket(client);
                    ++served;
                    return;
                }
                if (request.path == "/music/load" && api_response.ok()) {
                    // 预填音频路径缓存：随后 <audio> 的 /music/audio/{sha} 不必再经过 core 线程
                    const json::Value* base = api_response.data.find("base");
                    if (base != nullptr && base->is_object()) {
                        const std::string loaded_sha = base->get_string("sha");
                        const std::string play_path = api_response.data.get_string("play_path");
                        if (!loaded_sha.empty() && !play_path.empty() &&
                            play_path.rfind("http://", 0) != 0 && play_path.rfind("https://", 0) != 0) {
                            remember_audio_path(loaded_sha, play_path);
                        }
                    }
                }
                const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                                         std::chrono::steady_clock::now() - request_started)
                                         .count();
                if (api_response.ok()) {
                    RM_LOG_INFO("http", request.method + " " + request.path + " -> code=0 (" +
                                            std::to_string(elapsed) + " ms)");
                } else {
                    RM_LOG_WARN("http", request.method + " " + request.path + " -> code=" +
                                            std::to_string(static_cast<int>(api_response.code)) + " (" +
                                            std::to_string(elapsed) + " ms): " + api_response.message);
                }
                if (!api_response.ok() && request.path.rfind("/lan/", 0) == 0) {
                    send_response(HttpResponse::json(api_response.to_json(), lan_http_status(api_response.code)));
                } else {
                    send_response(to_http_response(api_response));
                }
            }
        }
    }

    close_socket(client);
    ++served;
    return;
}

bool HttpServer::poll_once(int timeout_ms) {
    if (!impl_ || impl_->listen_socket == kInvalidSocket) return false;

    fd_set read_set;
    FD_ZERO(&read_set);
    FD_SET(impl_->listen_socket, &read_set);
    timeval tv;
    tv.tv_sec = timeout_ms / 1000;
    tv.tv_usec = (timeout_ms % 1000) * 1000;

    const int ready = ::select(static_cast<int>(impl_->listen_socket) + 1, &read_set, nullptr, nullptr, &tv);
    if (ready <= 0) return false;

    sockaddr_in peer;
    std::memset(&peer, 0, sizeof(peer));
#ifdef _WIN32
    int peer_len = sizeof(peer);
#else
    socklen_t peer_len = sizeof(peer);
#endif
    const socket_t client = ::accept(impl_->listen_socket, reinterpret_cast<sockaddr*>(&peer), &peer_len);
    if (client == kInvalidSocket) return false;
    make_socket_uninheritable(client);   // 与监听 socket 同理，别让插件子进程继承连接句柄
    configure_client_socket(client);
    char peer_text[64] = {0};
    std::string peer_ip;
    if (inet_ntop(AF_INET, &peer.sin_addr, peer_text, sizeof(peer_text)) != nullptr) peer_ip = peer_text;
    // 测试 / 嵌入方逐次驱动的同步路径：在当前线程直接处理完这个连接。
    impl_->handle_client(client, false, false, peer_ip);
    return true;
}

// ---------------------------------------------------------------- 多线程服务

Result<std::string> HttpServer::Impl::resolve_audio_path(const std::string& sha, bool threaded) {
    (void)threaded;
    {
        std::lock_guard<std::mutex> lock(audio_cache_mutex);
        auto it = audio_path_cache.find(sha);
        if (it != audio_path_cache.end()) {
            std::error_code ec;
            if (std::filesystem::exists(it->second, ec) && !ec) {
                return Result<std::string>::success(it->second);
            }
            audio_path_cache.erase(it);   // 文件已被删除 / 迁移：重新解析
        }
    }
    auto resolved = core([&]() { return dispatcher->audio_path_for(sha); });
    if (resolved.ok()) remember_audio_path(sha, resolved.value());
    return resolved;
}

void HttpServer::Impl::remember_audio_path(const std::string& sha, const std::string& path) {
    std::lock_guard<std::mutex> lock(audio_cache_mutex);
    if (audio_path_cache.size() >= 2048) audio_path_cache.clear();   // 防无限增长（曲库极大时）
    audio_path_cache[sha] = path;
}

void HttpServer::Impl::enqueue_client(socket_t client, bool lan_only, const std::string& ip) {
    {
        std::lock_guard<std::mutex> lock(pool_mutex);
        if (pool_stop || !core_started.load(std::memory_order_relaxed)) {
            close_socket(client);
            return;
        }
        PendingConnection pending;
        pending.socket = client;
        pending.ip = ip;
        pending.lan_only = lan_only;
        pool_queue.push_back(std::move(pending));
    }
    pool_cv.notify_one();
}

void HttpServer::Impl::worker_loop() {
    for (;;) {
        PendingConnection pending;
        {
            std::unique_lock<std::mutex> lock(pool_mutex);
            pool_cv.wait(lock, [this]() { return pool_stop || !pool_queue.empty(); });
            if (pool_queue.empty()) {
                if (pool_stop) return;
                continue;
            }
            pending = std::move(pool_queue.front());
            pool_queue.pop_front();
        }
        try {
            handle_client(pending.socket, true, pending.lan_only, pending.ip);
        } catch (...) {
            close_socket(pending.socket);
        }
    }
}

void HttpServer::Impl::core_loop() {
    auto last_idle = std::chrono::steady_clock::now();
    for (;;) {
        std::function<void()> job;
        bool run_idle = false;
        {
            std::unique_lock<std::mutex> lock(core_mutex);
            for (;;) {
                if (!core_queue.empty()) {
                    job = std::move(core_queue.front());
                    core_queue.pop_front();
                    break;
                }
                if (core_stop) return;
                const auto interval = std::chrono::milliseconds(idle_interval_ms > 0 ? idle_interval_ms : 300);
                const auto due = last_idle + interval;
                if (idle_hook && std::chrono::steady_clock::now() >= due) {
                    run_idle = true;
                    break;
                }
                if (idle_hook) {
                    core_cv.wait_until(lock, due);
                } else {
                    core_cv.wait(lock);
                }
            }
        }
        if (run_idle) {
            try {
                if (idle_hook) idle_hook();
            } catch (...) {
                // 空闲钩子里的异常不能带走 core 线程
            }
            last_idle = std::chrono::steady_clock::now();
            continue;
        }
        if (job) {
            job();
            if (idle_hook) {
                const auto now = std::chrono::steady_clock::now();
                const auto interval = std::chrono::milliseconds(idle_interval_ms > 0 ? idle_interval_ms : 300);
                if (now - last_idle >= interval) {
                    try {
                        idle_hook();
                    } catch (...) {
                    }
                    last_idle = std::chrono::steady_clock::now();
                }
            }
        }
    }
}

void HttpServer::Impl::start_pools() {
    if (core_started.load(std::memory_order_acquire)) return;

    {
        std::lock_guard<std::mutex> lock(core_mutex);
        core_stop = false;
        core_queue.clear();
    }
    core_thread = std::thread([this]() { core_loop(); });
    core_tid = core_thread.get_id();
    core_started.store(true, std::memory_order_release);

    {
        std::lock_guard<std::mutex> lock(pool_mutex);
        pool_stop = false;
        pool_queue.clear();
    }
    // 多核利用：连接线程数跟 CPU 核心数走（2×核心，4~12 之间）。
    // 每个正在流式发送的音频 / 视频长连接会占住一个线程，所以不能只按核心数给。
    unsigned hw = std::thread::hardware_concurrency();
    size_t count = hw == 0 ? 4 : static_cast<size_t>(hw) * 2;
    if (count < 4) count = 4;
    if (count > 12) count = 12;
    pool_threads.reserve(count);
    for (size_t i = 0; i < count; ++i) {
        pool_threads.emplace_back([this]() { worker_loop(); });
    }
}

void HttpServer::Impl::stop_pools() {
    {
        std::lock_guard<std::mutex> lock(pool_mutex);
        pool_stop = true;
    }
    pool_cv.notify_all();
    for (auto& thread : pool_threads) {
        if (thread.joinable()) thread.join();
    }
    pool_threads.clear();
    // 还排在队列里没被处理的连接直接关掉（服务正在退出）
    {
        std::lock_guard<std::mutex> lock(pool_mutex);
        for (const auto& pending : pool_queue) close_socket(pending.socket);
        pool_queue.clear();
    }
    // worker 全部退出后再停 core（保证在途请求对 core 的等待都能拿到结果）
    {
        std::lock_guard<std::mutex> lock(core_mutex);
        core_stop = true;
    }
    core_cv.notify_all();
    if (core_thread.joinable()) core_thread.join();
    core_started.store(false, std::memory_order_release);
}

void HttpServer::serve_forever(int poll_timeout_ms) {
    if (!impl_) return;
    impl_->start_pools();
    const int wait_ms = poll_timeout_ms > 0 ? poll_timeout_ms : 200;
    while (running()) {
        socket_t main_socket = impl_->listen_socket;
        socket_t lan_socket = kInvalidSocket;
        {
            // 回收上一次重绑遗留的旧监听 socket（此时 select 已返回，不会再引用它们）
            std::lock_guard<std::mutex> lock(impl_->lan_mutex);
            for (socket_t old : impl_->retired_lan_sockets) close_socket(old);
            impl_->retired_lan_sockets.clear();
            lan_socket = impl_->lan_listen_socket;
        }
        fd_set read_set;
        FD_ZERO(&read_set);
        FD_SET(main_socket, &read_set);
        int max_fd = static_cast<int>(main_socket);
        if (lan_socket != kInvalidSocket) {
            FD_SET(lan_socket, &read_set);
            if (static_cast<int>(lan_socket) > max_fd) max_fd = static_cast<int>(lan_socket);
        }
        timeval tv;
        tv.tv_sec = wait_ms / 1000;
        tv.tv_usec = (wait_ms % 1000) * 1000;
        const int ready = ::select(max_fd + 1, &read_set, nullptr, nullptr, &tv);
        if (ready <= 0) continue;
        // 主端口（本机 / 网页 / 远程旧接口）。取对端 IP 传给请求上下文：
        // 本地账户会话要凭它区分「本机访问（永不失效）」与远程访问。
        if (FD_ISSET(main_socket, &read_set)) {
            sockaddr_in peer;
            std::memset(&peer, 0, sizeof(peer));
#ifdef _WIN32
            int peer_len = sizeof(peer);
#else
            socklen_t peer_len = sizeof(peer);
#endif
            const socket_t client = ::accept(main_socket, reinterpret_cast<sockaddr*>(&peer), &peer_len);
            if (client != kInvalidSocket) {
                make_socket_uninheritable(client);
                configure_client_socket(client);
                char peer_text[64] = {0};
                std::string peer_ip;
                if (inet_ntop(AF_INET, &peer.sin_addr, peer_text, sizeof(peer_text)) != nullptr) {
                    peer_ip = peer_text;
                }
                impl_->enqueue_client(client, false, peer_ip);
            }
        }
        // 局域网独立端口（仅 /lan/ 接口）
        if (lan_socket != kInvalidSocket && FD_ISSET(lan_socket, &read_set)) {
            sockaddr_in peer;
            std::memset(&peer, 0, sizeof(peer));
#ifdef _WIN32
            int peer_len = sizeof(peer);
#else
            socklen_t peer_len = sizeof(peer);
#endif
            const socket_t client = ::accept(lan_socket, reinterpret_cast<sockaddr*>(&peer), &peer_len);
            if (client != kInvalidSocket) {
                make_socket_uninheritable(client);
                configure_client_socket(client);
                char peer_text[64] = {0};
                std::string peer_ip;
                if (inet_ntop(AF_INET, &peer.sin_addr, peer_text, sizeof(peer_text)) != nullptr) {
                    peer_ip = peer_text;
                }
                impl_->enqueue_client(client, true, peer_ip);
            }
        }
    }
    impl_->stop_pools();
}

void HttpServer::set_idle_hook(std::function<void()> hook, int interval_ms) {
    impl_->idle_hook = std::move(hook);
    impl_->idle_interval_ms = interval_ms > 0 ? interval_ms : 300;
    impl_->idle_last = std::chrono::steady_clock::now();
}

// ---------------------------------------------------------------- 局域网独立监听

namespace {

// 创建并监听一个 TCP socket（仅 IPv4）。失败时返回 kInvalidSocket 并填 error。
socket_t create_listen_socket(const std::string& host, uint16_t port, uint16_t* bound_port, std::string* error) {
    if (!ensure_winsock()) {
        if (error) *error = "Winsock 初始化失败";
        return kInvalidSocket;
    }
    addrinfo hints;
    std::memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;
    hints.ai_flags = AI_PASSIVE;
    addrinfo* result = nullptr;
    const std::string port_text = std::to_string(port);
    const bool wildcard = host.empty() || host == "0.0.0.0";
    const char* node = wildcard ? nullptr : host.c_str();
    if (getaddrinfo(node, port_text.c_str(), &hints, &result) != 0 || result == nullptr) {
        if (error) *error = "无法解析监听地址: " + host;
        return kInvalidSocket;
    }
    socket_t s = kInvalidSocket;
    std::string last_error;
#ifdef _WIN32
    const int kAddrInUse = WSAEADDRINUSE;
#else
    const int kAddrInUse = EADDRINUSE;
#endif
    for (addrinfo* ai = result; ai != nullptr; ai = ai->ai_next) {
        s = ::socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (s == kInvalidSocket) continue;
        make_socket_uninheritable(s);
        int yes = 1;
#ifdef _WIN32
        setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&yes), sizeof(yes));
#else
        setsockopt(s, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&yes), sizeof(yes));
#endif
        if (::bind(s, ai->ai_addr, static_cast<int>(ai->ai_addrlen)) == 0 && ::listen(s, 16) == 0) {
            break;
        }
        const int code = last_socket_error();
        if (code == kAddrInUse) last_error = "端口已被占用";
        else last_error = "绑定失败（错误码 " + std::to_string(code) + "）";
        close_socket(s);
        s = kInvalidSocket;
    }
    freeaddrinfo(result);
    if (s == kInvalidSocket) {
        if (error) *error = last_error.empty() ? std::string("无法监听该地址") : last_error;
        return kInvalidSocket;
    }
    sockaddr_in addr;
    std::memset(&addr, 0, sizeof(addr));
#ifdef _WIN32
    int addr_len = sizeof(addr);
#else
    socklen_t addr_len = sizeof(addr);
#endif
    if (bound_port != nullptr) {
        if (getsockname(s, reinterpret_cast<sockaddr*>(&addr), &addr_len) == 0) {
            *bound_port = ntohs(addr.sin_port);
        } else {
            *bound_port = port;
        }
    }
    return s;
}

}  // namespace

Status HttpServer::bind_lan_listener(const std::string& host, uint16_t port) {
    if (!impl_) return Status(ErrorCode::RequestFailed, "服务端未初始化");
    const std::string bind_host = host.empty() ? "0.0.0.0" : host;
    uint16_t bound = 0;
    std::string error;
    socket_t fresh = create_listen_socket(bind_host, port, &bound, &error);
    if (fresh == kInvalidSocket) {
        return Status(ErrorCode::RequestFailed,
                      error + "（" + bind_host + ":" + std::to_string(port) + "）");
    }
    socket_t old = kInvalidSocket;
    {
        std::lock_guard<std::mutex> lock(impl_->lan_mutex);
        old = impl_->lan_listen_socket;
        impl_->lan_listen_socket = fresh;
        impl_->lan_bound_port = bound;
        if (old != kInvalidSocket) impl_->retired_lan_sockets.push_back(old);
    }
    return Status::success();
}

void HttpServer::close_lan_listener() {
    if (!impl_) return;
    std::lock_guard<std::mutex> lock(impl_->lan_mutex);
    if (impl_->lan_listen_socket != kInvalidSocket) {
        impl_->retired_lan_sockets.push_back(impl_->lan_listen_socket);
        impl_->lan_listen_socket = kInvalidSocket;
    }
    impl_->lan_bound_port = 0;
}

bool HttpServer::lan_listening() const {
    if (!impl_) return false;
    std::lock_guard<std::mutex> lock(impl_->lan_mutex);
    return impl_->lan_listen_socket != kInvalidSocket;
}

uint16_t HttpServer::lan_port() const {
    if (!impl_) return 0;
    std::lock_guard<std::mutex> lock(impl_->lan_mutex);
    return impl_->lan_bound_port;
}

}  // namespace radmusic
