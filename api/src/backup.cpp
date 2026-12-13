// Rad Music - 用户数据备份 / 迁移实现（见 backup.hpp 的格式说明）
#include "radmusic/backup.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <fstream>
#include <set>
#include <string_view>

#include "radmusic/archive.hpp"
#include "radmusic/log.hpp"
#include "radmusic/plugin.hpp"
#include "radmusic/version.hpp"

namespace radmusic {
namespace {

constexpr const char* kBackupFormat = "radmusic-backup";
constexpr int kBackupVersion = 1;
constexpr const char* kBackupExt = ".rdmbak";
constexpr const char* kManifestName = "backup.json";

std::string path_to_utf8(const std::filesystem::path& p) {
    const auto u8 = p.u8string();
    return u8.empty() ? std::string() : std::string(reinterpret_cast<const char*>(u8.c_str()));
}

std::string now_stamp() {
    const std::time_t now = std::time(nullptr);
    std::tm local{};
#if defined(_WIN32)
    localtime_s(&local, &now);
#else
    localtime_r(&now, &local);
#endif
    char buffer[32] = {0};
    std::strftime(buffer, sizeof(buffer), "%Y%m%d-%H%M%S", &local);
    return buffer;
}

bool read_file(const std::filesystem::path& file, std::string* out) {
    std::ifstream in(file, std::ios::binary);
    if (!in) return false;
    out->assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
    return true;
}

bool write_file(const std::filesystem::path& dir, const std::filesystem::path& file, std::string_view text) {
    return write_text_file_atomic(dir, file, text).ok();
}

std::string tail(std::string_view text, size_t limit) {
    std::string out(text);
    if (out.size() > limit) out.resize(limit);
    return out;
}

void note(BackupImportResult& result, std::string message) {
    if (result.messages.size() < 50) result.messages.push_back(std::move(message));
}

// 封面 / 音频这类资源文件的去重表（同一张封面被多首曲目引用时只打包一次）
struct ItemNames {
    std::set<std::string> names;
    bool insert(const std::string& name) { return names.insert(name).second; }
};

std::filesystem::path unique_export_path(const std::filesystem::path& dir) {
    const std::string base = "radmusic-backup-" + now_stamp();
    std::filesystem::path target = dir / (base + kBackupExt);
    for (int i = 2; i < 100; ++i) {
        std::error_code ec;
        if (!std::filesystem::exists(target, ec)) return target;
        target = dir / (base + "-" + std::to_string(i) + kBackupExt);
    }
    return dir / (base + kBackupExt);
}

// 把插件目录里的 cookie.txt 收进清单。file 用两种前缀描述落点，导入时按同样规则还原：
//   root:<相对曲库根的路径>       —— 安卓壳的 plugin-cookies/<platform>.txt
//   plugin:<插件目录>/cookie.txt  —— 桌面端插件目录里的 cookie.txt
void collect_plugin_cookies(const std::filesystem::path& dir, json::Value* out,
                            std::set<std::string>* seen_platforms) {    std::error_code ec;
    if (!std::filesystem::exists(dir, ec) || ec) return;
    for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
        if (ec) break;
        if (!entry.is_directory()) continue;
        const std::filesystem::path manifest_file = entry.path() / "plugin.json";
        auto mtext = read_text_file(manifest_file);
        if (!mtext.ok()) continue;
        const json::Value parsed = json::Value::parse(mtext.value());
        if (!parsed.is_object()) continue;
        std::string plugin_id = parsed.get_string("id");
        std::string platform;
        if (const json::Value* platforms = parsed.find("platforms"); platforms && platforms->is_array() &&
                                                                    !platforms->as_array().empty()) {
            platform = platforms->as_array().front().as_string();
        }
        if (platform.empty()) platform = plugin_id;
        if (plugin_id.empty()) plugin_id = platform;

        const std::filesystem::path cookie_file = entry.path() / "cookie.txt";
        std::string cookie;
        if (!read_file(cookie_file, &cookie)) continue;
        cookie = tail(cookie, 8192);
        while (!cookie.empty() && (cookie.back() == '\n' || cookie.back() == '\r' || cookie.back() == ' ')) {
            cookie.pop_back();
        }
        if (cookie.empty()) continue;
        if (!seen_platforms->insert(platform).second) continue;

        json::Value item = json::Value::object();
        item.set("plugin", plugin_id);
        item.set("platform", platform);
        item.set("cookie", cookie);
        item.set("file", "plugin:" + entry.path().filename().u8string() + "/cookie.txt");
        out->push_back(item);
    }
}

// 递归收集目录里的普通文件（顺序稳定）。skins/ 只有两层：*.rsk 与 wallpapers/*。
std::vector<std::filesystem::path> list_files(const std::filesystem::path& root) {
    std::vector<std::filesystem::path> out;
    std::error_code ec;
    if (!std::filesystem::is_directory(root, ec) || ec) return out;
    std::filesystem::recursive_directory_iterator it(
        root, std::filesystem::directory_options::skip_permission_denied, ec);
    if (ec) return out;
    for (; it != std::filesystem::recursive_directory_iterator(); it.increment(ec)) {
        if (ec) break;
        std::error_code fec;
        if (!it->is_regular_file(fec) || fec) continue;
        out.push_back(it->path());
    }
    std::sort(out.begin(), out.end());
    return out;
}

// 把 <root>/skins 下的皮肤包 / 壁纸打进备份。skip_names 用来避免 settings 与 skins
// 同时勾选时重复写入同一个条目。
void pack_skins(const LibraryPaths& paths, bool include_rsk, bool include_wallpaper,
                std::set<std::string>* skip_names, std::vector<archive::ZipWriteItem>* items,
                int* skin_count, int* wallpaper_count) {
    const std::filesystem::path root = paths.root / "skins";
    std::error_code ec;
    if (!std::filesystem::is_directory(root, ec) || ec) return;

    for (const auto& file : list_files(root)) {
        const std::filesystem::path rel = std::filesystem::relative(file, paths.root, ec);
        if (ec) continue;
        const std::string name = rel.generic_u8string();
        const bool is_wallpaper = name.rfind("skins/wallpapers/", 0) == 0;
        const bool is_rsk = name.size() > 4 && name.compare(name.size() - 4, 4, ".rsk") == 0;
        if (is_rsk && !include_rsk) continue;
        if (is_wallpaper && !include_wallpaper) continue;
        if (!is_rsk && !is_wallpaper) continue;   // 其它临时文件不进备份
        if (!skip_names->insert(name).second) continue;

        archive::ZipWriteItem item;
        item.name = name;
        item.path = file;
        items->push_back(std::move(item));
        if (is_rsk) {
            if (skin_count != nullptr) ++*skin_count;
        } else if (wallpaper_count != nullptr) {
            ++*wallpaper_count;
        }
    }
}

}  // namespace

