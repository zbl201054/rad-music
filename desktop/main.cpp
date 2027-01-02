// Rad Music 桌面端 —— Win32 + WebView2 独立窗口壳
//
// 它是「不依赖浏览器」的桌面入口：自带一个原生窗口，内嵌 WebView2 渲染现有的 web/ 界面，
// 并在启动时拉起同目录的 radmusic_server.exe（服务端仍是最初的 C++17 程序，架构不变）。
//
// 行为：
//   1. 单实例：重复双击时把已有窗口激活到前台，不再开第二个进程。
//   2. 若 127.0.0.1:8765 已有服务在跑（例如用户自己用 bat 起的），直接复用，退出时不杀它。
//   3. 自己拉起的服务端在关窗时通过 POST /music/shutdown 优雅退出，超时再 TerminateProcess。
//   4. 服务端启动失败时，把它的输出（已重定向到 <root>/logs/server-stdout.log）贴到弹窗里。
//   5. WebView2 初始化失败时翻译错误码；用户数据目录被占用会自动换备用目录重试。
//
// 构建：见同目录 build_desktop.sh
//   g++ -std=c++17 -O2 -static -municode -mwindows main.cpp smtc.cpp app.res -o radmusic_desktop.exe \
//       -I<WebView2 头目录> -lws2_32 -lole32 -loleaut32 -luuid -lruntimeobject -lshell32 -lshlwapi -lgdi32 -luser32

#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <shellapi.h>
#include <shlobj.h>
#include <objbase.h>
#include <tlhelp32.h>
#include <winternl.h>
#include <winsock2.h>
#include <ws2tcpip.h>

#include <cstdio>
#include <cwctype>
#include <string>
#include <vector>

#include "WebView2.h"
#include "smtc.hpp"

namespace {

constexpr wchar_t kWindowClass[] = L"RadMusicDesktopWindow";
constexpr wchar_t kWindowTitle[] = L"Rad Music";
constexpr int kDefaultPort = 8765;
constexpr int kMinWidth = 940;
constexpr int kMinHeight = 620;

HINSTANCE g_instance = nullptr;
HWND g_hwnd = nullptr;
ICoreWebView2Controller* g_controller = nullptr;
ICoreWebView2* g_webview = nullptr;

PROCESS_INFORMATION g_server{};
bool g_server_owned = false;      // 服务端是否由本进程拉起（决定关窗时是否关闭它）
int g_port = kDefaultPort;
bool g_closing = false;
bool g_splash_pending = false;    // 当前显示的是启动画面；其导航完成后切到真实界面
std::wstring g_install_dir;       // 外壳所在目录（更新标记 updates\apply.pending 在它下面）

// 定时器：盯着服务端是否活着 / 退出后给「重启」留的宽限 / 盯更新安装标记
constexpr UINT_PTR kServerWatchTimer = 1;
constexpr UINT_PTR kRestartGraceTimer = 2;
constexpr UINT_PTR kApplyWatchTimer = 3;
int g_grace_round = 0;            // 服务端退出后已等了几轮（重启可能慢，别抢着关窗）

// 更新交接文件（都在 <安装目录>\updates\ 下）：
//   apply.pending  服务端写：有一次更新待安装（JSON，含 mode / installer）
//   apply.launched 外壳写：安装程序已经拉起（服务端的兜底脚本看到它就不再重复安装）
//   shell.launch   外壳写：本外壳支持「自己拉起安装包再关闭」，服务端据此把启动权交给外壳
constexpr wchar_t kUpdatesDirName[] = L"updates";
constexpr wchar_t kApplyMarkerName[] = L"apply.pending";
constexpr wchar_t kApplyLaunchedName[] = L"apply.launched";
constexpr wchar_t kShellCapabilityName[] = L"shell.launch";
constexpr wchar_t kApplyScriptName[] = L"apply_update.ps1";
constexpr wchar_t kApplyResultName[] = L"apply.last_result";

// 排查用日志：%LOCALAPPDATA%\RadMusic\desktop.log（GUI 程序没有控制台，只能落文件）
std::wstring g_log_path;

// exe 所在目录（不依赖后面定义的 exe_dir）
std::wstring self_dir() {
    wchar_t buf[MAX_PATH];
    const DWORD got = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    if (got == 0 || got >= MAX_PATH) return std::wstring();
    std::wstring path(buf, got);
    const size_t slash = path.find_last_of(L"\\/");
    return slash == std::wstring::npos ? std::wstring() : path.substr(0, slash);
}

// 目录是否可写（第三方安全软件的“沙箱”常只放行程序自身目录）
bool can_write_dir(const std::wstring& dir) {
    CreateDirectoryW(dir.c_str(), nullptr);
    const std::wstring probe = dir + L"\\.write-test";
    HANDLE h = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                           FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    CloseHandle(h);
    return true;
}

// 日志：优先程序目录（安全软件沙箱一般放行），其次 %LOCALAPPDATA%
void log_line(const std::wstring& text) {
    if (g_log_path.empty()) {
        const std::wstring dir = self_dir();
        if (!dir.empty()) {
            const std::wstring candidate = dir + L"\\desktop.log";
            HANDLE probe = CreateFileW(candidate.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ, nullptr,
                                       OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (probe != INVALID_HANDLE_VALUE) {
                CloseHandle(probe);
                g_log_path = candidate;
            }
        }
        if (g_log_path.empty()) {
            PWSTR local_app = nullptr;
            if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local_app)) &&
                local_app != nullptr) {
                g_log_path = std::wstring(local_app) + L"\\RadMusic\\desktop.log";
                CoTaskMemFree(local_app);
            }
        }
        if (g_log_path.empty()) return;
    }
    HANDLE file = CreateFileW(g_log_path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ, nullptr, OPEN_ALWAYS,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    SYSTEMTIME st{};
    GetLocalTime(&st);
    wchar_t stamp[64];
    swprintf(stamp, 64, L"[%02d:%02d:%02d] ", st.wHour, st.wMinute, st.wSecond);
    std::wstring line = std::wstring(stamp) + text + L"\r\n";
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, line.c_str(), static_cast<int>(line.size()), nullptr, 0,
                                          nullptr, nullptr);
    if (bytes > 0) {
        std::string utf8(static_cast<size_t>(bytes), '\0');
        WideCharToMultiByte(CP_UTF8, 0, line.c_str(), static_cast<int>(line.size()), utf8.data(), bytes, nullptr,
                            nullptr);
        DWORD written = 0;
        WriteFile(file, utf8.data(), static_cast<DWORD>(utf8.size()), &written, nullptr);
    }
    CloseHandle(file);
}

// ---------------------------------------------------------------- 字符串 / 路径工具

std::wstring widen(const std::string& text) {
    if (text.empty()) return std::wstring();
    const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (size <= 0) return std::wstring();
    std::wstring out(static_cast<size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size);
    return out;
}

std::wstring exe_dir() {
    std::wstring buf(MAX_PATH, L'\0');
    for (;;) {
        const DWORD got = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (got == 0) return std::wstring();
        if (got < buf.size()) {
            buf.resize(got);
            break;
        }
        buf.resize(buf.size() * 2);
    }
    const size_t slash = buf.find_last_of(L"\\/");
    return slash == std::wstring::npos ? std::wstring() : buf.substr(0, slash);
}

bool path_exists(const std::wstring& path) {
    return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES;
}

bool is_directory(const std::wstring& path) {
    const DWORD attr = GetFileAttributesW(path.c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

std::wstring join(const std::wstring& dir, const wchar_t* name) {
    if (dir.empty()) return name;
    if (dir.back() == L'\\' || dir.back() == L'/') return dir + name;
    return dir + L"\\" + name;
}

// 相对路径 → 绝对路径（切换工作目录前必须先钉住，否则会解析到新目录）
std::wstring to_absolute(const std::wstring& path) {
    if (path.empty()) return path;
    const DWORD need = GetFullPathNameW(path.c_str(), 0, nullptr, nullptr);
    if (need == 0) return path;
    std::wstring buffer(need, L'\0');
    const DWORD got = GetFullPathNameW(path.c_str(), need, buffer.data(), nullptr);
    if (got == 0 || got > need) return path;
    buffer.resize(got);
    return buffer;
}

// %LOCALAPPDATA%（拿不到时返回空）
std::wstring local_app_dir() {
    PWSTR raw = nullptr;
    std::wstring out;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &raw)) && raw != nullptr) {
        out = raw;
    }
    if (raw != nullptr) CoTaskMemFree(raw);
    return out;
}

// 把文件 / 目录的完整性标签设为 Medium；目录带 (OI)(CI) 让以后新建的文件也继承 Medium。
// 为什么要自己设：受保护 / 沙箱目录（本机 G:\Rad music 就是）会给里面新建的文件套上
// Mandatory Label\Low，Windows 启动这种 exe 时会把进程一起降到 Low —— 写不了 Medium 的
// %TEMP%，Inno Setup 解压 is-XXXX.tmp 直接失败（Error 5 拒绝访问 / 静默 exit 4）。
// 已是 Medium 时是无害的 no-op；失败（例如当前进程本身就是 Low）返回 false。
bool set_medium_integrity(const std::wstring& path, bool inherit_children) {
    if (path.empty()) return false;
    PSECURITY_DESCRIPTOR sd = nullptr;
    const wchar_t* sddl = inherit_children ? L"S:(ML;OICI;NW;;;ME)" : L"S:(ML;;NW;;;ME)";
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, nullptr)) {
        return false;
    }
    BOOL present = FALSE;
    BOOL defaulted = FALSE;
    PACL sacl = nullptr;
    bool ok = false;
    if (GetSecurityDescriptorSacl(sd, &present, &sacl, &defaulted) && present && sacl != nullptr) {
        ok = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
                                   LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, sacl) ==
             ERROR_SUCCESS;
    }
    if (sd != nullptr) LocalFree(sd);
    return ok;
}

// ---------------------------------------------------------------- WebView2 残留进程

// 读某个进程的完整命令行。读不到（权限不够 / 进程刚退出）返回空串。
// 读命令行而不是只看进程名，是为了只收拾「数据目录是本程序」的浏览器进程 ——
// 机器上还可能有别的应用（小米互联、Office 之类）在用 WebView2，不能误杀。
std::wstring process_command_line(DWORD pid) {
    using PFN_NtQueryInformationProcess = LONG(NTAPI*)(HANDLE, ULONG, void*, ULONG, ULONG*);
    static PFN_NtQueryInformationProcess query = reinterpret_cast<PFN_NtQueryInformationProcess>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
    if (query == nullptr) return std::wstring();

    HANDLE proc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (proc == nullptr) return std::wstring();

    struct ProcessBasicInfo {
        LONG exit_status;
        void* peb;
        ULONG_PTR affinity;
        LONG base_priority;
        ULONG_PTR unique_pid;
        ULONG_PTR parent_pid;
    } info{};
    ULONG got = 0;
    std::wstring out;
    // 0 = ProcessBasicInformation
    if (query(proc, 0, &info, sizeof(info), &got) >= 0 && info.peb != nullptr) {
        PEB peb{};
        SIZE_T read = 0;
        if (ReadProcessMemory(proc, info.peb, &peb, sizeof(peb), &read) && peb.ProcessParameters != nullptr) {
            RTL_USER_PROCESS_PARAMETERS params{};
            if (ReadProcessMemory(proc, peb.ProcessParameters, &params, sizeof(params), &read) &&
                params.CommandLine.Buffer != nullptr && params.CommandLine.Length > 0 &&
                params.CommandLine.Length < 32768) {
                std::wstring text(params.CommandLine.Length / sizeof(wchar_t), L'\0');
                if (ReadProcessMemory(proc, params.CommandLine.Buffer, text.data(), params.CommandLine.Length, &read)) {
                    out = text;
                }
            }
        }
    }
    CloseHandle(proc);
    return out;
}

