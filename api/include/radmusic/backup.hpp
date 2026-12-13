// Rad music API - 用户数据备份 / 迁移（设置页「数据 → 备份与迁移」）
//
// 一个备份 = 一个 .rdmbak（普通 zip，stored）：
//   backup.json                清单：格式 / 版本 / 创建时间 / 含哪些类别 / 数量
//   library/tracks.json        曲库条目（base.json 里的元数据，不含播放状态）
//   library/covers/<name>      曲库封面（covers/ 下的文件）
//   playlists/playlists.json   自建歌单（含曲目引用）
//   playlists/albums.json      收藏专辑
//   cookies/cookies.json       各音源 Cookie（登录态，等同于凭据）
//   settings/settings.json     宿主设置（主题 / 语言 / 播放偏好 / 插件开关）
//   skins/*.rsk                皮肤自动备份（含视频壁纸的完整皮肤包）
//   skins/wallpapers/*         自定义外观 / 皮肤引用的动态壁纸文件
//
// 「音乐」只带曲目信息与封面，**不含音频文件**：整库音频动辄几 GB，塞进备份后
// 既传不上来（WebView 上传受内存与 512 MB 上限约束），也没必要 —— 音频迁移有专门的
// 「导出音频包（.rdm）」，那个包可以连同音频一起导入。
//
// 导入是「合并」而不是「覆盖」：曲库按 sha / (song,quality) 去重、歌单同 id 跳过、
// 封面只补缺失文件、设置按字段合并 —— 不会把目标设备上已有的数据冲掉。
#pragma once

#include <filesystem>
#include <string>
#include <vector>

#include "radmusic/collections.hpp"
#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/settings.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {

// 勾选的类别（前端复选框）
struct BackupSelection {
    bool library = false;     // 曲库：曲目信息 + 封面（不含音频）
    bool playlists = false;   // 歌单 + 专辑
    bool cookies = false;     // 各音源 Cookie
    bool settings = false;    // 宿主设置
    bool skins = false;       // 皮肤（skins/*.rsk）与动态壁纸文件

    bool any() const { return library || playlists || cookies || settings || skins; }
    std::vector<std::string> ids() const;   // ["library", ...]
};

// 导出所需的服务（都由 ApiDispatcher 持有）
struct BackupContext {
    const LibraryPaths& paths;
    MetaCache& meta;
    LibraryIndex& index;
    PlaylistStore& playlists;
    AlbumStore& albums;
    SettingsStore& settings;
    class PluginRegistry* plugins = nullptr;   // 导入 Cookie 后顺手调 login_cookie 让它立即生效
    std::vector<std::filesystem::path> plugin_dirs;   // 额外的插件目录（--plugin-dir）
};

// 导出结果（字段直接进 API 响应）
struct BackupExportResult {
    std::string file;    // 绝对路径
    std::string name;    // 文件名（下载时用 /music/share/download?name=）
    long long bytes = 0;
    int tracks = 0;
    int covers = 0;
    int playlists = 0;
    int albums = 0;
    int cookies = 0;
    int skins = 0;
    bool settings = false;
};

// 导出。external_cookies：壳程序（安卓）从 WebView 侧读到的 Cookie，
// [{platform, cookie}]；桌面端传空数组，函数会自己读插件目录里的 cookie.txt。
Result<BackupExportResult> export_user_data(const BackupContext& ctx, const BackupSelection& selection,
                                            const json::Value& external_cookies, const std::string& note);

// 导入结果
struct BackupImportResult {
    bool dry_run = false;
    std::string format;
    long long created_at = 0;
    std::vector<std::string> parts;
    int tracks = 0;
    int tracks_skipped = 0;
    int playlists = 0;
    int playlists_skipped = 0;
    int albums = 0;
    int covers = 0;
    int cookies = 0;
    int skins = 0;
    bool settings = false;
    json::Value manifest = json::Value::object();
    std::vector<std::string> messages;   // 逐条说明（跳过原因 / 失败项），最多 50 条
};

// 导入（data = .rdmbak 的原始字节）。dry_run = true 只解析清单与数量，不写任何文件。
Result<BackupImportResult> import_user_data(const BackupContext& ctx, const std::string& data, bool dry_run);

// 读取插件 Cookie 清单（导出用；也供 /music/backup/cookies 查询当前登录态）
json::Value collect_cookies(const LibraryPaths& paths,
                            const std::vector<std::filesystem::path>& plugin_dirs,
                            const json::Value& external_cookies);

}  // namespace radmusic