std::vector<std::string> BackupSelection::ids() const {
    std::vector<std::string> out;
    if (library) out.push_back("library");
    if (playlists) out.push_back("playlists");
    if (cookies) out.push_back("cookies");
    if (settings) out.push_back("settings");
    if (skins) out.push_back("skins");
    return out;
}

// ---------------------------------------------------------------- Cookie 清单

json::Value collect_cookies(const LibraryPaths& paths,
                            const std::vector<std::filesystem::path>& plugin_dirs,
                            const json::Value& external_cookies) {
    json::Value out = json::Value::array();
    std::set<std::string> seen;

    // 1) 壳程序（安卓）从 WebView 侧读到的 Cookie：落点是曲库根下的 plugin-cookies/
    if (external_cookies.is_array()) {
        for (const json::Value& entry : external_cookies.as_array()) {
            if (!entry.is_object()) continue;
            const std::string platform = entry.get_string("platform");
            std::string cookie = entry.get_string("cookie");
            if (platform.empty() || cookie.empty()) continue;
            if (!seen.insert(platform).second) continue;
            json::Value item = json::Value::object();
            item.set("plugin", entry.get_string("plugin", platform));
            item.set("platform", platform);
            item.set("cookie", cookie);
            item.set("file", "root:plugin-cookies/" + platform + ".txt");
            out.push_back(item);
        }
    }

    // 2) <root>/plugin-cookies/*.txt（Android 内置 Java 插件的 Cookie 就存在这里）
    std::error_code ec;
    const std::filesystem::path root_cookies = paths.root / "plugin-cookies";
    if (std::filesystem::is_directory(root_cookies, ec)) {
        for (const auto& entry : std::filesystem::directory_iterator(root_cookies, ec)) {
            if (ec) break;
            if (!entry.is_regular_file()) continue;
            const std::string name = entry.path().filename().u8string();
            const std::string platform = entry.path().stem().u8string();
            if (platform.empty() || name == "recommend.json") continue;
            std::string cookie;
            if (!read_file(entry.path(), &cookie)) continue;
            cookie = tail(cookie, 8192);
            while (!cookie.empty() && (cookie.back() == '\n' || cookie.back() == '\r')) cookie.pop_back();
            if (cookie.empty()) continue;
            if (!seen.insert(platform).second) continue;
            json::Value item = json::Value::object();
            item.set("plugin", platform);
            item.set("platform", platform);
            item.set("cookie", cookie);
            item.set("file", "root:plugin-cookies/" + name);
            out.push_back(item);
        }
    }

    // 3) 各插件目录里的 cookie.txt（桌面端 Python 插件）
    collect_plugin_cookies(paths.plugins(), &out, &seen);
    for (const auto& dir : plugin_dirs) collect_plugin_cookies(dir, &out, &seen);
    return out;
}

