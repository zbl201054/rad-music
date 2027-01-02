// Rad music API - 插件运行依赖（Python 3）检测与自动安装实现（见 dependency.hpp）
#include "radmusic/dependency.hpp"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>
#include <vector>

#include "radmusic/archive.hpp"
#include "radmusic/httpclient.hpp"
#include "radmusic/log.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <sys/wait.h>
#endif

namespace radmusic {
namespace {

constexpr long long kChunkBytes = 512 * 1024;   // 每轮 idle hook 下载一片，进度更平滑
constexpr int kProbeTimeoutMs = 4000;

// 让子进程打印「版本|可执行文件绝对路径」：一次探测同时拿到版本与真实路径
// （`py -3` 这类启动器解析出的才是真正的 python.exe）。
constexpr const char* kPythonProbe =
    "import sys;sys.stdout.write('%d.%d.%d|%s' % (sys.version_info[0], sys.version_info[1], "
    "sys.version_info[2], sys.executable))";

std::string to_utf8(const std::filesystem::path& path) {
    const auto text = path.u8string();
    return std::string(reinterpret_cast<const char*>(text.c_str()), text.size());
}

std::string trim_text(const std::string& text) {
    size_t begin = 0;
    size_t end = text.size();
    while (begin < end && std::isspace(static_cast<unsigned char>(text[begin]))) ++begin;
    while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1]))) --end;
    return text.substr(begin, end - begin);
}

std::string lowercase(std::string text) {
    for (char& ch : text) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    return text;
}

#ifdef _WIN32
std::wstring widen(const std::string& text) {
    if (text.empty()) return std::wstring();
    const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (size <= 0) return std::wstring();
    std::wstring out(static_cast<size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size);
    return out;
}

// Windows 命令行参数转义（CommandLineToArgvW 规则）
std::wstring quote_arg(const std::wstring& arg) {
    if (arg.empty()) return L"\"\"";
    if (arg.find_first_of(L" \t\n\v\"") == std::wstring::npos) return arg;
    std::wstring out = L"\"";
    for (size_t i = 0;;) {
        size_t backslashes = 0;
        while (i < arg.size() && arg[i] == L'\\') {
            ++i;
            ++backslashes;
        }
        if (i == arg.size()) {
            out.append(backslashes * 2, L'\\');
            break;
        }
        if (arg[i] == L'"') {
            out.append(backslashes * 2 + 1, L'\\');
            out.push_back(L'"');
        } else {
            out.append(backslashes, L'\\');
            out.push_back(arg[i]);
        }
        ++i;
    }
    out.push_back(L'"');
    return out;
}
#endif

struct ProbeRun {
    bool launched = false;
    bool timed_out = false;
    int exit_code = -1;
    std::string output;
};

#ifdef _WIN32
ProbeRun run_process_capture(const std::vector<std::string>& argv, int timeout_ms) {
    ProbeRun result;
    if (argv.empty()) return result;
    std::wstring line;
    for (size_t i = 0; i < argv.size(); ++i) {
        if (i > 0) line += L' ';
        line += quote_arg(widen(argv[i]));
    }
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE read_pipe = nullptr;
    HANDLE write_pipe = nullptr;
    if (!CreatePipe(&read_pipe, &write_pipe, &sa, 0)) return result;
    SetHandleInformation(read_pipe, HANDLE_FLAG_INHERIT, 0);
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                             OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
    startup.wShowWindow = SW_HIDE;
    startup.hStdInput = nul;
    startup.hStdOutput = write_pipe;
    startup.hStdError = write_pipe;

    PROCESS_INFORMATION process{};
    std::vector<wchar_t> command(line.begin(), line.end());
    command.push_back(L'\0');
    const BOOL ok = CreateProcessW(nullptr, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr,
                                   nullptr, &startup, &process);
    // 父进程关掉写端，子进程退出后读端才会 EOF
    CloseHandle(write_pipe);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
    if (!ok) {
        CloseHandle(read_pipe);
        return result;
    }
    result.launched = true;
    const DWORD wait = WaitForSingleObject(process.hProcess, timeout_ms > 0 ? static_cast<DWORD>(timeout_ms) : INFINITE);
    if (wait == WAIT_TIMEOUT) {
        result.timed_out = true;
        TerminateProcess(process.hProcess, 1);
        WaitForSingleObject(process.hProcess, 500);
    }
    DWORD code = 1;
    if (GetExitCodeProcess(process.hProcess, &code)) result.exit_code = static_cast<int>(code);
    char buffer[1024];
    for (;;) {
        DWORD got = 0;
        if (!ReadFile(read_pipe, buffer, sizeof(buffer), &got, nullptr) || got == 0) break;
        result.output.append(buffer, got);
        if (result.output.size() > 64 * 1024) break;
    }
    CloseHandle(read_pipe);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return result;
}

