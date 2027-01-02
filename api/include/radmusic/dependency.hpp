// Rad music API - 插件运行依赖（Python 3 运行时）检测与自动安装
//
// 音源 / 格式转换等外部插件以 `python main.py` 进程运行，只依赖 Python 3 标准库。
// 桌面端（Windows）用户在没装 Python 时，插件会全部起不来又看不出原因，所以启动时
// 先检测依赖：缺失时不拉起插件，界面提示用户是否自动下载官方 embeddable 包，解压到
// 数据目录（<root>/deps/python）后用它启动插件；下载 / 解压全程在宿主 idle hook 里
// 分片推进（与 UpdateService 同一套单线程模型，不起后台线程、不加锁）。
//
// 自动安装只在 Windows 上提供（官方 embeddable zip 只有 Windows 包）；其他平台只做
// 检测与手动安装指引，界面点「自动下载」会直接返回可执行的失败提示。
#pragma once

#include <filesystem>
#include <string>
#include <vector>

#include "radmusic/json.hpp"

namespace radmusic {

// 依赖清单（status_json 的 required_by 用）：哪些插件依赖 Python。
struct PythonDependent {
    std::string id;
    std::string name;
};

// 插件启动命令是否以 Python 解释器开头（python / python3 / python.exe / 带目录的绝对路径）。
bool command_uses_python(const std::vector<std::string>& command);

// 解析探测输出（`版本|可执行文件路径`，由 DependencyManager 的探测脚本打印）。
// 返回 false 表示输出不合法或主版本不是 3。
bool parse_python_probe_output(const std::string& output, std::string* version, std::string* executable);

class DependencyManager {
public:
    explicit DependencyManager(std::filesystem::path data_root);

    // 检测 Python 3 是否可用（同步，最坏几百毫秒）：系统 PATH → 应用数据目录里已自动安装的。
    // 找到后 python_ready()=true，python_executable() 给出可直接 spawn 的绝对路径。
    bool detect();
    // 同一进程里只自动检测一次（插件门控每轮调用；安装完成 / 重新检测会重置该标记）。
    bool detect_if_needed();
    bool detect_attempted() const { return detect_attempted_; }

    bool python_ready() const { return python_ready_; }
    const std::string& python_executable() const { return python_executable_; }
    const std::string& python_version() const { return python_version_; }
    const std::string& python_source() const { return python_source_; }   // "system" / "managed"
    const std::string& last_error() const { return last_error_; }

    // 开始自动下载安装（异步：真正的下载由 step() 分片推进）。custom_url 非空时只用该直链。
    // 返回 false 时 *error 给出原因。
    bool begin_install(const std::string& custom_url, std::string* error);
    // 取消正在进行的下载安装（同步清理临时文件），状态回到「缺失」。
    void cancel_install();
    // 单步推进（宿主 idle hook 每轮调用）：下载分片 → 解压 → 校验 → 启用到插件。
    void step();

    bool install_running() const { return installing_; }
    bool install_failed() const { return !installing_ && failed_ && !install_error_.empty(); }

    // 状态 JSON（GET /music/dependencies 的 data）。
    json::Value status_json(const std::vector<PythonDependent>& dependents) const;

    // 自动安装的落盘位置：<root>/deps/python（供文档 / 手动兜底展示）。
    const std::filesystem::path& install_dir() const { return install_dir_; }

private:
    bool probe_candidate(const std::vector<std::string>& argv, std::string* version, std::string* executable);
    void reset_install_state();
    void fail_install(const std::string& message);
    void finish_install();
    void cleanup_temp();
    std::string managed_python_path() const;

    std::filesystem::path data_root_;
    std::filesystem::path deps_dir_;
    std::filesystem::path install_dir_;
    std::filesystem::path part_path_;
    std::filesystem::path staging_dir_;

    bool detect_attempted_ = false;
    bool python_ready_ = false;
    std::string python_executable_;
    std::string python_version_;
    std::string python_source_;
    std::string last_error_;

    // 安装状态机（单线程推进）
    bool installing_ = false;
    bool failed_ = false;
    std::string stage_;            // "" / "download" / "extract"
    std::string message_;
    std::string install_error_;
    std::string active_url_;
    std::vector<std::string> mirrors_;
    size_t mirror_index_ = 0;
    long long received_ = 0;
    long long total_ = 0;
    bool full_download_ = false;   // 当前下载源不支持 Range：改为一次性整包下载
};

}  // namespace radmusic