std::wstring lower_copy(std::wstring text) {
    for (wchar_t& ch : text) ch = static_cast<wchar_t>(std::towlower(ch));
    return text;
}

// 命令行里带这个用户数据目录的 msedgewebview2 进程（浏览器主进程和它的子进程都算）
std::vector<DWORD> webview2_pids_for(const std::wstring& data_dir) {
    std::vector<DWORD> pids;
    if (data_dir.empty()) return pids;
    const std::wstring needle = lower_copy(data_dir);

    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return pids;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snap, &entry)) {
        do {
            if (_wcsicmp(entry.szExeFile, L"msedgewebview2.exe") != 0) continue;
            if (entry.th32ProcessID == GetCurrentProcessId()) continue;
            const std::wstring cmd = process_command_line(entry.th32ProcessID);
            if (cmd.empty()) continue;   // 拿不到命令行就放着别动，宁可漏杀不可错杀
            if (lower_copy(cmd).find(needle) != std::wstring::npos) pids.push_back(entry.th32ProcessID);
        } while (Process32NextW(snap, &entry));
    }
    CloseHandle(snap);
    return pids;
}

// 收拾上一次没退干净的浏览器进程。
//
// 为什么需要：ICoreWebView2Controller::Close() 是异步的，浏览器进程要自己收尾。关窗时
// 只等几百毫秒的话，它经常还活着并锁着 <数据目录>\EBWebView\lockfile —— 于是
//   · 新实例创建控制器报 0x8000FFFF（日志里 16:00 那串连续失败就是这个）；
//   · 残留进程自己还会弹一个标题为 msedgewebview2.exe 的
//     「Windows 无法访问指定设备、路径或文件」系统框。
// 先礼后兵：给 wait_ms 让它们自己退（正常关窗 1 秒内就没了），还不走就结束掉。
void reap_stale_webview2(const std::wstring& data_dir, int wait_ms) {
    std::vector<DWORD> pids = webview2_pids_for(data_dir);
    if (pids.empty()) return;
    log_line(L"发现残留 WebView2 进程 " + std::to_wstring(pids.size()) + L" 个，先等它自己退出…");

    std::vector<HANDLE> handles;
    handles.reserve(pids.size());
    for (DWORD pid : pids) {
        HANDLE proc = OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, FALSE, pid);
        if (proc != nullptr) handles.push_back(proc);
    }

    const DWORD deadline = GetTickCount() + static_cast<DWORD>(wait_ms);
    for (HANDLE proc : handles) {
        const DWORD now = GetTickCount();
        const DWORD left = now < deadline ? deadline - now : 0;
        WaitForSingleObject(proc, left);
    }

    int killed = 0;
    for (size_t i = 0; i < handles.size(); ++i) {
        if (WaitForSingleObject(handles[i], 0) == WAIT_TIMEOUT && TerminateProcess(handles[i], 0)) {
            WaitForSingleObject(handles[i], 1000);
            ++killed;
        }
        CloseHandle(handles[i]);
    }
    if (killed > 0) {
        log_line(L"已强制结束残留 WebView2 进程 " + std::to_wstring(killed) + L" 个");
        // 文件句柄还要一点点时间释放
        for (int i = 0; i < 10 && !webview2_pids_for(data_dir).empty(); ++i) Sleep(100);
    }
}

// 等一个文件句柄真正可独占（WebView2 的 lockfile 被浏览器进程独占着）。
// 文件不存在也算「没被占用」—— 首次启动就是这种情况。
bool wait_file_release(const std::wstring& path, int wait_ms) {
    for (int waited = 0;; waited += 100) {
        HANDLE file = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                                  FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file != INVALID_HANDLE_VALUE) {
            CloseHandle(file);
            return true;
        }
        const DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return true;
        if (waited >= wait_ms) return false;
        Sleep(100);
    }
}

// ---------------------------------------------------------------- Winsock

bool ensure_winsock() {
    static bool ready = []() {
        WSADATA data{};
        return WSAStartup(MAKEWORD(2, 2), &data) == 0;
    }();
    return ready;
}

// 端口是否已经有人监听（判断服务是否就绪 / 是否已有实例）
bool port_alive(int port, int timeout_ms) {
    if (!ensure_winsock()) return false;
    SOCKET s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return false;
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<u_short>(port));
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    u_long nonblocking = 1;
    ioctlsocket(s, FIONBIO, &nonblocking);
    const int rc = ::connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
    bool ok = false;
    if (rc == 0) {
        ok = true;
    } else if (WSAGetLastError() == WSAEWOULDBLOCK) {
        fd_set write_set;
        fd_set error_set;
        FD_ZERO(&write_set);
        FD_ZERO(&error_set);
        FD_SET(s, &write_set);
        FD_SET(s, &error_set);
        timeval tv{};
        tv.tv_sec = timeout_ms / 1000;
        tv.tv_usec = (timeout_ms % 1000) * 1000;
        const int ready = select(0, nullptr, &write_set, &error_set, &tv);
        ok = ready > 0 && !FD_ISSET(s, &error_set);
    }
    closesocket(s);
    return ok;
}

// 请求服务端优雅退出：POST /music/shutdown
// 服务端要求 body 带 {"confirm":"SHUTDOWN"}（防误触），空请求会被拒（code 1011）。
// 返回 true 表示请求已送达（不代表服务端已经退完）。
bool request_server_shutdown(int port) {
    if (!ensure_winsock()) {
        log_line(L"关闭流程：Winsock 不可用");
        return false;
    }
    SOCKET s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) {
        log_line(L"关闭流程：创建 socket 失败 " + std::to_wstring(WSAGetLastError()));
        return false;
    }
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<u_short>(port));
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    timeval tv{};
    tv.tv_sec = 2;
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&tv), sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&tv), sizeof(tv));

    bool delivered = false;
    if (::connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        log_line(L"关闭流程：连接 127.0.0.1:" + std::to_wstring(port) + L" 失败 " +
                 std::to_wstring(WSAGetLastError()));
    } else {
        const std::string body = "{\"confirm\":\"SHUTDOWN\"}";
        std::string request = "POST /music/shutdown HTTP/1.1\r\n";
        request += "Host: 127.0.0.1\r\n";
        request += "Content-Type: application/json\r\n";
        request += "Content-Length: " + std::to_string(body.size()) + "\r\n";
        request += "Connection: close\r\n\r\n";
        request += body;
        const int sent = ::send(s, request.data(), static_cast<int>(request.size()), 0);
        if (sent <= 0) {
            log_line(L"关闭流程：发送请求失败 " + std::to_wstring(WSAGetLastError()));
        } else {
            delivered = true;
            char buf[1024];
            const int got = ::recv(s, buf, sizeof(buf), 0);
            if (got > 0) {
                std::string reply(buf, static_cast<size_t>(got));
                const size_t pos = reply.find("\r\n\r\n");
                const std::string payload = pos == std::string::npos ? reply : reply.substr(pos + 4);
                log_line(L"关闭流程：服务端回应 " + widen(payload.substr(0, 160)));
            }
        }
    }
    closesocket(s);
    return delivered;
}

// ---------------------------------------------------------------- 服务端进程

// 拼命令行：参数里的空格用引号包住
std::wstring build_command_line(const std::wstring& exe, const std::vector<std::wstring>& args) {
    std::wstring line = L"\"" + exe + L"\"";
    for (const auto& a : args) {
        line += L" ";
        if (a.find_first_of(L" \t") == std::wstring::npos) {
            line += a;
        } else {
            line += L"\"" + a + L"\"";
        }
    }
    return line;
}

struct LaunchPlan {
    std::wstring server_exe;
    std::wstring root;
    std::wstring web;
};

std::wstring pick_server_exe(const std::wstring& dir) {
    const wchar_t* candidates[] = {
        L"radmusic_server.exe",
        L"api\\build\\radmusic_server.exe",
        L"bin\\radmusic_server.exe",
    };
    for (const wchar_t* name : candidates) {
        const std::wstring full = join(dir, name);
        if (path_exists(full)) return full;
    }
    return std::wstring();
}

// 读文件末尾若干字符（启动失败时把服务端最后的输出贴给用户）
std::wstring tail_of_file(const std::wstring& path, size_t bytes) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return std::wstring();
    LARGE_INTEGER size{};
    GetFileSizeEx(file, &size);
    const long long want = static_cast<long long>(bytes);
    const long long from = size.QuadPart > want ? size.QuadPart - want : 0;
    LARGE_INTEGER pos{};
    pos.QuadPart = from;
    SetFilePointerEx(file, pos, nullptr, FILE_BEGIN);
    std::string data(static_cast<size_t>(size.QuadPart - from), '\0');
    DWORD read = 0;
    ReadFile(file, data.data(), static_cast<DWORD>(data.size()), &read, nullptr);
    CloseHandle(file);
    data.resize(read);
    if (data.empty()) return std::wstring();
    const int wide = MultiByteToWideChar(CP_UTF8, 0, data.data(), static_cast<int>(data.size()), nullptr, 0);
    if (wide <= 0) return std::wstring();
    std::wstring out(static_cast<size_t>(wide), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, data.data(), static_cast<int>(data.size()), out.data(), wide);
    return out;
}

// 服务端 stdout/stderr 落到哪个文件（启动失败时读它）
std::wstring server_output_log(const LaunchPlan& plan) {
    std::wstring base = plan.root;
    if (base.empty()) base = join(exe_dir(), L"radmusic-data");
    const std::wstring logs = join(base, L"logs");
    CreateDirectoryW(logs.c_str(), nullptr);
    return join(logs, L"server-stdout.log");
}

// ---------------------------------------------------------------- 更新交接（外壳直接拉起安装包）
//
// 旧流程：服务端写一个 PowerShell 脚本，等本进程退出后再静默跑安装包。脚本是「脱离父进程的
// 定时任务」，很容易被作业对象 / 安全软件 / 沙箱带走 —— 表现为点了更新、窗口没了、版本没变，
// updates 里只剩一个 apply.pending 和半截日志。
//
// 新流程：服务端只写 apply.pending（mode=installer，记下安装包路径）然后退出；外壳看到标记、
// 确认服务端已经退干净，就自己把安装包拉起来，随即关闭自己。安装包负责替换文件并在装完后
// 重新拉起程序。外壳天生就是「最后一个还锁着 exe 的进程」，由它交接最可靠。
//
// 旧外壳（不认识新流程）仍按老路走；服务端还会顺手起一份 PowerShell 脚本兜底，
// 脚本看到 apply.launched 就直接退出，不会重复安装。

// 读一个小文本文件（更新标记只有几百字节；读不到返回空串）
std::string read_small_text(const std::wstring& path) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return std::string();
    std::string out;
    char buffer[4096];
    DWORD read = 0;
    while (out.size() < 64 * 1024 && ReadFile(file, buffer, sizeof(buffer), &read, nullptr) && read > 0) {
        out.append(buffer, read);
    }
    CloseHandle(file);
    return out;
}