// ---------------------------------------------------------------- 导出

Result<BackupExportResult> export_user_data(const BackupContext& ctx, const BackupSelection& selection,
                                            const json::Value& external_cookies, const std::string& note_text) {
    if (!selection.any()) {
        return Result<BackupExportResult>::failure(ErrorCode::InvalidMetadata, "请至少勾选一个要导出的类别");
    }
    BackupExportResult result;
    std::vector<archive::ZipWriteItem> items;
    ItemNames cover_names;
    std::set<std::string> packed_names;   // 已写入 zip 的条目名（settings / skins 会重叠）

    json::Value manifest = json::Value::object();
    manifest.set("format", std::string(kBackupFormat));
    manifest.set("version", static_cast<long long>(kBackupVersion));
    manifest.set("generator", std::string("Rad Music ") + version_string());
    manifest.set("created_at", static_cast<long long>(std::time(nullptr)));
    if (!note_text.empty()) manifest.set("note", note_text);

    json::Value parts = json::Value::array();
    for (const std::string& id : selection.ids()) parts.push_back(id);
    manifest.set("parts", parts);

    // ---- 曲库：元数据 + 封面 + 本地音频
    if (selection.library) {
        json::Value tracks = json::Value::array();
        for (const auto& entry : ctx.meta.list_all_with_paths()) {
            const BaseInfo& base = entry.second;
            json::Value record = base.to_json();
            tracks.push_back(record);
            ++result.tracks;

            // 封面：只带曲库 covers/ 下的实体文件（在线 URL / data: 原样留在 pic 里）
            if (base.pic.rfind("covers/", 0) == 0 && cover_names.insert(base.pic)) {
                const std::filesystem::path file = ctx.paths.root / base.pic;
                std::error_code ec;
                if (std::filesystem::is_regular_file(file, ec) && !ec) {
                    archive::ZipWriteItem item;
                    item.name = "library/" + base.pic;
                    item.path = file;
                    items.push_back(std::move(item));
                    ++result.covers;
                }
            }

        }
        archive::ZipWriteItem item;
        item.name = "library/tracks.json";
        item.data = tracks.dump(2);
        items.push_back(std::move(item));
    }

    // ---- 歌单 + 专辑
    if (selection.playlists) {
        json::Value list = json::Value::array();
        if (auto found = ctx.playlists.list(); found.ok()) {
            for (const Playlist& playlist : found.value()) {
                list.push_back(playlist.to_json());
                ++result.playlists;
            }
        }
        archive::ZipWriteItem item;
        item.name = "playlists/playlists.json";
        item.data = list.dump(2);
        items.push_back(std::move(item));

        json::Value albums = json::Value::array();
        if (auto found = ctx.albums.list(); found.ok()) {
            for (const Album& album : found.value()) {
                albums.push_back(album.to_json());
                ++result.albums;
            }
        }
        archive::ZipWriteItem album_item;
        album_item.name = "playlists/albums.json";
        album_item.data = albums.dump(2);
        items.push_back(std::move(album_item));
    }

    // ---- Cookie
    if (selection.cookies) {
        json::Value cookies = collect_cookies(ctx.paths, ctx.plugin_dirs, external_cookies);
        result.cookies = static_cast<int>(cookies.as_array().size());
        archive::ZipWriteItem item;
        item.name = "cookies/cookies.json";
        item.data = cookies.dump(2);
        items.push_back(std::move(item));
    }

    // ---- 设置
    if (selection.settings) {
        archive::ZipWriteItem item;
        item.name = "settings/settings.json";
        item.data = ctx.settings.values().to_json().dump(2);
        items.push_back(std::move(item));
        // 外观里的 bg_image 可能指向 /music/wallpaper/<name>（skins/wallpapers 下的文件）。
        // 只导出设置不带壁纸，换设备后背景就是一张 404。
        pack_skins(ctx.paths, false, true, &packed_names, &items, nullptr, nullptr);
        result.settings = true;
    }

    // ---- 皮肤：skins/ 下的 .rsk（自动备份，可能含视频壁纸）+ 壁纸文件
    if (selection.skins) {
        pack_skins(ctx.paths, true, true, &packed_names, &items, &result.skins, nullptr);
    }

    json::Value counts = json::Value::object();
    counts.set("tracks", static_cast<long long>(result.tracks));
    counts.set("covers", static_cast<long long>(result.covers));
    counts.set("playlists", static_cast<long long>(result.playlists));
    counts.set("albums", static_cast<long long>(result.albums));
    counts.set("cookies", static_cast<long long>(result.cookies));
    counts.set("skins", static_cast<long long>(result.skins));
    manifest.set("counts", counts);

    archive::ZipWriteItem manifest_item;
    manifest_item.name = kManifestName;
    manifest_item.data = manifest.dump(2);
    items.insert(items.begin(), std::move(manifest_item));

    std::error_code ec;
    std::filesystem::create_directories(ctx.paths.exports(), ec);
    const std::filesystem::path target = unique_export_path(ctx.paths.exports());
    std::string zip_error;
    if (!archive::write_zip(target, items, &zip_error)) {
        std::filesystem::remove(target, ec);
        return Result<BackupExportResult>::failure(ErrorCode::RequestFailed, "打包失败: " + zip_error);
    }
    const auto packed = std::filesystem::file_size(target, ec);
    result.file = path_to_utf8(target);
    result.name = target.filename().u8string();
    result.bytes = ec ? 0 : static_cast<long long>(packed);
    RM_LOG_INFO("backup", "已导出备份 " + result.name + "（曲目 " + std::to_string(result.tracks) +
                               "，封面 " + std::to_string(result.covers) + "，歌单 " +
                               std::to_string(result.playlists) + "，Cookie " +
                               std::to_string(result.cookies) + "）");
    return Result<BackupExportResult>::success(std::move(result));
}

