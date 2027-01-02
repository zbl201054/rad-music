// Rad music API - HTTP/本地 API 层（对应 Readme.md 第 2 节「API 调用」）
//
// 设计与 2.1「调用形态」一致：本地库调用与 REST 语义完全相同，
// 本层只做「请求 → 领域模块 → {code, message, data}」的映射，不含网络实现。
#pragma once

#include <functional>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "radmusic/engine.hpp"
#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/listen_stats.hpp"
#include "radmusic/plugin.hpp"
#include "radmusic/search.hpp"
#include "radmusic/shell.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {

class CacheManager;      // cache.hpp
class DownloadManager;   // download.hpp
class DataMigrator;      // migrate.hpp（数据迁移）
class IdentifyService;   // identify.hpp（本地曲目联网识别）
class PlaylistStore;     // collections.hpp（v0.10）
class AlbumStore;        // collections.hpp（v0.10）
class MvStore;           // collections.hpp（v0.10）
class SettingsStore;     // settings.hpp（宿主设置）
class UpdateService;     // update.hpp（检查更新）
class DependencyManager; // dependency.hpp（插件运行依赖：Python 3）
class AccountStore;      // accounts.hpp（宿主账户系统：本地账户 / 插件账户 / 曲库权限）
class LanService;        // lan.hpp（局域网开放：独立端口、远程账号 / 权限 / 设备与访问记录、客户端连接）

// 导入服务接口（由 import 模块实现，见 import.hpp）
class ImportService {
public:
    virtual ~ImportService() = default;
    virtual Result<json::Value> scan(const json::Value& request) = 0;
    virtual Result<json::Value> run(const json::Value& request) = 0;
    virtual Result<json::Value> status(std::string_view import_id) = 0;
    virtual Result<json::Value> report(std::string_view import_id) = 0;
};

struct ApiRequest {
    std::string method = "GET";                                  // GET / POST / DELETE
    std::string path;                                            // 如 /music/load
    std::vector<std::pair<std::string, std::string>> query;      // 查询参数
    json::Value body = json::Value::object();
    std::vector<std::string> path_segments;                      // /music/download/{id} 的 id 等
    std::string account_token;                                   // 本地账户会话令牌（HTTP 层从请求头 / query 解析）
    // 局域网请求上下文（HTTP 层从对端地址与请求头解析；局域网远程接口鉴权用）
    std::string client_ip;                                       // 对端 IP
    std::string device_id;                                       // X-Rad-Device-Id（客户端持久设备标识）
    std::string device_name;                                     // X-Rad-Device-Name（展示名）
    std::string lan_token;                                       // X-Rad-Lan-Token / Authorization: Bearer / ?token=

    std::string query_value(std::string_view key, std::string def = std::string()) const;
    std::string segment(size_t index, std::string def = std::string()) const;
};

struct ApiResponse {
    ErrorCode code = ErrorCode::Ok;
    std::string message;
    json::Value data = json::Value::object();

    bool ok() const { return code == ErrorCode::Ok; }
    json::Value to_json() const;

    static ApiResponse success(json::Value data = json::Value::object());
    static ApiResponse failure(ErrorCode code, std::string message = std::string());
    static ApiResponse from_status(const Status& status);
};

// 调音（1.7 / 2.9）：宿主统一 DSP 链的参数与预设管理
struct EqBand {
    std::string type = "peak";     // peak / low_shelf / high_shelf
    double freq = 1000.0;
    double gain_db = 0.0;
    double q = 1.0;
};

struct EqState {
    bool enabled = false;
    std::string preset;
    double preamp_db = 0.0;
    std::vector<EqBand> bands;
    int latency_ms = 0;
    std::string engine = "builtin";

    json::Value to_json() const;
    static EqState from_json(const json::Value& v);
};

class ApiDispatcher {
public:
    ApiDispatcher(const LibraryPaths& paths, PluginRegistry& plugins, CoreEngine& engine,
                  MetaCache& meta, LibraryIndex& index);