bool write_small_text(const std::wstring& path, const std::string& text) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                              CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    const bool ok = WriteFile(file, text.data(), static_cast<DWORD>(text.size()), &written, nullptr) != FALSE &&
                    written == text.size();
    CloseHandle(file);
    return ok;
}

// 从 apply.pending 里取一个字符串字段。标记是服务端用 json::Value::dump 写的，
// 路径里的反斜杠会转义成 \\，所以这里要把 JSON 转义还原（够用的子集，不引 JSON 库）。
bool json_text_field(const std::string& text, const char* key, std::string* out) {
    const std::string needle = std::string("\"") + key + "\"";
    size_t pos = text.find(needle);
    if (pos == std::string::npos) return false;
    pos = text.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    ++pos;
    while (pos < text.size() && (text[pos] == ' ' || text[pos] == '\t' || text[pos] == '\r' ||
                                 text[pos] == '\n')) {
        ++pos;
    }
    if (pos >= text.size() || text[pos] != '"') return false;
    ++pos;
    std::string value;
    while (pos < text.size()) {
        const char ch = text[pos++];
        if (ch == '"') {
            *out = value;
            return true;
        }
        if (ch != '\\') {
            value.push_back(ch);
            continue;
        }
        if (pos >= text.size()) return false;
        const char esc = text[pos++];
        switch (esc) {
            case '"': value.push_back('"'); break;
            case '\\': value.push_back('\\'); break;
            case '/': value.push_back('/'); break;
            case 'b': value.push_back('\b'); break;
            case 'f': value.push_back('\f'); break;
            case 'n': value.push_back('\n'); break;
            case 'r': value.push_back('\r'); break;
            case 't': value.push_back('\t'); break;
            case 'u': {
                if (pos + 4 > text.size()) return false;
                unsigned int code = 0;
                for (int i = 0; i < 4; ++i) {
                    const char hex = text[pos++];
                    int digit = -1;
                    if (hex >= '0' && hex <= '9') digit = hex - '0';
                    else if (hex >= 'a' && hex <= 'f') digit = hex - 'a' + 10;
                    else if (hex >= 'A' && hex <= 'F') digit = hex - 'A' + 10;
                    if (digit < 0) return false;
                    code = code * 16 + static_cast<unsigned int>(digit);
                }
                if (code < 0x80) {
                    value.push_back(static_cast<char>(code));
                } else if (code < 0x800) {
                    value.push_back(static_cast<char>(0xC0 | (code >> 6)));
                    value.push_back(static_cast<char>(0x80 | (code & 0x3F)));
                } else {
                    value.push_back(static_cast<char>(0xE0 | (code >> 12)));
                    value.push_back(static_cast<char>(0x80 | ((code >> 6) & 0x3F)));
                    value.push_back(static_cast<char>(0x80 | (code & 0x3F)));
                }
                break;
            }
            default: return false;
        }
    }
    return false;
}

// 读 apply.pending 的 mode / installer；文件不存在或还没写完（解析失败）返回 false
bool read_pending_installer(std::wstring* mode, std::wstring* installer) {
    if (g_install_dir.empty()) return false;
    const std::wstring marker = join(join(g_install_dir, kUpdatesDirName), kApplyMarkerName);
    const std::string text = read_small_text(marker);
    if (text.empty()) return false;
    std::string mode_utf8;
    std::string installer_utf8;
    if (!json_text_field(text, "mode", &mode_utf8)) return false;
    json_text_field(text, "installer", &installer_utf8);   // archive 模式没有这个字段
    *mode = widen(mode_utf8);
    *installer = widen(installer_utf8);
    return true;
}

// 把安装包复制到 %LOCALAPPDATA%\RadMusic\updates 再运行。
// 原因：如果安装目录带「低完整性（Low）」标记（某些沙箱 / 受保护目录会给里面新建的文件
// 套上这个标签），直接从那里启动安装程序会被 Windows 一起降权，连 %TEMP% 都写不了，
// 表现为「Error 5: 拒绝访问」或静默 exit 4。复制到正常目录后新文件继承的是 Medium，
// 安装程序就能正常解压。复制失败就退回原路径（正常安装环境里两者等价）。
std::wstring stage_installer(const std::wstring& installer) {
    const std::wstring app_data = local_app_dir();
    if (app_data.empty()) return installer;
    const std::wstring base = join(app_data, L"RadMusic");
    const std::wstring dir = join(base, L"updates");
    CreateDirectoryW(base.c_str(), nullptr);
    CreateDirectoryW(dir.c_str(), nullptr);
    if (!is_directory(dir)) return installer;

    const size_t slash = installer.find_last_of(L"\\/");
    const std::wstring name = slash == std::wstring::npos ? installer : installer.substr(slash + 1);
    if (name.empty()) return installer;
    const std::wstring target = join(dir, name.c_str());
    if (!CopyFileW(installer.c_str(), target.c_str(), FALSE)) {
        const DWORD copy_error = GetLastError();
        // 外壳自己被 Low 标签降权时写不了 Medium 的 %LOCALAPPDATA%；至少把原位置的安装包
        // 抬成 Medium —— 即使从原路径拉起，安装程序也能正常建 %TEMP%\is-XXXX.tmp。
        const bool raised = set_medium_integrity(installer, false);
        log_line(L"安装包复制到临时目录失败（error=" + std::to_wstring(copy_error) +
                 (raised ? L"），已把原安装包抬到 Medium，从原位置运行"
                         : L"），直接从原位置运行；若安装程序报 Error 5，说明程序装在带低完整性标签的目录"));
        return installer;
    }
    // 复制过来的文件可能继承 Low 标签（或目标目录本身被标成 Low）：拉起前显式抬到 Medium。
    if (!set_medium_integrity(target, false)) {
        log_line(L"无法把暂存的安装包设为 Medium 完整性级别（安装程序可能报 Error 5）：" + target);
    }
    log_line(L"安装包已复制到 " + target);
    return target;
}

bool launch_installer(const std::wstring& installer, const std::wstring& log_file) {
    const std::wstring staged = stage_installer(installer);
    // 只传安装目录和日志，不加 /VERYSILENT /SUPPRESSMSGBOXES 之类的静默开关：
    // 更新是用户点的，安装向导就该正常显示出来（用户能选目录、能看到进度、能取消）。
    // /DIR 只是把目录页预填成当前安装目录，用户仍可在向导里改。
    std::wstring args = L"/DIR=\"" + g_install_dir + L"\"";
    args += L" /LOG=\"" + log_file + L"\"";
    std::wstring line = L"\"" + staged + L"\" " + args;
    std::vector<wchar_t> mutable_line(line.begin(), line.end());
    mutable_line.push_back(L'\0');

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};

    // DETACHED_PROCESS：外壳马上要退出，安装程序不能跟着控制台 / 父进程的收尾一起结束。
    // CREATE_BREAKAWAY_FROM_JOB：万一外壳处在带 KILL_ON_JOB_CLOSE 的作业里（安装器、IDE 终端、
    // 某些启动器），安装程序也必须能跳出去 —— 否则又是「程序没了、版本没变」。
    // 注意不要把 CREATE_NO_WINDOW 和 DETACHED_PROCESS 一起传：前者会被忽略。
    if (!CreateProcessW(staged.c_str(), mutable_line.data(), nullptr, nullptr, FALSE,
                        DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB, nullptr, nullptr, &si, &pi)) {
        const DWORD breakaway_error = GetLastError();
        if (!CreateProcessW(staged.c_str(), mutable_line.data(), nullptr, nullptr, FALSE, DETACHED_PROCESS,
                            nullptr, nullptr, &si, &pi)) {
            log_line(L"拉起安装包失败（breakaway=" + std::to_wstring(breakaway_error) + L" plain=" +
                     std::to_wstring(GetLastError()) + L"）：" + staged);
            return false;
        }
    }
    log_line(L"已拉起安装包（pid=" + std::to_wstring(pi.dwProcessId) + L"）：" + staged);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return true;
}

// 上一次由外壳拉起的安装程序已经跑过：清掉标记，别让服务端启动后当成「没装完」再装一遍
void clear_finished_update_state(const std::wstring& updates) {
    if (!path_exists(join(updates, kApplyLaunchedName))) return;
    log_line(L"上次更新由外壳拉起安装包，清理更新标记");
    DeleteFileW(join(updates, kApplyMarkerName).c_str());
    DeleteFileW(join(updates, kApplyLaunchedName).c_str());
    DeleteFileW(join(updates, kApplyScriptName).c_str());
    DeleteFileW(join(updates, kApplyResultName).c_str());
}

// 清掉以前复制到临时目录的安装包（正在运行的会锁住自己，删不掉也无妨）
void cleanup_staged_installers() {
    const std::wstring app_data = local_app_dir();
    if (app_data.empty()) return;
    const std::wstring dir = join(join(app_data, L"RadMusic"), L"updates");
    WIN32_FIND_DATAW data{};
    HANDLE find = FindFirstFileW(join(dir, L"*.exe").c_str(), &data);
    if (find == INVALID_HANDLE_VALUE) return;
    do {
        if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) continue;
        DeleteFileW(join(dir, data.cFileName).c_str());
    } while (FindNextFileW(find, &data));
    FindClose(find);
}

// 启动时准备更新交接：写能力标记 + 收拾上次的残局。必须在拉起服务端之前调用。
void prepare_update_handoff() {
    if (g_install_dir.empty()) return;
    // 安装目录带 Low 标签时，目录里新下载的安装包 / 新编译出来的 exe 都会继承 Low。
    // 启动时把目录本身改回 Medium（带继承），以后新建的文件就都是 Medium；
    // 已是 Medium 的文件 / 目录上这一步是无害的 no-op。
    if (!set_medium_integrity(g_install_dir, true)) {
        log_line(L"无法把安装目录的完整性级别设为 Medium（当前可能已是低权限进程）：" + g_install_dir);
    }
    const std::wstring updates = join(g_install_dir, kUpdatesDirName);
    CreateDirectoryW(updates.c_str(), nullptr);
    if (!write_small_text(join(updates, kShellCapabilityName), "installer-v1")) {
        log_line(L"无法写外壳更新能力标记（安装目录只读？）：" + updates);
    }
    clear_finished_update_state(updates);
    cleanup_staged_installers();
}

