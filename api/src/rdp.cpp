#include "radmusic/rdp.hpp"

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fstream>
#include <string>
#include <vector>

#include "radmusic/archive.hpp"
#include "radmusic/crypto.hpp"
#include "radmusic/log.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {
namespace rdp {
namespace {

constexpr uint64_t kMaxPackageBytes = 200ull * 1024 * 1024;   // 单包 ≤ 200 MB
constexpr uint32_t kMinIterations = 100000;
constexpr uint32_t kMaxIterations = 1000000;

std::string random_suffix() {
    static int counter = 0;
    const std::string base = std::to_string(static_cast<long long>(::time(nullptr))) + "-" +
                             std::to_string(++counter);
    return crypto::sha256_hex(base + std::to_string(::rand())).substr(0, 12);
}

bool read_binary(const std::filesystem::path& path, std::string* out) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    std::string data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    *out = std::move(data);
    return true;
}

Status write_binary(const std::filesystem::path& path, const std::string& data) {
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    if (!out) return Status(ErrorCode::InstallFailed, "写入暂存文件失败: " + path.u8string());
    out.write(data.data(), static_cast<std::streamsize>(data.size()));
    out.close();
    if (!out) return Status(ErrorCode::InstallFailed, "写入暂存文件失败: " + path.u8string());
    return Status::success();
}

std::string lower(std::string text) {
    for (char& ch : text) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    return text;
}

// 明文层允许的条目（加密包）
bool plaintext_entry_allowed(const std::string& name, const std::string& icon) {
    const std::string lower_name = lower(name);
    if (lower_name == "plugindefine.json" || lower_name == "payload.rdpenc") return true;
    if (!icon.empty() && lower_name == lower(icon)) return true;
    return false;
}

uint32_t read_be32(const unsigned char* p) {
    return (static_cast<uint32_t>(p[0]) << 24) | (static_cast<uint32_t>(p[1]) << 16) |
           (static_cast<uint32_t>(p[2]) << 8) | static_cast<uint32_t>(p[3]);
}

// 解密 payload.rdpenc（版本 1）：header + ciphertext||tag
Status decrypt_payload(const std::string& payload_bytes, const std::string& password, const std::string& sec,
                       const std::string& aad, std::string* inner_zip) {
    const auto* bytes = reinterpret_cast<const unsigned char*>(payload_bytes.data());
    if (payload_bytes.size() < 22 + 16) {
        return Status(ErrorCode::UnsafePackage, "payload.rdpenc 太短");
    }
    if (std::memcmp(bytes, "RDP1", 4) != 0) {
        return Status(ErrorCode::UnsafePackage, "payload.rdpenc 缺少 RDP1 标识");
    }
    const unsigned char version = bytes[4];
    const unsigned char kdf = bytes[5];
    if (version != 1 || kdf != 1) {
        return Status(ErrorCode::Incompatible,
                      "不支持的加密载荷版本: version=" + std::to_string(version) + " kdf=" + std::to_string(kdf));
    }
    const uint32_t iterations = read_be32(bytes + 6);
    if (iterations < kMinIterations || iterations > kMaxIterations) {
        return Status(ErrorCode::UnsafePackage, "PBKDF2 迭代次数越界: " + std::to_string(iterations));
    }
    crypto::Bytes nonce(bytes + 10, bytes + 22);
    const std::string cipher(reinterpret_cast<const char*>(bytes + 22), payload_bytes.size() - 22);

    const crypto::Bytes salt(sec.begin(), sec.end());
    crypto::Bytes key = crypto::pbkdf2_hmac_sha256(password, salt, iterations, 32);
    std::array<uint8_t, 32> key_array{};
    if (key.size() != key_array.size()) return Status(ErrorCode::DecryptFailed, "密钥派生失败");
    std::copy(key.begin(), key.end(), key_array.begin());

    const crypto::Bytes aad_bytes(aad.begin(), aad.end());
    auto opened = crypto::aes256_gcm_decrypt(key_array, nonce,
                                             crypto::Bytes(cipher.begin(), cipher.end()), aad_bytes);
    if (!opened.ok) {
        return Status(ErrorCode::SignatureMismatch, "插件包解密失败（密码错误或载荷被篡改）");
    }
    *inner_zip = std::string(opened.data.begin(), opened.data.end());
    return Status::success();
}

// 只有目录的直接子项文件名（用于加密包「明文只允许三项」检查）
std::vector<std::string> top_level_entries(const std::filesystem::path& dir) {
    std::vector<std::string> out;
    std::error_code ec;
    for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
        out.push_back(entry.path().filename().u8string());
    }
    std::sort(out.begin(), out.end());
    return out;
}