    // 由宿主装配（未装配的接口返回 1011 request failed）
    void set_cache(CacheManager* cache) { cache_ = cache; }
    void set_downloads(DownloadManager* downloads) { downloads_ = downloads; }
    void set_importer(ImportService* importer) { importer_ = importer; }
    // 本地曲目联网识别（1.10 扩展；未装配时 /music/identify 返回 1011）
    void set_identifier(IdentifyService* identifier) { identifier_ = identifier; }
    // v0.10：歌单 / 专辑 / MV（未装配时对应接口返回 1011）
    void set_playlists(PlaylistStore* store) { playlists_ = store; }
    void set_albums(AlbumStore* store) { albums_ = store; }
    void set_mvs(MvStore* store) { mvs_ = store; }
    // 源优先级（2.5 规则 2 / 2.7）
    void set_source_priority(std::vector<std::string> priority) { source_priority_ = std::move(priority); }
    // 宿主设置存储（设置页：主题 / 音质偏好 / 视频源 / 插件启用状态）
    void set_settings(SettingsStore* settings) { settings_ = settings; }
    // 自定义合并（merge.hpp：POST /music/library/merge 等）
    void set_merge(MergeStore* store) { merge_ = store; }
    // 重启宿主自身（设置页「重启服务」/ 迁移后切换数据根使用）
    // new_root 为空 = 沿用当前数据根；非空 = 用新数据根重启
    void set_restart_callback(std::function<Status(const std::string& new_root)> callback) {
        restart_callback_ = std::move(callback);
    }
    // 关闭宿主自身（设置页「关闭服务」）：退出当前进程，不重新拉起
    void set_shutdown_callback(std::function<Status()> callback) {
        shutdown_callback_ = std::move(callback);
    }
    // 数据迁移（设置页「存储位置 / 迁移数据」）
    void set_migrator(DataMigrator* migrator) { migrator_ = migrator; }
    // 数据根持久化信息（由宿主注入）：config_path = 保存所选位置的文件，default_root = 内置默认根
    void set_data_location(std::string config_path, std::string default_root) {
        data_config_path_ = std::move(config_path);
        default_root_ = std::move(default_root);
    }
    // 检查更新（update.hpp：/music/update* 系列）
    void set_update(UpdateService* service) { update_ = service; }
    // 插件运行依赖（dependency.hpp：/music/dependencies 系列）
    void set_dependencies(DependencyManager* manager) { dependencies_ = manager; }
    // 宿主账户系统（accounts.hpp：/music/accounts 系列 + 全局鉴权与曲库权限门禁）
    void set_accounts(AccountStore* accounts) { accounts_ = accounts; }
    // 局域网开放服务（lan.hpp：/lan/v1 远程接口 + /music/lan 管理接口与客户端连接代理）
    void set_lan(LanService* lan) { lan_ = lan; }
    // 听歌统计跨设备同步（listen_stats.hpp：/music/listen-stats 读写 + /lan/v1/stats 远程同步）
    ListenStatsStore& listen_stats() { return listen_stats_; }

    // 外部插件目录（--plugin-dir），供 /music/plugins/{id}/panel 等定位面板文件
    void set_plugin_dirs(std::vector<std::filesystem::path> dirs) { plugin_dirs_ = std::move(dirs); }
    // .rdp 插件包安装器（宿主装配：停旧进程 → rdp::install → 重新注册 → 拉起）
    void set_plugin_installer(
        std::function<ApiResponse(const std::string& package_path, const std::string& password,
                                  bool allow_downgrade)> installer) {
        plugin_installer_ = std::move(installer);
    }

    // 事件（宿主可转发给 UI / SMTC）
    std::function<void(const PlayStatus&)> on_status;

    ApiResponse handle(const ApiRequest& request);
    // 便捷调用：解析 "GET /music/status?sha=xxx" 形式
    ApiResponse call(std::string_view method_and_path, const json::Value& body = json::Value::object());
    // HTTP 层在原始字节上传（绕过 JSON 路由）前调用：校验登录态与曲库权限
    ApiResponse authorize_upload(const std::string& token, bool library_write = true);
    // 把本机磁盘上的音频文件导入曲库（局域网远程下载完成后调用；不整文件读进内存）
    ApiResponse import_local_file(const std::string& abs_path, const std::string& filename);

    // 2.9 调音状态
    const EqState& eq() const { return eq_; }
    Status set_eq(const EqState& state);