// 服务端已退出（或即将退出）且存在更新标记：安装包模式就由外壳拉起安装程序，然后关窗退出。
void finish_update_and_exit() {
    if (g_hwnd == nullptr) return;
    // 走到这里时服务端已经退出（调用方确认过进程结束 / 端口已释放）：
    // 直接放弃句柄与「我拉起的」身份，收尾时就不必再发 /music/shutdown、也不用等它。
    if (g_server_owned && g_server.hProcess != nullptr) {
        CloseHandle(g_server.hProcess);
        g_server.hProcess = nullptr;
        g_server_owned = false;
    }
    const std::wstring updates = join(g_install_dir, kUpdatesDirName);
    std::wstring mode;
    std::wstring installer;
    if (read_pending_installer(&mode, &installer)) {
        if (mode == L"installer") {
            if (installer.empty()) {
                log_line(L"更新标记是安装包模式但没记安装包路径，交给服务端脚本兜底");
            } else if (!path_exists(installer)) {
                log_line(L"更新标记里的安装包不存在：" + installer + L"，交给服务端脚本处理");
            } else if (launch_installer(installer, join(updates, L"installer.log"))) {
                write_small_text(join(updates, kApplyLaunchedName), "installer launched by desktop shell\n");
                log_line(L"已拉起安装程序（显示安装向导），外壳退出（安装完成后由安装程序重新拉起程序）");
            } else {
                log_line(L"安装包没能启动，外壳退出，由服务端脚本兜底重试");
            }
        } else {
            log_line(L"更新为归档覆盖模式，外壳退出，由替换脚本覆盖文件并重启服务端");
        }
    } else {
        log_line(L"更新标记暂时读不出来，外壳退出，交给服务端脚本继续处理");
    }
    ShowWindow(g_hwnd, SW_HIDE);
    g_closing = true;
    DestroyWindow(g_hwnd);
}

bool spawn_server(const LaunchPlan& plan, std::wstring* error) {
    std::vector<std::wstring> args;
    if (!plan.root.empty()) {
        args.push_back(L"--root");
        args.push_back(plan.root);
    }
    if (!plan.web.empty()) {
        args.push_back(L"--web");
        args.push_back(plan.web);
    }
    args.push_back(L"--port");
    args.push_back(std::to_wstring(g_port));

    const std::wstring line = build_command_line(plan.server_exe, args);
    std::vector<wchar_t> mutable_line(line.begin(), line.end());
    mutable_line.push_back(L'\0');

    // 把服务端输出接到文件：GUI 程序没有控制台，不接的话「启动失败」完全看不到原因
    const std::wstring out_path = server_output_log(plan);
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE out = CreateFileW(out_path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                             OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    if (out != INVALID_HANDLE_VALUE) {
        si.dwFlags |= STARTF_USESTDHANDLES;
        si.hStdOutput = out;
        si.hStdError = out;
        si.hStdInput = INVALID_HANDLE_VALUE;
    }
    PROCESS_INFORMATION pi{};

    std::wstring workdir = plan.server_exe;
    const size_t slash = workdir.find_last_of(L"\\/");
    if (slash != std::wstring::npos) workdir.resize(slash);

    const BOOL ok = CreateProcessW(nullptr, mutable_line.data(), nullptr, nullptr,
                                   out != INVALID_HANDLE_VALUE ? TRUE : FALSE, CREATE_NO_WINDOW, nullptr,
                                   workdir.empty() ? nullptr : workdir.c_str(), &si, &pi);
    if (out != INVALID_HANDLE_VALUE) CloseHandle(out);
    if (!ok) {
        const DWORD code = GetLastError();
        if (error != nullptr) {
            *error = L"无法启动服务端：\n" + plan.server_exe + L"\n错误码 " + std::to_wstring(code);
        }
        return false;
    }
    CloseHandle(pi.hThread);
    g_server = pi;
    g_server_owned = true;
    return true;
}

// 自己拉起的服务端是否已退出（退出了就别再傻等端口）
bool server_exited(DWORD* code) {
    if (!g_server_owned || g_server.hProcess == nullptr) return false;
    if (WaitForSingleObject(g_server.hProcess, 0) != WAIT_OBJECT_0) return false;
    DWORD exit_code = 0;
    GetExitCodeProcess(g_server.hProcess, &exit_code);
    if (code != nullptr) *code = exit_code;
    return true;
}

// 是否有一次「安装更新」正在等本进程退出。
// 更新安装程序（Inno Setup 的 *-setup.exe）必须先等旧进程彻底退出才能替换 exe，
// 所以服务端在退出前往 updates\apply.pending 落过标记 —— 外壳看到它就得赶紧跟着退，
// 否则窗口一直开着、exe 一直锁着，安装程序要么失败要么被迫强杀。
bool update_apply_pending() {
    if (g_install_dir.empty()) return false;
    return path_exists(join(join(g_install_dir, L"updates").c_str(), L"apply.pending"));
}

// ---------------------------------------------------------------- WebView2

struct EnvHandler : public ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler {
    ULONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        // 只有一个接口的简单回调对象：任何 IID 都返回自身（vtable 布局一致，运行时只调 Invoke）
        (void)riid;
        *ppv = this;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = --ref;
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(HRESULT result, ICoreWebView2Environment* env) override;
};

struct ControllerHandler : public ICoreWebView2CreateCoreWebView2ControllerCompletedHandler {
    ULONG ref = 1;
    // 创建失败要重试，重试需要原环境；换目录重建环境时由 EnvHandler 重新给
    ICoreWebView2Environment* env = nullptr;
    int attempt = 0;

    ControllerHandler() = default;
    ControllerHandler(ICoreWebView2Environment* environment, int tries) : env(environment), attempt(tries) {
        if (env != nullptr) env->AddRef();
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        (void)riid;
        *ppv = this;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = --ref;
        if (left == 0) {
            if (env != nullptr) env->Release();
            delete this;
        }
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(HRESULT result, ICoreWebView2Controller* controller) override;
};

// 导航完成回调：
//   · 启动画面导航完成后切到真实界面（避免真实页面慢时用户盯着白屏/黑屏）；
//   · 页面打不开时给个可读提示，而不是一片白。
struct NavHandler : public ICoreWebView2NavigationCompletedEventHandler {
    ULONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        (void)riid;
        *ppv = this;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = --ref;
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender,
                                     ICoreWebView2NavigationCompletedEventArgs* args) override {
        BOOL success = TRUE;
        if (args != nullptr) args->get_IsSuccess(&success);
        if (g_splash_pending) {
            g_splash_pending = false;
            if (sender != nullptr) {
                // 启动画面已经展示过：无论成败都进真实界面（失败会走下面的错误页兜底）
                const std::wstring url = L"http://127.0.0.1:" + std::to_wstring(g_port) + L"/";
                log_line(L"启动画面完成，进入 " + url);
                sender->Navigate(url.c_str());
            }
            return S_OK;
        }
        if (success) return S_OK;
        COREWEBVIEW2_WEB_ERROR_STATUS status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
        if (args != nullptr) args->get_WebErrorStatus(&status);
        log_line(L"页面加载失败，状态 " + std::to_wstring(static_cast<int>(status)));
        if (sender != nullptr) {
            const std::wstring html =
                L"<!doctype html><html><body style='margin:0;height:100vh;background:#0F0F12;color:#c9c6d6;"
                L"font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;"
                L"justify-content:center'><div style='text-align:center;padding:32px'>"
                L"<h3 style='font-weight:600;margin:0 0 12px'>界面加载失败</h3>"
                L"<p style='color:#8b87a0;font-size:13px;line-height:1.8'>错误状态：" +
                std::to_wstring(static_cast<int>(status)) +
                L"<br>确认服务端在 127.0.0.1:" + std::to_wstring(g_port) + L" 上运行，然后重新打开窗口。</p>"
                L"</div></body></html>";
            sender->NavigateToString(html.c_str());
        }
        return S_OK;
    }
};

// WebView2 环境创建：用户数据目录可能被「上一个没退干净的实例」占用（ERROR_BUSY 0x800700AA），
// 目录状态也可能损坏；失败时换一个全新的备用目录重试，而不是把整个应用关掉。
using PFN_CreateEnv = HRESULT(STDAPICALLTYPE*)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*,
                                              ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*);

PFN_CreateEnv g_create_env = nullptr;
std::wstring g_user_data_base;
int g_env_attempt = 0;
constexpr int kMaxEnvAttempts = 3;

std::wstring hresult_text(HRESULT hr) {
    wchar_t buffer[32];
    swprintf(buffer, 32, L"0x%08X", static_cast<unsigned int>(hr));
    return buffer;
}

// 用户数据目录被占用 / 无权限时的错误码（重试或换目录能救回来）
bool is_dir_conflict(HRESULT hr) {
    return hr == HRESULT_FROM_WIN32(ERROR_BUSY) || hr == HRESULT_FROM_WIN32(ERROR_ACCESS_DENIED) ||
           hr == HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION);
}

std::wstring explain_env_error(HRESULT hr) {
    if (hr == HRESULT_FROM_WIN32(ERROR_BUSY) || hr == HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION)) {
        return L"用户数据目录正被另一个 Rad Music 窗口占用（上一个窗口可能还没完全退出）";
    }
    if (hr == HRESULT_FROM_WIN32(ERROR_ACCESS_DENIED)) return L"没有权限写入用户数据目录";
    if (hr == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) return L"WebView2 运行时文件缺失";
    return L"原因未知";
}

// 日志文件路径（弹窗里提示用户去哪看）
std::wstring log_path_hint() {
    return g_log_path.empty() ? std::wstring(L"(尚未创建)") : g_log_path;
}

void resize_webview() {
    if (g_controller == nullptr || g_hwnd == nullptr) return;
    RECT rc{};
    GetClientRect(g_hwnd, &rc);
    g_controller->put_Bounds(rc);
}

void show_message(const std::wstring& text, UINT icon) {
    MessageBoxW(g_hwnd, text.c_str(), kWindowTitle, MB_OK | icon);
}

bool start_environment(const std::wstring& dir, int attempt) {
    if (g_create_env == nullptr) return false;
    g_env_attempt = attempt;
    const HRESULT hr = g_create_env(nullptr, dir.c_str(), nullptr, new EnvHandler());
    if (FAILED(hr)) {
        log_line(L"CreateCoreWebView2EnvironmentWithOptions 立即失败 " + hresult_text(hr));
        return false;
    }
    return true;
}

// window.open 的兜底处理。
//
// 背景：插件的登录页 / 设置页由插件进程自己起 HTTP 服务提供（127.0.0.1:8848 等），
// 前端以前用 window.open(..., '_blank') 打开。WebView2 在没人处理 NewWindowRequested 时
// 会把它丢给系统浏览器 —— 于是「关掉 Rad Music，插件的登录窗口还留在浏览器里」，
// 而那个页面背后的插件进程已经跟着程序退出了，只剩一张死页面。
//
// 现在前端改成在应用内用 iframe 弹窗打开插件页面（关窗即关），这里再补一道保险：
// 指向本地端口的新窗口一律拦掉，别让任何漏网的 window.open 把窗口甩到系统浏览器。
// 外部链接（发布页 / GitHub）不动，仍然交给默认浏览器。
struct NewWindowHandler : public ICoreWebView2NewWindowRequestedEventHandler {
    ULONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        (void)riid;
        *ppv = this;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = --ref;
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender,
                                     ICoreWebView2NewWindowRequestedEventArgs* args) override {
        (void)sender;
        if (args == nullptr) return S_OK;
        LPWSTR raw = nullptr;
        if (FAILED(args->get_Uri(&raw)) || raw == nullptr) return S_OK;
        const std::wstring url(raw);
        CoTaskMemFree(raw);
        const bool local = url.find(L"://127.0.0.1:") != std::wstring::npos ||
                           url.find(L"://localhost:") != std::wstring::npos;
        if (local) {
            args->put_Handled(TRUE);
            log_line(L"已拦下指向本地服务的弹窗（插件页面走应用内弹窗）：" + url);
        }
        return S_OK;
    }
};