// 个别安全软件（DLL 劫持防护）会拦截未签名程序在任意目录写出系统 DLL 同名文件
// （如 vcruntime140.dll / vcruntime140_1.dll / msvcp140.dll），直接写入与改名都会被拒。
// 这时退回系统自带的 tar.exe（微软签名）解压同一个安装包。
std::filesystem::path system_tar_exe() {
    wchar_t dir[MAX_PATH];
    const UINT n = GetSystemDirectoryW(dir, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return std::filesystem::path();
    const std::filesystem::path tar = std::filesystem::path(dir) / L"tar.exe";
    std::error_code ec;
    if (std::filesystem::exists(tar, ec) && !ec) return tar;
    return std::filesystem::path();
}

bool extract_with_system_tar(const std::filesystem::path& zip, const std::filesystem::path& dest,
                             std::string* error) {
    const std::filesystem::path tar = system_tar_exe();
    if (tar.empty()) {
        if (error != nullptr) *error = "系统未提供 tar.exe";
        return false;
    }
    const std::vector<std::string> argv = {to_utf8(tar), "-xf", to_utf8(zip), "-C", to_utf8(dest)};
    const ProbeRun run = run_process_capture(argv, 120000);
    if (!run.launched) {
        if (error != nullptr) *error = "无法启动系统解压工具";
        return false;
    }
    if (run.timed_out) {
        if (error != nullptr) *error = "系统解压工具超时";
        return false;
    }
    if (run.exit_code != 0) {
        if (error != nullptr) *error = trim_text(run.output);
        return false;
    }
    return true;
}
#else
std::string shell_quote(const std::string& text) {
    std::string out = "'";
    for (const char ch : text) {
        if (ch == '\'') {
            out += "'\\''";
        } else {
            out.push_back(ch);
        }
    }
    out.push_back('\'');
    return out;
}

ProbeRun run_process_capture(const std::vector<std::string>& argv, int timeout_ms) {
    (void)timeout_ms;
    ProbeRun result;
    if (argv.empty()) return result;
    std::string command;
    for (size_t i = 0; i < argv.size(); ++i) {
        if (i > 0) command.push_back(' ');
        command += shell_quote(argv[i]);
    }
    FILE* pipe = popen(command.c_str(), "r");
    if (pipe == nullptr) return result;
    result.launched = true;
    char buffer[512];
    while (std::fgets(buffer, sizeof(buffer), pipe) != nullptr) {
        result.output += buffer;
        if (result.output.size() > 64 * 1024) break;
    }
    const int status = pclose(pipe);
    result.exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    return result;
}
#endif

}  // namespace

bool command_uses_python(const std::vector<std::string>& command) {
    if (command.empty()) return false;
    std::string name = command.front();
    const size_t slash = name.find_last_of("/\\");
    if (slash != std::string::npos) name = name.substr(slash + 1);
    name = lowercase(name);
    if (name == "python" || name == "python.exe") return true;
    // 带版本号的名字（python3 / python3.12 / python3.13.exe）
    if (name.rfind("python", 0) != 0) return false;
    std::string rest = name.substr(6);
    if (rest.size() > 4 && rest.compare(rest.size() - 4, 4, ".exe") == 0) rest.resize(rest.size() - 4);
    if (rest.empty()) return false;
    bool digits = false;
    for (const char ch : rest) {
        if (ch >= '0' && ch <= '9') {
            digits = true;
        } else if (ch != '.') {
            return false;
        }
    }
    return digits;
}