    // 本地音乐（二进制，供 HTTP 层直接调用，不走 JSON 路由）：
    //  import_upload：把上传字节写入暂存并立即导入曲库（1.10）
    //  audio_path_for：把 sha 解析为可读取的音频文件绝对路径（供 HTTP 传输层发送）
    ApiResponse import_upload(std::string_view filename, const std::string& data);
    Result<std::string> audio_path_for(std::string_view sha) const;
    // 读取功能插件的面板文件内容（ui.panel），供 HTTP 层以 text/html 提供
    Result<std::string> plugin_panel_content(const std::string& id) const;
    // 插件图标（plugindefine.json 的 icon）：供 HTTP 层以二进制发送
    Result<std::string> plugin_icon_content(const std::string& id, std::string* mime) const;
    // 插件侧边栏图标（sidebar.icon 指向的包内文件，支持 svg / webp / png / jpg）
    Result<std::string> plugin_sidebar_icon_content(const std::string& id, std::string* mime) const;
    // .rdp 原始字节导入（HTTP /music/plugins/import 用）：写入 .incoming 后交给安装器
    ApiResponse plugin_import_upload(std::string_view filename, const std::string& data,
                                     const std::string& password, bool allow_downgrade = false);
    // 封面文件（covers/<hash>.<ext>）：供 HTTP 传输层直接发送，不做 JSON 路由
    Result<std::string> cover_path_for(std::string_view name) const;
    // 远程封面代理（GET /music/img?u=...）：把远程图片下载到内存并嗅探 MIME。
    // 前端直连 CDN 失败（防盗链 / 明文 HTTP 被拦 / UA 被拒）时改走这条同源路由。
    bool fetch_remote_image(const std::string& url, std::string* bytes, std::string* mime,
                            std::string* error);
    // v0.13：原始字节导入（.rdl 歌单 / .rdm 音频包 / 普通音频），由 HTTP 层在解析 JSON 之前调用
    // password：加密 .rdm 的密码（可为空；包是加密的又没有密码时会返回提示）
    ApiResponse share_import(std::string_view filename, const std::string& data,
                             const std::string& password = std::string());
    // v0.17：用户数据备份（.rdmbak）的原始字节导入；dry_run=true 只解析清单不落地
    ApiResponse backup_import(std::string_view filename, const std::string& data, bool dry_run);
    // 导出产物 <root>/exports/<name> 的绝对路径（供 HTTP 层以附件下载）
    Result<std::string> export_file_for(std::string_view name) const;
    // 皮肤自动备份：.rsk 原始字节落到 <root>/skins/（只保留最近若干份）
    ApiResponse skin_backup_upload(std::string_view filename, const std::string& data);
    // 取某份备份的绝对路径（供 HTTP 层还原时下载字节）
    Result<std::string> skin_backup_path_for(std::string_view name) const;
    // 动态壁纸（GIF / MP4）：体积远超 localStorage 配额，落到 <root>/skins/wallpapers/，
    // 由 HTTP 层通过 /music/wallpaper/<name> 以 Range 方式提供（<video> 循环 / 拖动需要 206）。
    // 返回 {url, name, kind, bytes}，url 直接写进 appearance.bg_image。
    ApiResponse wallpaper_upload(std::string_view filename, const std::string& data);
    // 解析壁纸文件名 → 绝对路径（供 HTTP 层发送），非法名/不存在返回错误
    Result<std::string> wallpaper_path_for(std::string_view name) const;
    // 删除某张动态壁纸（换图后清理旧文件）
    ApiResponse wallpaper_remove(std::string_view name);

private:
    ApiResponse h_load(const ApiRequest&);
    ApiResponse h_play(const ApiRequest&, std::string_view action);
    ApiResponse h_skin(const ApiRequest&);
    ApiResponse h_wallpaper(const ApiRequest&);
    // 多语言：导入的 .rlan 语言包落在 <root>/langs/，前端从这里读列表与包内容
    // （内置包是 web/langs/*.rlan 静态文件，不占数据目录；同名时这里的优先）
    ApiResponse h_langs(const ApiRequest&);
    ApiResponse h_status(const ApiRequest&);
    ApiResponse h_info(const ApiRequest&);
    ApiResponse h_verify(const ApiRequest&);
    ApiResponse h_search(const ApiRequest&);
    // POST /music/search/covers：给搜索结果里缺封面的曲目补海报
    // 请求 {items:[{platform,id,url?}]} → data.items[{platform,id,pic}]
    // 没有 url 时向插件要 get_pic，取到的远程图落 covers/<hash>.<ext>，返回相对路径
    ApiResponse h_search_covers(const ApiRequest&);
    ApiResponse h_request(const ApiRequest&);
    ApiResponse h_lyric(const ApiRequest&);
    ApiResponse h_quality(const ApiRequest&);
    ApiResponse h_cache(const ApiRequest&);
    ApiResponse h_download(const ApiRequest&);
    ApiResponse h_import(const ApiRequest&);
    ApiResponse h_identify(const ApiRequest&);
    ApiResponse h_library(const ApiRequest&);
    // 从曲库移除（DELETE /music/library/{sha}）：删除 metadata + 可选删除本地文件
    ApiResponse library_remove(const ApiRequest&);
    // 自定义合并：把被错误拆开的多条曲目归一到同一首歌（音质堆叠）
    ApiResponse library_merge(const ApiRequest&);
    ApiResponse library_unmerge(const ApiRequest&);
    ApiResponse library_merges(const ApiRequest&);
    // 封面补齐（POST /music/library/covers）：把曲库里缺封面 / 只有远程地址的条目
    // 落成 covers/<hash>.<ext> 并回写 base.json，前端进曲库页时静默分批调用
    ApiResponse library_covers(const ApiRequest&);
    ApiResponse h_eq(const ApiRequest&);
    ApiResponse h_dsp(const ApiRequest&);
    // v0.10：歌单 / 专辑 / MV / 日志
    ApiResponse h_playlist(const ApiRequest&);
    ApiResponse h_album(const ApiRequest&);
    ApiResponse h_mv(const ApiRequest&);
    ApiResponse h_logs(const ApiRequest&);
    // 设置页：插件管理与宿主设置
    ApiResponse h_plugins(const ApiRequest&);
    ApiResponse h_plugin_settings(const ApiRequest&);   // GET /music/plugins/{id}/settings
    ApiResponse h_settings(const ApiRequest&);
    // 重启宿主自身（POST /music/restart）
    ApiResponse h_restart(const ApiRequest&);
    // 关闭宿主自身（POST /music/shutdown）：退出进程，不重新拉起
    ApiResponse h_shutdown(const ApiRequest&);
    // 歌单 / 专辑搜索（GET/POST /music/{playlist|album}/search）
    ApiResponse h_playlist_search(const ApiRequest&);
    ApiResponse h_album_search(const ApiRequest&);
    // 导入外部音源歌单（POST /music/playlist/import）：链接/ID → 插件 get_playlist → 建库
    ApiResponse h_playlist_import(const ApiRequest&);
    // 设置页：数据管理（占用统计 / 清除全部数据）
    ApiResponse h_data(const ApiRequest&);
    // 在系统文件管理器中显示文件（POST /music/open-folder，见 shell.hpp）
    ApiResponse h_open_folder(const ApiRequest&);
    // 检查更新（update.hpp）：GET /music/update，POST /music/update/{check|download|apply}
    ApiResponse h_update(const ApiRequest&);
    // 插件运行依赖（dependency.hpp）：
    //   GET  /music/dependencies                 → 依赖状态（Python 3 是否就绪、安装进度）
    //   POST /music/dependencies/install         → 开始自动下载安装（body: {url?}）
    //   POST /music/dependencies/cancel          → 取消下载
    //   POST /music/dependencies/recheck         → 重新检测（手动安装后不需要重启）
    ApiResponse h_dependencies(const ApiRequest&);
    // 宿主账户系统（accounts.hpp）：
    //   GET  /music/accounts/status                       （公开）是否需要注册 / 登录
    //   POST /music/accounts/register|login|logout        注册 / 登录 / 退出
    //   GET  /music/accounts                              本地账户 + 当前账户 + 曲库权限总览
    //   POST /music/accounts/{create|update|password|delete|settings}
    //   GET  /music/accounts/plugins                      当前账户可见的插件账户 + 插件账号能力
    //   POST /music/accounts/plugins/{login-cookie|qr-start|qr-check}
    //   POST /music/accounts/plugins/{id}/{activate|check|update|access|logout}
    //   DELETE /music/accounts/plugins/{id}
    //   GET/POST /music/accounts/library                  曲库归属与开放范围
    ApiResponse h_accounts(const ApiRequest&);
    // v0.13 歌单分享 / 曲库导出（share.hpp）：
    //   GET  /music/share/playlist?id=  → .rdl 内容
    //   POST /music/share/export        → 导出音频文件或 .rdm 音频包
    ApiResponse h_share(const ApiRequest&);
    // 用户数据备份 / 迁移（backup.hpp）：
    //   POST /music/backup/export  {parts:[library|playlists|cookies|settings], cookies?, note?}
    //   POST /music/backup/import  原始 .rdmbak 字节（?dry_run=1 只预览）
    ApiResponse h_backup(const ApiRequest&);
    // 格式转换（ffmpeg 功能插件）：
    //   GET  /music/convert/status   → 插件状态（ffmpeg 是否就绪、当前任务进度）
    //   GET  /music/convert/formats  → 可选输出格式与默认参数
    //   POST /music/convert/install  → 自动下载 / 解压 ffmpeg
    //   POST /music/convert/start    → {tracks:[{sha,...}], format, bitrate, ...} 曲目 sha → 绝对路径后交给插件
    //   POST /music/convert/cancel   → 取消当前批次
    ApiResponse h_convert(const ApiRequest&);
    // 局域网开放（lan.hpp）：
    //   /lan/v1/*         远程接口（局域网端口；令牌鉴权 + 账号访问范围）
    //   /music/lan/*      本机管理接口（配置 / 设备 / 记录 / 账号权限 / 客户端连接代理）
    ApiResponse h_lan_public(const ApiRequest& request);
    ApiResponse h_lan(const ApiRequest& request);
    // 听歌统计跨设备同步（listen_stats.hpp）：
    //   GET  /music/listen-stats            合并后的全量状态（本机直连）
    //   POST /music/listen-stats/sync       提交本机脏数据 → 返回合并后状态（本机直连）
    //   POST /music/listen-stats/clear      清空服务端统计
    //   /lan/v1/stats[/sync]                远程（局域网令牌鉴权）
    //   /music/lan/client/stats[/sync]      客户端代理 → 远程主机的 /lan/v1/stats
    ApiResponse h_listen_stats(const ApiRequest& request);
    // 原始字节导入（.rdl / .rdm / 普通音频），由 HTTP 层在解析 JSON 之前直接调用