// ---------------------------------------------------------------- 系统媒体控件（SMTC）
// 页面把播放器状态用 "media|has=1&title=...&artist=..." 的形式 postMessage 过来
// （值经过 encodeURIComponent，UTF-8 百分号编码）。这里解析后交给 smtc_apply。
std::wstring percent_decode(const std::wstring& text) {
    std::string bytes;
    bytes.reserve(text.size());
    for (size_t i = 0; i < text.size(); ++i) {
        const wchar_t ch = text[i];
        if (ch == L'%' && i + 2 < text.size()) {
            auto hex = [](wchar_t c) -> int {
                if (c >= L'0' && c <= L'9') return static_cast<int>(c - L'0');
                if (c >= L'a' && c <= L'f') return static_cast<int>(c - L'a') + 10;
                if (c >= L'A' && c <= L'F') return static_cast<int>(c - L'A') + 10;
                return -1;
            };
            const int hi = hex(text[i + 1]);
            const int lo = hex(text[i + 2]);
            if (hi >= 0 && lo >= 0) {
                bytes.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        }
        if (ch < 128) {
            bytes.push_back(static_cast<char>(ch));
            continue;
        }
        // 未编码的非 ASCII（理论上不会出现）：单独转成 UTF-8
        const int need = WideCharToMultiByte(CP_UTF8, 0, &ch, 1, nullptr, 0, nullptr, nullptr);
        if (need > 0) {
            const size_t at = bytes.size();
            bytes.resize(at + static_cast<size_t>(need));
            WideCharToMultiByte(CP_UTF8, 0, &ch, 1, bytes.data() + at, need, nullptr, nullptr);
        }
    }
    if (bytes.empty()) return std::wstring();
    const int wide = MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
    if (wide <= 0) return std::wstring();
    std::wstring out(static_cast<size_t>(wide), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), out.data(), wide);
    return out;
}

double parse_number(const std::wstring& text) {
    try {
        return std::stod(text);
    } catch (...) {
        return 0.0;
    }
}

void apply_media_message(const std::wstring& raw) {
    SmtcState state;
    size_t begin = 0;
    while (begin <= raw.size()) {
        const size_t amp = raw.find(L'&', begin);
        const std::wstring pair = raw.substr(begin, amp == std::wstring::npos ? std::wstring::npos : amp - begin);
        const size_t eq = pair.find(L'=');
        if (eq != std::wstring::npos) {
            const std::wstring key = pair.substr(0, eq);
            const std::wstring value = percent_decode(pair.substr(eq + 1));
            if (key == L"has") state.has_track = value == L"1";
            else if (key == L"state") {
                state.playing = value == L"playing";
                state.stopped = value != L"playing" && value != L"paused";
            } else if (key == L"title") state.title = value;
            else if (key == L"artist") state.artist = value;
            else if (key == L"album") state.album = value;
            else if (key == L"cover") state.cover_url = value;
            else if (key == L"duration") state.duration_ms = parse_number(value);
            else if (key == L"position") state.position_ms = parse_number(value);
            else if (key == L"canNext") state.can_next = value == L"1";
            else if (key == L"canPrev") state.can_prev = value == L"1";
        }
        if (amp == std::wstring::npos) break;
        begin = amp + 1;
    }
    static std::wstring last_logged_title;
    if (state.has_track && state.title != last_logged_title) {
        last_logged_title = state.title;
        log_line(L"媒体元数据: " + state.title + L" / " + state.artist);
    } else if (!state.has_track) {
        last_logged_title.clear();
    }
    smtc_apply(state);
}

bool g_media_message_logged = false;

struct MediaMessageHandler : ICoreWebView2WebMessageReceivedEventHandler {
    ULONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) ||
            IsEqualIID(riid, IID_ICoreWebView2WebMessageReceivedEventHandler)) {
            *ppv = this;
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref)); }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = static_cast<ULONG>(InterlockedDecrement(&ref));
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender,
                                     ICoreWebView2WebMessageReceivedEventArgs* args) override {
        (void)sender;
        if (args == nullptr) return S_OK;
        LPWSTR raw = nullptr;
        if (FAILED(args->TryGetWebMessageAsString(&raw)) || raw == nullptr) return S_OK;
        const std::wstring message(raw);
        CoTaskMemFree(raw);
        constexpr wchar_t kPrefix[] = L"media|";
        if (message.rfind(kPrefix, 0) == 0) {
            if (!g_media_message_logged) {
                g_media_message_logged = true;
                log_line(L"已连通页面媒体状态（SMTC 开始同步播放信息）");
            }
            apply_media_message(message.substr(static_cast<size_t>(wcslen(kPrefix))));
        }
        return S_OK;
    }
};

// ---------------------------------------------------------------- 下载

// 导出 .rsk / 分享文件都走浏览器下载。Chromium 默认把文件写进「{用户}\下载」，
// 但本程序可能跑在受限环境里（安全软件沙箱、从带「低完整性级别」的目录启动），
// 那时写 Downloads 会被系统拒绝，WebView2 报 FILE_ACCESS_DENIED，用户看到的就
// 是「没有权限」。所以下载开始前先探一次可写性，写不了就换成本进程确实能写的
// 目录，并把真实路径回报给页面 —— 用户至少知道文件存到哪了。

std::wstring file_name_of(const std::wstring& path) {
    const size_t slash = path.find_last_of(L"\\/");
    return slash == std::wstring::npos ? path : path.substr(slash + 1);
}

std::wstring dir_name_of(const std::wstring& path) {
    const size_t slash = path.find_last_of(L"\\/");
    return slash == std::wstring::npos ? std::wstring() : path.substr(0, slash);
}

// 系统「下载」文件夹（拿不到时返回空）
std::wstring user_downloads_dir() {
    PWSTR raw = nullptr;
    std::wstring out;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Downloads, 0, nullptr, &raw)) && raw != nullptr) {
        out = raw;
    }
    if (raw != nullptr) CoTaskMemFree(raw);
    return out;
}

// 同名文件不覆盖：skin.rsk → skin (1).rsk
std::wstring unique_download_path(const std::wstring& dir, const std::wstring& name) {
    const std::wstring first = join(dir, name.c_str());
    if (!path_exists(first)) return first;
    const size_t dot = name.find_last_of(L'.');
    const std::wstring stem = dot == std::wstring::npos ? name : name.substr(0, dot);
    const std::wstring ext = dot == std::wstring::npos ? std::wstring() : name.substr(dot);
    for (int i = 1; i < 1000; ++i) {
        const std::wstring candidate = join(dir, (stem + L" (" + std::to_wstring(i) + L")" + ext).c_str());
        if (!path_exists(candidate)) return candidate;
    }
    return first;
}

// 依次尝试：浏览器给的位置 → {用户}\下载 → 程序目录\Downloads → %LOCALAPPDATA%\RadMusic\Downloads
std::wstring pick_download_dir(const std::wstring& suggested) {
    std::vector<std::wstring> candidates;
    const std::wstring suggested_dir = dir_name_of(suggested);
    if (!suggested_dir.empty()) candidates.push_back(suggested_dir);
    const std::wstring downloads = user_downloads_dir();
    if (!downloads.empty()) candidates.push_back(downloads);
    const std::wstring exe = exe_dir();
    if (!exe.empty()) candidates.push_back(join(exe, L"Downloads"));
    const std::wstring local = local_app_dir();
    if (!local.empty()) candidates.push_back(join(local, L"RadMusic\\Downloads"));
    for (const std::wstring& dir : candidates) {
        if (can_write_dir(dir)) return dir;
    }
    return std::wstring();
}

std::wstring json_escape(const std::wstring& text) {
    std::wstring out;
    out.reserve(text.size() + 8);
    for (const wchar_t ch : text) {
        switch (ch) {
            case L'\\': out += L"\\\\"; break;
            case L'"': out += L"\\\""; break;
            case L'\n': out += L"\\n"; break;
            case L'\r': out += L"\\r"; break;
            case L'\t': out += L"\\t"; break;
            default: out += ch; break;
        }
    }
    return out;
}

std::wstring describe_interrupt(COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON reason) {
    switch (reason) {
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE: return L"没有错误";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_FAILED: return L"写入文件失败";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_ACCESS_DENIED: return L"没有权限写入目标位置";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_NO_SPACE: return L"磁盘空间不足";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_NAME_TOO_LONG: return L"文件名太长";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_TOO_LARGE: return L"文件太大";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_MALICIOUS: return L"被安全检查拦下";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_BLOCKED_BY_POLICY: return L"被系统策略拦下";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_SECURITY_CHECK_FAILED: return L"安全检查失败";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_FAILED: return L"网络错误";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_TIMEOUT: return L"网络超时";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_DISCONNECTED: return L"网络已断开";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_SERVER_FAILED: return L"服务端返回错误";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED: return L"已取消";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_SHUTDOWN: return L"程序关闭，下载中断";
        case COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_DOWNLOAD_PROCESS_CRASHED: return L"下载进程崩溃";
        default: return L"错误码 " + std::to_wstring(static_cast<int>(reason));
    }
}

// 页面 → 壳是 postMessage('media|...')，壳 → 页面用 JSON（chrome.webview 的 message 事件）
void notify_page_download(const std::wstring& json) {
    if (g_webview == nullptr) return;
    if (FAILED(g_webview->PostWebMessageAsJson(json.c_str()))) {
        log_line(L"下载结果回传页面失败（页面已关？）");
    }
}

struct DownloadStateHandler : ICoreWebView2StateChangedEventHandler {
    ULONG ref = 1;
    std::wstring path;       // 实际落盘路径
    std::wstring suggested;  // 浏览器原本想写的位置
    bool redirected = false; // 是否被改存到别的目录

    DownloadStateHandler(const std::wstring& target, const std::wstring& original, bool moved)
        : path(target), suggested(original), redirected(moved) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, IID_ICoreWebView2StateChangedEventHandler)) {
            *ppv = this;
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref)); }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = static_cast<ULONG>(InterlockedDecrement(&ref));
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2DownloadOperation* sender, IUnknown* args) override {
        (void)args;
        if (sender == nullptr) return S_OK;
        COREWEBVIEW2_DOWNLOAD_STATE state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
        if (FAILED(sender->get_State(&state)) || state == COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS) return S_OK;

        // 以浏览器回报的路径为准（万一和下载开始时的判断不一致）
        LPWSTR actual = nullptr;
        if (SUCCEEDED(sender->get_ResultFilePath(&actual)) && actual != nullptr) {
            if (actual[0] != L'\0') path = actual;
            CoTaskMemFree(actual);
        }

        if (state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED) {
            log_line(L"下载完成: " + path + (redirected ? L"（默认下载目录不可写，已改存）" : L""));
            if (redirected) {
                notify_page_download(L"{\"type\":\"download\",\"state\":\"completed\",\"redirected\":true,\"path\":\"" +
                                     json_escape(path) + L"\"}");
            }
        } else {
            COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON reason = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE;
            sender->get_InterruptReason(&reason);
            const std::wstring reason_text = describe_interrupt(reason);
            log_line(L"下载中断: " + reason_text + L"（" + std::to_wstring(static_cast<int>(reason)) + L"），目标: " +
                     path + L"，原位置: " + suggested);
            notify_page_download(L"{\"type\":\"download\",\"state\":\"interrupted\",\"path\":\"" + json_escape(path) +
                                 L"\",\"reason\":\"" + json_escape(reason_text) + L"\"}");
        }
        return S_OK;
    }
};