Status ensure_declared_files(const std::filesystem::path& root, const PluginManifest& manifest) {
    if (!manifest.icon.empty()) {
        const std::filesystem::path icon = root / manifest.icon;
        std::error_code ec;
        if (!std::filesystem::exists(icon, ec) || ec) {
            return Status(ErrorCode::InvalidManifest, "清单声明的 icon 不存在: " + manifest.icon);
        }
    }
    for (const std::string& key : manifest.settings) {
        const std::filesystem::path file = root / "settings" / (key + ".json");
        std::error_code ec;
        if (!std::filesystem::exists(file, ec) || ec) {
            return Status(ErrorCode::InvalidManifest,
                          "清单声明的设置项缺少定义文件: settings/" + key + ".json");
        }
    }
    for (const std::string& rel : {manifest.ui.panel, manifest.ui.settings, manifest.ui.login}) {
        if (rel.empty()) continue;
        if (rel.find("..") != std::string::npos || std::filesystem::path(rel).is_absolute()) {
            return Status(ErrorCode::InvalidManifest, "ui 路径非法: " + rel);
        }
        std::error_code ec;
        if (!std::filesystem::exists(root / rel, ec) || ec) {
            return Status(ErrorCode::InvalidManifest, "清单声明的界面文件不存在: " + rel);
        }
    }
    // 入口：main.<ext> 必须位于包根；纯面板插件（无 main）允许以 ui.panel 作为入口（过渡兼容）
    bool has_main = false;
    std::error_code ec;
    for (const auto& entry : std::filesystem::directory_iterator(root, ec)) {
        if (ec) break;
        if (!entry.is_regular_file()) continue;
        const std::string name = lower(entry.path().filename().u8string());
        if (name.rfind("main.", 0) == 0 || name == "main") {
            has_main = true;
            break;
        }
    }
    if (!has_main && manifest.ui.panel.empty()) {
        return Status(ErrorCode::InvalidManifest, "插件包根缺少 main.<ext> 入口文件");
    }
    return Status::success();
}

// 把 staging 的内容并入 final_root（明文层的清单/图标覆盖到内层解包结果上）
void overlay_directory(const std::filesystem::path& from, const std::filesystem::path& to) {
    std::error_code ec;
    for (const auto& entry : std::filesystem::directory_iterator(from, ec)) {
        if (ec) break;
        const std::filesystem::path target = to / entry.path().filename();
        if (entry.is_directory()) {
            std::filesystem::create_directories(target, ec);
            overlay_directory(entry.path(), target);
        } else {
            std::filesystem::remove(target, ec);
            std::filesystem::copy_file(entry.path(), target,
                                       std::filesystem::copy_options::overwrite_existing, ec);
        }
    }
}

}  // namespace