bool parse_python_probe_output(const std::string& output, std::string* version, std::string* executable) {
    const std::string text = trim_text(output);
    if (text.empty()) return false;
    const size_t bar = text.find('|');
    const std::string ver = trim_text(bar == std::string::npos ? text : text.substr(0, bar));
    const std::string exe = bar == std::string::npos ? std::string() : trim_text(text.substr(bar + 1));
    if (ver.empty() || ver[0] != '3') return false;
    // 版本必须是「3.x[.y]」形态，避免把报错文本里的 3 误当成版本号
    size_t digits = 0;
    for (const char ch : ver) {
        if (ch >= '0' && ch <= '9') {
            ++digits;
        } else if (ch != '.') {
            return false;
        }
    }
    if (digits == 0) return false;
    if (version != nullptr) *version = ver;
    if (executable != nullptr) *executable = exe;
    return true;
}

DependencyManager::DependencyManager(std::filesystem::path data_root)
    : data_root_(std::move(data_root)),
      deps_dir_(data_root_ / "deps"),
      install_dir_(deps_dir_ / "python"),
      part_path_(deps_dir_ / "python-embed.zip.part"),
      staging_dir_(deps_dir_ / ".python-staging") {}

std::string DependencyManager::managed_python_path() const {
#ifdef _WIN32
    const std::filesystem::path exe = install_dir_ / "python.exe";
#else
    const std::filesystem::path exe = install_dir_ / "bin" / "python3";
#endif
    std::error_code ec;
    if (!std::filesystem::exists(exe, ec) || ec) return std::string();
    return to_utf8(exe);
}

bool DependencyManager::probe_candidate(const std::vector<std::string>& argv, std::string* version,
                                        std::string* executable) {
    const ProbeRun run = run_process_capture(argv, kProbeTimeoutMs);
    if (!run.launched || run.timed_out || run.exit_code != 0) return false;
    std::string parsed_version;
    std::string parsed_executable;
    if (!parse_python_probe_output(run.output, &parsed_version, &parsed_executable)) return false;
    if (version != nullptr) *version = parsed_version;
    if (executable != nullptr) {
        if (!parsed_executable.empty()) {
            *executable = parsed_executable;
        } else {
            *executable = argv.empty() ? std::string() : argv.front();
        }
    }
    return true;
}

bool DependencyManager::detect() {
    detect_attempted_ = true;
    // 正在下载安装时不动已有探测结果，装好后由 finish_install 直接写就绪状态
    if (installing_) return python_ready_;

    struct Candidate {
        std::vector<std::string> argv;
        const char* source;
    };
    std::vector<Candidate> candidates;
    const std::string probe = kPythonProbe;
#ifdef _WIN32
    candidates.push_back({{"python", "-c", probe}, "system"});
    candidates.push_back({{"python3", "-c", probe}, "system"});
    candidates.push_back({{"py", "-3", "-c", probe}, "system"});
#else
    candidates.push_back({{"python3", "-c", probe}, "system"});
    candidates.push_back({{"python", "-c", probe}, "system"});
#endif
    const std::string managed = managed_python_path();
    if (!managed.empty()) candidates.push_back({{managed, "-c", probe}, "managed"});

    for (const auto& candidate : candidates) {
        std::string version;
        std::string executable;
        if (!probe_candidate(candidate.argv, &version, &executable)) continue;
        python_ready_ = true;
        python_version_ = version;
        python_executable_ = executable;
        python_source_ = candidate.source;
        last_error_.clear();
        RM_LOG_INFO("dependency", "Python 3 运行时已就绪：" + python_version_ + "（" + python_source_ + "，" +
                                      python_executable_ + "）");
        return true;
    }
    python_ready_ = false;
    python_version_.clear();
    python_executable_.clear();
    python_source_.clear();
    last_error_ = "未检测到可用的 Python 3";
    RM_LOG_WARN("dependency", "未检测到 Python 3 运行时（Python 插件的启动已被暂缓）");
    return false;
}