    const LibraryPaths& paths_;
    PluginRegistry& plugins_;
    CoreEngine& engine_;
    MetaCache& meta_;
    LibraryIndex& index_;

    CacheManager* cache_ = nullptr;
    DownloadManager* downloads_ = nullptr;
    ImportService* importer_ = nullptr;
    IdentifyService* identifier_ = nullptr;
    PlaylistStore* playlists_ = nullptr;
    AlbumStore* albums_ = nullptr;
    MvStore* mvs_ = nullptr;
    SettingsStore* settings_ = nullptr;
    MergeStore* merge_ = nullptr;
    DataMigrator* migrator_ = nullptr;
    UpdateService* update_ = nullptr;
    DependencyManager* dependencies_ = nullptr;
    AccountStore* accounts_ = nullptr;
    LanService* lan_ = nullptr;
    // 听歌统计跨设备同步存储：<数据根>/listen-stats.json（单线程访问）
    ListenStatsStore listen_stats_;
    // 搜索补海报的内存备忘（platform|id → covers/ 相对路径）：同一首歌不重复下载
    std::map<std::string, std::string> search_cover_memo_;
    std::string data_config_path_;   // 保存所选数据根的文件（宿主注入）
    std::string default_root_;       // 内置默认数据根（宿主注入）
    std::function<Status(const std::string& new_root)> restart_callback_;   // 由宿主注入：触发 radmusic_server 重启
    std::function<Status()> shutdown_callback_;                             // 由宿主注入：触发 radmusic_server 退出

    std::vector<std::string> source_priority_;
    EqState eq_;
    std::vector<std::filesystem::path> plugin_dirs_;   // --plugin-dir 列表（定位插件面板文件）
    std::function<ApiResponse(const std::string& package_path, const std::string& password, bool allow_downgrade)>
        plugin_installer_;   // 由宿主注入：.rdp 安装（含停旧进程 / 重新注册 / 拉起）
    unsigned long long image_seq_ = 0;                 // 远程图片代理的临时文件名序号（单线程递增）
};

}  // namespace radmusic