Result<PluginManifest> read_manifest(const std::filesystem::path& plugin_dir,
                                     std::string_view host_api_version) {
    const std::filesystem::path spec_manifest = plugin_dir / "plugindefine.json";
    const std::filesystem::path legacy_manifest = plugin_dir / "plugin.json";
    std::filesystem::path chosen;
    bool legacy = false;
    std::error_code ec;
    if (std::filesystem::exists(spec_manifest, ec) && !ec) {
        chosen = spec_manifest;
    } else if (std::filesystem::exists(legacy_manifest, ec) && !ec) {
        chosen = legacy_manifest;
        legacy = true;
    } else {
        return Result<PluginManifest>::failure(ErrorCode::InvalidManifest,
                                               "缺少 plugindefine.json: " + plugin_dir.u8string());
    }
    auto text = read_text_file(chosen);
    if (!text.ok()) {
        return Result<PluginManifest>::failure(ErrorCode::InvalidManifest,
                                               "读取插件清单失败: " + chosen.u8string());
    }
    json::Value parsed = json::Value::parse(text.value());
    if (parsed.is_null() || !parsed.is_object()) {
        return Result<PluginManifest>::failure(ErrorCode::InvalidManifest,
                                               "插件清单不是合法 JSON: " + chosen.u8string());
    }
    PluginManifest manifest = PluginManifest::from_json(parsed);
    manifest.dir = plugin_dir.u8string();
    // 旧 plugin.json 没有 pakagename/icon/settings 定义：补齐到可运行的最小集合
    if (manifest.pakagename.empty()) manifest.pakagename = plugin_dir.filename().u8string();
    if (manifest.id.empty()) manifest.id = manifest.pakagename;
    if (manifest.transport.empty() && !manifest.command.empty()) manifest.transport = "http";
    auto valid = manifest.validate(host_api_version.empty() ? std::string_view("1") : host_api_version,
                                   std::string_view(), legacy);
    if (!valid.ok()) return Result<PluginManifest>(valid);
    return Result<PluginManifest>::success(manifest);
}

Status write_registry(const std::filesystem::path& plugins_dir,
                      const std::vector<PluginManifest>& manifests) {
    json::Value root = json::Value::object();
    root.set("api_version", "1");
    json::Value list = json::Value::array();
    for (const auto& manifest : manifests) {
        json::Value item = json::Value::object();
        item.set("pakagename", manifest.pakagename.empty() ? manifest.id : manifest.pakagename);
        item.set("name", manifest.name);
        item.set("version", manifest.version);
        item.set("dir", manifest.dir.empty() ? (manifest.pakagename.empty() ? manifest.id : manifest.pakagename)
                                             : manifest.dir);
        item.set("type", std::string(plugin_type_id(manifest.type)));
        item.set("sec_mode", manifest.encrypted() ? "password" : (manifest.sec_legacy ? "legacy" : "none"));
        list.push_back(item);
    }
    root.set("plugins", list);
    std::error_code ec;
    std::filesystem::create_directories(plugins_dir, ec);
    auto written = write_text_file_atomic(plugins_dir, plugins_dir / "registry.json", root.dump(2));
    return written;
}