bool DependencyManager::detect_if_needed() {
    if (detect_attempted_) return python_ready_;
    return detect();
}

void DependencyManager::reset_install_state() {
    installing_ = false;
    failed_ = false;
    stage_.clear();
    message_.clear();
    install_error_.clear();
    received_ = 0;
    total_ = 0;
    mirror_index_ = 0;
    active_url_.clear();
    full_download_ = false;
}

void DependencyManager::cleanup_temp() {
    std::error_code ec;
    std::filesystem::remove(part_path_, ec);
    std::filesystem::remove_all(staging_dir_, ec);
}

bool DependencyManager::begin_install(const std::string& custom_url, std::string* error) {
    auto fail = [&](const std::string& message) {
        if (error != nullptr) *error = message;
        return false;
    };
    if (installing_) return fail("依赖正在下载安装中，请稍候");
    if (python_ready_) return fail("Python 3 运行时已就绪，无需安装");

    std::vector<std::string> mirrors;
    if (!custom_url.empty()) {
        if (!is_remote_url(custom_url)) return fail("自定义下载地址必须是 http(s) 链接");
        mirrors.push_back(custom_url);
    } else {
#ifdef _WIN32
        // 官方 embeddable 包（约 10.6 MB，只含标准库）：国内镜像优先，官方站与 npmmirror 兜底
#if defined(_M_ARM64) || defined(__aarch64__)
        const char* asset = "python-3.12.7-embed-arm64.zip";
#else
        const char* asset = "python-3.12.7-embed-amd64.zip";
#endif
        mirrors.push_back(std::string("https://mirrors.huaweicloud.com/python/3.12.7/") + asset);
        mirrors.push_back(std::string("https://www.python.org/ftp/python/3.12.7/") + asset);
        mirrors.push_back(std::string("https://registry.npmmirror.com/-/binary/python/3.12.7/") + asset);
#else
        return fail("当前平台不支持自动下载 Python，请按手动安装步骤操作后点「重新检测」");
#endif
    }

    cleanup_temp();
    reset_install_state();
    mirrors_ = std::move(mirrors);
    std::error_code ec;
    std::filesystem::create_directories(deps_dir_, ec);
    if (ec) return fail("无法创建依赖目录：" + to_utf8(deps_dir_) + "（" + ec.message() + "）");

    installing_ = true;
    failed_ = false;
    stage_ = "download";
    message_ = "准备下载 Python 3 运行时…";
    active_url_ = mirrors_.empty() ? std::string() : mirrors_.front();
    RM_LOG_INFO("dependency", "开始自动下载 Python 3 运行时：" + active_url_);
    return true;
}

void DependencyManager::cancel_install() {
    if (!installing_) return;
    reset_install_state();
    mirrors_.clear();
    message_ = "已取消安装";
    cleanup_temp();
    RM_LOG_INFO("dependency", "已取消 Python 3 运行时的下载安装");
}

void DependencyManager::fail_install(const std::string& message) {
    reset_install_state();
    failed_ = true;
    message_ = "安装失败";
    install_error_ = message;
    cleanup_temp();
    RM_LOG_ERROR("dependency", "Python 3 运行时安装失败：" + message);
}