struct DownloadStartingHandler : ICoreWebView2DownloadStartingEventHandler {
    ULONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (ppv == nullptr) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) ||
            IsEqualIID(riid, IID_ICoreWebView2DownloadStartingEventHandler)) {
            *ppv = this;
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref)); }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG left = static_cast<ULONG>(InterlockedDecrement(&ref));
        if (left == 0) delete this;
        return left;
    }

    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender,
                                     ICoreWebView2DownloadStartingEventArgs* args) override {
        (void)sender;
        if (args == nullptr) return S_OK;

        std::wstring suggested;
        LPWSTR raw_path = nullptr;
        if (SUCCEEDED(args->get_ResultFilePath(&raw_path)) && raw_path != nullptr) {
            suggested = raw_path;
            CoTaskMemFree(raw_path);
        }
        const std::wstring name = file_name_of(suggested);
        log_line(L"下载开始: " + (suggested.empty() ? std::wstring(L"（浏览器未给出路径）") : suggested));

        // 原位置能写就不插手，保持浏览器默认体验（下载气泡里还是用户熟悉的目录）
        bool redirected = false;
        std::wstring target = suggested;
        const std::wstring dir = dir_name_of(suggested);
        if (dir.empty() || !can_write_dir(dir)) {
            const std::wstring fallback = pick_download_dir(suggested);
            if (!fallback.empty() && !name.empty()) {
                target = unique_download_path(fallback, name);
                if (FAILED(args->put_ResultFilePath(target.c_str()))) {
                    log_line(L"改写下载路径失败，仍用原位置: " + target);
                    target = suggested;
                } else {
                    redirected = true;
                    log_line(L"默认下载目录不可写，改存到: " + target);
                }
            } else if (fallback.empty()) {
                log_line(L"所有候选下载目录都不可写，交给浏览器自行处理（可能会报无权限）");
            }
        }

        ICoreWebView2DownloadOperation* operation = nullptr;
        if (SUCCEEDED(args->get_DownloadOperation(&operation)) && operation != nullptr) {
            EventRegistrationToken token{};
            operation->add_StateChanged(new DownloadStateHandler(target, suggested, redirected), &token);
            operation->Release();
        }
        return S_OK;
    }
};

// 把浏览器的「默认下载目录」挪到本进程能写的位置。
//
// Chromium 默认写系统的「下载」文件夹；程序被降权（Low 完整性标签）时这个目录写不了，
// 浏览器在下载开始前就会弹「另存为」让你另挑位置 —— 而那个对话框本身也跑在降权进程里，
// 挑哪儿都被系统拒绝，最后只剩一句「你没有权限在此位置中保存文件」。
// 所以这里在页面加载前直接改 profile 的默认下载目录（写得了就不动，保持用户原来的体验），
// 下载就能直接落盘，连对话框都不会弹。设置会存在 WebView2 数据目录里，下次启动沿用；
// 哪天系统「下载」文件夹又能写了，启动时会自动改回去。
void configure_download_folder() {
    if (g_webview == nullptr) return;

    ICoreWebView2_13* webview13 = nullptr;
    if (FAILED(g_webview->QueryInterface(IID_ICoreWebView2_13, reinterpret_cast<void**>(&webview13))) ||
        webview13 == nullptr) {
        log_line(L"默认下载目录: 当前 WebView2 运行时太旧，改不了（导出时可能弹「另存为」）");
        return;
    }

    ICoreWebView2Profile* profile = nullptr;
    if (FAILED(webview13->get_Profile(&profile)) || profile == nullptr) {
        webview13->Release();
        log_line(L"默认下载目录: 拿不到浏览器配置，保持系统默认");
        return;
    }
    webview13->Release();

    std::wstring current;
    LPWSTR raw = nullptr;
    if (SUCCEEDED(profile->get_DefaultDownloadFolderPath(&raw)) && raw != nullptr) {
        current = raw;
        CoTaskMemFree(raw);
    }

    // 首选系统的「下载」文件夹（正常安装就是它）；它写不了才退回程序目录，
    // 这样用户以后把完整性标签修好，下次启动会自动回到真正的下载文件夹。
    const std::wstring system_downloads = user_downloads_dir();
    const bool system_ok = !system_downloads.empty() && can_write_dir(system_downloads);
    const std::wstring desired =
        system_ok ? system_downloads
                  : pick_download_dir(current.empty() ? std::wstring() : join(current, L"radmusic-download.rsk"));

    if (desired.empty()) {
        log_line(L"默认下载目录: " + (current.empty() ? std::wstring(L"(未设置)") : current) +
                 L" 写不了，也没找到可写位置；导出时浏览器仍可能弹「另存为」");
        profile->Release();
        return;
    }

    if (current == desired) {
        log_line(L"默认下载目录: " + desired + L"（可写）");
        profile->Release();
        return;
    }

    const HRESULT hr = profile->put_DefaultDownloadFolderPath(desired.c_str());
    if (FAILED(hr)) {
        log_line(L"默认下载目录: 改到 " + desired + L" 失败 " + hresult_text(hr) + L"（当前 " +
                 (current.empty() ? std::wstring(L"未设置") : current) + L"），导出时可能弹「另存为」");
    } else if (current.empty()) {
        log_line(L"默认下载目录: " + desired + L"（可写）");
    } else {
        log_line(L"默认下载目录: " + current + L" 写不了，已改到 " + desired);
    }
    profile->Release();
}

HRESULT ControllerHandler::Invoke(HRESULT result, ICoreWebView2Controller* controller) {
    if (FAILED(result) || controller == nullptr) {
        log_line(L"WebView2 控制器创建失败 " + hresult_text(result) + L"（" + explain_env_error(result) +
                 L"），attempt=" + std::to_wstring(attempt));

        // 同一环境内短重试：上一次的浏览器进程可能还在退出（0x800700AA/0x8000FFFF）。
        // 注意：**不能**换目录重建环境 —— WebView2 在同一个 UI 线程重复创建环境会进入
        // 未定义状态，反而把「重开一次就好」的情况变成必失败。重试前先把残留浏览器进程
        // 收掉：它不死，重试多少次都是同一个结果。
        if (attempt < 3 && env != nullptr) {
            reap_stale_webview2(g_user_data_base, attempt == 0 ? 400 : 800);
            Sleep(attempt == 0 ? 800 : 1500);
            log_line(L"重试创建控制器，第 " + std::to_wstring(attempt + 1) + L" 次…");
            env->CreateCoreWebView2Controller(g_hwnd, new ControllerHandler(env, attempt + 1));
            return S_OK;
        }

        std::wstring text = L"WebView2 初始化失败（" + hresult_text(result) + L"）：" + explain_env_error(result);
        if (attempt > 0) text += L"\n\n已自动重试 " + std::to_wstring(attempt) + L" 次，仍然失败。";
        text += L"\n\n请按顺序试：\n"
                L"· 关掉本窗口，等 3 秒再重新打开（最常见，浏览器进程需要时间退出）\n"
                L"· 任务管理器里结束残留的 radmusic_desktop.exe / msedgewebview2.exe\n"
                L"· 仍不行就重启电脑\n"
                L"· 若提示缺少运行时，安装：\n"
                L"  https://developer.microsoft.com/microsoft-edge/webview2/\n\n"
                L"详细日志：" + log_path_hint();
        show_message(text, MB_ICONERROR);
        PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
        return S_OK;
    }

    g_controller = controller;
    g_controller->AddRef();
    g_controller->put_IsVisible(TRUE);
    resize_webview();

    if (FAILED(g_controller->get_CoreWebView2(&g_webview)) || g_webview == nullptr) {
        log_line(L"get_CoreWebView2 失败");
        show_message(L"WebView2 内核创建失败。", MB_ICONERROR);
        PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
        return S_OK;
    }
    g_webview->AddRef();

    ICoreWebView2Settings* settings = nullptr;
    if (SUCCEEDED(g_webview->get_Settings(&settings)) && settings != nullptr) {
        settings->put_IsStatusBarEnabled(FALSE);
        settings->put_AreDefaultContextMenusEnabled(FALSE);   // 生产态去掉「查看源代码 / 刷新」菜单
        settings->put_AreDevToolsEnabled(TRUE);                // 保留 F12 便于排障
        settings->put_IsZoomControlEnabled(FALSE);
        settings->Release();
    }

    EventRegistrationToken token{};
    g_webview->add_NavigationCompleted(new NavHandler(), &token);
    EventRegistrationToken new_window_token{};
    g_webview->add_NewWindowRequested(new NewWindowHandler(), &new_window_token);
    EventRegistrationToken media_token{};
    g_webview->add_WebMessageReceived(new MediaMessageHandler(), &media_token);

    // 默认背景色设为应用主题底色：WebView2 首帧渲染前的区域不再是刺眼的白屏
    ICoreWebView2Controller2* controller2 = nullptr;
    if (SUCCEEDED(g_controller->QueryInterface(IID_ICoreWebView2Controller2,
                                               reinterpret_cast<void**>(&controller2))) &&
        controller2 != nullptr) {
        COREWEBVIEW2_COLOR background{};
        background.A = 255;
        background.R = 18;
        background.G = 18;
        background.B = 20;
        controller2->put_DefaultBackgroundColor(background);
        controller2->Release();
    }

    // 下载（导出 .rsk / 分享文件）：默认下载目录写不了时改存到本进程能写的位置。
    // DownloadStarting 在 ICoreWebView2_4 上，老运行时拿不到就跳过（日志留痕）。
    ICoreWebView2_4* webview4 = nullptr;
    if (SUCCEEDED(g_webview->QueryInterface(IID_ICoreWebView2_4, reinterpret_cast<void**>(&webview4))) &&
        webview4 != nullptr) {
        EventRegistrationToken download_token{};
        webview4->add_DownloadStarting(new DownloadStartingHandler(), &download_token);
        webview4->Release();
    } else {
        log_line(L"WebView2 运行时过旧，无法接管下载目录（导出仍可能报无权限）");
    }

    // 下载目录：写不了就先把浏览器默认下载目录挪走，否则浏览器会拿「另存为」挡住导出
    configure_download_folder();

    // 系统媒体控件：窗口句柄关联 SMTC（失败只是没有任务栏媒体浮层，不影响播放）
    if (smtc_init(g_hwnd)) {
        log_line(smtc_button_events_ok()
                     ? L"SMTC 已启用（任务栏 / 音量浮层媒体控制）"
                     : L"SMTC 已启用，但按钮事件订阅失败（媒体面板只能显示、不能遥控）");
    } else {
        log_line(L"SMTC 初始化失败，已跳过系统媒体控制");
    }

    // 先显示品牌启动画面：真实页面加载完成前用户看到的是加载动画而不是白屏。
    // 启动画面的 NavigationCompleted（见 NavHandler）里再导航到真实界面。
    g_splash_pending = true;
    const std::wstring splash =
        L"<!doctype html><html><head><meta charset='utf-8'>"
        L"<style>html,body{margin:0;height:100%;background:#121214;overflow:hidden}"
        L".wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;"
        L"gap:26px;font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:#e8e6f0;user-select:none}"
        L".logo{width:76px;height:76px;border-radius:22px;background:linear-gradient(135deg,#6750A4,#9381F4);"
        L"display:flex;align-items:center;justify-content:center;box-shadow:0 10px 34px rgba(103,80,164,.45)}"
        L".logo svg{width:40px;height:40px;fill:none;stroke:#fff;stroke-width:1.9;stroke-linecap:round;"
        L"stroke-linejoin:round}"
        L"h1{margin:0;font-size:19px;font-weight:600;letter-spacing:.4px}"
        L"p{margin:0;font-size:12.5px;color:#8b87a0}"
        L".spin{width:26px;height:26px;border-radius:50%;border:2.5px solid rgba(255,255,255,.14);"
        L"border-top-color:#9381F4;animation:rot .85s linear infinite}"
        L"@keyframes rot{to{transform:rotate(360deg)}}</style></head>"
        L"<body><div class='wrap'>"
        L"<div class='logo'><svg viewBox='0 0 24 24'><path d='M9 18.2V6.4l9-2v11.4'/>"
        L"<circle cx='6.6' cy='18.2' r='2.6'/><circle cx='15.6' cy='15.8' r='2.6'/></svg></div>"
        L"<h1>Rad Music</h1>"
        L"<div class='spin'></div>"
        L"<p>正在启动，请稍候…</p>"
        L"</div></body></html>";
    g_webview->NavigateToString(splash.c_str());
    log_line(L"已显示启动画面，随后进入 http://127.0.0.1:" + std::to_wstring(g_port) + L"/");
    return S_OK;
}