Result<InstallResult> install(const std::filesystem::path& package, const std::filesystem::path& plugins_dir,
                              const std::string& password, bool allow_downgrade) {
    std::error_code ec;
    if (!std::filesystem::exists(package, ec) || ec) {
        return Result<InstallResult>::failure(ErrorCode::InvalidPackage, "插件包不存在: " + package.u8string());
    }
    if (lower(package.extension().u8string()) != ".rdp") {
        return Result<InstallResult>::failure(ErrorCode::InvalidPackage, "插件包扩展名必须是 .rdp");
    }
    const auto size = std::filesystem::file_size(package, ec);
    if (ec || size == 0) {
        return Result<InstallResult>::failure(ErrorCode::InvalidPackage, "插件包为空或无法读取");
    }
    if (size > kMaxPackageBytes) {
        return Result<InstallResult>::failure(ErrorCode::UnsafePackage, "插件包超过 200 MB");
    }

    const std::filesystem::path staging_base = plugins_dir / ".staging" / ("rdp-" + random_suffix());
    const std::filesystem::path unpacked = staging_base / "pack";
    const std::filesystem::path inner_root = staging_base / "inner";
    std::filesystem::create_directories(unpacked, ec);
    if (ec) return Result<InstallResult>::failure(ErrorCode::InstallFailed, "无法创建暂存目录");
    auto cleanup = [&]() {
        std::error_code clean_ec;
        std::filesystem::remove_all(staging_base, clean_ec);
    };

    auto extracted = archive::extract_zip_streamed(package, unpacked,
                                                   archive::ExtractOptions{false});
    if (!extracted.ok()) {
        cleanup();
        return Result<InstallResult>::failure(ErrorCode::InvalidPackage,
                                              "解包失败（不是合法 ZIP 或结构不安全）: " + extracted.error);
    }
    if (extracted.files > 10000) {
        cleanup();
        return Result<InstallResult>::failure(ErrorCode::UnsafePackage, "插件包条目数超过 10000");
    }

    // ① 明文层清单
    const std::filesystem::path plain_manifest = unpacked / "plugindefine.json";
    if (!std::filesystem::exists(plain_manifest, ec) || ec) {
        // 兼容旧 plugin.json 包（无 plugindefine.json 时按旧清单导入）
        if (!std::filesystem::exists(unpacked / "plugin.json", ec) || ec) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::InvalidManifest,
                                                  "插件包根缺少 plugindefine.json");
        }
    }
    auto manifest_result = read_manifest(unpacked, "1");
    if (!manifest_result.ok()) {
        cleanup();
        return Result<InstallResult>(manifest_result.status());
    }
    PluginManifest manifest = manifest_result.value();

    InstallResult result;
    result.manifest = manifest;
    result.encrypted = manifest.encrypted();
    result.sec_mode = manifest.encrypted() ? "password" : (manifest.sec_legacy ? "legacy" : "none");

    // ② 加密包：校验密码 → 解密 → 解内层 ZIP
    if (manifest.encrypted()) {
        const std::vector<std::string> top = top_level_entries(unpacked);
        for (const std::string& name : top) {
            if (!plaintext_entry_allowed(name, manifest.icon)) {
                cleanup();
                return Result<InstallResult>::failure(
                    ErrorCode::UnsafePackage, "加密包明文层出现禁止的条目: " + name);
            }
        }
        if (password.empty()) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::SignatureMismatch,
                                                  "插件包已加密，请输入密钥（requires_password）");
        }
        const std::string expected =
            crypto::sha256_hex(password + manifest.sec);
        if (manifest.secsha.size() != 64 || lower(manifest.secsha) != expected) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::SignatureMismatch, "密钥校验失败（secsha 不一致）");
        }
        result.verified = true;

        std::string payload;
        if (!read_binary(unpacked / "payload.rdpenc", &payload)) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::UnsafePackage, "读取 payload.rdpenc 失败");
        }
        const std::string pkg_name = manifest.pakagename.empty() ? manifest.id : manifest.pakagename;
        const std::string aad = "RDP1|" + pkg_name + "|" + manifest.version;
        std::string inner_zip;
        Status decrypted = decrypt_payload(payload, password, manifest.sec, aad, &inner_zip);
        if (!decrypted.ok()) {
            cleanup();
            return Result<InstallResult>(decrypted);
        }
        const std::filesystem::path inner_zip_path = staging_base / "inner.zip";
        auto written = write_binary(inner_zip_path, inner_zip);
        if (!written.ok()) {
            cleanup();
            return Result<InstallResult>(written);
        }
        std::filesystem::create_directories(inner_root, ec);
        auto inner = archive::extract_zip_streamed(inner_zip_path, inner_root, archive::ExtractOptions{false});
        if (!inner.ok()) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::UnsafePackage,
                                                  "解密后的内层 ZIP 校验失败: " + inner.error);
        }
        // 明文层的清单与图标覆盖到内层结果（打包脚本把这两项排除在内层之外）
        overlay_directory(unpacked, inner_root);
        std::filesystem::remove(inner_zip_path, ec);
        // 先把解包结果挪出 inner/（暂存根留作后续清理的锚点），再删明文层
        const std::filesystem::path merged = staging_base / "merged";
        std::error_code move_ec;
        std::filesystem::rename(inner_root, merged, move_ec);
        std::filesystem::remove_all(unpacked, ec);
        if (move_ec) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::InstallFailed, "暂存目录整理失败");
        }
    }

    const std::filesystem::path staged_root = manifest.encrypted() ? (staging_base / "merged") : unpacked;
    auto declared = ensure_declared_files(staged_root, manifest);
    if (!declared.ok()) {
        cleanup();
        return Result<InstallResult>(declared);
    }

    // ③ 冲突 / 版本策略
    const std::string pkg_name = manifest.pakagename.empty() ? manifest.id : manifest.pakagename;
    const std::filesystem::path target = plugins_dir / pkg_name;
    if (std::filesystem::exists(target, ec) && !ec) {
        auto existing = read_manifest(target, "1");
        if (existing.ok()) {
            result.previous_version = existing.value().version;
            const int cmp = semver_compare(manifest.version, existing.value().version);
            if (cmp == 0) {
                cleanup();
                return Result<InstallResult>::failure(
                    ErrorCode::PackageConflict, "相同版本已安装：" + pkg_name + " " + manifest.version);
            }
            if (cmp < 0 && !allow_downgrade) {
                cleanup();
                return Result<InstallResult>::failure(
                    ErrorCode::PackageConflict, "导入包版本更低（" + manifest.version + " < " +
                                                    existing.value().version + "），已拒绝降级");
            }
            result.upgraded = cmp > 0;
        }
    }

    // ④ 原子安装：旧目录 → .backup，新目录就位；失败回滚
    const std::filesystem::path backup = plugins_dir / ".backup" / ("rdp-" + random_suffix());
    bool had_previous = false;
    if (std::filesystem::exists(target, ec) && !ec) {
        std::filesystem::create_directories(backup.parent_path(), ec);
        std::filesystem::rename(target, backup, ec);
        if (ec) {
            cleanup();
            return Result<InstallResult>::failure(ErrorCode::InstallFailed,
                                                  "旧版本备份失败（插件可能仍被占用）: " + ec.message());
        }
        had_previous = true;
    }
    std::filesystem::rename(staged_root, target, ec);
    if (ec) {
        if (had_previous) {
            std::error_code rollback_ec;
            std::filesystem::rename(backup, target, rollback_ec);
        }
        cleanup();
        return Result<InstallResult>::failure(ErrorCode::InstallFailed, "安装目录就位失败: " + ec.message());
    }
    if (had_previous) {
        std::error_code remove_ec;
        std::filesystem::remove_all(backup, remove_ec);
    }
    {
        std::error_code remove_ec;
        std::filesystem::remove_all(staging_base, remove_ec);
    }

    result.dir = target.u8string();
    result.manifest.dir = result.dir;
    RM_LOG_INFO("plugins", std::string(result.upgraded ? "插件已升级：" : "插件已安装：") + pkg_name + " " +
                               manifest.version + "（sec=" + result.sec_mode + "）");
    return Result<InstallResult>::success(result);
}

Status uninstall(const std::filesystem::path& plugins_dir, const std::string& pakagename) {
    if (!pakagename_valid(pakagename)) {
        return Status(ErrorCode::InvalidManifest, "pakagename 不合法: " + pakagename);
    }
    const std::filesystem::path target = plugins_dir / pakagename;
    std::error_code ec;
    if (!std::filesystem::exists(target, ec) || ec) {
        return Status(ErrorCode::PluginNotFound, "插件目录不存在: " + pakagename);
    }
    std::filesystem::remove_all(target, ec);
    if (ec) return Status(ErrorCode::InstallFailed, "删除插件目录失败: " + ec.message());
    return Status::success();
}

}  // namespace rdp
}  // namespace radmusic