void DependencyManager::finish_install() {
    std::error_code ec;
    message_ = "正在解压并校验…";
    std::filesystem::remove_all(staging_dir_, ec);
    std::filesystem::create_directories(staging_dir_, ec);
    if (ec) {
        fail_install("无法创建解压目录：" + ec.message());
        return;
    }
    archive::ExtractOptions options;
    options.strip_single_root = false;
    const archive::ExtractResult extracted = archive::extract_zip_streamed(part_path_, staging_dir_, options);
    if (!extracted.ok()) {
#ifdef _WIN32
        RM_LOG_WARN("dependency", "内置解压失败（" + extracted.error + "），改用系统 tar.exe 重试");
        std::string fallback_error;
        if (!extract_with_system_tar(part_path_, staging_dir_, &fallback_error)) {
            fail_install("解压安装包失败：" + extracted.error + "；备用解压也失败：" + fallback_error);
            return;
        }
#else
        fail_install("解压安装包失败：" + extracted.error);
        return;
#endif
    }
#ifdef _WIN32
    const std::filesystem::path staged_exe = staging_dir_ / "python.exe";
#else
    const std::filesystem::path staged_exe = staging_dir_ / "bin" / "python3";
#endif
    if (!std::filesystem::exists(staged_exe, ec) || ec) {
        fail_install("安装包里没有找到 Python 可执行文件（下载内容异常）");
        return;
    }
    std::string staged_version;
    if (!probe_candidate({to_utf8(staged_exe), "-c", kPythonProbe}, &staged_version, nullptr)) {
        fail_install("下载的 Python 运行时无法启动，请重试或手动安装");
        return;
    }

    std::filesystem::remove_all(install_dir_, ec);
    ec.clear();
    std::filesystem::rename(staging_dir_, install_dir_, ec);
    if (ec) {
        fail_install("无法安装到 " + to_utf8(install_dir_) + "（" + ec.message() + "）");
        return;
    }
    std::filesystem::remove(part_path_, ec);

    const std::string final_exe = managed_python_path();
    std::string final_version;
    if (final_exe.empty() || !probe_candidate({final_exe, "-c", kPythonProbe}, &final_version, nullptr)) {
        std::filesystem::remove_all(install_dir_, ec);
        fail_install("安装完成但 Python 无法启动，请重试或手动安装");
        return;
    }

    reset_install_state();
    message_ = "安装完成";
    failed_ = false;
    install_error_.clear();
    last_error_.clear();
    python_ready_ = true;
    python_version_ = final_version;
    python_executable_ = final_exe;
    python_source_ = "managed";
    RM_LOG_INFO("dependency", "Python 3 运行时已安装：" + python_version_ + " → " + python_executable_);
}

void DependencyManager::step() {
    if (!installing_) return;

    if (stage_ == "download") {
        if (mirror_index_ >= mirrors_.size()) {
            fail_install("没有可用的下载源");
            return;
        }
        const std::string url = mirrors_[mirror_index_];
        active_url_ = url;
        std::error_code ec;
        std::filesystem::create_directories(part_path_.parent_path(), ec);
        if (received_ > 0) {
            // 临时文件必须与记录的进度一致，否则 Range 续传会把文件拼坏
            const auto size = std::filesystem::file_size(part_path_, ec);
            if (ec || static_cast<long long>(size) != received_) {
                received_ = 0;
                total_ = 0;
            }
        }
        if (received_ == 0) std::filesystem::remove(part_path_, ec);
        std::string err;
        const bool ok = http_fetch_file(url, part_path_, &received_, &total_, &err, full_download_ ? 0 : kChunkBytes);
        if (!ok && received_ > 0 && err.find("不支持断点续传") != std::string::npos) {
            // 服务器忽略了 Range：半截文件已经不可信，丢掉并在同一镜像上整包重下
            RM_LOG_WARN("dependency", "下载源不支持断点续传，改为整包下载：" + url);
            std::filesystem::remove(part_path_, ec);
            received_ = 0;
            total_ = 0;
            full_download_ = true;
            message_ = "当前下载源不支持续传，正在整包下载…";
            return;
        }
        if (!ok || total_ <= 0) {
            const std::string reason = ok ? std::string("下载源没有返回文件大小，无法校验安装包") : err;
            std::filesystem::remove(part_path_, ec);
            received_ = 0;
            total_ = 0;
            full_download_ = false;
            ++mirror_index_;
            RM_LOG_WARN("dependency", "下载源失败：" + url + "：" + reason);
            if (mirror_index_ >= mirrors_.size()) {
                fail_install("下载失败：" + reason + "（已尝试 " + std::to_string(mirrors_.size()) + " 个下载源）");
            } else {
                active_url_ = mirrors_[mirror_index_];
                message_ = "当前下载源失败，正在切换下一个…";
            }
            return;
        }
        if (received_ >= total_) {
            stage_ = "extract";
            message_ = "下载完成，正在解压…";
        } else {
            const double percent = static_cast<double>(received_) * 100.0 / static_cast<double>(total_);
            char text[96];
            std::snprintf(text, sizeof(text), "正在下载 Python 3 运行时… %.0f%%", percent);
            message_ = text;
        }
        return;
    }
    if (stage_ == "extract") {
        finish_install();
        return;
    }
}