HRESULT EnvHandler::Invoke(HRESULT result, ICoreWebView2Environment* env) {
    if (FAILED(result) || env == nullptr) {
        log_line(L"WebView2 环境创建失败 " + hresult_text(result) + L"（" + explain_env_error(result) + L"）");

        // 环境根本没建起来，还没进到「同线程重复建环境」的雷区，可以安全地换目录再试。
        // 典型场景：数据目录在权限受限 / 被安全软件拦住的位置，换成 %LOCALAPPDATA% 就能开。
        if (g_env_attempt + 1 < kMaxEnvAttempts) {
            const std::wstring app_data = local_app_dir();
            const std::wstring alt = app_data.empty() ? std::wstring() : join(app_data, L"RadMusic\\WebView2");
            if (!alt.empty() && lower_copy(alt) != lower_copy(g_user_data_base)) {
                log_line(L"改用备用数据目录重试: " + alt);
                reap_stale_webview2(alt, 800);
                g_user_data_base = alt;
                if (start_environment(alt, g_env_attempt + 1)) return S_OK;
            }
        }

        show_message(L"WebView2 环境初始化失败（" + hresult_text(result) + L"）：" + explain_env_error(result) +
                         L"\n\n请关掉本窗口，等 3 秒后重新打开；\n"
                         L"或结束任务管理器里残留的 radmusic_desktop.exe / msedgewebview2.exe。\n\n"
                         L"详细日志：" + log_path_hint(),
                     MB_ICONERROR);
        PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
        return S_OK;
    }
    env->CreateCoreWebView2Controller(g_hwnd, new ControllerHandler(env, 0));
    return S_OK;
}

bool init_webview() {
    // 数据目录优先放程序旁边：360 之类的「沙箱运行」会拦 %LOCALAPPDATA% 写入，
    // 但通常允许程序写自身目录 —— 否则 WebView2 会报 0x800700AA（目录被占用）。
    std::wstring data_dir;
    const std::wstring beside_exe = join(exe_dir(), L"WebView2Data");
    if (can_write_dir(beside_exe)) {
        data_dir = beside_exe;
    } else {
        const std::wstring app_data = local_app_dir();
        data_dir = app_data.empty() ? beside_exe : join(app_data, L"RadMusic\\WebView2");
    }

    // WebView2Loader 走动态加载：即使系统缺少运行时也能给出可读提示，而不是「缺少 dll」弹窗。
    HMODULE loader = LoadLibraryW(L"WebView2Loader.dll");
    if (loader == nullptr) {
        loader = LoadLibraryW(L"C:\\Windows\\System32\\WebView2Loader.dll");
    }
    if (loader == nullptr) {
        log_line(L"缺少 WebView2Loader.dll");
        show_message(L"缺少 WebView2Loader.dll。\n请把它与 radmusic_desktop.exe 放在同一目录。", MB_ICONERROR);
        return false;
    }

    using PFN_GetVersion = HRESULT(STDAPICALLTYPE*)(PCWSTR, LPWSTR*);
    auto get_version =
        reinterpret_cast<PFN_GetVersion>(GetProcAddress(loader, "GetAvailableCoreWebView2BrowserVersionString"));
    auto create_env = reinterpret_cast<PFN_CreateEnv>(
        GetProcAddress(loader, "CreateCoreWebView2EnvironmentWithOptions"));
    if (create_env == nullptr) {
        log_line(L"WebView2Loader.dll 版本不匹配");
        show_message(L"WebView2Loader.dll 版本不匹配（缺少 CreateCoreWebView2EnvironmentWithOptions）。", MB_ICONERROR);
        return false;
    }

    LPWSTR version = nullptr;
    if (get_version != nullptr && SUCCEEDED(get_version(nullptr, &version)) && version != nullptr) {
        log_line(L"WebView2 运行时版本 " + std::wstring(version));
        CoTaskMemFree(version);
    } else {
        log_line(L"未检测到 WebView2 运行时");
        show_message(L"未检测到 Microsoft Edge WebView2 运行时。\n\n"
                     L"请先安装（系统自带 Edge 一般已安装）：\n"
                     L"https://developer.microsoft.com/microsoft-edge/webview2/",
                     MB_ICONERROR);
        return false;
    }

    log_line(L"WebView2 数据目录: " + data_dir);
    // 上一个实例的浏览器进程可能还锁着这个数据目录（见 reap_stale_webview2 的注释）。
    // 放在创建环境之前收拾，比失败后重试更省事：一次就干净。
    reap_stale_webview2(data_dir, 1500);
    g_create_env = create_env;
    g_user_data_base = data_dir;
    return start_environment(data_dir, 0);
}

// ---------------------------------------------------------------- 窗口

void shutdown_everything() {
    if (g_webview != nullptr) {
        g_webview->Release();
        g_webview = nullptr;
    }
    if (g_controller != nullptr) {
        g_controller->Close();
        g_controller->Release();
        g_controller = nullptr;
        // Close() 是异步的，浏览器进程要自己收尾释放 user data 目录。以前这里死等 400ms，
        // 经常不够：残留的 msedgewebview2 继续锁着 EBWebView\lockfile，下次启动就报
        // 0x8000FFFF，它自己还会弹「Windows 无法访问指定设备、路径或文件」。
        // 现在等 lockfile 真正能独占（最多 2.5 秒），漏网的再收掉。
        if (g_user_data_base.empty()) {
            Sleep(400);
        } else {
            const std::wstring lock = join(g_user_data_base, L"EBWebView\\lockfile");
            if (!wait_file_release(lock, 2500)) {
                log_line(L"浏览器进程没在 2.5 秒内释放数据目录，主动清理");
                reap_stale_webview2(g_user_data_base, 0);
            }
        }
    }
    if (g_server_owned && g_server.hProcess != nullptr) {
        log_line(L"关闭流程：请服务端退出…");
        const bool delivered = request_server_shutdown(g_port);
        // 送达就给它时间收尾：服务端退出前还要通知/结束它拉起的插件进程
        // （首尾相连 3 个 Python 插件，最坏约 2 秒），窗口给到 6 秒。
        // 服务端真的退干净会立刻返回，不会真的等满；等满才说明它卡住了，才强杀。
        const DWORD wait_ms = delivered ? 6000 : 800;
        if (WaitForSingleObject(g_server.hProcess, wait_ms) == WAIT_TIMEOUT) {
            log_line(L"关闭流程：等待超时，强制结束服务端");
            TerminateProcess(g_server.hProcess, 0);
            WaitForSingleObject(g_server.hProcess, 1000);
        }
        log_line(L"关闭流程：服务端已退出");
        CloseHandle(g_server.hProcess);
        g_server.hProcess = nullptr;
        g_server_owned = false;
    }
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wparam, LPARAM lparam) {
    switch (msg) {
        case WM_CREATE:
            return 0;
        case WM_SIZE:
            resize_webview();
            return 0;
        case WM_GETMINMAXINFO: {
            auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
            info->ptMinTrackSize.x = kMinWidth;
            info->ptMinTrackSize.y = kMinHeight;
            return 0;
        }
        case WM_TIMER:
            if (wparam == kServerWatchTimer && !g_closing) {
                DWORD exit_code = 0;
                if (server_exited(&exit_code)) {
                    KillTimer(hwnd, kServerWatchTimer);
                    log_line(L"服务端已退出（exit=" + std::to_wstring(exit_code) + L"）");
                    if (update_apply_pending()) {
                        // 正在装更新：外壳负责把安装包拉起来，然后退出。
                        // 安装程序要替换 radmusic_desktop.exe，外壳必须让开；装完它会重新拉起程序。
                        finish_update_and_exit();
                    } else {
                        // 也可能是「重启」（数据迁移 / 设置页重启）：新实例要重新绑端口、读索引，
                        // 给两轮宽限（约 7 秒）再判死刑
                        g_grace_round = 1;
                        SetTimer(hwnd, kRestartGraceTimer, 4000, nullptr);
                    }
                }
            } else if (wparam == kApplyWatchTimer && !g_closing) {
                // 独立看门狗：服务端不是本进程拉起的（用户先开了 bat / 别的实例）时，
                // 上面的服务端看门狗不会启动；这里只认「标记 + 服务端已退出」，
                // 保证任何情况下更新都由外壳把安装包拉起来，而不是干等脚本。
                if (!update_apply_pending()) return 0;
                // 自己拉起的服务端只要进程还活着就交给 kServerWatchTimer 处理（它退出时会立刻响应），
                // 这里只负责「服务端是别人拉起的」那种情况，避免把重启 / 启动中的实例误判成已退出。
                if (g_server_owned && g_server.hProcess != nullptr && !server_exited(nullptr)) return 0;
                if (port_alive(g_port, 150)) return 0;   // 服务端还在收尾，等它退干净再拉安装包
                log_line(L"检测到更新标记且服务端已退出，外壳直接拉起安装包");
                KillTimer(hwnd, kApplyWatchTimer);
                finish_update_and_exit();
            } else if (wparam == kRestartGraceTimer && !g_closing) {
                KillTimer(hwnd, kRestartGraceTimer);
                if (port_alive(g_port, 300)) {
                    log_line(L"新服务端已接管端口，外壳继续");
                } else if (g_grace_round < 2) {
                    ++g_grace_round;
                    log_line(L"端口还没回来，再等 3 秒…");
                    SetTimer(hwnd, kRestartGraceTimer, 3000, nullptr);
                } else {
                    log_line(L"服务端没有回来（不是重启），外壳退出");
                    ShowWindow(hwnd, SW_HIDE);
                    g_closing = true;
                    DestroyWindow(hwnd);
                }
            }
            return 0;
        case WM_CLOSE:
            // 先隐藏窗口：关闭服务端要等它优雅退出（最多几秒），
            // 不能让用户盯着一个「关不掉」的窗口。
            ShowWindow(hwnd, SW_HIDE);
            if (!g_closing) {
                g_closing = true;
                shutdown_everything();
            }
            DestroyWindow(hwnd);
            return 0;
        case kSmtcMessage: {
            if (g_webview != nullptr) {
                // 先按按钮翻一下本地状态：浮层的按钮样式来自 PlaybackStatus，
                // 页面执行完（切歌要解析地址）之前不能一直停在旧状态，否则用户
                // 再按一次发的还是旧指令，看起来就是「按了没反应」。
                smtc_reflect_command(static_cast<UINT>(wparam));
                std::wstring script;
                switch (wparam) {
                    case kSmtcToggle: script = L"window.RadMusicMedia&&RadMusicMedia.command('toggle')"; break;
                    case kSmtcPlay: script = L"window.RadMusicMedia&&RadMusicMedia.command('play')"; break;
                    case kSmtcPause: script = L"window.RadMusicMedia&&RadMusicMedia.command('pause')"; break;
                    case kSmtcNext: script = L"window.RadMusicMedia&&RadMusicMedia.command('next')"; break;
                    case kSmtcPrev: script = L"window.RadMusicMedia&&RadMusicMedia.command('prev')"; break;
                    case kSmtcStop: script = L"window.RadMusicMedia&&RadMusicMedia.command('stop')"; break;
                    case kSmtcSeek:
                        script = L"window.RadMusicMedia&&RadMusicMedia.command('seek'," +
                                 std::to_wstring(static_cast<long long>(lparam)) + L")";
                        break;
                    default: break;
                }
                if (!script.empty()) {
                    log_line(L"系统媒体按钮: " + std::to_wstring(static_cast<int>(wparam)));
                    g_webview->ExecuteScript(script.c_str(), nullptr);
                }
            }
            return 0;
        }
        case WM_DESTROY:
            smtc_shutdown();
            PostQuitMessage(0);
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wparam, lparam);
}