// ---------------------------------------------------------------- 导入

Result<BackupImportResult> import_user_data(const BackupContext& ctx, const std::string& data, bool dry_run) {
    if (data.size() < 32) {
        return Result<BackupImportResult>::failure(ErrorCode::InvalidMetadata, "备份文件为空或已损坏");
    }
    // 先落临时 zip 再流式解压：一个包也可能几十 MB（封面多时），别整段留在内存里再解
    std::error_code ec;
    std::filesystem::create_directories(ctx.paths.tmp(), ec);
    // 同一秒内连点两次导入（预览 + 正式）不能撞同一个临时目录，用高精度计数区分
    const std::string unique = std::to_string(
        std::chrono::steady_clock::now().time_since_epoch().count());
    const std::filesystem::path work = ctx.paths.tmp() / ("backup_restore_" + now_stamp() + "-" + unique);
    std::filesystem::create_directories(work, ec);
    const std::filesystem::path zip_path = work / "package.zip";
    {
        std::ofstream out(zip_path, std::ios::binary | std::ios::trunc);
        if (!out) {
            return Result<BackupImportResult>::failure(ErrorCode::RequestFailed, "无法写入临时文件（磁盘已满？）");
        }
        out.write(data.data(), static_cast<std::streamsize>(data.size()));
        if (!out.good()) {
            return Result<BackupImportResult>::failure(ErrorCode::RequestFailed, "写入临时文件失败（磁盘已满？）");
        }
    }
    const auto cleanup = [&]() {
        std::error_code rm;
        std::filesystem::remove_all(work, rm);
    };

    const std::filesystem::path dest = work / "unpacked";
    const archive::ExtractResult extracted = archive::extract_zip_streamed(zip_path, dest);
    if (!extracted.ok()) {
        cleanup();
        return Result<BackupImportResult>::failure(ErrorCode::InvalidMetadata,
                                                   "备份包解压失败：" + extracted.error);
    }
    std::string manifest_text;
    if (!read_file(dest / kManifestName, &manifest_text)) {
        cleanup();
        return Result<BackupImportResult>::failure(ErrorCode::InvalidMetadata,
                                                   "不是 Rad Music 备份包（缺少 backup.json）");
    }
    const json::Value manifest = json::Value::parse(manifest_text);
    if (!manifest.is_object() || manifest.get_string("format") != kBackupFormat) {
        cleanup();
        return Result<BackupImportResult>::failure(ErrorCode::InvalidMetadata, "备份清单格式不正确");
    }
    const long long version = manifest.get_int("version", 0);
    if (version <= 0 || version > kBackupVersion) {
        cleanup();
        return Result<BackupImportResult>::failure(
            ErrorCode::UnsupportedVersion,
            "备份格式版本 " + std::to_string(version) + " 不受支持（当前最高 " +
                std::to_string(kBackupVersion) + "），请升级客户端");
    }

    BackupImportResult result;
    result.format = manifest.get_string("format");
    result.created_at = manifest.get_int("created_at", 0);
    result.manifest = manifest;
    if (const json::Value* parts = manifest.find("parts"); parts && parts->is_array()) {
        for (const json::Value& part : parts->as_array()) result.parts.push_back(part.as_string());
    }
    result.settings = std::find(result.parts.begin(), result.parts.end(), "settings") != result.parts.end();
    if (const json::Value* counts = manifest.find("counts"); counts && counts->is_object()) {
        result.tracks = static_cast<int>(counts->get_int("tracks", 0));
        result.covers = static_cast<int>(counts->get_int("covers", 0));
        result.playlists = static_cast<int>(counts->get_int("playlists", 0));
        result.albums = static_cast<int>(counts->get_int("albums", 0));
        result.cookies = static_cast<int>(counts->get_int("cookies", 0));
        result.skins = static_cast<int>(counts->get_int("skins", 0));
    }
    result.dry_run = dry_run;
    if (dry_run) {
        cleanup();
        return Result<BackupImportResult>::success(std::move(result));
    }
    // 真正的导入从 0 开始数：上面的计数只是清单里的「包里有多少」，不是「这次写进去多少」
    result.tracks = 0;
    result.tracks_skipped = 0;
    result.playlists = 0;
    result.playlists_skipped = 0;
    result.albums = 0;
    result.covers = 0;
    result.cookies = 0;
    result.skins = 0;
    result.settings = false;

    // ---- 曲库
    std::string tracks_text;
    if (read_file(dest / "library/tracks.json", &tracks_text)) {
        const json::Value tracks = json::Value::parse(tracks_text);
        if (tracks.is_array()) {
            for (const json::Value& record : tracks.as_array()) {
                BaseInfo base = BaseInfo::from_json(record);
                if (base.sha.empty() && base.item_id.empty()) {
                    ++result.tracks_skipped;
                    continue;
                }
                if (base.platform == "local") {
                    // 备份不含音频：同一台设备重装时 location 仍然有效就保留条目，
                    // 换了设备 / 文件被删就跳过（不然曲库里会多出一堆点了报错的死条目）。
                    if (base.location.empty()) {
                        ++result.tracks_skipped;
                        note(result, "跳过本地曲目（备份不含音频文件）：" + base.name);
                        continue;
                    }
                    std::filesystem::path file = std::filesystem::u8path(base.location);
                    if (file.is_relative()) file = ctx.paths.root / file;
                    std::error_code fec;
                    if (!std::filesystem::is_regular_file(file, fec) || fec) {
                        ++result.tracks_skipped;
                        note(result, "跳过本地曲目（找不到音频文件）：" + base.name);
                        continue;
                    }
                }
                auto stored = ctx.meta.put(base, ConflictPolicy::Skip);
                if (!stored.ok()) {
                    ++result.tracks_skipped;
                    note(result, "跳过曲目（" + stored.status().message + "）：" + base.name);
                    continue;
                }
                if (stored.value().action == WriteAction::Skipped) {
                    ++result.tracks_skipped;
                    continue;
                }
                ctx.index.upsert(stored.value().base, stored.value().path);
                ++result.tracks;
            }
        }
    }

    // ---- 封面
    const std::filesystem::path covers_src = dest / "library/covers";
    if (std::filesystem::is_directory(covers_src, ec)) {
        std::filesystem::create_directories(ctx.paths.covers(), ec);
        for (const auto& entry : std::filesystem::directory_iterator(covers_src, ec)) {
            if (ec) break;
            if (!entry.is_regular_file()) continue;
            const std::filesystem::path target = ctx.paths.covers() / entry.path().filename();
            std::error_code fec;
            if (std::filesystem::exists(target, fec)) continue;
            std::filesystem::copy_file(entry.path(), target, std::filesystem::copy_options::overwrite_existing, fec);
            if (!fec) ++result.covers;
        }
    }

    // ---- 歌单 / 专辑（同 id 已存在就跳过，保留目标设备上的版本）
    std::string playlists_text;
    if (read_file(dest / "playlists/playlists.json", &playlists_text)) {
        const json::Value list = json::Value::parse(playlists_text);
        if (list.is_array()) {
            std::filesystem::create_directories(ctx.paths.playlists(), ec);
            for (const json::Value& record : list.as_array()) {
                const Playlist playlist = Playlist::from_json(record);
                if (playlist.id.empty()) continue;
                const std::filesystem::path file = ctx.paths.playlist_file(playlist.id);
                std::error_code fec;
                if (std::filesystem::exists(file, fec)) {
                    ++result.playlists_skipped;
                    note(result, "歌单已存在，保留现有版本：" + playlist.name);
                    continue;
                }
                if (!write_file(ctx.paths.playlists(), file, record.dump(2))) {
                    note(result, "歌单写入失败：" + playlist.name);
                    continue;
                }
                ++result.playlists;
            }
        }
    }
    std::string albums_text;
    if (read_file(dest / "playlists/albums.json", &albums_text)) {
        const json::Value list = json::Value::parse(albums_text);
        if (list.is_array()) {
            std::filesystem::create_directories(ctx.paths.albums(), ec);
            for (const json::Value& record : list.as_array()) {
                const Album album = Album::from_json(record);
                if (album.id.empty()) continue;
                const std::filesystem::path file = ctx.paths.album_file(album.id);
                std::error_code fec;
                if (std::filesystem::exists(file, fec)) continue;
                if (!write_file(ctx.paths.albums(), file, record.dump(2))) continue;
                ++result.albums;
            }
        }
    }

    // ---- Cookie：写回文件，再让在线插件用 login_cookie 立刻生效（插件不支持就只落盘）
    std::string cookies_text;
    if (read_file(dest / "cookies/cookies.json", &cookies_text)) {
        const json::Value cookies = json::Value::parse(cookies_text);
        if (cookies.is_array()) {
            for (const json::Value& record : cookies.as_array()) {
                const std::string platform = record.get_string("platform");
                const std::string cookie = record.get_string("cookie");
                const std::string file_token = record.get_string("file");
                if (platform.empty() || cookie.empty()) continue;
                std::filesystem::path target;
                if (file_token.rfind("root:", 0) == 0) {
                    target = ctx.paths.root / file_token.substr(5);
                    std::error_code fec;
                    std::filesystem::create_directories(target.parent_path(), fec);
                    if (!write_file(target.parent_path(), target, cookie)) {
                        note(result, "Cookie 写入失败：" + platform);
                        continue;
                    }
                } else {
                    // plugin:<子目录>/cookie.txt：找有这个子目录的插件根，找不到就落到 <root>/plugins
                    std::string sub = file_token;
                    if (sub.rfind("plugin:", 0) == 0) sub = sub.substr(7);
                    const std::filesystem::path rel = std::filesystem::u8path(sub);
                    std::filesystem::path dir = ctx.paths.plugins() / rel.parent_path();
                    std::error_code fec;
                    if (!std::filesystem::exists(dir / "plugin.json", fec)) {
                        for (const auto& candidate : ctx.plugin_dirs) {
                            const std::filesystem::path probe = candidate / rel.parent_path();
                            std::error_code pec;
                            if (std::filesystem::exists(probe / "plugin.json", pec)) {
                                dir = probe;
                                break;
                            }
                        }
                    }
                    std::filesystem::create_directories(dir, fec);
                    target = dir / rel.filename();
                    if (!write_file(dir, target, cookie)) {
                        note(result, "Cookie 写入失败：" + platform);
                        continue;
                    }
                }
                // 插件进程会把 Cookie 缓存在内存里：写文件之外再让它自己收一次，导入后立刻生效。
                // 插件会顺手校验登录态（比如网易云会拒绝过期的 MUSIC_U）——失败只提示，不回滚文件：
                // 备份里的就是这份凭据，用户可能需要它原样恢复（例如换到另一台已登录的机器）。
                if (ctx.plugins != nullptr) {
                    if (auto source = ctx.plugins->source_for_platform(platform)) {
                        json::Value params = json::Value::object();
                        params.set("cookie", cookie);
                        auto applied = source->request("login_cookie", params);
                        if (!applied.ok()) {
                            note(result, "Cookie 已写入，但插件未接受（" + applied.status().message +
                                             "）：" + platform);
                        }
                    }
                }
                ++result.cookies;
            }
        }
    }

    // ---- 设置：按字段合并
    std::string settings_text;
    if (read_file(dest / "settings/settings.json", &settings_text)) {
        const json::Value settings = json::Value::parse(settings_text);
        if (settings.is_object()) {
            ctx.settings.values().merge_json(settings);
            ctx.settings.save();
            result.settings = true;
        }
    }

    // ---- 皮肤：skins/*.rsk + skins/wallpapers/*（缺什么补什么，同名保留本机版本）
    const std::filesystem::path skins_src = dest / "skins";
    if (std::filesystem::is_directory(skins_src, ec)) {
        for (const auto& file : list_files(skins_src)) {
            const std::filesystem::path rel = std::filesystem::relative(file, skins_src, ec);
            if (ec || rel.empty()) continue;
            const std::string name = rel.generic_u8string();
            const bool is_rsk = name.size() > 4 && name.compare(name.size() - 4, 4, ".rsk") == 0;
            const bool is_wallpaper = name.rfind("wallpapers/", 0) == 0;
            if (!is_rsk && !is_wallpaper) continue;

            const std::filesystem::path target = ctx.paths.root / "skins" / rel;
            std::error_code fec;
            std::filesystem::create_directories(target.parent_path(), fec);
            if (std::filesystem::exists(target, fec)) continue;   // 保留本机版本
            std::filesystem::copy_file(file, target, std::filesystem::copy_options::none, fec);
            if (fec) {
                note(result, "皮肤文件写入失败：" + name);
                continue;
            }
            if (is_rsk) ++result.skins;
        }
    }

    ctx.index.save();
    std::filesystem::remove(zip_path, ec);
    cleanup();
    RM_LOG_INFO("backup", "导入完成：曲目 " + std::to_string(result.tracks) + "（跳过 " +
                               std::to_string(result.tracks_skipped) + "），歌单 " +
                               std::to_string(result.playlists) + "，Cookie " +
                               std::to_string(result.cookies));
    return Result<BackupImportResult>::success(std::move(result));
}

}  // namespace radmusic