json::Value DependencyManager::status_json(const std::vector<PythonDependent>& dependents) const {
    json::Value root = json::Value::object();
    const bool required = !dependents.empty();
    root.set("required", required);
    root.set("ready", !required || python_ready_);

    json::Value required_by = json::Value::array();
    for (const auto& item : dependents) {
        json::Value obj = json::Value::object();
        obj.set("id", item.id);
        obj.set("name", item.name.empty() ? item.id : item.name);
        required_by.push_back(obj);
    }
    root.set("required_by", required_by);

    json::Value dep = json::Value::object();
    dep.set("id", std::string("python"));
    dep.set("name", std::string("Python 3 运行时"));
    dep.set("description", std::string("音源与格式转换插件以 Python 进程运行，仅依赖标准库。"));
    const std::string state =
        python_ready_ ? "ok" : (installing_ ? "installing" : (install_failed() ? "failed" : "missing"));
    dep.set("state", state);
    dep.set("ready", python_ready_);
    dep.set("required", required);
    dep.set("path", python_ready_ ? python_executable_ : std::string());
    dep.set("version", python_ready_ ? python_version_ : std::string());
    dep.set("source", python_ready_ ? python_source_ : std::string());
    dep.set("install_dir", to_utf8(install_dir_));

    double percent = 0.0;
    if (python_ready_) {
        percent = 100.0;
    } else if (installing_) {
        if (stage_ == "download" && total_ > 0) {
            percent = std::min(99.0, static_cast<double>(received_) * 100.0 / static_cast<double>(total_));
        } else if (stage_ == "extract") {
            percent = 100.0;
        }
    }
    std::string mirror;
    if (installing_ && mirror_index_ < mirrors_.size()) mirror = mirrors_[mirror_index_];

    json::Value install = json::Value::object();
    install.set("running", installing_);
    install.set("stage", stage_);
    install.set("message", message_);
    install.set("percent", percent);
    install.set("received", static_cast<long long>(received_));
    install.set("total", static_cast<long long>(total_ > 0 ? total_ : 0));
    install.set("error", install_error_);
    install.set("mirror", mirror);
    install.set("attempt", static_cast<long long>(mirrors_.empty() ? 0 : mirror_index_ + 1));
    install.set("attempts", static_cast<long long>(mirrors_.size()));
    dep.set("install", install);

    json::Value manual = json::Value::object();
    manual.set("url", std::string("https://www.python.org/downloads/"));
    json::Value steps = json::Value::array();
    json::Value commands = json::Value::array();
#ifdef _WIN32
    steps.push_back(std::string("到 python.org 下载并安装 Python 3（安装时勾选「Add python.exe to PATH」）"));
    steps.push_back(std::string("或用命令行安装：winget install -e --id Python.Python.3.12"));
    steps.push_back(std::string("也可以把官方 embeddable zip 解压到：") + to_utf8(install_dir_));
    steps.push_back(std::string("完成后点「重新检测」，无需重启应用"));
    commands.push_back(std::string("winget install -e --id Python.Python.3.12"));
#else
    steps.push_back(std::string("用系统包管理器安装 Python 3（如 sudo apt install python3 或 brew install python）"));
    steps.push_back(std::string("完成后点「重新检测」，无需重启应用"));
    commands.push_back(std::string("sudo apt install python3"));
#endif
    manual.set("steps", steps);
    manual.set("commands", commands);
    dep.set("manual", manual);

    json::Value list = json::Value::array();
    list.push_back(dep);
    root.set("dependencies", list);
    return root;
}

}  // namespace radmusic