// 单实例：已有窗口就激活它
bool activate_existing_instance() {
    SetLastError(0);
    HANDLE mutex = CreateMutexW(nullptr, FALSE, L"RadMusicDesktop_SingleInstance");
    const DWORD err = GetLastError();
    if (mutex == nullptr) return false;
    if (err == ERROR_ALREADY_EXISTS) {
        HWND existing = FindWindowW(kWindowClass, nullptr);
        if (existing != nullptr) {
            ShowWindow(existing, SW_RESTORE);
            SetForegroundWindow(existing);
        }
        CloseHandle(mutex);
        return true;
    }
    // 故意不关闭 mutex：进程存活期间保持占用
    return false;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int show_cmd) {
    // 临时诊断：确认进程真的进到了这里（绝对路径，不依赖任何 API）
    {
        HANDLE bf = CreateFileW(L"C:\\Windows\\Temp\\radmusic-boot.log", FILE_APPEND_DATA,
                                FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                                FILE_ATTRIBUTE_NORMAL, nullptr);
        if (bf != INVALID_HANDLE_VALUE) {
            const char msg[] = "enter wWinMain\r\n";
            DWORD written = 0;
            WriteFile(bf, msg, sizeof(msg) - 1, &written, nullptr);
            CloseHandle(bf);
        }
    }
    g_instance = instance;
    log_line(L"=== 启动 radmusic_desktop ===");

    if (activate_existing_instance()) {
        log_line(L"已有实例在运行，激活后退出");
        return 0;
    }

    // 高 DPI：失败也无妨（老系统没有这个 API）
    using PFN_SetDpi = BOOL(WINAPI*)(HANDLE);
    if (auto set_dpi = reinterpret_cast<PFN_SetDpi>(
            GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetProcessDpiAwarenessContext"))) {
        set_dpi(reinterpret_cast<HANDLE>(-4));   // PER_MONITOR_AWARE_V2
    }

    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        log_line(L"CoInitializeEx 失败");
        return 1;
    }

    // 命令行：--root <目录> --web <目录> --port <端口> --server <exe>
    LaunchPlan plan;
    std::wstring explicit_server;
    {
        int argc = 0;
        LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
        if (argv != nullptr) {
            for (int i = 1; i + 1 < argc; ++i) {
                const std::wstring flag = argv[i];
                if (flag == L"--root") plan.root = argv[++i];
                else if (flag == L"--web") plan.web = argv[++i];
                else if (flag == L"--port") g_port = _wtoi(argv[++i]);
                else if (flag == L"--server") explicit_server = argv[++i];
            }
            LocalFree(argv);
        }
    }

    const std::wstring dir = exe_dir();
    g_install_dir = dir;   // 更新交接文件的位置（updates\apply.pending / shell.launch）
    // 先告诉服务端「这个外壳会自己拉起安装包」，再收拾上次更新的残局；
    // 必须在拉起服务端之前完成，否则服务端的续装逻辑会先看到旧标记。
    prepare_update_handoff();
    if (plan.root.empty()) {
        const std::wstring candidate = join(dir, L"radmusic-data");
        if (is_directory(candidate)) plan.root = candidate;
    }
    if (plan.web.empty()) {
        const std::wstring candidate = join(dir, L"web");
        if (is_directory(candidate)) plan.web = candidate;
    }

    // 把工作目录切到 %LOCALAPPDATA%\RadMusic。
    // 原因：WebView2 的渲染 / GPU 子进程会加载系统输入法（搜狗、QQ 拼音等），
    // 这些 DLL 习惯往「当前工作目录」写 debug.log —— 不切走的话发行目录里会凭空多出
    // 一份和本程序毫无关系的输入法日志。切走前先把命令行里的相对路径钉成绝对路径。
    plan.root = to_absolute(plan.root);
    plan.web = to_absolute(plan.web);
    explicit_server = to_absolute(explicit_server);
    {
        const std::wstring app_data = local_app_dir();
        if (!app_data.empty()) {
            const std::wstring work = join(app_data, L"RadMusic");
            CreateDirectoryW(work.c_str(), nullptr);
            if (SetCurrentDirectoryW(work.c_str())) {
                log_line(L"工作目录已切到 " + work);
            }
        }
    }

    // 已有服务在跑就复用（比如用户自己开了 start_radmusic.bat）
    log_line(L"exe 目录: " + dir + L"；目标端口 " + std::to_wstring(g_port));
    const bool already_running = port_alive(g_port, 400);
    bool spawned = false;
    if (already_running) {
        log_line(L"端口已有服务在跑，直接复用（退出时不关闭它）");
    } else {
        plan.server_exe = explicit_server.empty() ? pick_server_exe(dir) : explicit_server;
        if (plan.server_exe.empty()) {
            log_line(L"找不到 radmusic_server.exe");
            MessageBoxW(nullptr,
                        L"找不到 radmusic_server.exe。\n\n请把它和 radmusic_desktop.exe 放在同一目录，"
                        L"或用 --server <路径> 指定。",
                        kWindowTitle, MB_OK | MB_ICONERROR);
            CoUninitialize();
            return 1;
        }
        std::wstring error;
        spawned = spawn_server(plan, &error);
        if (!spawned) {
            // 可能刚好有别的实例在起（用户同时点了 bat 和这个 exe）：再探一次端口
            log_line(L"spawn_server 失败: " + error + L"；重探端口…");
            bool appeared = false;
            for (int i = 0; i < 30; ++i) {
                if (port_alive(g_port, 150)) {
                    appeared = true;
                    break;
                }
                Sleep(100);
            }
            if (!appeared) {
                MessageBoxW(nullptr, error.c_str(), kWindowTitle, MB_OK | MB_ICONERROR);
                CoUninitialize();
                return 1;
            }
            log_line(L"端口上有别的实例，改为复用");
        }
    }

    if (spawned) {
        log_line(L"已拉起服务端，等待端口就绪…");
        // 等端口就绪（首次扫库最多约 20 秒）；期间子进程一旦退出就立刻报错，不干等
        bool ready = false;
        DWORD exit_code = 0;
        bool died = false;
        for (int i = 0; i < 200; ++i) {
            if (port_alive(g_port, 120)) {
                ready = true;
                break;
            }
            if (server_exited(&exit_code)) {
                died = true;
                break;
            }
            Sleep(100);
        }
        if (!ready) {
            // 子进程退出不等于没有服务：排他绑定下，我们的实例会因为「端口已被占用」立刻
            // 退出，而端口上其实有一个（哪怕卡住的）服务端。最后再给它 2 秒，能连上就复用，
            // 不弹错误框 —— 否则用户看到的是「20 秒没监听端口」，但 netstat 里明明有。
            for (int i = 0; i < 20 && !ready; ++i) {
                if (port_alive(g_port, 150)) {
                    ready = true;
                    break;
                }
                Sleep(100);
            }
            if (ready) {
                spawned = false;   // 不是我们拉起来的了，退出时别去关它
                log_line(L"服务端已退出，但端口由已有实例接管，改为复用");
            }
        }
        if (!ready) {
            const std::wstring tail = tail_of_file(server_output_log(plan), 1500);
            const std::wstring detail = tail.empty() ? std::wstring(L"（服务端没有任何输出）") : tail;
            std::wstring text;
            if (died) {
                log_line(L"服务端启动后立即退出，exit=" + std::to_wstring(exit_code));
                text = L"服务端启动失败（退出码 " + std::to_wstring(exit_code) + L"）。\n\n服务端输出：\n" + detail;
            } else {
                log_line(L"服务端启动超时");
                text = L"服务端 20 秒内没有监听端口。\n\n服务端输出：\n" + detail;
            }
            MessageBoxW(nullptr, text.c_str(), kWindowTitle, MB_OK | MB_ICONERROR);
            shutdown_everything();
            CoUninitialize();
            return 1;
        }
        log_line(L"端口已就绪");
    }

    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = WndProc;
    wc.hInstance = instance;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = CreateSolidBrush(RGB(18, 18, 20));
    wc.lpszClassName = kWindowClass;
    wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(101));
    wc.hIconSm = wc.hIcon;
    if (RegisterClassExW(&wc) == 0) {
        CoUninitialize();
        return 1;
    }

    g_hwnd = CreateWindowExW(0, kWindowClass, kWindowTitle, WS_OVERLAPPEDWINDOW,
                             CW_USEDEFAULT, CW_USEDEFAULT, 1280, 840, nullptr, nullptr, instance, nullptr);
    if (g_hwnd == nullptr) {
        CoUninitialize();
        return 1;
    }

    if (!init_webview()) {
        log_line(L"init_webview 失败");
        DestroyWindow(g_hwnd);
        CoUninitialize();
        return 1;
    }
    log_line(L"WebView2 初始化请求已发出");

    ShowWindow(g_hwnd, show_cmd == 0 ? SW_SHOWDEFAULT : show_cmd);
    UpdateWindow(g_hwnd);
    // 盯住自己拉起的服务端：它退出（更新安装 / 自己崩了 / 重启）时决定外壳要不要一起退
    if (g_server_owned) SetTimer(g_hwnd, kServerWatchTimer, 1000, nullptr);
    // 更新标记的独立看门狗：服务端不是本进程拉起的也能在更新时完成交接。
    // 这里启动是安全的 —— 此刻服务端已经就绪（端口在监听），不会把「正在启动」误判成「已退出」。
    SetTimer(g_hwnd, kApplyWatchTimer, 900, nullptr);

    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    shutdown_everything();
    CoUninitialize();
    return 0;
}
