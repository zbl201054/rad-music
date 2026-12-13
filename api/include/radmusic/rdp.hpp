// Rad music API - .rdp 插件包导入（pluginapi.md 第 2、3 章）
//
// .rdp 是 ZIP：包根必须有 plugindefine.json 与 main.<ext>；可选密码加密包，
// 明文层只保留 plugindefine.json / icon / payload.rdpenc，其余整体 AES-256-GCM 加密。
//
// 导入流程：读包 → 校验 → （加密包）校验 SHA-256(密码+sec) 并解密 → 解包到暂存 →
// 原子安装到 <曲库>/plugins/<pakagename>/ （旧版本先挪进 .backup/，失败回滚）。
#pragma once

#include <filesystem>
#include <string>

#include "radmusic/error.hpp"
#include "radmusic/plugin.hpp"

namespace radmusic {
namespace rdp {

struct InstallResult {
    PluginManifest manifest;
    std::string dir;              // 安装目录绝对路径
    bool encrypted = false;
    bool verified = false;        // 密码校验通过（加密包）
    bool upgraded = false;
    std::string previous_version;
    std::string sec_mode;         // none / legacy / password
};

// 安装 / 升级一个 .rdp。
//   password 为空且包已加密 → 返回 SignatureMismatch(1043)，message 提示需要密钥；
//   allow_downgrade = true 时允许导入低版本（开发者模式）。
Result<InstallResult> install(const std::filesystem::path& package, const std::filesystem::path& plugins_dir,
                              const std::string& password, bool allow_downgrade = false);

// 读已安装插件的清单（优先 plugindefine.json，过渡期兼容 plugin.json）；不校验宿主兼容性。
Result<PluginManifest> read_manifest(const std::filesystem::path& plugin_dir,
                                     std::string_view host_api_version = "1");

// 刷新 <plugins_dir>/registry.json（已安装插件与版本索引，便于诊断）
Status write_registry(const std::filesystem::path& plugins_dir,
                      const std::vector<PluginManifest>& manifests);

// 卸载：删除安装目录（数据目录由调用方决定是否保留）
Status uninstall(const std::filesystem::path& plugins_dir, const std::string& pakagename);

}  // namespace rdp
}  // namespace radmusic
