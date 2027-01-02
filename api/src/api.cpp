#include "radmusic/api.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <initializer_list>
#include <map>
#include <system_error>
#include <vector>

#include "radmusic/accounts.hpp"
#include "radmusic/cache.hpp"
#include "radmusic/backup.hpp"
#include "radmusic/collections.hpp"
#include "radmusic/crypto.hpp"
#include "radmusic/dependency.hpp"
#include "radmusic/decrypt.hpp"
#include "radmusic/download.hpp"
#include "radmusic/groupkey.hpp"
#include "radmusic/httpclient.hpp"
#include "radmusic/identify.hpp"
#include "radmusic/lan.hpp"
#include "radmusic/log.hpp"
#include "radmusic/merge.hpp"
#include "radmusic/migrate.hpp"
#include "radmusic/remote_source.hpp"
#include "radmusic/settings.hpp"
#include "radmusic/share.hpp"
#include "radmusic/update.hpp"
#include "radmusic/version.hpp"

namespace radmusic {
namespace {

std::vector<std::string> split_path(std::string_view path) {
    std::vector<std::string> out;
    size_t i = 0;
    while (i < path.size()) {
        while (i < path.size() && path[i] == '/') ++i;
        const size_t start = i;
        while (i < path.size() && path[i] != '/') ++i;
        if (i > start) out.emplace_back(path.substr(start, i - start));
    }
    return out;
}

std::vector<std::string> string_array(const json::Value& v, std::string_view key) {
    std::vector<std::string> out;
    const json::Value* arr = v.find(key);
    if (!arr || !arr->is_array()) return out;
    for (const auto& item : arr->as_array()) out.push_back(item.as_string());
    return out;
}

json::Value track_to_json(const LoadedTrack& track) {
    json::Value v = json::Value::object();
    v.set("base", track.base.to_json());
    v.set("play_path", track.play_path);
    v.set("decrypted", track.decrypted);
    v.set("sha_warning", track.sha_warning);
    v.set("song_key", track.meta_path.song_key);
    v.set("quality_key", track.meta_path.quality_key);
    v.set("lyric_lines", static_cast<long long>(track.lyric.lines.size()));
    return v;
}

// ---------------- 本地曲库搜索（2.5：sources 可包含 local） ----------------
std::string ascii_lower_ascii(std::string_view text) {
    std::string out;
    out.reserve(text.size());
    for (unsigned char c : text) {
        out.push_back(static_cast<char>((c >= 'A' && c <= 'Z') ? c - 'A' + 'a' : c));
    }
    return out;
}

bool text_hits(const std::string& value, const std::string& needle) {
    if (value.empty()) return false;
    return ascii_lower_ascii(value).find(needle) != std::string::npos;
}

// 在曲库缓存中按 歌名 / 歌手 / 专辑 / sha 做包含匹配；只返回本地文件（platform=local）
std::vector<SourceEntry> local_search_entries(const MetaCache& meta, const std::string& keyword) {
    std::vector<SourceEntry> out;
    const std::string needle = ascii_lower_ascii(keyword);
    if (needle.empty()) return out;
    for (const auto& entry : meta.list_all_with_paths()) {
        const BaseInfo& base = entry.second;
        if (base.platform != "local") continue;
        if (!text_hits(base.name, needle) && !text_hits(base.author, needle) &&
            !text_hits(base.album, needle) && !text_hits(base.sha, needle)) {
            continue;
        }
        SourceEntry item;
        item.platform = "local";
        item.item_id = base.sha;
        item.available = true;
        item.base = base;
        item.base.item_id = base.sha;
        item.quality = base.quality;
        if (base.quality.is_known() || !base.quality.quality_id.empty()) {
            item.qualities.push_back(base.quality);
        }
        item.location = base.location;
        out.push_back(std::move(item));
        if (out.size() >= 500) break;   // 防御：本地曲库过大时限制单次候选量
    }
    return out;
}

}  // namespace

// ---------------------------------------------------------------- ApiRequest / ApiResponse

std::string ApiRequest::query_value(std::string_view key, std::string def) const {
    for (const auto& kv : query) {
        if (kv.first == key) return kv.second;
    }
    return def;
}

std::string ApiRequest::segment(size_t index, std::string def) const {
    if (index < path_segments.size()) return path_segments[index];
    return def;
}

json::Value ApiResponse::to_json() const {
    json::Value v = json::Value::object();
    v.set("code", static_cast<long long>(static_cast<int>(code)));
    v.set("message", message.empty() ? std::string(error_id(code)) : message);
    v.set("data", data);
    return v;
}

ApiResponse ApiResponse::success(json::Value data_value) {
    ApiResponse r;
    r.code = ErrorCode::Ok;
    r.message = "ok";
    r.data = std::move(data_value);
    return r;
}

ApiResponse ApiResponse::failure(ErrorCode code_value, std::string message_value) {
    ApiResponse r;
    r.code = code_value;
    r.message = message_value.empty() ? std::string(error_id(code_value)) : std::move(message_value);
    return r;
}

ApiResponse ApiResponse::from_status(const Status& status) {
    if (status.ok()) return success();
    return failure(status.code, status.message);
}

// ---------------------------------------------------------------- 调音状态

json::Value EqState::to_json() const {
    json::Value v = json::Value::object();
    v.set("enabled", enabled);
    if (!preset.empty()) v.set("preset", preset);
    v.set("preamp_db", preamp_db);
    json::Value bands_json = json::Value::array();
    for (const auto& band : bands) {
        json::Value b = json::Value::object();
        b.set("type", band.type);
        b.set("freq", band.freq);
        b.set("gain", band.gain_db);
        b.set("q", band.q);
        bands_json.push_back(b);
    }
    v.set("bands", bands_json);
    v.set("latency_ms", static_cast<long long>(latency_ms));
    v.set("engine", engine);
    return v;
}

EqState EqState::from_json(const json::Value& v) {
    EqState state;
    if (!v.is_object()) return state;
    state.enabled = v.get_bool("enabled", false);
    state.preset = v.get_string("preset");
    state.preamp_db = v.get_double("preamp_db", 0.0);
    if (const json::Value* bands = v.find("bands"); bands && bands->is_array()) {
        for (const auto& b : bands->as_array()) {
            EqBand band;
            band.type = b.get_string("type", "peak");
            band.freq = b.get_double("freq", 1000.0);
            band.gain_db = b.get_double("gain", 0.0);
            band.q = b.get_double("q", 1.0);
            state.bands.push_back(band);
        }
    }
    state.latency_ms = static_cast<int>(v.get_int("latency_ms", 0));
    state.engine = v.get_string("engine", "builtin");
    return state;
}

// ---------------------------------------------------------------- ApiDispatcher

ApiDispatcher::ApiDispatcher(const LibraryPaths& paths, PluginRegistry& plugins, CoreEngine& engine,
                             MetaCache& meta, LibraryIndex& index)
    : paths_(paths), plugins_(plugins), engine_(engine), meta_(meta), index_(index),
      listen_stats_(paths.root / "listen-stats.json") {
    (void)listen_stats_.load();   // 文件缺失 / 损坏时从空状态开始，不阻断启动
}

Status ApiDispatcher::set_eq(const EqState& state) {
    eq_ = state;
    if (!state.preset.empty()) {
        const auto dir = paths_.presets() / "eq";
        auto written = write_text_file_atomic(dir, dir / (state.preset + ".json"), state.to_json().dump(2));
        if (!written.ok()) return written;
    }
    return Status::success();
}

ApiResponse ApiDispatcher::handle(const ApiRequest& request_in) {
    ApiRequest request = request_in;
    if (request.path_segments.empty()) request.path_segments = split_path(request.path);
    const std::string path = request.path;
    const std::vector<std::string>& seg = request.path_segments;
    // /lan/v1/...：局域网远程接口（局域网独立端口；令牌鉴权 + 账号访问范围，不走本机账户门禁）
    if (!seg.empty() && seg[0] == "lan") return h_lan_public(request);
    // /music/<group>[/<rest>...]
    if (seg.size() < 2 || seg[0] != "music") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知路径: " + path);
    }
    const std::string& group = seg[1];

    // ---- 本地账户鉴权 + 曲库访问权门禁（accounts 路由自行处理登录态） ----
    // shutdown 豁免：桌面壳关窗时用 POST /music/shutdown 优雅退出，它是原生代码发的请求，
    // 不带任何账户令牌；登录锁开启后若被门禁拦下，优雅关闭永远失败，只能等超时被强杀
    // （插件的收尾通知全部跳过）。服务只监听 127.0.0.1，且 shutdown 需要
    // {"confirm":"SHUTDOWN"} 确认短语，这里豁免是安全的。
    if (accounts_ != nullptr && group != "accounts" && group != "shutdown") {
        if (!accounts_->initialized()) {
            return ApiResponse::failure(ErrorCode::Unauthorized,
                                        "尚未注册本地账户，请先完成首次注册并设置密码");
        }
        std::string active_account;
        if (accounts_->require_login()) {
            auto resolved = accounts_->resolve_session(request.account_token);
            if (!resolved.has_value()) {
                return ApiResponse::failure(ErrorCode::Unauthorized, "未登录或会话已过期，请重新登录");
            }
            active_account = *resolved;
        } else {
            active_account = accounts_->context_account();
            if (active_account.empty() || !accounts_->account_exists(active_account)) {
                active_account = accounts_->owner_account_id();
            }
        }
        accounts_->set_context_account(active_account);
        static const char* const kLibraryGroups[] = {
            "library", "playlist", "album", "mv", "import", "identify", "download",
            "share", "backup", "convert",
        };
        bool touches_library = false;
        for (const char* name : kLibraryGroups) {
            if (group == name) {
                touches_library = true;
                break;
            }
        }
        if (touches_library && accounts_->library_access_level(active_account) == "none") {
            return ApiResponse::failure(ErrorCode::PermissionDenied,
                                        "曲库未向当前账户开放，请让曲库所有者在 设置 → 账号 → 曲库权限 中开放");
        }
    }

    if (group == "accounts") return h_accounts(request);
    if (group == "lan") return h_lan(request);
    if (group == "load") return h_load(request);
    if (group == "start") return h_play(request, "start");
    if (group == "pause") return h_play(request, "pause");
    if (group == "resume") return h_play(request, "resume");
    if (group == "stop") return h_play(request, "stop");
    if (group == "seek") return h_play(request, "seek");
    if (group == "status") return h_status(request);
    if (group == "info") return h_info(request);
    if (group == "verify") return h_verify(request);
    if (group == "search") {
        // /music/search/covers：搜索结果缺封面时补海报（不参与搜索主链路，按行懒加载）
        if (seg.size() >= 3 && seg[2] == "covers") return h_search_covers(request);
        return h_search(request);
    }
    if (group == "request") return h_request(request);
    if (group == "lyric") return h_lyric(request);
    if (group == "quality") return h_quality(request);
    if (group == "cache") return h_cache(request);
    if (group == "download") return h_download(request);
    if (group == "import") return h_import(request);
    if (group == "identify") return h_identify(request);
    if (group == "library") return h_library(request);
    if (group == "eq") return h_eq(request);
    if (group == "dsp") return h_dsp(request);
    // v0.10：歌单 / 专辑 / MV。playlist/album 都先看第二段是不是「search」，
    // 再走 id-based 路由，否则 /music/album/search 会被当成「专辑 id=search」。
    if (group == "playlist") {
        const std::string action = request.segment(2);
        if (action == "search") return h_playlist_search(request);
        if (action == "import") return h_playlist_import(request);
        return h_playlist(request);
    }
    if (group == "album") {
        const std::string action = request.segment(2);
        if (action == "search") return h_album_search(request);
        return h_album(request);
    }
    if (group == "mv") return h_mv(request);
    if (group == "logs") return h_logs(request);
    // 设置页扩展
    if (group == "plugins" || group == "plugin") return h_plugins(request);
    if (group == "settings") return h_settings(request);
    if (group == "data") return h_data(request);
    if (group == "restart") return h_restart(request);
    if (group == "shutdown") return h_shutdown(request);
    // 检查更新（GET /music/update，POST /music/update/{check|download|apply}）
    if (group == "update") return h_update(request);
    // 插件运行依赖（GET /music/dependencies，POST /music/dependencies/{install|cancel|recheck}）
    if (group == "dependencies" || group == "deps") return h_dependencies(request);
    // 「打开所在文件夹」：下载完成后在资源管理器里定位文件
    if (group == "open-folder" || group == "openfolder" || group == "reveal") return h_open_folder(request);
    // 歌单分享 / 曲库导出导入（v0.13）
    if (group == "share") return h_share(request);
    // 用户数据备份 / 迁移（书签式导出 + 合并导入）
    if (group == "backup") return h_backup(request);
    // 皮肤自动备份（.rsk 落盘 / 列表 / 还原 / 删除）
    if (group == "skin") return h_skin(request);
    // 动态壁纸（GIF / MP4）：删除等 JSON 操作；上传与读取在 http 层按原始字节处理
    if (group == "wallpaper") return h_wallpaper(request);
    // 多语言语言包（.rlan）：列表 / 读取 / 导入 / 删除
    if (group == "langs" || group == "language") return h_langs(request);
    // 格式转换（ffmpeg 功能插件）
    if (group == "convert" || group == "transcode") return h_convert(request);
    // 听歌统计跨设备同步（手机端连接电脑端后共用一份听歌报告）
    if (group == "listen-stats" || group == "listenstats") return h_listen_stats(request);

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知接口: " + path);
}

ApiResponse ApiDispatcher::call(std::string_view method_and_path, const json::Value& body) {
    ApiRequest request;
    const size_t space = method_and_path.find(' ');
    std::string target(method_and_path);
    if (space != std::string_view::npos) {
        request.method = std::string(method_and_path.substr(0, space));
        target = std::string(method_and_path.substr(space + 1));
    }
    const size_t qmark = target.find('?');
    if (qmark != std::string::npos) {
        const std::string query_string = target.substr(qmark + 1);
        target = target.substr(0, qmark);
        size_t i = 0;
        while (i < query_string.size()) {
            const size_t amp = query_string.find('&', i);
            const std::string pair = query_string.substr(i, amp == std::string::npos ? std::string::npos : amp - i);
            const size_t eq = pair.find('=');
            if (eq == std::string::npos) {
                request.query.emplace_back(pair, std::string());
            } else {
                request.query.emplace_back(pair.substr(0, eq), pair.substr(eq + 1));
            }
            if (amp == std::string::npos) break;
            i = amp + 1;
        }
    }
    request.path = target;
    request.path_segments = split_path(target);
    request.body = body;
    return handle(request);
}

ApiResponse ApiDispatcher::h_load(const ApiRequest& request) {
    std::string key = request.body.get_string("meta");
    if (key.empty()) key = request.body.get_string("sha");
    if (key.empty()) {
        const std::string platform = request.body.get_string("platform");
        const std::string item_id = request.body.get_string("id");
        if (!platform.empty() && !item_id.empty()) key = "online:" + platform + ":" + item_id;
    }
    if (key.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 meta/sha 或 platform+id");

    const std::string password = request.body.get_string("password");
    auto loaded = engine_.load(key, password);
    if (!loaded.ok()) return ApiResponse::from_status(loaded.status());

    engine_.meta_cache();   // 缓存已在 engine 内写入
    if (auto path = meta_.find_by_sha(loaded.value().base.sha); path.has_value()) {
        // 同槽位被新版本覆写后，旧 sha 的索引条目已失效（如另一在线版本的占位记录）
        for (const auto& entry : index_.all()) {
            const std::string entry_sha = entry.get_string("sha");
            if (entry_sha.empty() || entry_sha == loaded.value().base.sha) continue;
            if (entry.get_string("song_key") == path->song_key &&
                entry.get_string("quality_key") == path->quality_key) {
                index_.remove_by_sha(entry_sha);
            }
        }
        index_.upsert(loaded.value().base, *path);
        index_.save();
    }
    return ApiResponse::success(track_to_json(loaded.value()));
}

ApiResponse ApiDispatcher::h_play(const ApiRequest& request, std::string_view action) {
    Status status = Status::success();
    if (action == "start") {
        status = engine_.start();
    } else if (action == "pause") {
        status = engine_.pause();
    } else if (action == "resume") {
        status = engine_.resume();
    } else if (action == "stop") {
        status = engine_.stop();
    } else if (action == "seek") {
        double seconds = request.body.get_double("seconds", request.body.get_double("position", -1.0));
        if (seconds < 0.0) {
            const std::string q = request.query_value("seconds");
            if (!q.empty()) seconds = std::atof(q.c_str());
        }
        if (seconds < 0.0) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 seconds");
        status = engine_.seek(seconds);
    }
    if (!status.ok()) return ApiResponse::from_status(status);
    const PlayStatus play = engine_.status();
    if (on_status) on_status(play);
    return ApiResponse::success(play.to_json());
}

ApiResponse ApiDispatcher::h_status(const ApiRequest&) {
    return ApiResponse::success(engine_.status().to_json());
}

ApiResponse ApiDispatcher::h_info(const ApiRequest& request) {
    const std::string sha = request.query_value("sha", request.body.get_string("sha"));
    auto path = meta_.find_by_sha(sha);
    if (!path.has_value()) return ApiResponse::failure(ErrorCode::FileNotFound, "缓存中没有该 sha 的 base.json");
    auto base = meta_.read(*path);
    if (!base.ok()) return ApiResponse::from_status(base.status());
    json::Value data = json::Value::object();
    data.set("base", base.value().to_json());
    data.set("song_key", path->song_key);
    data.set("quality_key", path->quality_key);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_verify(const ApiRequest& request) {
    const std::string sha = request.body.get_string("sha", request.query_value("sha"));
    const std::string password = request.body.get_string("password");
    if (sha.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 sha");
    Decryptor decryptor(paths_);
    auto sec = decryptor.load_sec(sha);
    if (!sec.ok()) return ApiResponse::from_status(sec.status());
    Status verified = decryptor.verify_password(sec.value(), password);
    if (!verified.ok()) return ApiResponse::from_status(verified);
    json::Value data = json::Value::object();
    data.set("valid", true);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_search(const ApiRequest& request) {
    SearchRequest search;
    search.keyword = request.body.get_string("keyword", request.query_value("keyword"));
    if (search.keyword.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 keyword");
    search.sources = string_array(request.body, "sources");
    if (search.sources.empty()) {
        const std::string single = request.query_value("sources");
        if (!single.empty()) search.sources.push_back(single);
    }
    search.type = request.body.get_string("type", "song");
    search.page = static_cast<int>(request.body.get_int("page", 1));
    search.page_size = static_cast<int>(request.body.get_int("page_size", 20));
    search.timeout_ms = static_cast<int>(request.body.get_int("timeout_ms", 5000));
    search.strategy = request.body.get_string("strategy", "fanout");
    search.fold = request.body.get_bool("fold", true);

    // 筛选与排序（v0.11）：在服务端过滤更准确，避免分页把结果切碎
    search.quality_min = request.body.get_string("quality_min", request.query_value("quality_min"));
    search.duration_min = static_cast<int>(request.body.get_int("duration_min", 0));
    search.duration_max = static_cast<int>(request.body.get_int("duration_max", 0));
    search.available_only = request.body.get_bool("available_only", false);
    search.sort = request.body.get_string("sort", "relevance");

    // sources 为空 = 全部已启用的源；本地曲库始终作为宿主的 "local" 源参与
    bool want_local = search.sources.empty();
    for (const std::string& platform : search.sources) {
        if (platform == "local") {
            want_local = true;
            break;
        }
    }
    std::vector<SourceEntry> local_entries;
    const bool song_type = search.type.empty() || search.type == "song";
    if (want_local && song_type) local_entries = local_search_entries(meta_, search.keyword);

    auto sources = plugins_.enabled_sources();
    auto result = execute_search(search, sources, source_priority_, local_entries,
                                 want_local ? std::string("local") : std::string());
    if (!result.ok()) return ApiResponse::from_status(result.status());
    return ApiResponse::success(result.value().to_json());
}

namespace {

bool is_http_url(const std::string& value) {
    return value.rfind("http://", 0) == 0 || value.rfind("https://", 0) == 0;
}

}  // namespace

// 搜索结果补海报：前端只为「没有封面」的行发请求，一次最多 24 条。
// 每条：有 url 就直接下载；没有就向插件要 get_pic，再落 covers/<hash>.<ext>。
// 下载成功返回相对路径（走 /music/cover/ 路由），失败退回远程地址，不让行变空白。
ApiResponse ApiDispatcher::h_search_covers(const ApiRequest& request) {
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/search/covers");
    }
    const json::Value* items = request.body.find("items");
    if (items == nullptr || !items->is_array()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "items 必须是数组");
    }
    constexpr size_t kMaxCovers = 24;   // 单线程宿主：一批下太多会把响应拖长
    // 没有现成 url 时向插件要 get_pic（和 /music/request 同一条链路），拿到远程封面地址
    const auto plugin_cover_url = [this](const std::string& platform, const std::string& item_id,
                                         const std::string& size) -> std::string {
        if (!plugins_.check_capability(platform, "get_pic").ok()) return std::string();
        auto plugin = plugins_.source_for_platform(platform);
        if (!plugin) return std::string();
        json::Value params = json::Value::object();
        params.set("id", item_id);
        params.set("item_id", item_id);
        if (!size.empty()) params.set("size", size);
        auto reply = plugin->request("get_pic", params);
        if (!reply.ok()) return std::string();
        const json::Value& value = reply.value();
        if (value.is_object()) return value.get_string("url", value.get_string("pic"));
        if (value.is_string()) return value.as_string();
        return std::string();
    };
    json::Value out = json::Value::array();
    size_t handled = 0;
    size_t local_lookups = 0;   // 本地行要联网匹配，单次请求最多补几条
    constexpr size_t kMaxLocalLookups = 4;
    for (const json::Value& raw : items->as_array()) {
        if (handled >= kMaxCovers) break;
        if (!raw.is_object()) continue;
        const std::string platform = raw.get_string("platform");
        std::string item_id = raw.get_string("id");
        if (item_id.empty()) item_id = raw.get_string("item_id");
        if (platform.empty() || item_id.empty()) continue;
        const std::string title = raw.get_string("title");
        const std::string artist = raw.get_string("artist");
        // 本地条目没有在线 id：按歌名 + 歌手去音源里找一张封面（只读，不写回元数据）
        const bool is_local = platform == "local";
        if (is_local && (title.empty() || identifier_ == nullptr)) continue;
        const std::string memo_key = is_local
            ? "local|" + ascii_lower_ascii(title) + "|" + ascii_lower_ascii(artist)
            : platform + "|" + item_id;
        std::string pic;
        const auto memo = search_cover_memo_.find(memo_key);
        if (memo != search_cover_memo_.end()) {
            pic = memo->second;   // 本次运行已补过，直接复用（空串也记，避免反复联网）
        } else if (is_local) {
            if (local_lookups >= kMaxLocalLookups) continue;   // 留给下一批，别把响应拖长
            ++local_lookups;
            pic = identifier_->find_cover_for(title, artist,
                                             static_cast<int>(raw.get_int("duration", 0)));
            search_cover_memo_[memo_key] = pic;
        } else {
            std::string url = raw.get_string("url");
            if (url.empty()) url = plugin_cover_url(platform, item_id, raw.get_string("size"));
            if (!url.empty()) {
                // 远程图落盘成 covers/<hash>.<ext>（下载失败就退回远程地址，行不至于空白）
                pic = is_http_url(url) && identifier_ != nullptr
                          ? identifier_->cache_cover_from_url(url)
                          : url;
                if (pic.empty()) pic = url;
            }
            search_cover_memo_[memo_key] = pic;
        }
        if (pic.empty()) continue;
        json::Value item = json::Value::object();
        item.set("platform", platform);
        item.set("id", item_id);
        item.set("pic", pic);
        out.push_back(item);
        ++handled;
    }
    // 备忘只做本次运行的去重，别无限涨（几千首之后整体清空重建，代价可忽略）
    if (search_cover_memo_.size() > 4000) search_cover_memo_.clear();
    json::Value data = json::Value::object();
    data.set("items", out);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_request(const ApiRequest& request) {
    const std::string source = request.body.get_string("source");
    const std::string op = request.body.get_string("op");
    if (source.empty() || op.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 source 或 op");
    }
    Status capable = plugins_.check_capability(source, op);
    if (!capable.ok()) return ApiResponse::from_status(capable);

    auto plugin = plugins_.source_for_platform(source);
    if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + source);

    const json::Value* params = request.body.find("params");
    json::Value empty = json::Value::object();
    json::Value forwarded = params ? *params : empty;
    // 宿主托管账号：把当前本地账户可用的插件凭据注入到 _host_account（远程插件在 remote_source 也会再补一次，幂等）
    if (AccountStore* store = account_store(); store != nullptr) {
        forwarded = store->augment_plugin_params(plugin->manifest().id, op, forwarded);
    }
    auto result = plugin->request(op, forwarded);
    if (!result.ok()) return ApiResponse::from_status(result.status());

    json::Value value = result.value();
    // 宿主托管模式：插件回传的 login_* 凭据只交给宿主账户模块落库，绝不下发前端
    if (value.is_object() && value.contains("credential")) value.erase("credential");
    json::Value data = json::Value::object();
    data.set("source", source);
    data.set("op", op);
    data.set("result", value);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_lyric(const ApiRequest& request) {
    const std::string sha = request.query_value("sha", request.body.get_string("sha"));
    std::optional<BaseInfo> base;
    if (!sha.empty()) {
        if (auto path = meta_.find_by_sha(sha); path.has_value()) {
            auto read = meta_.read(*path);
            if (read.ok()) base = read.value();
        }
    } else {
        const std::string platform = request.query_value("source", request.body.get_string("source"));
        const std::string item_id = request.body.get_string("id", request.query_value("id"));
        if (!platform.empty() && !item_id.empty()) {
            if (auto path = meta_.find_by_platform_id(platform, item_id); path.has_value()) {
                auto read = meta_.read(*path);
                if (read.ok()) base = read.value();
            }
        }
    }
    if (!base.has_value()) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "缓存中没有对应的 base.json（请先 load）");
    }

    auto lyric = engine_.load_lyric(*base);
    if (!lyric.ok()) {
        // 1015 非致命：返回空歌词而不是错误（1.5 规则 2 / 2.8 规则 3）
        if (lyric.status().code == ErrorCode::LyricUnavailable) {
            json::Value data = json::Value::object();
            data.set("sha", base->sha);
            data.set("origin", "none");
            data.set("timed", false);
            data.set("line_count", 0);
            json::Value empty = json::Value::array();
            data.set("lines", empty);
            ApiResponse response = ApiResponse::success(data);
            response.code = ErrorCode::LyricUnavailable;
            response.message = error_id(ErrorCode::LyricUnavailable);
            return response;
        }
        return ApiResponse::from_status(lyric.status());
    }

    json::Value data = json::Value::object();
    data.set("sha", base->sha);
    data.set("origin", base->platform == "local" ? "local" : "online");
    data.set("source", lyric.value().source.empty() ? json::Value() : json::Value(lyric.value().source));
    data.set("format", lyric.value().format);
    data.set("timed", lyric.value().timed);
    data.set("offset_ms", static_cast<long long>(lyric.value().offset_ms));
    data.set("line_count", static_cast<long long>(lyric.value().lines.size()));
    data.set("lyric", lyric.value().to_json(true, true, true));
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_quality(const ApiRequest& request) {
    const std::string platform = request.segment(2);
    const std::string item_id = request.segment(3);

    if (!platform.empty() && !item_id.empty()) {
        // 2.13 quality_of：转发 request(op="get_qualities")
        Status capable = plugins_.check_capability(platform, "get_qualities");
        if (!capable.ok()) return ApiResponse::from_status(capable);
        auto plugin = plugins_.source_for_platform(platform);
        if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + platform);
        json::Value params = json::Value::object();
        params.set("id", item_id);
        auto result = plugin->request("get_qualities", params);
        if (!result.ok()) return ApiResponse::from_status(result.status());
        json::Value data = json::Value::object();
        data.set("platform", platform);
        data.set("id", item_id);
        data.set("qualities", result.value());
        return ApiResponse::success(data);
    }

    // 2.13 quality_levels：以插件清单为唯一来源
    // 只收录真正提供音频的播放源：推荐类插件同样声明 type=source + platforms，
    // 但没有任何音频 op，列进来会污染「音源与音质」和搜索页的音源筛选。
    static const char* const kAudioSourceCaps[] = {
        "search", "get_song", "get_url", "get_qualities", "get_lyric", "get_pic",
        "get_playlist", "get_album", "search_playlist", "search_album", "search_artist", "get_artist"};
    json::Value sources_json = json::Value::array();
    for (const auto& manifest : plugins_.manifests()) {
        if (manifest.type != PluginType::Source) continue;
        bool audio_source = false;
        for (const char* cap : kAudioSourceCaps) {
            if (manifest.has_capability(cap)) { audio_source = true; break; }
        }
        if (!audio_source) continue;
        if (!platform.empty() && !manifest.provides_platform(platform)) continue;
        json::Value entry = json::Value::object();
        entry.set("plugin_id", manifest.id);
        entry.set("platform", manifest.platforms.empty() ? std::string() : manifest.platforms.front());
        json::Value levels = json::Value::array();
        for (const auto& spec : manifest.quality_levels) levels.push_back(spec.to_json());
        entry.set("levels", levels);
        sources_json.push_back(entry);
    }
    json::Value data = json::Value::object();
    data.set("sources", sources_json);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_cache(const ApiRequest& request) {
    if (!cache_) return ApiResponse::failure(ErrorCode::RequestFailed, "缓存模块未装配");

    const std::string action = request.segment(2);
    if (action.empty()) {
        CacheStats stats = cache_->stats();
        json::Value data = json::Value::object();
        data.set("usage_bytes", static_cast<long long>(stats.usage_bytes));
        data.set("limit_bytes", static_cast<long long>(stats.limit_bytes));
        json::Value layers = json::Value::object();
        json::Value layer_list = json::Value::array();
        for (const auto& layer : stats.layers) {
            json::Value item = json::Value::object();
            item.set("name", layer.name);
            item.set("entries", static_cast<long long>(layer.entries));
            item.set("bytes", static_cast<long long>(layer.bytes));
            layer_list.push_back(item);
            layers.set(layer.name, static_cast<long long>(layer.bytes));
        }
        data.set("layers", layers);
        data.set("layer_list", layer_list);
        data.set("broken_meta", static_cast<long long>(stats.broken_meta));
        data.set("pending_eviction", static_cast<long long>(stats.pending_eviction));
        return ApiResponse::success(data);
    }

    if (action == "clear") {
        std::string type = request.body.get_string("type", request.query_value("type", "all"));
        size_t skipped = 0;
        auto cleared = cache_->clear(type, &skipped);
        if (!cleared.ok()) return ApiResponse::from_status(cleared.status());
        json::Value data = json::Value::object();
        data.set("cleared", static_cast<long long>(cleared.value()));
        data.set("skipped", static_cast<long long>(skipped));
        return ApiResponse::success(data);
    }

    if (action == "rebuild") {
        const std::string song_key = request.body.get_string("song_key", request.query_value("song_key"));
        const std::string quality_key = request.body.get_string("quality_key", request.query_value("quality_key"));
        Status status = cache_->rebuild_meta(song_key, quality_key);
        if (!status.ok()) return ApiResponse::from_status(status);
        json::Value data = json::Value::object();
        data.set("rebuilt", true);
        return ApiResponse::success(data);
    }

    if (action == "config") {
        CacheConfig config = cache_->config();
        if (request.body.contains("limit_meta")) {
            config.limit_meta = static_cast<std::uintmax_t>(request.body.get_int("limit_meta", 0));
        }
        if (request.body.contains("limit_audio")) {
            config.limit_audio = static_cast<std::uintmax_t>(request.body.get_int("limit_audio", 0));
        }
        if (request.body.contains("limit_lyric")) {
            config.limit_lyric = static_cast<std::uintmax_t>(request.body.get_int("limit_lyric", 0));
        }
        if (request.body.contains("limit_cover")) {
            config.limit_cover = static_cast<std::uintmax_t>(request.body.get_int("limit_cover", 0));
        }
        if (request.body.contains("preload")) config.preload = request.body.get_bool("preload", false);
        Status status = cache_->set_config(config);
        if (!status.ok()) return ApiResponse::from_status(status);
        return ApiResponse::success(config.to_json());
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知缓存操作: " + action);
}

ApiResponse ApiDispatcher::h_download(const ApiRequest& request) {
    if (!downloads_) return ApiResponse::failure(ErrorCode::RequestFailed, "下载模块未装配");

    const std::string task_id = request.segment(2);
    const std::string action = request.segment(3);

    if (task_id.empty()) {
        // 请求里的 filename 是命名模板（与响应里的 filename=真实文件名区分），也接受 filename_template
        auto template_of = [](const json::Value& body) {
            std::string tmpl = body.get_string("filename_template");
            if (tmpl.empty()) tmpl = body.get_string("filename");
            if (tmpl.empty()) tmpl = "{artist} - {title} [{quality}]";
            return tmpl;
        };
        if (request.method == "POST") {
            json::Value created = json::Value::array();
            const json::Value* tasks = request.body.find("tasks");
            if (tasks && tasks->is_array() && !tasks->as_array().empty()) {
                for (const auto& item : tasks->as_array()) {
                    auto task = downloads_->create(item.get_string("source"), item.get_string("item_id"),
                                                   item.get_string("quality", "auto"), template_of(item));
                    if (!task.ok()) return ApiResponse::from_status(task.status());
                    created.push_back(task.value().to_json());
                }
            } else {
                auto task = downloads_->create(request.body.get_string("source"),
                                               request.body.get_string("item_id"),
                                               request.body.get_string("quality", "auto"),
                                               template_of(request.body));
                if (!task.ok()) return ApiResponse::from_status(task.status());
                created.push_back(task.value().to_json());
            }
            json::Value data = json::Value::object();
            data.set("tasks", created);
            downloads_->save();   // 立即落盘，避免进程重启丢任务
            return ApiResponse::success(data);
        }
        json::Value list = json::Value::array();
        for (const auto& task : downloads_->list()) list.push_back(task.to_json());
        json::Value data = json::Value::object();
        data.set("tasks", list);
        return ApiResponse::success(data);
    }

    if (request.method == "DELETE") {
        auto removed = downloads_->remove(task_id, request.query_value("delete_file") == "true");
        if (!removed.ok()) return ApiResponse::from_status(removed.status());
        json::Value data = json::Value::object();
        data.set("removed", removed.value());
        return ApiResponse::success(data);
    }

    if (action == "pause") {
        Status status = downloads_->pause(task_id);
        if (!status.ok()) return ApiResponse::from_status(status);
    } else if (action == "resume") {
        Status status = downloads_->resume(task_id);
        if (!status.ok()) return ApiResponse::from_status(status);
    } else if (action == "cancel") {
        Status status = downloads_->cancel(task_id);
        if (!status.ok()) return ApiResponse::from_status(status);
    } else if (action == "open-folder" || action == "open_folder") {
        // 便捷别名：POST /music/download/{id}/open-folder，等价于 /music/open-folder {task_id}
        ApiRequest sub = request;
        json::Value body = json::Value::object();
        body.set("task_id", task_id);
        sub.body = body;
        return h_open_folder(sub);
    } else {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知下载操作: " + action);
    }

    auto task = downloads_->get(task_id);
    if (!task.ok()) return ApiResponse::from_status(task.status());
    return ApiResponse::success(task.value().to_json());
}

ApiResponse ApiDispatcher::h_import(const ApiRequest& request) {
    if (!importer_) return ApiResponse::failure(ErrorCode::RequestFailed, "导入模块未装配");
    const std::string action = request.segment(2);

    if (action == "scan") {
        auto result = importer_->scan(request.body);
        if (!result.ok()) return ApiResponse::from_status(result.status());
        return ApiResponse::success(result.value());
    }
    if (action.empty()) {
        auto result = importer_->run(request.body);
        if (!result.ok()) return ApiResponse::from_status(result.status());
        return ApiResponse::success(result.value());
    }
    // /music/import/{id}[/report]
    const std::string import_id = action;
    if (request.segment(3) == "report") {
        auto result = importer_->report(import_id);
        if (!result.ok()) return ApiResponse::from_status(result.status());
        return ApiResponse::success(result.value());
    }
    auto result = importer_->status(import_id);
    if (!result.ok()) return ApiResponse::from_status(result.status());
    return ApiResponse::success(result.value());
}

// 本地曲目联网识别（1.10 扩展）：搜索在线版本 → 回写 item_id/match_platform/海报
ApiResponse ApiDispatcher::h_identify(const ApiRequest& request) {
    if (!identifier_) return ApiResponse::failure(ErrorCode::RequestFailed, "识别模块未装配");
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/identify");
    }
    auto result = identifier_->identify(request.body);
    if (!result.ok()) return ApiResponse::from_status(result.status());
    return ApiResponse::success(result.value());
}

namespace {

// 是否允许删除某个路径：必须严格位于 root 之内（root 自身与外部文件一律拒绝）
bool within_dir(const std::filesystem::path& root, const std::filesystem::path& candidate) {
    std::error_code ec;
    const auto root_path = std::filesystem::absolute(root, ec).lexically_normal();
    if (ec) return false;
    const auto target_path = std::filesystem::absolute(candidate, ec).lexically_normal();
    if (ec) return false;
    auto root_it = root_path.begin();
    auto target_it = target_path.begin();
    for (; root_it != root_path.end(); ++root_it, ++target_it) {
        if (target_it == target_path.end()) return false;
        if (*root_it != *target_it) return false;
    }
    return target_it != target_path.end();
}

// 目录字节数（删除前统计，跳过无权限项）
std::uintmax_t directory_size(const std::filesystem::path& dir) {
    std::error_code ec;
    std::uintmax_t total = 0;
    std::filesystem::recursive_directory_iterator it(
        dir, std::filesystem::directory_options::skip_permission_denied, ec);
    const std::filesystem::recursive_directory_iterator end;
    while (!ec && it != end) {
        if (it->is_regular_file(ec)) {
            std::error_code size_ec;
            const auto size = it->file_size(size_ec);
            if (!size_ec) total += size;
        }
        it.increment(ec);
    }
    return total;
}

bool truthy(std::string_view value, bool fallback) {
    const std::string text = ascii_lower_ascii(value);
    if (text == "true" || text == "1" || text == "yes" || text == "on") return true;
    if (text == "false" || text == "0" || text == "no" || text == "off") return false;
    return fallback;
}

}  // namespace

// 本地曲库列表：默认全部，?platform=local 只列本地导入曲目
ApiResponse ApiDispatcher::h_library(const ApiRequest& request) {
    if (request.method == "DELETE") return library_remove(request);
    // 自定义合并：POST /music/library/{merge|unmerge}、GET /music/library/merges
    const std::string action = request.segment(2);
    if (action == "merge") return library_merge(request);
    if (action == "unmerge") return library_unmerge(request);
    if (action == "merges") return library_merges(request);
    if (action == "covers") return library_covers(request);
    const std::string filter = request.query_value("platform", request.body.get_string("platform"));
    json::Value tracks = json::Value::array();
    for (const auto& entry : meta_.list_all_with_paths()) {
        const MetaPath& path = entry.first;
        const BaseInfo& base = entry.second;
        if (!filter.empty() && base.platform != filter) continue;
        json::Value item = json::Value::object();
        item.set("sha", base.sha);
        item.set("name", base.name);
        item.set("author", base.author);
        if (!base.album.empty()) item.set("album", base.album);
        item.set("duration", static_cast<long long>(base.duration_seconds));
        item.set("platform", base.platform);
        item.set("origin", base.is_local() ? "local" : "online");
        if (!base.item_id.empty()) item.set("item_id", base.item_id);
        if (!base.match_platform.empty()) item.set("match_platform", base.match_platform);
        item.set("group_key", base.group_key());
        item.set("secret", static_cast<long long>(base.secret));
        if (!base.pic.empty()) item.set("pic", base.pic);
        item.set("quality", base.quality.to_json());
        item.set("location", base.location);
        item.set("song_key", path.song_key);
        item.set("quality_key", path.quality_key);
        // 自定义合并：标注该条目所属合并组（前端据此显示「已合并」与「取消合并」）
        if (merge_) {
            if (const MergeGroup* group = merge_->find(path.song_key)) {
                item.set("merged", true);
                item.set("merge_song_key", group->song_key);
                item.set("merge_count", static_cast<long long>(group->members.size()));
                item.set("merge_title", group->title);
            }
        }
        if (!base.orig_name.empty()) item.set("orig_name", base.orig_name);
        if (!base.orig_author.empty()) item.set("orig_author", base.orig_author);
        if (base.orig_duration > 0) item.set("orig_duration", static_cast<long long>(base.orig_duration));
        tracks.push_back(item);
    }
    json::Value data = json::Value::object();
    data.set("tracks", tracks);
    data.set("total", static_cast<long long>(tracks.as_array().size()));
    return ApiResponse::success(data);
}

// 从曲库移除：DELETE /music/library/{sha}[?delete_file=true&all=true]
//   delete_file（默认 true）：连同本地音频文件与 tracks/<sha>/ 目录一起删除
//   all：连同同一 song_key 下的其它音质版本一起移除
// 只做「曲库之内」的删除：外部文件（link / 绝对路径导入）一律保留。
ApiResponse ApiDispatcher::library_remove(const ApiRequest& request) {
    std::string sha = request.segment(2);
    if (sha.empty()) sha = request.query_value("sha", request.body.get_string("sha"));
    if (sha.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 sha");

    // platform + item_id 也可以定位在线曲目
    const std::string platform = request.query_value("platform", request.body.get_string("platform"));
    const std::string item_id = request.query_value("item_id", request.body.get_string("item_id"));
    const bool delete_file = truthy(request.query_value("delete_file", request.body.get_string("delete_file", "true")), true);
    const bool all_variants = truthy(request.query_value("all", request.body.get_string("all", "false")), false);

    std::optional<MetaPath> anchor;
    if (!sha.empty()) anchor = meta_.find_by_sha(sha);
    if (!anchor.has_value() && !platform.empty() && !item_id.empty()) anchor = meta_.find_by_platform_id(platform, item_id);
    if (!anchor.has_value()) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "曲库中没有该曲目" + (sha.empty() ? std::string() : ": " + sha));
    }
    auto anchor_base = meta_.read(*anchor);
    if (!anchor_base.ok()) return ApiResponse::from_status(anchor_base.status());

    // 待移除的条目：单条 or 同一首歌的全部音质版本
    std::vector<std::pair<MetaPath, BaseInfo>> targets;
    if (all_variants) {
        for (const auto& entry : meta_.list_all_with_paths()) {
            if (entry.first.song_key == anchor->song_key) targets.push_back(entry);
        }
    }
    if (targets.empty()) targets.push_back({*anchor, anchor_base.value()});

    std::vector<std::string> target_shas;
    std::vector<std::string> target_keys;   // platform:item_id，用于清理歌单/专辑引用
    for (const auto& entry : targets) {
        target_shas.push_back(entry.second.sha);
        if (!entry.second.item_id.empty()) target_keys.push_back(entry.second.platform + ":" + entry.second.item_id);
    }
    auto is_target_sha = [&](const std::string& candidate) {
        return std::find(target_shas.begin(), target_shas.end(), candidate) != target_shas.end();
    };

    // 正在播放这片曲目：先停后端再删文件（Windows 上被占用的文件删不掉）
    bool stopped = false;
    const std::string playing_sha = engine_.status().sha;
    if (!playing_sha.empty() && is_target_sha(playing_sha)) {
        engine_.stop();
        engine_.reset_session();
        stopped = true;
    }

    size_t deleted_files = 0;
    std::uintmax_t deleted_bytes = 0;
    size_t dirs_removed = 0;
    json::Value skipped = json::Value::array();
    std::vector<std::string> deleted_paths;

    if (delete_file) {
        for (const auto& entry : targets) {
            const BaseInfo& info = entry.second;
            // 1) location 指向的真实音频文件
            if (!info.location.empty() && info.location.rfind("http://", 0) != 0 &&
                info.location.rfind("https://", 0) != 0) {
                std::filesystem::path file(info.location);
                if (file.is_relative()) file = paths_.root / file;
                std::error_code ec;
                if (std::filesystem::is_regular_file(file, ec) && !ec) {
                    if (within_dir(paths_.tracks(), file)) {
                        const auto size = std::filesystem::file_size(file, ec);
                        std::error_code remove_ec;
                        std::filesystem::remove(file, remove_ec);
                        if (!remove_ec) {
                            ++deleted_files;
                            if (!ec) deleted_bytes += size;
                            deleted_paths.push_back(file.u8string());
                        } else {
                            skipped.push_back(info.location);
                        }
                    } else {
                        skipped.push_back(info.location);   // 曲库之外的源文件，不动
                    }
                }
            }
            // 2) 该 sha 的私有目录（音频 / sec.json / 歌词 / 封面）
            const auto dir = paths_.track_dir(info.sha);
            std::error_code ec;
            if (std::filesystem::is_directory(dir, ec) && !ec) {
                if (within_dir(paths_.tracks(), dir)) {
                    const auto size = directory_size(dir);
                    std::error_code remove_ec;
                    std::filesystem::remove_all(dir, remove_ec);
                    if (!remove_ec) {
                        ++dirs_removed;
                        deleted_bytes += size;
                        deleted_paths.push_back(dir.u8string());
                    }
                }
            }
        }
    }

    // 3) 元数据 + 库索引
    size_t removed = 0;
    for (const auto& entry : targets) {
        Status erased = meta_.erase(entry.first);
        if (!erased.ok()) continue;
        index_.remove_by_sha(entry.second.sha);
        ++removed;
    }
    if (removed > 0) index_.save();
    // song_key 空目录顺手清理，避免 cache/meta 下堆积空壳
    std::error_code empty_ec;
    const auto song_dir = paths_.meta() / anchor->song_key;
    if (std::filesystem::is_directory(song_dir, empty_ec) && std::filesystem::is_empty(song_dir, empty_ec)) {
        std::filesystem::remove_all(song_dir, empty_ec);
    }

    // 4) 歌单 / 专辑里的引用（否则会留下播不了的死条目）
    auto clean_refs = [&](auto* store) -> size_t {
        if (!store) return 0;
        size_t count = 0;
        const auto collections = store->list();
        if (!collections.ok()) return 0;
        for (const auto& collection : collections.value()) {
            for (const auto& track : collection.tracks) {
                const bool hit_sha = !track.sha.empty() &&
                    std::find(target_shas.begin(), target_shas.end(), track.sha) != target_shas.end();
                const bool hit_key = !track.item_id.empty() &&
                    std::find(target_keys.begin(), target_keys.end(),
                              track.platform + ":" + track.item_id) != target_keys.end();
                if (!hit_sha && !hit_key) continue;
                if (store->remove_track(collection.id, track.platform, track.item_id).ok()) ++count;
            }
        }
        return count;
    };
    const size_t playlist_refs = clean_refs(playlists_);
    const size_t album_refs = clean_refs(albums_);

    // 5) 下载任务里指向已删文件的「已完成」条目
    size_t task_removed = 0;
    if (downloads_ && !deleted_paths.empty()) {
        for (const auto& task : downloads_->list()) {
            if (task.state != DownloadState::Done || task.path.empty()) continue;
            if (std::find(deleted_paths.begin(), deleted_paths.end(), task.path) == deleted_paths.end()) continue;
            if (downloads_->remove(task.id, false).ok()) ++task_removed;
        }
        if (task_removed > 0) downloads_->save();
    }

    json::Value data = json::Value::object();
    data.set("sha", target_shas.empty() ? std::string() : target_shas.front());
    data.set("removed", static_cast<long long>(removed));
    data.set("deleted_files", static_cast<long long>(deleted_files));
    data.set("deleted_dirs", static_cast<long long>(dirs_removed));
    data.set("deleted_bytes", static_cast<long long>(deleted_bytes));
    data.set("playlist_refs", static_cast<long long>(playlist_refs));
    data.set("album_refs", static_cast<long long>(album_refs));
    data.set("download_tasks", static_cast<long long>(task_removed));
    data.set("stopped", stopped);
    json::Value shas = json::Value::array();
    for (const auto& value : target_shas) shas.push_back(value);
    data.set("shas", shas);
    if (!skipped.as_array().empty()) data.set("skipped", skipped);
    if (removed == 0) {
        return ApiResponse::failure(ErrorCode::RequestFailed, "没有任何曲库条目被移除");
    }
    return ApiResponse::success(data);
}

// ---------------------------------------------------------------- 自定义合并
namespace {

// 请求体里的字符串数组（兼容 sources / source_keys / keys / members 等别名）
std::vector<std::string> merge_key_list(const json::Value& body,
                                        std::initializer_list<std::string_view> names) {
    std::vector<std::string> out;
    for (const auto& name : names) {
        const json::Value* arr = body.find(name);
        if (!arr || !arr->is_array()) continue;
        for (const auto& item : arr->as_array()) {
            const std::string value = item.as_string();
            if (value.empty()) continue;
            if (std::find(out.begin(), out.end(), value) == out.end()) out.push_back(value);
        }
        if (!out.empty()) return out;
    }
    return out;
}

bool contains_key(const std::vector<std::string>& list, const std::string& value) {
    return std::find(list.begin(), list.end(), value) != list.end();
}

// 归组后把身份改写成规范值；原始标签只在真正变化时才写入 orig_*（取消合并时用）
bool apply_canonical(BaseInfo& base, const std::string& title, const std::string& artist, int duration) {
    if (base.name == title && base.author == artist && base.duration_seconds == duration) return false;
    if (base.orig_name.empty()) base.orig_name = base.name;
    if (base.orig_author.empty()) base.orig_author = base.author;
    if (base.orig_duration == 0) base.orig_duration = base.duration_seconds;
    base.name = title;
    base.author = artist;
    base.duration_seconds = duration;
    return true;
}

}  // namespace

// POST /music/library/merge
//   body: { target: "<song_key>", sources: ["<song_key>", ...], title?, artist?, duration? }
//   target 提供合并后的规范身份（歌名/歌手/时长），sources 是被合进来的曲目；
//   全部条目搬进同一个 song_key 目录，按 platform+quality 堆叠（同音质多实体用 ~2/~3 变体）。
ApiResponse ApiDispatcher::library_merge(const ApiRequest& request) {
    if (!merge_) return ApiResponse::failure(ErrorCode::RequestFailed, "合并模块未装配");
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/library/merge");
    }
    const json::Value& body = request.body;
    std::vector<std::string> sources = merge_key_list(body, {"sources", "source_keys", "keys"});
    std::string target = body.get_string("target", body.get_string("song_key"));
    if (target.empty() && !sources.empty()) target = sources.front();
    if (target.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 target（作为基准的 song_key）");
    }

    // 参与合并的 song_key：target 打头，sources 去重追加
    std::vector<std::string> keys;
    keys.push_back(target);
    for (const auto& key : sources) {
        if (!contains_key(keys, key)) keys.push_back(key);
    }
    if (keys.size() < 2) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请至少选择两条不同的曲目进行合并");
    }

    const auto all = meta_.list_all_with_paths();
    std::map<std::string, std::vector<std::pair<MetaPath, BaseInfo>>> by_song;
    for (const auto& entry : all) by_song[entry.first.song_key].push_back(entry);
    for (const auto& key : keys) {
        if (!by_song.count(key)) {
            return ApiResponse::failure(ErrorCode::FileNotFound, "曲库里没有该曲目: " + key);
        }
    }

    std::string canon_title = body.get_string("title");
    std::string canon_artist = body.get_string("artist");
    int canon_duration = static_cast<int>(body.get_int("duration", 0));
    const BaseInfo& anchor = by_song.find(target)->second.front().second;
    if (canon_title.empty()) canon_title = anchor.name;
    if (canon_artist.empty()) canon_artist = anchor.author;
    if (canon_duration <= 0) canon_duration = anchor.duration_seconds;
    if (canon_title.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "无法确定合并后的标题");
    }
    const std::string new_song_key = radmusic::song_key(canon_title, canon_artist, canon_duration);

    // 合并成同一首歌后共享封面：把组内已有的海报补到缺封面的版本上（不覆盖已有封面）
    std::string canon_pic;
    for (const auto& key : keys) {
        for (const auto& entry : by_song.find(key)->second) {
            if (!entry.second.pic.empty()) {
                canon_pic = entry.second.pic;
                break;
            }
        }
        if (!canon_pic.empty()) break;
    }

    // 目标目录下「不参与本次合并」的既有条目先占位，避免被覆盖
    std::vector<std::string> occupied;
    std::map<std::string, std::string> occupied_sha;
    for (const auto& entry : all) {
        if (entry.first.song_key != new_song_key) continue;
        if (contains_key(keys, entry.first.song_key)) continue;
        occupied.push_back(entry.first.quality_key);
        occupied_sha[entry.first.quality_key] = entry.second.sha;
    }

    MergeGroup group;
    group.song_key = new_song_key;
    group.title = canon_title;
    group.artist = canon_artist;
    group.duration_seconds = canon_duration;
    // 重复合并（该组已存在）：保留原成员记录，避免丢失最早的原始标签
    if (const MergeGroup* existing = merge_->find(new_song_key)) {
        for (const auto& member : existing->members) group.members.push_back(member);
    }

    long long moved_count = 0;
    long long skipped_count = 0;
    json::Value conflicts = json::Value::array();

    for (const auto& key : keys) {
        const auto& entries = by_song.find(key)->second;
        MergeMember member;
        member.song_key = key;
        member.title = entries.front().second.name;
        member.artist = entries.front().second.author;
        member.duration_seconds = entries.front().second.duration_seconds;

        for (const auto& entry : entries) {
            BaseInfo normalized = entry.second;
            apply_canonical(normalized, canon_title, canon_artist, canon_duration);
            if (normalized.pic.empty() && !canon_pic.empty()) normalized.pic = canon_pic;

            const std::string base_quality = radmusic::quality_key(normalized.platform, normalized.quality);
            auto sha_it = occupied_sha.find(base_quality);
            if (sha_it != occupied_sha.end() && sha_it->second == normalized.sha) {
                // 同音质同内容：重复记录，删掉源条目即可
                if (!(entry.first.song_key == new_song_key && entry.first.quality_key == base_quality)) {
                    meta_.erase(entry.first);
                }
                index_.remove_by_sha(normalized.sha);
                index_.upsert(normalized, MetaPath{new_song_key, base_quality});
                ++skipped_count;
                continue;
            }

            std::string quality = base_quality;
            int variant = 1;
            while (contains_key(occupied, quality)) quality = quality_key_variant(base_quality, ++variant);
            occupied.push_back(quality);
            occupied_sha[quality] = normalized.sha;
            if (variant > 1) {
                json::Value conflict = json::Value::object();
                conflict.set("song_key", key);
                conflict.set("quality_key", base_quality);
                conflict.set("variant", quality);
                conflict.set("sha", normalized.sha);
                conflicts.push_back(conflict);
            }

            MetaPath new_path;
            new_path.song_key = new_song_key;
            new_path.quality_key = quality;
            Status written = meta_.write_direct(new_path, normalized);
            if (!written.ok()) return ApiResponse::from_status(written);
            if (!(new_path == entry.first)) meta_.erase(entry.first);
            index_.remove_by_sha(normalized.sha);
            index_.upsert(normalized, new_path);
            member.shas.push_back(normalized.sha);
            ++moved_count;
        }
        group.members.push_back(member);
    }

    Status saved = merge_->add_or_update(group);
    if (!saved.ok()) return ApiResponse::from_status(saved);
    Status index_saved = index_.save();
    if (!index_saved.ok()) return ApiResponse::from_status(index_saved);

    // 旧 song_key 留下的空目录
    std::error_code empty_ec;
    for (const auto& key : keys) {
        if (key == new_song_key) continue;
        const auto song_dir = paths_.meta() / key;
        if (std::filesystem::is_directory(song_dir, empty_ec) &&
            std::filesystem::is_empty(song_dir, empty_ec)) {
            std::filesystem::remove_all(song_dir, empty_ec);
        }
    }

    json::Value data = json::Value::object();
    data.set("song_key", new_song_key);
    data.set("title", canon_title);
    data.set("artist", canon_artist);
    data.set("duration", static_cast<long long>(canon_duration));
    data.set("moved", moved_count);
    data.set("skipped", skipped_count);
    data.set("conflicts", conflicts);
    data.set("group", group.to_json());
    return ApiResponse::success(data);
}

// POST /music/library/unmerge
//   body: { song_key: "<合并组 song_key 或成员 song_key>", members?: ["<song_key>", ...] }
//   members 缺省 = 整组拆散；指定时只把这些成员恢复为独立曲目。
ApiResponse ApiDispatcher::library_unmerge(const ApiRequest& request) {
    if (!merge_) return ApiResponse::failure(ErrorCode::RequestFailed, "合并模块未装配");
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/library/unmerge");
    }
    const json::Value& body = request.body;
    std::string key = body.get_string("song_key", body.get_string("target"));
    if (key.empty()) key = request.segment(3);
    if (key.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 song_key");
    const MergeGroup* group = merge_->find(key);
    if (!group) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "这首曲目没有自定义合并记录");
    }
    std::vector<std::string> only = merge_key_list(body, {"members", "member_keys"});
    std::string group_key = group->song_key;
    std::vector<MergeMember> members = group->members;

    // 待还原的 sha（用于判断哪些既有条目不参与本次还原）
    std::vector<std::string> restore_shas;
    for (const auto& member : members) {
        if (!only.empty() && !contains_key(only, member.song_key)) continue;
        for (const auto& sha : member.shas) restore_shas.push_back(sha);
    }
    if (restore_shas.empty()) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "没有可还原的曲目（可能已被删除）");
    }

    const auto all = meta_.list_all_with_paths();
    std::map<std::string, std::pair<MetaPath, BaseInfo>> by_sha;
    for (const auto& entry : all) by_sha[entry.second.sha] = entry;

    long long restored_count = 0;
    std::vector<std::string> restored_members;
    for (const auto& member : members) {
        if (!only.empty() && !contains_key(only, member.song_key)) continue;
        bool any = false;
        for (const auto& sha : member.shas) {
            auto it = by_sha.find(sha);
            if (it == by_sha.end()) continue;
            BaseInfo restored = it->second.second;
            MergeStore::restore(restored, member.title, member.artist, member.duration_seconds);
            const std::string restored_song_key =
                radmusic::song_key(restored.name, restored.author, restored.duration_seconds);
            const std::string base_quality = radmusic::quality_key(restored.platform, restored.quality);

            // 目标 song_key 下「不参与本次还原」的条目先占位
            std::vector<std::string> occupied;
            for (const auto& entry : all) {
                if (entry.first.song_key != restored_song_key) continue;
                if (contains_key(restore_shas, entry.second.sha)) continue;
                occupied.push_back(entry.first.quality_key);
            }
            std::string quality = base_quality;
            int variant = 1;
            while (contains_key(occupied, quality)) quality = quality_key_variant(base_quality, ++variant);

            MetaPath new_path;
            new_path.song_key = restored_song_key;
            new_path.quality_key = quality;
            Status written = meta_.write_direct(new_path, restored);
            if (!written.ok()) return ApiResponse::from_status(written);
            if (!(new_path == it->second.first)) meta_.erase(it->second.first);
            index_.remove_by_sha(restored.sha);
            index_.upsert(restored, new_path);
            ++restored_count;
            any = true;
        }
        if (any) restored_members.push_back(member.song_key);
    }

    // 全部还原 → 整组撤销；只还原一部分 → 从组里摘掉这些成员（剩 1 个时自动整组撤销）
    if (restored_members.size() >= members.size()) {
        merge_->remove(group_key);
    } else {
        for (const auto& member_key : restored_members) merge_->remove_member(group_key, member_key);
    }
    Status index_saved = index_.save();
    if (!index_saved.ok()) return ApiResponse::from_status(index_saved);

    if (restored_count == 0) {
        return ApiResponse::failure(ErrorCode::FileNotFound, "没有可还原的曲目（可能已被删除）");
    }

    json::Value data = json::Value::object();
    data.set("song_key", group_key);
    data.set("restored", restored_count);
    json::Value restored_keys = json::Value::array();
    for (const auto& member_key : restored_members) restored_keys.push_back(member_key);
    data.set("members", restored_keys);
    data.set("group_removed", merge_->find(group_key) == nullptr);
    return ApiResponse::success(data);
}

// GET /music/library/merges：列出全部自定义合并组（供设置/曲库管理查看）
ApiResponse ApiDispatcher::library_merges(const ApiRequest& request) {
    if (!merge_) return ApiResponse::failure(ErrorCode::RequestFailed, "合并模块未装配");
    if (request.method != "GET") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 GET /music/library/merges");
    }
    json::Value groups = json::Value::array();
    for (const auto& group : merge_->groups()) groups.push_back(group.to_json());
    json::Value data = json::Value::object();
    data.set("groups", groups);
    data.set("total", static_cast<long long>(groups.as_array().size()));
    return ApiResponse::success(data);
}

namespace {

// 只去首尾空白：pic 字段里偶尔带着换行（手改过 base.json），直接拿去拼路径会失效
std::string trim_space(std::string_view text) {
    size_t begin = 0;
    size_t end = text.size();
    auto is_space = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
    while (begin < end && is_space(text[begin])) ++begin;
    while (end > begin && is_space(text[end - 1])) --end;
    return std::string(text.substr(begin, end - begin));
}

}  // namespace

// 播放计数 / 封面补齐
//
// 封面补齐的动机：曲库里绝大多数条目的 pic 是音源 CDN 的远程地址（网易 p*.126.net、
// B 站 i*.hdslb.com），列表里每一行都要现拉一次 CDN，弱网 / 带 Referer 校验的源就直接
// 掉成默认占位图；本地导入的曲目则常常压根没有内嵌封面。这里把它们统一落成
// covers/<hash>.<ext>（走同源 /music/cover/ 路由，不依赖 CDN 也不怕 Referer），
// 并回写 base.json —— 之后封面是曲库自己的一份文件，清缓存、换网络都不影响。
//
// 按批处理（默认 6 条、上限 20）：补封面要联网搜索 / 下载，一次做太多会把
// 单线程服务端堵住，前端进曲库页时静默分几轮调完即可。
ApiResponse ApiDispatcher::library_covers(const ApiRequest& request) {
    if (!identifier_) return ApiResponse::failure(ErrorCode::RequestFailed, "识别模块未装配");
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/library/covers");
    }
    const long long limit = std::max<long long>(1, std::min<long long>(20,
                                request.body.get_int("limit", 6)));

    // 先收集「需要补」的条目：pic 为空 / pic 是远程地址 / pic 指向的 covers/ 文件已不存在
    struct Target {
        MetaPath path;
        BaseInfo base;
        bool remote = false;
    };
    std::vector<Target> targets;
    for (const auto& entry : meta_.list_all_with_paths()) {
        const BaseInfo& base = entry.second;
        const std::string pic = trim_space(base.pic);
        bool need = false;
        bool remote = false;
        if (pic.empty()) {
            need = true;
        } else if (pic.rfind("http://", 0) == 0 || pic.rfind("https://", 0) == 0) {
            // 远程图：落盘成本很低（一次下载），优先做
            need = true;
            remote = true;
        } else {
            std::error_code ec;
            const auto file = paths_.root / pic;
            if (!std::filesystem::is_regular_file(file, ec) || ec) need = true;
        }
        if (!need) continue;
        targets.push_back(Target{entry.first, base, remote});
    }

    const size_t total_need = targets.size();
    json::Value items = json::Value::array();
    size_t updated = 0;
    size_t processed = 0;
    bool index_dirty = false;

    for (auto& target : targets) {
        if (processed >= static_cast<size_t>(limit)) break;
        ++processed;
        BaseInfo base = target.base;
        std::string saved;
        if (target.remote) {
            saved = identifier_->cache_cover_from_url(trim_space(base.pic));
        }
        if (saved.empty()) {
            // 没有可用远程图（或下载失败）：按「歌名 + 歌手」去启用源里找一张
            saved = identifier_->find_cover_for(base.name, base.author, base.duration_seconds);
        }
        if (saved.empty()) continue;

        base.pic = saved;
        auto put = meta_.put(base, ConflictPolicy::Overwrite);
        if (!put.ok()) {
            RM_LOG_WARN("library", "封面回写失败: " + base.name + " (" + put.status().message + ")");
            continue;
        }
        index_.upsert(put.value().base, put.value().path);
        index_dirty = true;
        ++updated;

        json::Value item = json::Value::object();
        item.set("sha", put.value().base.sha);
        item.set("song_key", put.value().path.song_key);
        item.set("quality_key", put.value().path.quality_key);
        item.set("pic", saved);
        items.push_back(item);
    }

    if (index_dirty) {
        const Status saved = index_.save();
        if (!saved.ok()) RM_LOG_WARN("library", "索引保存失败: " + saved.message);
    }

    json::Value data = json::Value::object();
    data.set("processed", static_cast<long long>(processed));
    data.set("updated", static_cast<long long>(updated));
    data.set("remaining", static_cast<long long>(total_need - std::min(total_need, static_cast<size_t>(limit))));
    data.set("items", items);
    return ApiResponse::success(data);
}

// 上传字节 → 暂存文件 → 立即导入（复用 1.10 的导入流程）
ApiResponse ApiDispatcher::import_upload(std::string_view filename, const std::string& data) {
    if (!importer_) return ApiResponse::failure(ErrorCode::RequestFailed, "导入模块未装配");
    if (data.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "上传内容为空");

    // 只取文件名并做安全化，避免目录穿越与非法字符
    std::string name = std::filesystem::path(std::string(filename)).filename().u8string();
    std::string safe;
    for (char c : name) {
        if (c == '\\' || c == '/' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' ||
            c == '>' || c == '|' || static_cast<unsigned char>(c) < 0x20) {
            safe.push_back('_');
        } else {
            safe.push_back(c);
        }
    }
    if (safe.empty() || safe == "." || safe == "..") safe = "upload.bin";

    const std::filesystem::path dir = paths_.cache() / "tmp" / "upload";
    std::error_code ec;
    std::filesystem::create_directories(dir, ec);
    if (ec) return ApiResponse::failure(ErrorCode::RequestFailed, "无法创建上传暂存目录");

    const std::filesystem::path target = dir / safe;
    {
        std::ofstream out(target, std::ios::binary | std::ios::trunc);
        if (!out) return ApiResponse::failure(ErrorCode::RequestFailed, "无法写入暂存文件");
        out.write(data.data(), static_cast<std::streamsize>(data.size()));
        out.flush();
        if (!out.good()) {
            out.close();
            std::filesystem::remove(target, ec);
            return ApiResponse::failure(ErrorCode::RequestFailed, "暂存文件写入失败");
        }
    }

    json::Value paths = json::Value::array();
    paths.push_back(target.u8string());
    json::Value req = json::Value::object();
    req.set("paths", paths);
    req.set("mode", std::string("copy"));
    req.set("conflict", std::string("skip"));
    req.set("tag_fallback", std::string("filename"));
    req.set("recursive", false);

    auto result = importer_->run(req);
    std::error_code rm_ec;
    std::filesystem::remove(target, rm_ec);   // 内容已进曲库，清理暂存
    if (!result.ok()) return ApiResponse::from_status(result.status());
    return ApiResponse::success(result.value());
}

// sha → 音频文件绝对路径（持久资源 tracks/ 或 link 模式的绝对路径）
Result<std::string> ApiDispatcher::audio_path_for(std::string_view sha) const {
    auto path = meta_.find_by_sha(sha);
    if (!path.has_value()) return Result<std::string>::failure(ErrorCode::FileNotFound, "曲库中没有该 sha");
    auto base = meta_.read(*path);
    if (!base.ok()) return Result<std::string>::failure(base.status().code, base.status().message);

    const std::string& location = base.value().location;
    if (location.rfind("http://", 0) == 0 || location.rfind("https://", 0) == 0) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "在线曲目请由播放源提供地址");
    }
    std::filesystem::path file(location);
    if (file.is_relative()) file = paths_.root / file;
    std::error_code ec;
    if (!std::filesystem::exists(file, ec) || ec) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "音频文件不存在: " + location);
    }
    return Result<std::string>::success(file.u8string());
}

// 封面名（covers/<hash>.<ext>）→ 绝对路径；严格白名单，防止目录穿越
Result<std::string> ApiDispatcher::cover_path_for(std::string_view name) const {
    std::string text(name);
    std::replace(text.begin(), text.end(), '\\', '/');
    // 只接受 "covers/<文件名>.<ext>"：不允许子目录、"."、".." 与空段
    const std::string prefix = "covers/";
    if (text.rfind(prefix, 0) != 0) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "封面路径不合法: " + text);
    }
    const std::string rest = text.substr(prefix.size());
    if (rest.empty() || rest.find('/') != std::string::npos || rest.find("..") != std::string::npos) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "封面路径不合法: " + text);
    }
    static const char* kExtensions[] = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"};
    bool ext_ok = false;
    for (const char* ext : kExtensions) {
        const std::string suffix(ext);
        if (rest.size() > suffix.size() &&
            ascii_lower_ascii(rest.substr(rest.size() - suffix.size())) == suffix) {
            ext_ok = true;
            break;
        }
    }
    if (!ext_ok) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "封面扩展名不支持: " + text);
    }
    const std::filesystem::path file = paths_.root / (prefix + rest);
    std::error_code ec;
    if (!std::filesystem::exists(file, ec) || ec) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "封面文件不存在: " + text);
    }
    return Result<std::string>::success(file.u8string());
}

// 远程封面代理：安卓 WebView / 防盗链 CDN 直连失败时，前端把图片地址交给这里中转。
// 只取图片（不透明转发任意内容），限制体积，落 cache/tmp 再读回内存 —— 单张封面最大 12 MiB。
bool ApiDispatcher::fetch_remote_image(const std::string& url, std::string* bytes, std::string* mime,
                                       std::string* error) {
    auto fail = [&](const std::string& message) {
        if (error != nullptr) *error = message;
        return false;
    };
    if (!is_remote_url(url)) return fail("仅支持 http(s) 远程图片");
    std::error_code ec;
    std::filesystem::create_directories(paths_.tmp(), ec);
    const std::filesystem::path tmp = paths_.tmp() / ("img_" + std::to_string(++image_seq_) + ".bin");
    long long received = 0;
    long long total = -1;
    std::string fetch_error;
    if (!http_fetch_file(url, tmp, &received, &total, &fetch_error)) {
        std::filesystem::remove(tmp, ec);
        return fail(fetch_error.empty() ? "图片下载失败" : fetch_error);
    }
    constexpr long long kMaxImageBytes = 12 * 1024 * 1024;
    if (received <= 0 || received > kMaxImageBytes) {
        std::filesystem::remove(tmp, ec);
        return fail(received > kMaxImageBytes ? "图片过大（超过 12 MiB）" : "图片内容为空");
    }
    std::string data;
    {
        std::ifstream in(tmp, std::ios::binary);
        if (!in) {
            std::filesystem::remove(tmp, ec);
            return fail("图片读取失败");
        }
        data.resize(static_cast<size_t>(received));
        in.read(&data[0], static_cast<std::streamsize>(received));
        data.resize(static_cast<size_t>(in.gcount()));
    }
    std::filesystem::remove(tmp, ec);
    if (data.size() < 16) return fail("图片内容不合法");

    // 按魔数判断类型：CDN 有时回 application/octet-stream，交给浏览器按内容猜会显示不出来
    const unsigned char* head = reinterpret_cast<const unsigned char*>(data.data());
    std::string type = "image/jpeg";
    if (head[0] == 0x89 && head[1] == 'P' && head[2] == 'N' && head[3] == 'G') {
        type = "image/png";
    } else if (head[0] == 'G' && head[1] == 'I' && head[2] == 'F') {
        type = "image/gif";
    } else if (head[0] == 'B' && head[1] == 'M') {
        type = "image/bmp";
    } else if (data.size() > 12 && data.compare(0, 4, "RIFF") == 0 && data.compare(8, 4, "WEBP") == 0) {
        type = "image/webp";
    } else if (data.size() > 12 && data.compare(4, 4, "ftyp") == 0 &&
               (data.compare(8, 4, "avif") == 0 || data.compare(8, 4, "avis") == 0)) {
        type = "image/avif";
    } else if (!(head[0] == 0xFF && head[1] == 0xD8)) {
        return fail("不是可识别的图片格式");
    }
    if (bytes != nullptr) *bytes = std::move(data);
    if (mime != nullptr) *mime = type;
    return true;
}

namespace {

// 插件目录 → 清单（plugindefine.json 优先，兼容旧 plugin.json）
bool read_plugin_manifest_file(const std::filesystem::path& dir, PluginManifest* out) {
    std::error_code ec;
    for (const char* name : {"plugindefine.json", "plugin.json"}) {
        const std::filesystem::path file = dir / name;
        if (!std::filesystem::exists(file, ec) || ec) continue;
        auto text = read_text_file(file);
        if (!text.ok()) return false;
        json::Value parsed = json::Value::parse(text.value());
        if (parsed.is_null() || !parsed.is_object()) return false;
        *out = PluginManifest::from_json(parsed);
        out->dir = dir.u8string();
        return true;
    }
    return false;
}

// 按 id 在所有插件目录里定位插件根目录
std::filesystem::path find_plugin_dir(const std::vector<std::filesystem::path>& dirs, const std::string& id,
                                      PluginManifest* manifest_out) {
    std::error_code ec;
    for (const auto& dir : dirs) {
        if (!std::filesystem::exists(dir, ec) || ec) continue;
        for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
            if (ec) break;
            if (!entry.is_directory()) continue;
            PluginManifest manifest;
            if (!read_plugin_manifest_file(entry.path(), &manifest)) continue;
            if (manifest.id != id && manifest.pakagename != id) continue;
            if (manifest_out) *manifest_out = manifest;
            return entry.path();
        }
    }
    return {};
}

bool safe_relative_file(const std::string& rel) {
    if (rel.empty()) return false;
    if (rel.find("..") != std::string::npos) return false;
    if (rel.find('\\') != std::string::npos) return false;
    return !std::filesystem::path(rel).is_absolute();
}

std::string mime_for_icon(const std::string& name) {
    std::string lower = name;
    for (char& ch : lower) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    if (lower.size() >= 4 && lower.compare(lower.size() - 4, 4, ".png") == 0) return "image/png";
    if (lower.size() >= 4 && lower.compare(lower.size() - 4, 4, ".gif") == 0) return "image/gif";
    if (lower.size() >= 4 && lower.compare(lower.size() - 4, 4, ".jpg") == 0) return "image/jpeg";
    if (lower.size() >= 5 && lower.compare(lower.size() - 5, 5, ".jpeg") == 0) return "image/jpeg";
    if (lower.size() >= 4 && lower.compare(lower.size() - 4, 4, ".ico") == 0) return "image/x-icon";
    if (lower.size() >= 4 && lower.compare(lower.size() - 4, 4, ".svg") == 0) return "image/svg+xml";
    if (lower.size() >= 5 && lower.compare(lower.size() - 5, 5, ".webp") == 0) return "image/webp";
    return "application/octet-stream";
}

}  // namespace

Result<std::string> ApiDispatcher::plugin_panel_content(const std::string& id) const {
    const PluginManifest* manifest = plugins_.manifest_of(id);
    if (!manifest) return Result<std::string>::failure(ErrorCode::PluginNotFound, "插件不存在: " + id);
    const std::string panel = manifest->ui.panel;
    if (panel.empty()) return Result<std::string>::failure(ErrorCode::InvalidMetadata, "该插件未声明 ui.panel");
    if (!safe_relative_file(panel)) {
        return Result<std::string>::failure(ErrorCode::InvalidMetadata, "ui.panel 路径非法");
    }
    std::vector<std::filesystem::path> dirs = {paths_.plugins()};
    for (const auto& d : plugin_dirs_) dirs.push_back(d);
    PluginManifest located;
    const std::filesystem::path dir = find_plugin_dir(dirs, id, &located);
    if (!dir.empty()) {
        // 清单声明的面板缺失时退回同目录下的 panel.html / index.html：
        // 插件目录只同步了一半（旧版本只写 plugin.json）时，面板仍然能打开。
        std::vector<std::string> candidates = {panel};
        if (panel != "panel.html") candidates.push_back("panel.html");
        if (panel != "index.html") candidates.push_back("index.html");
        for (const std::string& name : candidates) {
            std::error_code fec;
            const std::filesystem::path file = dir / name;
            if (!std::filesystem::exists(file, fec) || fec) continue;
            auto text = read_text_file(file);
            if (text.ok()) return text;
        }
    }
    return Result<std::string>::failure(
        ErrorCode::RequestFailed,
        "未找到面板文件: " + panel + "（插件 " + id + "；请确认 <曲库>/plugins 下该插件的面板文件完整）");
}

Result<std::string> ApiDispatcher::plugin_icon_content(const std::string& id, std::string* mime) const {
    const PluginManifest* manifest = plugins_.manifest_of(id);
    if (!manifest) return Result<std::string>::failure(ErrorCode::PluginNotFound, "插件不存在: " + id);
    std::string icon = manifest->icon;
    if (icon.empty()) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "该插件未声明 icon");
    }
    if (!safe_relative_file(icon)) {
        return Result<std::string>::failure(ErrorCode::InvalidMetadata, "icon 路径非法: " + icon);
    }
    std::vector<std::filesystem::path> dirs = {paths_.plugins()};
    for (const auto& d : plugin_dirs_) dirs.push_back(d);
    const std::filesystem::path dir = find_plugin_dir(dirs, id, nullptr);
    if (dir.empty()) return Result<std::string>::failure(ErrorCode::PluginNotFound, "找不到插件目录: " + id);
    const std::filesystem::path file = dir / icon;
    std::ifstream in(file, std::ios::binary);
    if (!in) return Result<std::string>::failure(ErrorCode::FileNotFound, "图标文件不存在: " + icon);
    std::string data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    if (data.empty()) return Result<std::string>::failure(ErrorCode::FileNotFound, "图标文件为空: " + icon);
    if (mime) *mime = mime_for_icon(icon);
    return Result<std::string>::success(std::move(data));
}

Result<std::string> ApiDispatcher::plugin_sidebar_icon_content(const std::string& id, std::string* mime) const {
    const PluginManifest* manifest = plugins_.manifest_of(id);
    if (!manifest) return Result<std::string>::failure(ErrorCode::PluginNotFound, "插件不存在: " + id);
    std::string icon = manifest->sidebar.icon;
    if (icon.empty()) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "该插件未声明 sidebar.icon");
    }
    if (!safe_relative_file(icon)) {
        return Result<std::string>::failure(ErrorCode::InvalidMetadata, "sidebar.icon 路径非法: " + icon);
    }
    const std::string lower = [&] {
        std::string s = icon;
        for (char& ch : s) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
        return s;
    }();
    static const char* const kAllowed[] = {".svg", ".png", ".webp", ".jpg", ".jpeg"};
    bool allowed = false;
    for (const char* ext : kAllowed) {
        const std::string e(ext);
        if (lower.size() > e.size() && lower.compare(lower.size() - e.size(), e.size(), e) == 0) {
            allowed = true;
            break;
        }
    }
    if (!allowed) {
        return Result<std::string>::failure(ErrorCode::InvalidMetadata, "sidebar.icon 仅支持 svg/png/webp/jpg");
    }
    std::vector<std::filesystem::path> dirs = {paths_.plugins()};
    for (const auto& d : plugin_dirs_) dirs.push_back(d);
    const std::filesystem::path dir = find_plugin_dir(dirs, id, nullptr);
    if (dir.empty()) return Result<std::string>::failure(ErrorCode::PluginNotFound, "找不到插件目录: " + id);
    const std::filesystem::path file = dir / icon;
    std::error_code ec;
    const auto size = std::filesystem::file_size(file, ec);
    if (ec || size == 0) return Result<std::string>::failure(ErrorCode::FileNotFound, "sidebar.icon 文件不存在: " + icon);
    if (size > 256 * 1024) return Result<std::string>::failure(ErrorCode::InvalidMetadata, "sidebar.icon 文件超过 256KB 上限");
    std::ifstream in(file, std::ios::binary);
    if (!in) return Result<std::string>::failure(ErrorCode::FileNotFound, "sidebar.icon 文件不存在: " + icon);
    std::string data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    if (data.empty()) return Result<std::string>::failure(ErrorCode::FileNotFound, "sidebar.icon 文件为空: " + icon);
    if (mime) *mime = mime_for_icon(icon);
    return Result<std::string>::success(std::move(data));
}

ApiResponse ApiDispatcher::plugin_import_upload(std::string_view filename, const std::string& data,
                                                const std::string& password, bool allow_downgrade) {
    if (!plugin_installer_) {
        return ApiResponse::failure(ErrorCode::UnsupportedInMode, "宿主未装配 .rdp 安装器");
    }
    std::string name(filename);
    if (name.empty()) name = "plugin.rdp";
    // 只取文件名部分，防止 ../ 穿越；非 .rdp 一律拒绝
    name = std::filesystem::path(name).filename().u8string();
    if (name.size() < 5 || name.compare(name.size() - 4, 4, ".rdp") != 0) {
        return ApiResponse::failure(ErrorCode::InvalidPackage, "只接受 .rdp 插件包");
    }
    if (data.empty()) return ApiResponse::failure(ErrorCode::InvalidPackage, "插件包为空");
    std::error_code ec;
    const std::filesystem::path incoming = paths_.plugins() / ".incoming";
    std::filesystem::create_directories(incoming, ec);
    const std::filesystem::path target = incoming / name;
    {
        std::ofstream out(target, std::ios::binary | std::ios::trunc);
        if (!out) return ApiResponse::failure(ErrorCode::InstallFailed, "无法写入导入临时文件");
        out.write(data.data(), static_cast<std::streamsize>(data.size()));
        out.close();
        if (!out) return ApiResponse::failure(ErrorCode::InstallFailed, "写入导入临时文件失败");
    }
    ApiResponse result = plugin_installer_(target.u8string(), password, allow_downgrade);
    std::error_code remove_ec;
    std::filesystem::remove(target, remove_ec);
    return result;
}

ApiResponse ApiDispatcher::h_eq(const ApiRequest& request) {
    if (request.method == "GET" && request.segment(2).empty()) {
        return ApiResponse::success(eq_.to_json());
    }
    if (request.method == "GET" && request.segment(2) == "presets") {
        json::Value presets = json::Value::array();
        const auto dir = paths_.presets() / "eq";
        std::error_code ec;
        if (std::filesystem::exists(dir, ec)) {
            for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
                if (entry.path().extension() == ".json") {
                    presets.push_back(entry.path().stem().u8string());
                }
            }
        }
        json::Value data = json::Value::object();
        data.set("presets", presets);
        return ApiResponse::success(data);
    }
    // POST：设置参数（1.7 规则 1：实时生效；参数非法 → 1007）
    EqState state = EqState::from_json(request.body);
    for (const auto& band : state.bands) {
        if (band.freq <= 0.0 || band.freq > 96000.0) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "频点非法: " + std::to_string(band.freq));
        }
        if (band.gain_db < -24.0 || band.gain_db > 24.0) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "增益超出 -24..+24 dB");
        }
    }
    if (state.preamp_db < -24.0 || state.preamp_db > 24.0) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "preamp 超出范围");
    }
    Status status = set_eq(state);
    if (!status.ok()) return ApiResponse::from_status(status);
    json::Value data = json::Value::object();
    data.set("applied", true);
    data.set("engine", eq_.engine);
    data.set("latency_ms", static_cast<long long>(eq_.latency_ms));
    data.set("eq", eq_.to_json());
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_dsp(const ApiRequest& request) {
    const std::string action = request.segment(2);
    if (action == "nodes") {
        // 音效节点来自其他类插件（1.7 / 2.9）；此处只暴露宿主已加载的插件清单信息
        json::Value nodes = json::Value::array();
        for (const auto& manifest : plugins_.manifests()) {
            if (manifest.type != PluginType::Function) continue;
            if (!manifest.has_permission("audio_dsp")) continue;
            json::Value node = json::Value::object();
            node.set("plugin_id", manifest.id);
            node.set("name", manifest.name);
            nodes.push_back(node);
        }
        json::Value data = json::Value::object();
        data.set("nodes", nodes);
        return ApiResponse::success(data);
    }
    if (action == "bypass") {
        const std::string node = request.body.get_string("node", request.query_value("node"));
        if (node.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 node");
        if (!plugins_.manifest_of(node)) {
            return ApiResponse::failure(ErrorCode::UnsupportedCapability, "未知节点: " + node);
        }
        json::Value data = json::Value::object();
        data.set("node", node);
        data.set("bypassed", request.body.get_bool("bypassed", true));
        return ApiResponse::success(data);
    }
    return ApiResponse::failure(ErrorCode::RequestFailed, "未知 dsp 操作: " + action);
}

// ============================ v0.10：歌单 / 专辑 / MV / 日志 ============================

namespace {

// 从裸 id / 平台前缀 / 分享链接里取出数字歌单 id（供 POST /music/playlist/import 用）。
// 覆盖：123456、netease_playlist_123、netease:123、
//       music.163.com/#/playlist?id=123、music.163.com/playlist/123、
//       y.music.163.com/m/playlist?id=123&userid=456
std::string extract_playlist_source_id(const std::string& raw) {
    std::string text = raw;
    // 去首尾空白
    const auto first = text.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return {};
    const auto last = text.find_last_not_of(" \t\r\n");
    text = text.substr(first, last - first + 1);
    if (text.empty()) return {};

    std::string lower = text;
    std::transform(lower.begin(), lower.end(), lower.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    // 平台前缀（netease:123 / netease_playlist_123 / netease-123）
    static const char* kPrefixes[] = {"netease_playlist_", "netease:", "netease_", "netease-"};
    for (const char* prefix : kPrefixes) {
        const size_t n = std::strlen(prefix);
        if (lower.size() >= n && lower.compare(0, n, prefix) == 0) {
            text = text.substr(n);
            break;
        }
    }

    const auto digits_after = [&text](size_t from) {
        const size_t begin = text.find_first_of("0123456789", from);
        if (begin == std::string::npos) return std::string();
        const size_t end = text.find_first_not_of("0123456789", begin);
        return text.substr(begin, end == std::string::npos ? std::string::npos : end - begin);
    };

    // 纯数字
    if (text.find_first_not_of("0123456789") == std::string::npos) return text;

    // 查询参数 id=123（大小写不敏感）
    const size_t id_at = lower.find("id=");
    if (id_at != std::string::npos) {
        if (const std::string digits = digits_after(id_at + 3); !digits.empty()) return digits;
    }
    // 路径形式 /playlist/123
    const size_t path_at = lower.find("playlist/");
    if (path_at != std::string::npos) {
        if (const std::string digits = digits_after(path_at + 9); !digits.empty()) return digits;
    }
    // 兜底：第一个 3 位以上数字串（与插件 normalize_numeric_id 的回落一致）
    size_t pos = 0;
    while (pos < text.size()) {
        if (std::isdigit(static_cast<unsigned char>(text[pos])) != 0) {
            const size_t begin = pos;
            while (pos < text.size() && std::isdigit(static_cast<unsigned char>(text[pos])) != 0) ++pos;
            if (pos - begin >= 3) return text.substr(begin, pos - begin);
            continue;
        }
        ++pos;
    }
    return {};
}

// 读取时回填曲目封面：本地曲目（有 sha）若没存 pic，则按 sha 从元数据缓存解析封面路径。
// 仅修改内存中的 pic，不落盘，避免 GET 触发更新时间变化与排序抖动。
void backfill_track_pics(std::vector<PlaylistTrack>& tracks, const MetaCache& meta) {
    for (auto& track : tracks) {
        if (!track.pic.empty() || track.sha.empty()) continue;
        if (auto path = meta.find_by_sha(track.sha); path.has_value()) {
            if (auto base = meta.read(*path); base.ok()) {
                if (!base.value().pic.empty()) track.pic = base.value().pic;
            }
        }
    }
}

// 由请求体构造一条歌单条目：支持 {track:{...}} 与 {sha}（本地曲目从缓存补全元数据）
PlaylistTrack track_from_request(const json::Value& body, const MetaCache& meta, Status* error) {
    PlaylistTrack track;
    const json::Value* nested = body.find("track");
    const json::Value& source = (nested != nullptr && nested->is_object()) ? *nested : body;

    track.platform = source.get_string("platform", body.get_string("platform"));
    track.item_id = source.get_string("item_id", body.get_string("item_id"));
    track.sha = source.get_string("sha", body.get_string("sha"));
    track.name = source.get_string("name");
    track.author = source.get_string("author");
    track.pic = source.get_string("pic", body.get_string("pic"));
    track.duration_seconds = static_cast<int>(source.get_int("duration", 0));
    track.group_key = source.get_string("group_key");

    if (track.item_id.empty() && !track.sha.empty()) track.item_id = track.sha;
    if (track.platform.empty() && !track.sha.empty()) track.platform = "local";

    // 用缓存补全缺失字段（名称/作者/时长/折叠键/封面）
    if (!track.sha.empty() && (track.name.empty() || track.author.empty() || track.duration_seconds == 0 || track.pic.empty())) {
        if (auto path = meta.find_by_sha(track.sha); path.has_value()) {
            if (auto base = meta.read(*path); base.ok()) {
                const BaseInfo& info = base.value();
                if (track.name.empty()) track.name = info.name;
                if (track.author.empty()) track.author = info.author;
                if (track.duration_seconds == 0) track.duration_seconds = info.duration_seconds;
                if (track.group_key.empty()) track.group_key = info.group_key();
                if (track.pic.empty()) track.pic = info.pic;
            }
        }
    }

    if (track.platform.empty() || track.item_id.empty()) {
        if (error) *error = Status(ErrorCode::InvalidMetadata, "缺少 platform 或 item_id（本地曲目可用 sha）");
        return track;
    }
    if (track.name.empty()) {
        if (error) *error = Status(ErrorCode::InvalidMetadata, "缺少 name（或提供可从缓存补全的 sha）");
    }
    return track;
}

}  // namespace

ApiResponse ApiDispatcher::h_playlist(const ApiRequest& request) {
    if (!playlists_) return ApiResponse::failure(ErrorCode::RequestFailed, "歌单模块未装配");
    const std::string id = request.segment(2);
    const std::string action = request.segment(3);

    // 列表
    if (id.empty()) {
        if (request.method == "POST") {
            auto created = playlists_->create(request.body.get_string("name"),
                                              request.body.get_string("description"),
                                              request.body.get_string("platform", "local"),
                                              request.body.get_string("source_id"),
                                              request.body.get_string("pic"));
            if (!created.ok()) return ApiResponse::from_status(created.status());
            RM_LOG_INFO("api", "创建歌单 " + created.value().id);
            return ApiResponse::success(created.value().to_json());
        }
        auto list = playlists_->list();
        if (!list.ok()) return ApiResponse::from_status(list.status());
        json::Value items = json::Value::array();
        for (const auto& playlist : list.value()) items.push_back(playlist.to_json());
        json::Value data = json::Value::object();
        data.set("total", static_cast<long long>(items.size()));
        data.set("playlists", items);
        return ApiResponse::success(data);
    }

    if (request.method == "DELETE") {
        if (!playlists_->remove(id)) return ApiResponse::failure(ErrorCode::PlaylistNotFound, "歌单不存在: " + id);
        json::Value data = json::Value::object();
        data.set("removed", true);
        return ApiResponse::success(data);
    }

    if (action.empty()) {
        if (request.method == "POST") {
            auto renamed = playlists_->rename(id, request.body.get_string("name"),
                                             request.body.get_string("description"));
            if (!renamed.ok()) return ApiResponse::from_status(renamed.status());
            return ApiResponse::success(renamed.value().to_json());
        }
        auto playlist = playlists_->get(id);
        if (!playlist.ok()) return ApiResponse::from_status(playlist.status());
        backfill_track_pics(playlist.value().tracks, meta_);
        return ApiResponse::success(playlist.value().to_json());
    }

    if (action == "add") {
        Status error = Status::success();
        const PlaylistTrack track = track_from_request(request.body, meta_, &error);
        if (!error.ok()) return ApiResponse::from_status(error);
        auto updated = playlists_->add_track(id, track);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "add_many") {
        const json::Value* items = request.body.find("items");
        if (items == nullptr || !items->is_array()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 items 数组");
        }
        std::vector<PlaylistTrack> tracks;
        for (const auto& item : items->as_array()) {
            Status error = Status::success();
            PlaylistTrack track = track_from_request(item, meta_, &error);
            if (error.ok()) tracks.push_back(std::move(track));
        }
        if (tracks.empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "没有可加入歌单的有效曲目");
        }
        auto updated = playlists_->add_tracks(id, tracks);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "remove") {
        auto updated = playlists_->remove_track(id, request.body.get_string("platform"),
                                               request.body.get_string("item_id"));
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "move") {
        auto updated = playlists_->move_track(id, request.body.get_string("platform"),
                                              request.body.get_string("item_id"),
                                              static_cast<int>(request.body.get_int("index", 0)));
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "sync") {
        auto playlist = playlists_->get(id);
        if (!playlist.ok()) return ApiResponse::from_status(playlist.status());
        const std::string platform = playlist.value().platform;
        Status capable = plugins_.check_capability(platform, "get_playlist");
        if (!capable.ok()) return ApiResponse::from_status(capable);
        auto plugin = plugins_.source_for_platform(platform);
        if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + platform);

        json::Value params = json::Value::object();
        params.set("id", playlist.value().source_id.empty() ? id : playlist.value().source_id);
        auto result = plugin->request("get_playlist", params);
        if (!result.ok()) return ApiResponse::from_status(result.status());

        // 期望 {tracks:[{platform?, item_id, name, author, duration}]}
        std::vector<PlaylistTrack> tracks;
        const json::Value* list = result.value().is_object() ? result.value().find("tracks") : nullptr;
        if (list != nullptr && list->is_array()) {
            for (const auto& item : list->as_array()) {
                PlaylistTrack track;
                track.platform = item.get_string("platform", platform);
                track.item_id = item.get_string("item_id");
                track.sha = item.get_string("sha");
                track.name = item.get_string("name");
                track.author = item.get_string("author");
                track.pic = item.get_string("pic");
                track.duration_seconds = static_cast<int>(item.get_int("duration", 0));
                track.group_key = item.get_string("group_key");
                if (!track.item_id.empty()) tracks.push_back(track);
            }
        }
        auto updated = playlists_->replace_tracks(id, tracks);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    return ApiResponse::failure(ErrorCode::RequestFailed, "未知歌单操作: " + action);
}

// POST /music/playlist/import
// body: {platform?, source_id | url | id, name?}
//   source_id 支持裸 id、netease:123、netease_playlist_123 与完整分享链接
//   （music.163.com/#/playlist?id=123、music.163.com/playlist/123 等）
// 行为：调插件 get_playlist → 建本地歌单并灌入曲目；
//       同 (platform, source_id) 已导入过 → 不重复建库，直接重新同步曲目。
ApiResponse ApiDispatcher::h_playlist_import(const ApiRequest& request) {
    if (!playlists_) return ApiResponse::failure(ErrorCode::RequestFailed, "歌单模块未装配");

    std::string platform = request.body.get_string("platform", request.query_value("platform"));
    if (platform.empty()) platform = "netease";

    std::string raw = request.body.get_string("source_id", request.query_value("source_id"));
    if (raw.empty()) raw = request.body.get_string("url", request.query_value("url"));
    if (raw.empty()) raw = request.body.get_string("id", request.query_value("id"));
    if (raw.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 source_id（歌单链接或 ID）");
    }

    const std::string source_id = extract_playlist_source_id(raw);
    if (source_id.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                    "无法从输入中解析出歌单 ID: " + raw);
    }

    Status capable = plugins_.check_capability(platform, "get_playlist");
    if (!capable.ok()) return ApiResponse::from_status(capable);
    auto plugin = plugins_.source_for_platform(platform);
    if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + platform);

    json::Value params = json::Value::object();
    params.set("id", source_id);
    auto result = plugin->request("get_playlist", params);
    if (!result.ok()) return ApiResponse::from_status(result.status());

    const json::Value& detail = result.value();
    std::vector<PlaylistTrack> tracks;
    const json::Value* list = detail.is_object() ? detail.find("tracks") : nullptr;
    if (list != nullptr && list->is_array()) {
        for (const auto& item : list->as_array()) {
            if (!item.is_object()) continue;
            PlaylistTrack track;
            track.platform = item.get_string("platform", platform);
            track.item_id = item.get_string("item_id", item.get_string("id"));
            track.sha = item.get_string("sha");
            track.name = item.get_string("name");
            track.author = item.get_string("author");
            track.pic = item.get_string("pic");
            track.duration_seconds = static_cast<int>(item.get_int("duration", item.get_int("duration_seconds", 0)));
            track.group_key = item.get_string("group_key");
            if (!track.item_id.empty() && !track.name.empty()) tracks.push_back(std::move(track));
        }
    }
    if (tracks.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                    "未获取到曲目（歌单可能为空、需要登录或不可访问）");
    }

    // 重复导入：已存在同 (platform, source_id) 的歌单 → 直接重新同步，不重复建库
    bool existed = false;
    std::string playlist_id;
    if (auto existing = playlists_->list(); existing.ok()) {
        for (const auto& entry : existing.value()) {
            if (entry.platform == platform && entry.source_id == source_id) {
                playlist_id = entry.id;
                existed = true;
                break;
            }
        }
    }

    Result<Playlist> updated{Status::success()};
    if (existed) {
        updated = playlists_->replace_tracks(playlist_id, tracks);
    } else {
        std::string name = request.body.get_string("name");
        if (name.empty()) name = detail.get_string("name");
        if (name.empty()) name = "歌单 " + source_id;
        auto created = playlists_->create(name, detail.get_string("description"),
                                          platform, source_id, detail.get_string("pic"));
        if (!created.ok()) return ApiResponse::from_status(created.status());
        playlist_id = created.value().id;
        updated = playlists_->add_tracks(playlist_id, tracks);
    }
    if (!updated.ok()) return ApiResponse::from_status(updated.status());

    RM_LOG_INFO("api", "导入歌单 " + platform + ":" + source_id + " -> " + playlist_id +
                 "（" + std::to_string(tracks.size()) + " 首" +
                 (existed ? "，已存在重新同步" : "") + "）");
    json::Value data = updated.value().to_json();
    data.set("imported", true);
    data.set("existed", existed);
    data.set("track_count", static_cast<long long>(tracks.size()));
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_album(const ApiRequest& request) {
    if (!albums_) return ApiResponse::failure(ErrorCode::RequestFailed, "专辑模块未装配");
    const std::string id = request.segment(2);
    const std::string action = request.segment(3);

    if (id.empty()) {
        if (request.method == "POST") {
            auto created = albums_->create(request.body.get_string("name"), request.body.get_string("artist"),
                                           request.body.get_string("platform", "local"),
                                           request.body.get_string("source_id"), request.body.get_string("pic"),
                                           static_cast<int>(request.body.get_int("year", 0)));
            if (!created.ok()) return ApiResponse::from_status(created.status());
            return ApiResponse::success(created.value().to_json());
        }
        auto list = albums_->list();
        if (!list.ok()) return ApiResponse::from_status(list.status());
        json::Value items = json::Value::array();
        for (const auto& album : list.value()) items.push_back(album.to_json());
        json::Value data = json::Value::object();
        data.set("total", static_cast<long long>(items.size()));
        data.set("albums", items);
        return ApiResponse::success(data);
    }

    if (request.method == "DELETE") {
        if (!albums_->remove(id)) return ApiResponse::failure(ErrorCode::AlbumNotFound, "专辑不存在: " + id);
        json::Value data = json::Value::object();
        data.set("removed", true);
        return ApiResponse::success(data);
    }

    if (action.empty()) {
        if (request.method == "POST") {
            auto updated = albums_->update(id, request.body.get_string("name"),
                                           request.body.get_string("artist"),
                                           request.body.get_string("pic"),
                                           request.body.get_string("description"),
                                           static_cast<int>(request.body.get_int("year", 0)));
            if (!updated.ok()) return ApiResponse::from_status(updated.status());
            return ApiResponse::success(updated.value().to_json());
        }
        auto album = albums_->get(id);
        if (!album.ok()) return ApiResponse::from_status(album.status());
        backfill_track_pics(album.value().tracks, meta_);
        return ApiResponse::success(album.value().to_json());
    }
    if (action == "add") {
        Status error = Status::success();
        const PlaylistTrack track = track_from_request(request.body, meta_, &error);
        if (!error.ok()) return ApiResponse::from_status(error);
        auto updated = albums_->add_track(id, track);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "add_many") {
        const json::Value* items = request.body.find("items");
        if (items == nullptr || !items->is_array()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 items 数组");
        }
        std::vector<PlaylistTrack> tracks;
        for (const auto& item : items->as_array()) {
            Status error = Status::success();
            PlaylistTrack track = track_from_request(item, meta_, &error);
            if (error.ok()) tracks.push_back(std::move(track));
        }
        if (tracks.empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "没有可加入专辑的有效曲目");
        }
        auto updated = albums_->add_tracks(id, tracks);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "remove") {
        auto updated = albums_->remove_track(id, request.body.get_string("platform"),
                                            request.body.get_string("item_id"));
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    if (action == "sync") {
        auto album = albums_->get(id);
        if (!album.ok()) return ApiResponse::from_status(album.status());
        const std::string platform = album.value().platform;
        Status capable = plugins_.check_capability(platform, "get_album");
        if (!capable.ok()) return ApiResponse::from_status(capable);
        auto plugin = plugins_.source_for_platform(platform);
        if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + platform);

        json::Value params = json::Value::object();
        params.set("id", album.value().source_id.empty() ? id : album.value().source_id);
        auto result = plugin->request("get_album", params);
        if (!result.ok()) return ApiResponse::from_status(result.status());

        std::vector<PlaylistTrack> tracks;
        const json::Value* list = result.value().is_object() ? result.value().find("tracks") : nullptr;
        if (list != nullptr && list->is_array()) {
            for (const auto& item : list->as_array()) {
                PlaylistTrack track;
                track.platform = item.get_string("platform", platform);
                track.item_id = item.get_string("item_id");
                track.sha = item.get_string("sha");
                track.name = item.get_string("name");
                track.author = item.get_string("author", album.value().artist);
                track.pic = item.get_string("pic");
                track.duration_seconds = static_cast<int>(item.get_int("duration", 0));
                if (!track.item_id.empty()) tracks.push_back(track);
            }
        }
        auto updated = albums_->replace_tracks(id, tracks);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());
        return ApiResponse::success(updated.value().to_json());
    }
    return ApiResponse::failure(ErrorCode::RequestFailed, "未知专辑操作: " + action);
}

ApiResponse ApiDispatcher::h_mv(const ApiRequest& request) {
    if (!mvs_) return ApiResponse::failure(ErrorCode::RequestFailed, "MV 模块未装配");
    const std::string id = request.segment(2);
    const std::string action = request.segment(3);

    // GET /music/mv?platform=&id= ：按来源查找
    const std::string query_platform = request.query_value("platform");
    const std::string query_id = request.query_value("id");
    if (action == "search" || (id == "search")) {
        // POST /music/mv/search {keyword, source?, page?, page_size?}
        // 用设置页选定的视频源（或第一个声明 search_mv/get_mv 能力的源）搜索 MV
        std::string source = request.body.get_string("source", request.query_value("source"));
        if (source.empty() && settings_) source = settings_->values().mv_source;
        if (source.empty()) {
            for (const auto& manifest : plugins_.manifests()) {
                if (!plugins_.is_enabled(manifest.id)) continue;
                if (!plugins_.has_implementation(manifest.id)) continue;
                if (manifest.has_capability("search_mv") || manifest.has_capability("get_mv")) {
                    if (!manifest.platforms.empty()) {
                        source = manifest.platforms.front();
                        break;
                    }
                }
            }
        }
        const std::string keyword = request.body.get_string("keyword", request.query_value("keyword"));
        if (keyword.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 keyword");
        if (source.empty()) {
            return ApiResponse::failure(ErrorCode::UnsupportedCapability, "没有可用于搜索 MV 的视频源");
        }
        Status capable = plugins_.check_capability(source, "search_mv");
        if (!capable.ok()) {
            // 兼容只声明 get_mv 的源：退化为 get_mv 查询
            capable = plugins_.check_capability(source, "get_mv");
            if (!capable.ok()) {
                return ApiResponse::failure(ErrorCode::UnsupportedCapability,
                    "视频源 " + source + " 未声明 search_mv/get_mv 能力，请在设置中更换视频源");
            }
        }
        auto plugin = plugins_.source_for_platform(source);
        if (!plugin) {
            return ApiResponse::failure(ErrorCode::PlatformError,
                "视频源 " + source + " 没有可用的插件实现，请在设置中更换视频源");
        }
        json::Value params = json::Value::object();
        params.set("keyword", keyword);
        params.set("page", static_cast<long long>(request.body.get_int("page", 1)));
        params.set("page_size", static_cast<long long>(request.body.get_int("page_size", 20)));
        const std::string op = plugins_.check_capability(source, "search_mv").ok() ? "search_mv" : "get_mv";
        auto result = plugin->request(op, params);
        if (!result.ok()) return ApiResponse::from_status(result.status());
        json::Value data = json::Value::object();
        data.set("source", source);
        data.set("op", op);
        data.set("keyword", keyword);
        data.set("result", result.value());
        return ApiResponse::success(data);
    }

    if (id.empty() && !query_platform.empty() && !query_id.empty()) {
        auto found = mvs_->find_by_source(query_platform, query_id);
        if (!found.ok()) return ApiResponse::from_status(found.status());
        return ApiResponse::success(found.value().to_json());
    }

    if (id.empty()) {
        if (request.method == "POST") {
            MvInfo info = MvInfo::from_json(request.body);
            if (info.sha.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 sha");
            auto stored = mvs_->put(info);
            if (!stored.ok()) return ApiResponse::from_status(stored.status());
            return ApiResponse::success(stored.value().to_json());
        }
        auto list = mvs_->list();
        if (!list.ok()) return ApiResponse::from_status(list.status());
        json::Value items = json::Value::array();
        for (const auto& mv : list.value()) items.push_back(mv.to_json());
        json::Value data = json::Value::object();
        data.set("total", static_cast<long long>(items.size()));
        data.set("mvs", items);
        return ApiResponse::success(data);
    }

    if (request.method == "DELETE") {
        if (!mvs_->remove(id)) return ApiResponse::failure(ErrorCode::MvNotFound, "MV 不存在: " + id);
        json::Value data = json::Value::object();
        data.set("removed", true);
        return ApiResponse::success(data);
    }

    if (action == "open") {
        auto mv = mvs_->get(id);
        if (!mv.ok()) return ApiResponse::from_status(mv.status());
        const std::string platform = mv.value().platform;
        Status capable = plugins_.check_capability(platform, "get_mv");
        if (!capable.ok()) return ApiResponse::from_status(capable);
        auto plugin = plugins_.source_for_platform(platform);
        if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + platform);

        json::Value params = json::Value::object();
        params.set("id", mv.value().item_id.empty() ? id : mv.value().item_id);
        auto result = plugin->request("get_mv", params);
        if (!result.ok()) return ApiResponse::from_status(result.status());

        MvInfo updated = mv.value();
        if (result.value().is_object()) {
            const std::string url = result.value().get_string("url", result.value().get_string("location"));
            if (!url.empty()) updated.location = url;
            const long long duration = result.value().get_int("duration", 0);
            if (duration > 0) updated.duration_seconds = static_cast<int>(duration);
        } else if (result.value().is_string()) {
            updated.location = result.value().as_string();
        }
        auto stored = mvs_->put(updated);
        if (!stored.ok()) return ApiResponse::from_status(stored.status());
        return ApiResponse::success(stored.value().to_json());
    }

    auto mv = mvs_->get(id);
    if (!mv.ok()) return ApiResponse::from_status(mv.status());
    return ApiResponse::success(mv.value().to_json());
}

ApiResponse ApiDispatcher::h_logs(const ApiRequest& request) {
    const std::string action = request.segment(2);
    if (action == "level") {
        const std::string level_id = request.body.get_string("level", request.query_value("level"));
        if (level_id.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 level");
        const bool known = level_id == "trace" || level_id == "debug" || level_id == "info" ||
                           level_id == "warn" || level_id == "warning" || level_id == "error" ||
                           level_id == "off";
        if (!known) return ApiResponse::failure(ErrorCode::InvalidMetadata, "未知日志级别: " + level_id);
        Logger::instance().set_level(log_level_from_id(level_id));
        json::Value data = json::Value::object();
        data.set("level", std::string(log_level_id(Logger::instance().level())));
        RM_LOG_INFO("api", "日志级别调整为 " + level_id);
        return ApiResponse::success(data);
    }

    int lines = static_cast<int>(request.body.get_int("lines", 200));
    const std::string lines_query = request.query_value("lines");
    if (!lines_query.empty()) lines = std::atoi(lines_query.c_str());
    if (lines <= 0) lines = 200;
    if (lines > 500) lines = 500;
    const std::string level_filter = request.query_value("level", request.body.get_string("level"));
    const std::string category_filter = request.query_value("category", request.body.get_string("category"));

    auto sink = log_memory_sink();
    json::Value records = json::Value::array();
    int matched = 0;
    if (sink) {
        const auto& all = sink->records();
        for (const auto& record : all) {
            if (!level_filter.empty() && std::string(log_level_id(record.level)) != level_filter) continue;
            if (!category_filter.empty() && record.category != category_filter) continue;
            ++matched;
        }
        int skip = matched > lines ? matched - lines : 0;
        for (const auto& record : all) {
            if (!level_filter.empty() && std::string(log_level_id(record.level)) != level_filter) continue;
            if (!category_filter.empty() && record.category != category_filter) continue;
            if (skip > 0) {
                --skip;
                continue;
            }
            records.push_back(record.to_json());
        }
    }
    json::Value data = json::Value::object();
    data.set("level", std::string(log_level_id(Logger::instance().level())));
    data.set("total", static_cast<long long>(matched));
    data.set("records", records);
    return ApiResponse::success(data);
}

// ---------------- 设置页：插件管理 / 宿主设置 ----------------

namespace {

bool safe_id(std::string_view id) {
    if (id.empty() || id.size() > 96) return false;
    for (char ch : id) {
        const bool ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
                        ch == '.' || ch == '-' || ch == '_';
        if (!ok) return false;
    }
    return id != "." && id != "..";
}

// 权限列表（pluginapi.md 11.2）：声明了哪些、当前授权状态、风险等级
json::Value plugin_permission_list(const PluginManifest& manifest, const SettingsStore* settings,
                                   const std::string& pkg) {
    json::Value list = json::Value::array();
    for (const auto& permission : manifest.permissions) {
        json::Value item = json::Value::object();
        std::string mode = settings ? settings->effective_permission(pkg, permission) : std::string("ask");
        item.set("permission", permission);
        item.set("label", permission_label(permission));
        item.set("risk", permission_risk(permission));
        item.set("mode", mode);
        item.set("granted", mode == "always" || mode == "session");
        item.set("requires_consent", mode == "ask");
        list.push_back(item);
    }
    return list;
}

// 待用户同意的权限（插件列表里打「待授权 N」标记）
json::Value plugin_pending_permissions(const PluginManifest& manifest, const SettingsStore* settings,
                                       const std::string& pkg) {
    json::Value list = json::Value::array();
    if (settings == nullptr) return list;
    for (const auto& permission : manifest.permissions) {
        const std::string mode = settings->effective_permission(pkg, permission);
        if (mode != "always" && mode != "session") list.push_back(permission);
    }
    return list;
}

json::Value plugin_entry_json(const PluginManifest& manifest, bool enabled, bool has_impl, bool crashed) {
    json::Value v = manifest.to_json();
    v.set("id", manifest.id);
    v.set("enabled", enabled);
    v.set("has_implementation", has_impl);
    v.set("crashed", crashed);
    return v;
}

}  // namespace

ApiResponse ApiDispatcher::h_plugins(const ApiRequest& request) {
    const std::string id = request.segment(2);
    const std::string action = request.segment(3);

    // POST /music/plugins/import：.rdp 导入（JSON {"path","password"}；原始字节走 http 层）
    if (request.method == "POST" && (id == "import" || (id.empty() && action == "import"))) {
        if (!plugin_installer_) {
            return ApiResponse::failure(ErrorCode::UnsupportedInMode, "宿主未装配 .rdp 安装器");
        }
        const std::string path = request.body.get_string("path");
        const std::string password = request.body.get_string("password");
        const bool allow_downgrade = request.body.get_bool("allow_downgrade", false);
        if (path.empty()) {
            return ApiResponse::failure(ErrorCode::InvalidPackage,
                                        "缺少 path；也可以 POST 原始字节到 /music/plugins/import?filename=xxx.rdp");
        }
        return plugin_installer_(path, password, allow_downgrade);
    }

    // 插件自更新（pluginapi.md 14.2 / 8.6.5）：当前版本仅提供手动导入，接口先明确回 1054
    if (request.method == "POST" && !id.empty() && (action == "update" || action == "restart")) {
        return ApiResponse::failure(ErrorCode::UnsupportedInMode,
                                    action == "restart" ? "插件重启接口暂未提供（可先禁用再启用）"
                                                        : "插件自更新接口暂未提供（请手动导入新 .rdp）");
    }

    if (!id.empty() && action == "enabled" && request.method == "POST") {
        const json::Value* enabled_value = request.body.find("enabled");
        if (!enabled_value || !enabled_value->is_bool()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 enabled 布尔字段");
        }
        const bool enabled = enabled_value->as_bool();
        if (!plugins_.manifest_of(id)) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "插件不存在: " + id);
        }
        plugins_.set_enabled(id, enabled);
        if (settings_) {
            settings_->set_plugin_enabled(id, enabled);
            auto saved = settings_->save();
            if (!saved.ok()) return ApiResponse::from_status(saved);
        }
        json::Value data = json::Value::object();
        data.set("id", id);
        data.set("enabled", enabled);
        return ApiResponse::success(data);
    }

    if (!id.empty() && action == "settings") {
        // GET 读 / POST 写插件级配置
        return h_plugin_settings(request);
    }

    // 插件权限（pluginapi.md 11.2 / 14.2）：GET 看授权状态，POST {permission, mode} 改
    if (!id.empty() && action == "permissions") {
        const PluginManifest* manifest = plugins_.manifest_of(id);
        if (!manifest) return ApiResponse::failure(ErrorCode::PluginNotFound, "插件不存在: " + id);
        if (request.method == "POST") {
            if (!settings_) return ApiResponse::failure(ErrorCode::RequestFailed, "宿主设置未装配");
            const std::string permission = request.body.get_string("permission");
            const std::string mode = request.body.get_string("mode");
            if (permission.empty()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 permission");
            }
            if (mode != "always" && mode != "session" && mode != "denied" && mode != "ask") {
                return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                            "mode 只能是 always / session / denied / ask");
            }
            if (!manifest->has_permission(permission)) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                            "插件未声明该权限: " + permission);
            }
            if (mode == "always" || mode == "denied") {
                settings_->set_session_permission(id, permission, false);
                settings_->set_plugin_permission(id, permission, mode);
            } else if (mode == "session") {
                settings_->set_session_permission(id, permission, true);
            } else {   // ask：撤销（回到未授权）
                settings_->set_session_permission(id, permission, false);
                settings_->set_plugin_permission(id, permission, "ask");
            }
            auto saved = settings_->save();
            if (!saved.ok()) return ApiResponse::from_status(saved);
            RM_LOG_INFO("api", "插件权限变更 " + id + " / " + permission + " -> " + mode);
        } else if (request.method != "GET") {
            return ApiResponse::failure(ErrorCode::RequestFailed, "permissions 仅支持 GET / POST");
        }
        json::Value data = json::Value::object();
        data.set("plugin_id", id);
        data.set("permissions", plugin_permission_list(*manifest, settings_, id));
        data.set("catalog", permission_catalog());
        return ApiResponse::success(data);
    }

    if (request.method == "POST" && id.empty()) {
        json::Value manifest_json = request.body;
        if (const json::Value* nested = request.body.find("manifest"); nested && nested->is_object()) {
            manifest_json = *nested;
        }
        if (const json::Value* raw = request.body.find("plugin_json"); raw && raw->is_string()) {
            manifest_json = json::Value::parse(raw->as_string());
            if (manifest_json.is_null()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "plugin_json 不是合法 JSON");
            }
        }
        if (!manifest_json.is_object()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少插件清单对象");
        }
        PluginManifest manifest = PluginManifest::from_json(manifest_json);
        auto validated = manifest.validate();
        if (!validated.ok()) return ApiResponse::from_status(validated);
        if (!safe_id(manifest.id)) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "插件 id 只能包含字母/数字/._-: " + manifest.id);
        }
        auto added = plugins_.add_manifest(manifest);
        if (!added.ok()) return ApiResponse::from_status(added);

        const std::filesystem::path dir = paths_.plugins() / manifest.id;
        std::error_code ec;
        std::filesystem::create_directories(dir, ec);
        // function 插件可随清单一并导入面板 HTML（ui.panel 指向的文件），
        // 否则「注册插件」只落一份清单，面板依然打不开（未找到面板文件）。
        // 先写面板再写清单：任一步失败都不会留下「注册了但打不开面板」的半成品。
        if (const json::Value* panel_html = request.body.find("panel_html");
            panel_html && panel_html->is_string() && !panel_html->as_string().empty()) {
            const std::string& panel = manifest.ui.panel;
            if (panel.empty() || panel.find("..") != std::string::npos ||
                std::filesystem::path(panel).is_absolute()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                            "ui.panel 路径非法，无法写入面板文件");
            }
            auto panel_written = write_text_file_atomic(dir, dir / panel, panel_html->as_string());
            if (!panel_written.ok()) return ApiResponse::from_status(panel_written);
        }
        auto written = write_text_file_atomic(dir, dir / "plugin.json", manifest.to_json().dump(2));
        if (!written.ok()) return ApiResponse::from_status(written);

        if (settings_) {
            settings_->set_plugin_enabled(manifest.id, true);
            auto saved = settings_->save();
            if (!saved.ok()) return ApiResponse::from_status(saved);
        }
        json::Value data = json::Value::object();
        data.set("plugin", plugin_entry_json(manifest, true, plugins_.has_implementation(manifest.id),
                                             plugins_.is_crashed(manifest.id)));
        RM_LOG_INFO("api", "注册插件 " + manifest.id);
        return ApiResponse::success(data);
    }

    if (request.method == "DELETE" && !id.empty()) {
        if (plugins_.has_implementation(id)) {
            return ApiResponse::failure(ErrorCode::UnsupportedCapability,
                                        "内置插件不能删除，可在设置中禁用: " + id);
        }
        if (!plugins_.remove_manifest(id)) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "插件不存在: " + id);
        }
        if (settings_) {
            settings_->forget_plugin(id);
            auto saved = settings_->save();
            if (!saved.ok()) return ApiResponse::from_status(saved);
        }
        if (safe_id(id)) {
            std::error_code ec;
            std::filesystem::remove_all(paths_.plugins() / id, ec);
        }
        json::Value data = json::Value::object();
        data.set("removed", true);
        data.set("id", id);
        return ApiResponse::success(data);
    }

    if (!id.empty()) {
        const PluginManifest* manifest = plugins_.manifest_of(id);
        if (!manifest) return ApiResponse::failure(ErrorCode::RequestFailed, "插件不存在: " + id);
        json::Value entry = plugin_entry_json(*manifest, plugins_.is_enabled(id),
                                              plugins_.has_implementation(id), plugins_.is_crashed(id));
        entry.set("pending_permissions", plugin_pending_permissions(*manifest, settings_, id));
        return ApiResponse::success(entry);
    }

    json::Value list = json::Value::array();
    for (const auto& manifest : plugins_.manifests()) {
        json::Value entry = plugin_entry_json(manifest, plugins_.is_enabled(manifest.id),
                                              plugins_.has_implementation(manifest.id),
                                              plugins_.is_crashed(manifest.id));
        entry.set("pending_permissions", plugin_pending_permissions(manifest, settings_, manifest.id));
        list.push_back(entry);
    }
    json::Value data = json::Value::object();
    data.set("total", static_cast<long long>(list.size()));
    data.set("plugins", list);
    data.set("source_priority", [&] {
        json::Value priority = json::Value::array();
        for (const auto& item : source_priority_) priority.push_back(item);
        return priority;
    }());
    return ApiResponse::success(data);
}

// GET /music/plugins/{id}/settings
//   统一返回：登录态 + 插件 settings_schema + 当前值 + 版本号。
//   播放源插件：transport=http 的直接转给插件 /request op=settings；
//               内置 / 声明式插件则只返回 settings_schema，前端按 schema 渲染，
//               并通过 POST /music/plugins/{id}/settings 落到宿主 settings.json。
// POST /music/plugins/{id}/settings  {values: {...}}
//   把用户在面板里改过的值落到 <root>/settings.json 的 plugin_settings[id]。
ApiResponse ApiDispatcher::h_plugin_settings(const ApiRequest& request) {
    const std::string id = request.segment(2);
    if (id.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 plugin id");
    const PluginManifest* manifest = plugins_.manifest_of(id);
    if (!manifest) return ApiResponse::failure(ErrorCode::RequestFailed, "插件不存在: " + id);

    if (request.method == "POST") {
        if (!settings_) return ApiResponse::failure(ErrorCode::RequestFailed, "宿主设置未装配");
        const json::Value* patch = request.body.find("values");
        if (patch != nullptr && patch->is_object()) {
            settings_->set_plugin_setting(id, *patch);
        } else {
            settings_->set_plugin_setting(id, request.body);
        }
        auto saved = settings_->save();
        if (!saved.ok()) return ApiResponse::from_status(saved);
        json::Value data = json::Value::object();
        data.set("saved", true);
        data.set("plugin_id", id);
        data.set("values", settings_->values().plugin_settings.find(id) != nullptr
                              ? *settings_->values().plugin_settings.find(id)
                              : json::Value::object());
        return ApiResponse::success(data);
    }

    json::Value data = json::Value::object();
    data.set("plugin_id", id);
    data.set("name", manifest->name);
    data.set("type", std::string(plugin_type_id(manifest->type)));
    data.set("version", manifest->version);
    data.set("enabled", plugins_.is_enabled(id));
    data.set("has_implementation", plugins_.has_implementation(id));
    data.set("settings_schema", manifest->settings_schema.present() ? manifest->settings_schema.to_json() : json::Value());
    data.set("endpoint", manifest->endpoint);
    json::Value platforms_arr = json::Value::array();
    for (const auto& p : manifest->platforms) platforms_arr.push_back(p);
    data.set("platforms", platforms_arr);
    json::Value caps = json::Value::array();
    for (const auto& c : manifest->capabilities) caps.push_back(c);
    data.set("capabilities", caps);
    data.set("access", [&] {
        json::Value access = json::Value::array();
        for (const auto& p : manifest->permissions) access.push_back(p);
        return access;
    }());
    data.set("permissions", plugin_permission_list(*manifest, settings_, id));

    // 当前值：内置插件暂未抽象 settings，外部插件需要时由插件自报
    json::Value values = json::Value::object();

    // 已注册但尚未就绪（没有实现、endpoint 不通）的插件：返回空 values，前端显示「未就绪」
    const bool can_proxy = manifest->transport == "http" && !manifest->endpoint.empty() &&
                           plugins_.has_implementation(id) && plugins_.is_enabled(id);
    if (can_proxy) {
        // 外部插件：转发 settings op
        auto plugin = plugins_.source_for_platform(manifest->platforms.empty() ? id : manifest->platforms.front());
        if (plugin == nullptr) {
            return ApiResponse::failure(ErrorCode::PluginDisabled, "插件未就绪: " + id);
        }
        json::Value params = json::Value::object();
        // 支持 ?refresh=1 强制刷新登录态
        if (request.query_value("refresh") == "1") params.set("refresh", true);
        auto result = plugin->request("settings", params);
        if (result.ok()) {
            // 插件返回的 data 是个对象，混入宿主的元信息
            const json::Value& remote = result.value();
            if (remote.is_object()) {
                if (const json::Value* v = remote.find("credential")) (void)v;   // 凭据不下发
                if (const json::Value* v = remote.find("login"); v && !v->is_null()) data.set("login", *v);
                if (const json::Value* v = remote.find("cookie_file"); v && v->is_string()) data.set("cookie_file", *v);
                if (const json::Value* v = remote.find("config_file"); v && v->is_string()) data.set("config_file", *v);
                if (const json::Value* v = remote.find("values"); v && v->is_object()) values = *v;
                if (const json::Value* v = remote.find("login_page"); v && v->is_string()) data.set("login_page", *v);
                if (const json::Value* v = remote.find("settings_page"); v && v->is_string()) data.set("settings_page", *v);
                if (const json::Value* v = remote.find("schema"); v && v->is_array()) {
                    json::Value schema_obj = json::Value::object();
                    if (!manifest->settings_schema.endpoint.empty()) schema_obj.set("endpoint", manifest->settings_schema.endpoint);
                    schema_obj.set("schema", *v);
                    data.set("settings_schema", schema_obj);
                }
                // 插件报告的 version 覆盖 manifest 的（运行时的版本更准）
                if (const json::Value* v = remote.find("version"); v && v->is_string()) data.set("version", *v);
            }
        } else {
            // 1004/1013 等错误时仍返回 schema（让用户能看到入口），但 values 留空
            data.set("warning", std::string("插件未响应设置查询：") + result.status().message);
        }
    } else {
        data.set("warning", plugins_.is_enabled(id)
            ? std::string("该插件未提供设置项")
            : std::string("该插件已禁用，启用后可见设置"));
    }

    // 宿主账户系统：该插件的账号摘要与当前账户可见的插件账户（设置页插件详情用）
    if (accounts_ != nullptr) {
        const std::string viewer = accounts_->context_account();
        bool account_capable = false;
        for (const auto& cap : manifest->capabilities) {
            if (cap == "check_login" || cap == "login_cookie" || cap == "login_qr_start" ||
                cap == "login_phone" || cap == "login_qr_check") {
                account_capable = true;
                break;
            }
        }
        if (account_capable) {
            json::Value summary = json::Value::object();
            summary.set("plugin_id", id);
            json::Value accounts_list = json::Value::array();
            const PluginAccountInfo* active_item = nullptr;
            for (const auto& item : accounts_->visible_plugin_accounts(viewer)) {
                if (item.plugin_id != id) continue;
                accounts_list.push_back(accounts_->plugin_account_json(item, viewer));
            }
            active_item = accounts_->select_plugin_account(viewer, id);
            summary.set("total", static_cast<long long>(accounts_list.size()));
            summary.set("accounts", accounts_list);
            summary.set("active", active_item ? accounts_->plugin_account_json(*active_item, viewer)
                                              : json::Value());
            data.set("account_summary", summary);
            // 插件登录态以宿主当前选中的插件账户的登录态为准（前端不再直接展示插件本地 cookie 状态）
            if (active_item != nullptr && active_item->profile.is_object() &&
                active_item->profile.get_bool("logged_in", false)) {
                data.set("login", active_item->profile);
            } else if (active_item == nullptr) {
                json::Value empty_login = json::Value::object();
                empty_login.set("logged_in", false);
                empty_login.set("cookie_present", false);
                data.set("login", empty_login);
            }
        }
    }

    // 持久化到宿主 settings.json 的 plugin_settings[id]（便于内置插件 / 声明式插件也能存值）
    if (settings_) {
        const AppSettings& all = settings_->values();
        const json::Value* stored = all.plugin_settings.find(id);
        if (stored != nullptr && stored->is_object()) {
            // 合并：插件报告的 values 优先（运行时），否则用宿主持久化的值
            json::Value merged = *stored;
            if (values.is_object()) {
                for (const auto& kv : values.as_object()) {
                    merged.set(kv.first, kv.second);
                }
            }
            data.set("values", merged);
        } else {
            data.set("values", values);
        }
    } else {
        data.set("values", values);
    }
    return ApiResponse::success(data);
}

// POST /music/restart —— 让宿主退出当前进程；调用方按宿主自己的方式（守护进程 / 服务 / 手动）
// 重启它。回调由宿主注入；未注入时返回 1011 提示「设置面重启宿主」需宿主侧接好。
ApiResponse ApiDispatcher::h_restart(const ApiRequest& request) {
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "restart 仅支持 POST");
    }
    const std::string confirm = request.body.get_string("confirm");
    if (confirm != "RESTART") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "确认短语不匹配，未执行重启");
    }
    if (!restart_callback_) {
        return ApiResponse::failure(ErrorCode::RequestFailed,
                                    "未注入重启回调：请通过 schtasks / 守护进程 / 手动重新启动宿主");
    }
    Status status = restart_callback_(std::string());  // 空 = 沿用当前数据根
    if (!status.ok()) return ApiResponse::from_status(status);
    json::Value data = json::Value::object();
    data.set("restarting", true);
    return ApiResponse::success(data);
}

// POST /music/shutdown —— 让宿主退出当前进程（不重新拉起）。浏览器会掉线；
// 需要再次使用时由守护进程 / 服务 / 手动启动。与 restart 一样需要确认短语，防误触。
ApiResponse ApiDispatcher::h_shutdown(const ApiRequest& request) {
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "shutdown 仅支持 POST");
    }
    const std::string confirm = request.body.get_string("confirm");
    if (confirm != "SHUTDOWN") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "确认短语不匹配，未执行关闭");
    }
    if (!shutdown_callback_) {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未注入关闭回调：请通过任务管理器 / 服务 / 命令行停止宿主");
    }
    Status status = shutdown_callback_();
    if (!status.ok()) return ApiResponse::from_status(status);
    json::Value data = json::Value::object();
    data.set("shutting_down", true);
    return ApiResponse::success(data);
}

// ---------------------------------------------------------------- 检查更新
// GET  /music/update              读取状态（idle / checking / available / downloading / downloaded / failed）
//      附带下载源（source / sources）、频道信息（channel / build_channel / channels）
//      与该频道的发布历史（releases，含每个版本的「安装此版本」信息）
// POST /music/update/check        触发检查（异步：http 请求在 idle hook 里执行，不阻塞其他接口）
//                                 body 可带 source（github / gitee）与 channel（release / dev / canary），会写回设置
// POST /music/update/select       指定要安装的版本（body: tag），可低于当前版本（降级 / 回滚）
// POST /music/update/download     下载本平台安装包（分片推进）
// POST /music/update/apply        解压 + 覆盖 + 重启（需 confirm=UPDATE）
// 没装配 UpdateService 的宿主（Android 壳 / 裸服务端 / 浏览器直连）也要能渲染版本页。
// 以前这里直接回 1011「未装配更新服务」，前端 fetchUpdate() 拿到 null 就整页跳过，
// 于是安卓用户看到的是空白页 + 点按钮弹错。现在改成回一份与 UpdateService::status()
// 字段对齐的降级状态，由 mode 说明更新流程归谁（见 radmusic/update.hpp）：
//   external —— Android：壳自己查 Releases、下载 APK 并交给系统安装器，api 只提供版本与配置；
//   manual   —— 没有任何自动更新能力，界面只给发布页链接。
static json::Value unavailable_update_status(const AppSettings* settings) {
    const AppSettings defaults;
    const AppSettings& values = settings != nullptr ? *settings : defaults;
    const std::string current = version_string();
    const std::string build_channel = channel_of_version(current);
    const std::string repo = values.update_repo.empty() ? std::string(update_repo()) : values.update_repo;
    const std::string gitee_repo =
        values.update_gitee_repo.empty() ? std::string(update_gitee_repo()) : values.update_gitee_repo;
    const std::string source = normalize_update_source(values.update_source);
    const std::string channel = normalize_update_channel(values.update_channel);
    const std::string active_repo = source == "gitee" ? gitee_repo : repo;
    const std::string page_url =
        (source == "gitee" ? "https://gitee.com/" : "https://github.com/") + active_repo + "/releases";

    json::Value data = json::Value::object();
    data.set("supported", false);
    data.set("mode", std::string(update_host_mode()));
    data.set("current", current);
    data.set("latest", std::string());
    data.set("tag", std::string());
    data.set("has_update", false);
    // state 沿用状态 id 的形状，用 unsupported 表示「本客户端没有服务端更新」；
    // 前端按 mode 走专门分支，不会把它当成 8 态之一去显示进度。
    data.set("state", std::string("unsupported"));
    data.set("platform", UpdateService::detect_platform_slug());
    data.set("repo", repo);
    data.set("notes", std::string());
    data.set("published_at", std::string());
    data.set("page_url", page_url);
    data.set("error", std::string());
    data.set("checked_at", std::string());
    data.set("updates_dir", std::string());
    data.set("install_dir", std::string());
    data.set("busy", false);
    data.set("can_download", false);
    data.set("can_apply", false);
    data.set("is_dev_version", current.find("dev") != std::string::npos);
    data.set("pending_apply", false);
    data.set("apply_attempts", static_cast<long long>(0));
    data.set("apply_hint", std::string());
    data.set("auto_apply", false);
    data.set("channel", channel);
    data.set("channel_label", update_channel_label(channel));
    data.set("build_channel", build_channel);
    data.set("build_channel_label", update_channel_label(build_channel));
    data.set("has_release", false);
    data.set("source", source);
    data.set("source_label", update_source_label(source));
    data.set("source_repo", active_repo);
    data.set("gitee_repo", gitee_repo);
    data.set("repo_default", std::string(update_repo()));
    data.set("gitee_repo_default", std::string(update_gitee_repo()));

    json::Value sources = json::Value::array();
    for (int i = 0; i < kUpdateSourceCount; ++i) {
        const std::string id = kUpdateSources[i];
        json::Value entry = json::Value::object();
        entry.set("id", id);
        entry.set("label", update_source_label(id));
        entry.set("selected", id == source);
        entry.set("repo", id == "gitee" ? gitee_repo : repo);
        sources.push_back(std::move(entry));
    }
    data.set("sources", sources);

    json::Value channels = json::Value::array();
    for (int i = 0; i < kUpdateChannelCount; ++i) {
        const std::string id = kUpdateChannels[i];
        json::Value entry = json::Value::object();
        entry.set("id", id);
        entry.set("label", update_channel_label(id));
        entry.set("available", false);
        entry.set("selected", id == channel);
        entry.set("is_current", id == build_channel);
        entry.set("tag", std::string());
        entry.set("version", std::string());
        entry.set("published_at", std::string());
        entry.set("page_url", std::string());
        entry.set("count", static_cast<long long>(0));
        channels.push_back(std::move(entry));
    }
    data.set("channels", channels);

    data.set("manual", false);
    data.set("downgrade", false);
    data.set("same_version", false);
    data.set("behind", false);
    data.set("selected_tag", std::string());
    data.set("releases", json::Value::array());
    json::Value asset = json::Value::object();
    asset.set("name", std::string());
    asset.set("url", std::string());
    asset.set("size", static_cast<long long>(0));
    data.set("asset", asset);
    json::Value download = json::Value::object();
    download.set("received", static_cast<long long>(0));
    download.set("total", static_cast<long long>(0));
    download.set("segments", static_cast<long long>(0));
    download.set("path", std::string());
    data.set("download", download);
    data.set("threads", static_cast<long long>(values.update_threads));
    data.set("parallel", false);
    return data;
}

// GET  /music/dependencies            插件运行依赖状态（Python 3 是否就绪 / 安装进度）
// POST /music/dependencies/install    开始自动下载安装（body: {url?} 自定义直链）
// POST /music/dependencies/cancel     取消下载安装
// POST /music/dependencies/recheck    重新检测（手动装完 Python 后无需重启）
ApiResponse ApiDispatcher::h_dependencies(const ApiRequest& request) {
    const std::string action = request.segment(2);
    auto python_dependents = [this]() {
        std::vector<PythonDependent> dependents;
        for (const auto& manifest : plugins_.manifests()) {
            if (!plugins_.is_enabled(manifest.id)) continue;
            if (!command_uses_python(manifest.command)) continue;
            dependents.push_back(PythonDependent{manifest.id, manifest.name});
        }
        return dependents;
    };
    if (dependencies_ == nullptr) {
        // 未装配（安卓 / 测试宿主）：没有 Python 插件需要依赖管理
        if (!action.empty()) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "当前宿主未启用依赖管理");
        }
        json::Value data = json::Value::object();
        data.set("required", false);
        data.set("ready", true);
        data.set("required_by", json::Value::array());
        data.set("dependencies", json::Value::array());
        return ApiResponse::success(data);
    }
    if (action.empty() || action == "status") {
        return ApiResponse::success(dependencies_->status_json(python_dependents()));
    }
    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "dependencies/" + action + " 仅支持 POST");
    }
    if (action == "install") {
        std::string error;
        if (!dependencies_->begin_install(request.body.get_string("url"), &error)) {
            return ApiResponse::failure(ErrorCode::RequestFailed, error.empty() ? "无法开始下载依赖" : error);
        }
    } else if (action == "cancel") {
        dependencies_->cancel_install();
    } else if (action == "recheck") {
        dependencies_->detect();
    } else {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知的依赖操作: " + action);
    }
    return ApiResponse::success(dependencies_->status_json(python_dependents()));
}

ApiResponse ApiDispatcher::h_update(const ApiRequest& request) {
    const std::string action = request.segment(2);
    if (update_ == nullptr) {
        // 宿主没注入 UpdateService：不再一律 1011，而是按客户端形态给出可执行的说明。
        // 读状态回降级状态；触发动作则明确告诉界面该走哪条路（安卓 → 应用内安装 APK）。
        if (!action.empty() && action != "status") {
            const std::string mode = update_host_mode();
            const std::string hint =
                mode == kUpdateModeExternal
                    ? "本客户端的更新由应用自己完成：请用「检查新版本」下载 APK，再在系统安装器里安装"
                    : "当前服务端未装配更新服务，无法自动更新，请到发布页手动下载安装包";
            return ApiResponse::failure(ErrorCode::RequestFailed, hint);
        }
        return ApiResponse::success(
            unavailable_update_status(settings_ == nullptr ? nullptr : &settings_->values()));
    }
    // 设置页是唯一真相：查询状态与每个 POST 动作前都把设置同步给服务对象，
    // 这样「先存设置再触发检查」的流程不用额外请求也能生效（仓库地址也在这同步）。
    auto sync_from_settings = [this]() {
        if (settings_ == nullptr) return;
        const AppSettings& values = settings_->values();
        if (!values.update_repo.empty()) update_->set_repo(values.update_repo);
        if (!values.update_gitee_repo.empty()) update_->set_gitee_repo(values.update_gitee_repo);
        update_->set_source(values.update_source);
        update_->set_threads(values.update_threads);
        update_->set_channel(values.update_channel);
        update_->set_auto_apply(values.update_auto_apply);
    };

    if (action.empty() || action == "status") {
        sync_from_settings();
        return ApiResponse::success(update_->status());
    }

    if (request.method != "POST") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "update/" + action + " 仅支持 POST");
    }
    sync_from_settings();

    Status status = Status::success();
    if (action == "check") {
        // 请求体里的 source / channel 优先（设置页切换时会同时落盘，保证重启后仍是同一个）
        const std::string source = request.body.get_string("source");
        if (!source.empty()) {
            if (update_->busy()) {
                return ApiResponse::failure(ErrorCode::RequestFailed, "更新任务正在执行，请稍候再切换下载源");
            }
            update_->set_source(source);
            if (settings_ != nullptr && settings_->values().update_source != update_->source()) {
                settings_->values().update_source = update_->source();
                settings_->save();
            }
        }
        const std::string channel = request.body.get_string("channel");
        if (!channel.empty()) {
            if (update_->busy()) {
                return ApiResponse::failure(ErrorCode::RequestFailed, "更新任务正在执行，请稍候再切换频道");
            }
            update_->set_channel(channel);
            if (settings_ != nullptr && settings_->values().update_channel != update_->channel()) {
                settings_->values().update_channel = update_->channel();
                settings_->save();
            }
        }
        status = update_->begin_check(request.body.get_bool("allow_downgrade", false));
    } else if (action == "select") {
        // 指定要安装的版本（选择性更新 / 回滚）：tag 为空表示回到「跟随频道头部」
        status = update_->select_version(request.body.get_string("tag"));
    } else if (action == "download") {
        // 线程数：请求体优先，其次读宿主设置（设置页「下载线程数」），默认 4
        int threads = static_cast<int>(request.body.get_int("threads", 0));
        if (threads <= 0 && settings_ != nullptr) threads = settings_->values().update_threads;
        status = update_->begin_download(threads);
    } else if (action == "apply") {
        const std::string confirm = request.body.get_string("confirm");
        if (confirm != "UPDATE") {
            return ApiResponse::failure(ErrorCode::RequestFailed, "确认短语不匹配，未执行更新");
        }
        status = update_->apply();
    } else if (action == "cancel_auto_apply") {
        // 取消下载完成后的自动安装倒计时；更新包保留，之后仍可手动 apply
        update_->cancel_auto_apply();
    } else {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知的更新操作: " + action);
    }
    if (!status.ok()) return ApiResponse::from_status(status);
    return ApiResponse::success(update_->status());
}

// POST /music/playlist/search  {keyword, source, page, page_size}
//   同步 MV 搜索接口的形态：用设置页「视频源」选定的源（或第一个声明 search_playlist 的源）
//   搜索歌单。返回与 netease search_playlist 一致的 {items:[{id,name,creator,pic,track_count,play_count}]}。
ApiResponse ApiDispatcher::h_playlist_search(const ApiRequest& request) {
    const std::string keyword = request.body.get_string("keyword", request.query_value("keyword"));
    if (keyword.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 keyword");
    std::string source = request.body.get_string("source", request.query_value("source"));
    if (source.empty()) {
        // 默认走第一个声明了 search_playlist 的插件平台
        for (const auto& manifest : plugins_.manifests()) {
            if (!plugins_.is_enabled(manifest.id)) continue;
            if (!plugins_.has_implementation(manifest.id)) continue;
            if (!manifest.has_capability("search_playlist")) continue;
            if (!manifest.platforms.empty()) {
                source = manifest.platforms.front();
                break;
            }
        }
    }
    if (source.empty()) {
        return ApiResponse::failure(ErrorCode::UnsupportedCapability,
            "没有声明 search_playlist 的播放源；可在设置中启用新插件或扩展现有插件");
    }
    Status capable = plugins_.check_capability(source, "search_playlist");
    if (!capable.ok()) return ApiResponse::from_status(capable);
    auto plugin = plugins_.source_for_platform(source);
    if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + source);

    json::Value params = json::Value::object();
    params.set("keyword", keyword);
    params.set("page", static_cast<long long>(request.body.get_int("page", 1)));
    params.set("page_size", static_cast<long long>(request.body.get_int("page_size", 20)));
    auto result = plugin->request("search_playlist", params);
    if (!result.ok()) return ApiResponse::from_status(result.status());

    json::Value data = json::Value::object();
    data.set("source", source);
    data.set("keyword", keyword);
    data.set("result", result.value());
    // 兼容前端：把 items 平铺到顶层
    if (result.value().is_object() && result.value().find("items")) {
        data.set("items", result.value().get("items"));
    } else if (result.value().is_array()) {
        data.set("items", result.value());
    } else {
        json::Value empty = json::Value::array();
        data.set("items", empty);
    }
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::h_album_search(const ApiRequest& request) {
    const std::string keyword = request.body.get_string("keyword", request.query_value("keyword"));
    if (keyword.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 keyword");
    std::string source = request.body.get_string("source", request.query_value("source"));
    if (source.empty()) {
        for (const auto& manifest : plugins_.manifests()) {
            if (!plugins_.is_enabled(manifest.id)) continue;
            if (!plugins_.has_implementation(manifest.id)) continue;
            if (!manifest.has_capability("search_album")) continue;
            if (!manifest.platforms.empty()) {
                source = manifest.platforms.front();
                break;
            }
        }
    }
    if (source.empty()) {
        return ApiResponse::failure(ErrorCode::UnsupportedCapability,
            "没有声明 search_album 的播放源；可在设置中启用新插件或扩展现有插件");
    }
    Status capable = plugins_.check_capability(source, "search_album");
    if (!capable.ok()) return ApiResponse::from_status(capable);
    auto plugin = plugins_.source_for_platform(source);
    if (!plugin) return ApiResponse::failure(ErrorCode::PlatformError, "无可用插件: " + source);

    json::Value params = json::Value::object();
    params.set("keyword", keyword);
    params.set("page", static_cast<long long>(request.body.get_int("page", 1)));
    params.set("page_size", static_cast<long long>(request.body.get_int("page_size", 20)));
    auto result = plugin->request("search_album", params);
    if (!result.ok()) return ApiResponse::from_status(result.status());

    json::Value data = json::Value::object();
    data.set("source", source);
    data.set("keyword", keyword);
    data.set("result", result.value());
    if (result.value().is_object() && result.value().find("items")) {
        data.set("items", result.value().get("items"));
    } else if (result.value().is_array()) {
        data.set("items", result.value());
    } else {
        json::Value empty = json::Value::array();
        data.set("items", empty);
    }
    return ApiResponse::success(data);
}

// ---------------- 设置页：数据管理（占用统计 / 清除全部数据） ----------------

namespace {

struct DataUsage {
    std::uintmax_t bytes = 0;
    std::size_t files = 0;
    bool present = false;
};

struct DataGroupSpec {
    std::string id;
    std::string name;
    std::string description;
    std::vector<std::filesystem::path> paths;
};

struct PurgeReport {
    std::size_t files = 0;
    std::uintmax_t bytes = 0;
    std::size_t failed = 0;
};

// 可清理的数据分类：id 由前端提交，paths 全部位于 <root> 之内
// 注意：曲目与元数据放在同一类，避免「删了音频却留下无法播放的库条目」
std::vector<DataGroupSpec> data_group_specs(const LibraryPaths& paths) {
    std::vector<DataGroupSpec> groups;
    groups.push_back({"tracks", "曲目与元数据",
                      "曲库音频及其 base.json 元数据（tracks/、library/meta）",
                      {paths.tracks(), paths.meta()}});
    groups.push_back({"cache", "缓存文件",
                      "音频 / 流 / 歌词 / 封面缓存与下载任务（cache/ 其余部分）",
                      {paths.audio_cache(), paths.stream_cache(), paths.lyric_cache(), paths.cover_cache(),
                       paths.tmp(), paths.cache() / "cache.json", paths.cache() / "downloads.json"}});
    groups.push_back({"covers", "封面", "曲库封面图片（covers/）", {paths.covers()}});
    // 注意：不能用 paths.library() 整目录删 —— 元数据搬进来之后（library/meta），
    // 清「歌单与专辑」会连所有曲目的 base.json 一起带走。这里只列歌单 / 专辑 / 合并记录。
    groups.push_back({"library", "歌单与专辑", "自建歌单、专辑与合并记录（library/playlists、library/albums、merge.json）",
                      {paths.playlists(), paths.albums(), paths.library() / "merge.json"}});
    groups.push_back({"mv", "MV", "已下载的 MV 视频（mv/）", {paths.mv()}});
    groups.push_back({"index", "索引与统计", "曲库索引、播放次数（index/、usec.json）",
                      {paths.index_dir(), paths.usec_file()}});
    groups.push_back({"logs", "运行日志", "服务端日志（logs/）", {paths.logs()}});
    groups.push_back({"presets", "音效预设", "EQ 预设（presets/）", {paths.presets()}});
    groups.push_back({"plugins", "插件", "已安装的插件（plugins/）", {paths.plugins()}});
    groups.push_back({"settings", "应用设置", "主题 / 播放 / 音源偏好（settings.json）",
                      {paths.root / "settings.json"}});
    return groups;
}

DataUsage path_usage(const std::filesystem::path& path) {
    DataUsage usage;
    if (path.empty()) return usage;
    std::error_code ec;
    const auto status = std::filesystem::symlink_status(path, ec);
    if (ec || !std::filesystem::exists(status)) return usage;
    usage.present = true;
    if (!std::filesystem::is_directory(status)) {
        const auto size = std::filesystem::file_size(path, ec);
        if (!ec) usage.bytes = size;
        usage.files = 1;
        return usage;
    }
    std::filesystem::recursive_directory_iterator it{
        path, std::filesystem::directory_options::skip_permission_denied, ec};
    const std::filesystem::recursive_directory_iterator end;
    while (!ec && it != end) {
        std::error_code entry_ec;
        if (it->is_regular_file(entry_ec) && !entry_ec) {
            const auto size = it->file_size(entry_ec);
            if (!entry_ec) usage.bytes += size;
            ++usage.files;
        }
        it.increment(ec);
        if (ec) ec.clear();   // 个别目录无权限时跳过，不中断统计
    }
    return usage;
}

// 只在 <root> 之内操作：拒绝根目录本身与任何越界路径
bool inside_root(const std::filesystem::path& root, const std::filesystem::path& target) {
    const auto root_path = root.lexically_normal();
    const auto target_path = target.lexically_normal();
    if (root_path == target_path) return false;
    auto root_it = root_path.begin();
    auto target_it = target_path.begin();
    for (; root_it != root_path.end(); ++root_it, ++target_it) {
        if (target_it == target_path.end()) return false;
        if (*root_it != *target_it) return false;
    }
    return true;
}

// 递归删除一个条目；Windows 上被占用的文件（例如正在写入的日志）退化为清空内容
void purge_entry(const std::filesystem::path& entry, PurgeReport& report) {
    std::error_code ec;
    const auto status = std::filesystem::symlink_status(entry, ec);
    if (ec || !std::filesystem::exists(status)) return;

    if (std::filesystem::is_directory(status)) {
        std::filesystem::directory_iterator it{
            entry, std::filesystem::directory_options::skip_permission_denied, ec};
        const std::filesystem::directory_iterator end;
        while (!ec && it != end) {
            const std::filesystem::path child = it->path();
            it.increment(ec);
            purge_entry(child, report);
        }
        std::error_code remove_ec;
        std::filesystem::remove_all(entry, remove_ec);
        if (remove_ec) ++report.failed;
        return;
    }

    const auto size = std::filesystem::file_size(entry, ec);
    const std::uintmax_t bytes = ec ? 0 : size;

    std::error_code remove_ec;
    std::filesystem::remove(entry, remove_ec);
    if (remove_ec) {
        // 被占用的文件（例如日志）：退化为清空内容
        std::error_code truncate_ec;
        std::filesystem::resize_file(entry, 0, truncate_ec);
        if (truncate_ec) {
            ++report.failed;
            return;
        }
    }
    report.bytes += bytes;
    ++report.files;
}

}  // namespace

ApiResponse ApiDispatcher::h_data(const ApiRequest& request) {
    const std::string action = request.segment(2);

    // GET /music/data：占用概览
    if (action.empty() || action == "info") {
        json::Value groups = json::Value::array();
        std::uintmax_t total_bytes = 0;
        std::size_t total_files = 0;
        for (const auto& group : data_group_specs(paths_)) {
            DataUsage usage;
            for (const auto& path : group.paths) {
                const DataUsage part = path_usage(path);
                usage.bytes += part.bytes;
                usage.files += part.files;
                usage.present = usage.present || part.present;
            }
            total_bytes += usage.bytes;
            total_files += usage.files;
            json::Value item = json::Value::object();
            item.set("id", group.id);
            item.set("name", group.name);
            item.set("description", group.description);
            item.set("bytes", static_cast<long long>(usage.bytes));
            item.set("files", static_cast<long long>(usage.files));
            item.set("present", usage.present);
            groups.push_back(item);
        }
        json::Value data = json::Value::object();
        data.set("root", paths_.root.generic_u8string());
        data.set("usage_bytes", static_cast<long long>(total_bytes));
        data.set("total_files", static_cast<long long>(total_files));
        data.set("tracks_count", static_cast<long long>(index_.size()));
        data.set("groups", groups);
        return ApiResponse::success(data);
    }

    // GET /music/data/location：当前数据根 + 持久化配置文件 + 默认根 + 迁移状态
    if (action == "location") {
        json::Value data = json::Value::object();
        data.set("root", paths_.root.generic_u8string());
        data.set("config_path", data_config_path_);
        data.set("default_root", default_root_);
        if (migrator_) {
            json::Value ms = migrator_->status().to_json();
            ms.set("root", paths_.root.generic_u8string());
            ms.set("config_path", data_config_path_);
            data.set("migration", ms);
        }
        return ApiResponse::success(data);
    }

    // /music/data/migrate：GET=查询进度，POST=启动，POST .../migrate/cancel=取消
    if (action == "migrate") {
        if (request.method == "GET") {
            json::Value data = migrator_ ? migrator_->status().to_json() : json::Value::object();
            if (!migrator_) data.set("state", "idle");
            data.set("root", paths_.root.generic_u8string());
            return ApiResponse::success(data);
        }
        if (request.segment(3) == "cancel") {
            if (request.method != "POST") {
                return ApiResponse::failure(ErrorCode::RequestFailed, "cancel 仅支持 POST");
            }
            if (migrator_) migrator_->cancel();
            json::Value data = migrator_ ? migrator_->status().to_json() : json::Value::object();
            data.set("root", paths_.root.generic_u8string());
            return ApiResponse::success(data);
        }
        // POST /music/data/migrate：{new_root, confirm:"MIGRATE"}
        if (!migrator_) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "未注入迁移器，无法迁移");
        }
        if (migrator_->active()) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "已有迁移任务正在进行");
        }
        const std::string new_root = request.body.get_string("new_root", request.body.get_string("root"));
        if (new_root.empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 new_root（新的数据目录）");
        }
        if (request.body.get_string("confirm") != "MIGRATE") {
            return ApiResponse::failure(ErrorCode::RequestFailed, "确认短语不匹配，未执行迁移");
        }
        const Status st = migrator_->start(new_root);
        if (!st.ok()) return ApiResponse::from_status(st);
        json::Value data = migrator_->status().to_json();
        data.set("root", paths_.root.generic_u8string());
        return ApiResponse::success(data);
    }

    if (action != "purge" && action != "clear") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知数据操作: " + action);
    }

    // POST /music/data/purge：{targets:[...]|["all"], confirm:"PURGE", dry_run?:bool}
    std::vector<std::string> requested;
    if (const json::Value* targets = request.body.find("targets"); targets && targets->is_array()) {
        for (const auto& item : targets->as_array()) {
            const std::string id = item.as_string();
            if (!id.empty()) requested.push_back(id);
        }
    } else if (const json::Value* all = request.body.find("targets"); all && all->is_string()) {
        requested.push_back(all->as_string());
    }
    if (requested.empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 targets（至少选择一项）");
    }

    const bool purge_all = std::find(requested.begin(), requested.end(), "all") != requested.end();
    const auto specs = data_group_specs(paths_);
    std::vector<const DataGroupSpec*> selected;
    for (const auto& id : requested) {
        if (id == "all") continue;
        const auto found = std::find_if(specs.begin(), specs.end(),
                                        [&id](const DataGroupSpec& spec) { return spec.id == id; });
        if (found == specs.end()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "未知数据分类: " + id);
        }
    }
    for (const auto& spec : specs) {
        const bool wanted = purge_all ||
                            std::find(requested.begin(), requested.end(), spec.id) != requested.end();
        if (wanted) selected.push_back(&spec);
    }

    const bool dry_run = request.body.get_bool("dry_run", false);
    if (!dry_run && request.body.get_string("confirm") != "PURGE") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "确认短语不匹配，未执行清除");
    }

    std::vector<std::string> selected_ids;
    for (const auto* spec : selected) selected_ids.push_back(spec->id);
    const auto chose = [&selected_ids](std::string_view id) {
        return std::find(selected_ids.begin(), selected_ids.end(), id) != selected_ids.end();
    };

    // 先停掉播放会话，避免删除正在使用的文件；下载任务随后从磁盘重载（文件已删即为空）
    if (!dry_run) engine_.reset_session();
    // 删日志目录前释放日志文件句柄，否则 Windows 上文件被占用无法删除
    const bool reset_logs = !dry_run && chose("logs");
    if (reset_logs) log_suspend_sinks();

    PurgeReport report;
    for (const auto* spec : selected) {
        for (const auto& path : spec->paths) {
            if (!inside_root(paths_.root, path)) {
                ++report.failed;
                continue;
            }
            if (dry_run) {
                const DataUsage usage = path_usage(path);
                report.bytes += usage.bytes;
                report.files += usage.files;
            } else {
                purge_entry(path, report);
            }
        }
    }

    json::Value purged = json::Value::array();
    for (const auto* spec : selected) purged.push_back(spec->id);

    if (!dry_run) {
        // 曲库相关目录被清空 → 重置索引（避免指向已删除的文件）
        if (chose("tracks") || chose("cache") || chose("index")) {
            index_.clear();
            index_.save();
        }
        if (cache_ && chose("cache")) cache_->set_config(CacheConfig());
        if (downloads_) downloads_->load();
        if (chose("plugins")) {
            std::vector<std::string> ids;
            for (const auto& manifest : plugins_.manifests()) ids.push_back(manifest.id);
            for (const auto& id : ids) plugins_.remove_manifest(id);
        }
        if (settings_) {
            if (chose("settings")) settings_->values() = AppSettings();
            settings_->save();   // 补齐 settings.json，避免下次读取仍拿到被删的旧文件
        }
        // 目录布局重新建好，服务可继续正常读写
        const Status layout = paths_.ensure_layout();
        if (reset_logs) log_resume_sinks();
        RM_LOG_WARN("data", "已清除数据: " + std::to_string(report.files) + " 个文件 / " +
                                std::to_string(report.bytes) + " 字节，失败 " +
                                std::to_string(report.failed) + " 项");
        if (!layout.ok()) {
            return ApiResponse::failure(layout.code, "数据已清除，但重建目录失败: " + layout.message);
        }
    }

    json::Value data = json::Value::object();
    data.set("dry_run", dry_run);
    data.set("root", paths_.root.generic_u8string());
    data.set("purged", purged);
    data.set("removed_files", static_cast<long long>(report.files));
    data.set("removed_bytes", static_cast<long long>(report.bytes));
    data.set("failed", static_cast<long long>(report.failed));
    return ApiResponse::success(data);
}

// 「打开所在文件夹」：POST /music/open-folder
//   body 三选一：task_id（下载任务，用其落盘路径）/ sha（曲库曲目）/ path（绝对路径或相对曲库根）
//   都没给 → 打开曲库 tracks 目录（即下载落盘位置）。
//   文件存在时选中该文件，目录则直接打开。
ApiResponse ApiDispatcher::h_open_folder(const ApiRequest& request) {
    const std::string task_id = request.body.get_string("task_id");
    const std::string sha = request.body.get_string("sha");
    const std::string raw_path = request.body.get_string("path");

    std::string target;
    if (!task_id.empty()) {
        if (!downloads_) return ApiResponse::failure(ErrorCode::RequestFailed, "下载模块未装配");
        auto task = downloads_->get(task_id);
        if (!task.ok()) return ApiResponse::from_status(task.status());
        if (task.value().path.empty()) {
            // 排队 / 下载中 / 失败的任务都还没有落盘文件，别让资源管理器去开一个不存在的目录
            return ApiResponse::failure(ErrorCode::FileNotFound, "该下载任务还没有落盘文件");
        }
        target = task.value().path;
    } else if (!sha.empty()) {
        auto resolved = audio_path_for(sha);
        if (!resolved.ok()) {
            return ApiResponse::failure(resolved.status().code,
                                        "该曲目还没有本地文件，下载后才能打开所在文件夹");
        }
        target = resolved.value();
    } else if (!raw_path.empty()) {
        std::filesystem::path file(raw_path);
        if (file.is_relative()) file = paths_.root / file;
        target = file.u8string();
    } else {
        // 兜底：打开下载落盘根目录
        target = paths_.tracks().u8string();
    }

    const Status opened = reveal_in_file_manager(target);
    if (!opened.ok()) {
        // 打不开时也把位置带回去：前端要弹窗告诉用户文件在哪、并让他复制路径
        ApiResponse failure = ApiResponse::from_status(opened);
        failure.data.set("path", std::filesystem::path(target).make_preferred().u8string());
        failure.data.set("folder", containing_folder(target));
        failure.data.set("low_integrity", process_is_low_integrity());
        return failure;
    }

    json::Value data = json::Value::object();
    // 曲库里存的 location 用 / 分隔，回显给用户前统一成原生分隔符
    data.set("path", std::filesystem::path(target).make_preferred().u8string());
    data.set("folder", containing_folder(target));
    return ApiResponse::success(data);
}

// ---------------------------------------------------------------- 格式转换（ffmpeg 功能插件，v0.18）
//
// 转码这件事本身交给 plugins/ffmpeg（Python 进程，通过 ffmpeg 命令行干活）；宿主只做三件事：
//   1. 找到声明了 convert 能力的功能插件，转发 op；
//   2. 把前端给的曲目 sha 解析成真实文件路径（浏览器拿不到本地路径，插件也不该猜到曲库在哪）；
//   3. 把进度 / 取消原样回传。
// 插件不在线时返回 1013 并给出启动提示，前端据此展示「自动安装 / 手动启动」引导。
namespace {

const PluginManifest* find_convert_plugin(const PluginRegistry& plugins) {
    for (const auto& manifest : plugins.manifests()) {
        if (manifest.type != PluginType::Function) continue;
        if (!manifest.has_capability("convert")) continue;
        return plugins.manifest_of(manifest.id);
    }
    return nullptr;
}

std::string plugin_command_hint(const PluginManifest& manifest) {
    std::string hint;
    for (size_t i = 0; i < manifest.command.size(); ++i) {
        if (i > 0) hint += ' ';
        hint += manifest.command[i];
    }
    return hint;
}

}  // namespace

ApiResponse ApiDispatcher::h_convert(const ApiRequest& request) {
    const PluginManifest* tool = find_convert_plugin(plugins_);
    if (tool == nullptr) {
        return ApiResponse::failure(ErrorCode::UnsupportedCapability,
                                    "没有可用的格式转换插件：把插件目录 plugins/ffmpeg 放到 --plugin-dir 指向的目录后重启宿主");
    }
    if (!plugins_.is_enabled(tool->id)) {
        return ApiResponse::failure(ErrorCode::PluginDisabled, "格式转换插件已禁用: " + tool->id);
    }
    if (tool->transport != "http" || tool->endpoint.empty()) {
        return ApiResponse::failure(ErrorCode::UnsupportedCapability,
                                    "格式转换插件未声明本地服务地址（transport=http + endpoint）");
    }

    const std::string endpoint = tool->endpoint;
    const std::string hint = plugin_command_hint(*tool);
    const std::string action = request.segment(2);

    auto invoke = [&](std::string_view op, const json::Value& params, int timeout_ms) {
        // 统一入口：插件注册了 pluginapi 会话就经 DISPATCH，否则退回 endpoint 直连
        return plugin_request(tool->id, endpoint, op, params, timeout_ms, hint);
    };

    if (action.empty() || action == "status") {
        auto reply = invoke("status", json::Value::object(), 15000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        return ApiResponse::success(reply.value());
    }
    if (action == "formats") {
        auto reply = invoke("formats", json::Value::object(), 30000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        return ApiResponse::success(reply.value());
    }
    if (action == "install") {
        const json::Value params = request.body.is_object() ? request.body : json::Value::object();
        auto reply = invoke("install", params, 30000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        return ApiResponse::success(reply.value());
    }
    if (action == "cancel") {
        auto reply = invoke("cancel", json::Value::object(), 15000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        return ApiResponse::success(reply.value());
    }
    if (action == "settings") {
        // 插件自身的默认值（ffmpeg 路径 / 下载源 / 默认输出目录 / 文件名模板）
        const json::Value params = request.body.is_object() ? request.body : json::Value::object();
        auto reply = invoke("settings", params, 15000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        return ApiResponse::success(reply.value());
    }
    if (action == "open-dir") {
        // 转换完成 / 输出目录：直接复用「打开所在文件夹」
        ApiRequest sub = request;
        json::Value body = json::Value::object();
        body.set("path", request.body.get_string("path", request.body.get_string("out_dir")));
        if (body.get_string("path").empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少输出目录");
        }
        sub.body = body;
        return h_open_folder(sub);
    }
    if (action == "start") {
        const json::Value* tracks = request.body.find("tracks");
        if (tracks == nullptr || !tracks->is_array() || tracks->as_array().empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 tracks（要转换的曲目列表）");
        }
        json::Value jobs = json::Value::array();
        json::Value skipped = json::Value::array();
        for (const json::Value& item : tracks->as_array()) {
            if (!item.is_object()) continue;
            const std::string sha = item.get_string("sha");
            const std::string title = item.get_string("name", item.get_string("title"));
            if (sha.empty()) {
                json::Value miss = json::Value::object();
                miss.set("name", title);
                miss.set("reason", "缺少 sha");
                skipped.push_back(miss);
                continue;
            }
            auto resolved = audio_path_for(sha);
            if (!resolved.ok()) {
                json::Value miss = json::Value::object();
                miss.set("name", title);
                miss.set("reason", resolved.status().message);
                skipped.push_back(miss);
                continue;
            }
            json::Value job = json::Value::object();
            job.set("path", resolved.value());
            job.set("title", title);
            job.set("artist", item.get_string("author", item.get_string("artist")));
            job.set("album", item.get_string("album"));
            job.set("sha", sha);
            jobs.push_back(job);
        }
        if (jobs.as_array().empty()) {
            ApiResponse response = ApiResponse::failure(ErrorCode::FileNotFound,
                                                        "所选曲目都没有本地文件（先在曲库下载后再转换）");
            response.data.set("skipped", skipped);
            return response;
        }
        json::Value params = json::Value::object();
        params.set("tracks", jobs);
        // 其余输出参数原样透传，具体取值由插件校验（格式 / 码率 / 采样率 / 声道 / 输出目录 / 覆盖策略）
        static const char* kPassthrough[] = {"format", "codec", "bitrate", "sample_rate", "channels",
                                             "bit_depth", "out_dir", "overwrite", "copy_tags",
                                             "normalize", "gain_db", "name_template", "verify"};
        for (const char* key : kPassthrough) {
            if (const json::Value* value = request.body.find(key); value != nullptr) {
                params.set(key, *value);
            }
        }
        auto reply = invoke("convert", params, 30000);
        if (!reply.ok()) return ApiResponse::from_status(reply.status());
        json::Value data = reply.value().is_object() ? reply.value() : json::Value::object();
        data.set("accepted", static_cast<long long>(jobs.as_array().size()));
        data.set("skipped", skipped);
        return ApiResponse::success(data);
    }
    return ApiResponse::failure(ErrorCode::RequestFailed, "未知转换操作: " + action);
}


// .rdl = JSON 歌单（几十 KB，前端直接 Blob 下载）；.rdm = zip（base.json + music/ + covers/）。
// 导入走 share_import（原始字节，HTTP 层在解析 JSON 之前分流）。

namespace {

// 导出结果 → JSON（供前端显示落盘位置与「打开所在文件夹」）
json::Value share_export_to_json(const ShareExportResult& result) {
    json::Value data = json::Value::object();
    data.set("dir", result.dir);
    data.set("file", result.file);
    data.set("count", static_cast<long long>(result.count));
    data.set("bytes", result.bytes);
    json::Value files = json::Value::array();
    for (const auto& file : result.files) files.push_back(file);
    data.set("files", files);
    json::Value skipped = json::Value::array();
    for (const auto& reason : result.skipped) skipped.push_back(reason);
    data.set("skipped", skipped);
    data.set("encrypted", result.encrypted);
    if (!result.file.empty()) {
        const std::filesystem::path file(result.file);
        const auto name = file.filename().u8string();
        data.set("download_name", std::string(reinterpret_cast<const char*>(name.c_str())));
    }
    return data;
}

// 文件名（去掉目录）小写化，用于把 .rdm 清单里的 file 映射到导入结果里的 path
std::string lower_basename(const std::string& path) {
    std::string text = std::filesystem::path(path).filename().u8string();
    for (char& c : text) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return text;
}

}  // namespace

ApiResponse ApiDispatcher::h_share(const ApiRequest& request) {
    const std::string action = request.segment(2);

    // GET /music/share/playlist?id=<歌单 id> → {filename, playlist:{…rdl…}}
    if (action == "playlist") {
        if (!playlists_) return ApiResponse::failure(ErrorCode::RequestFailed, "歌单模块未装配");
        const std::string id = request.query_value("id", request.body.get_string("id"));
        if (id.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少歌单 id");
        auto playlist = playlists_->get(id);
        if (!playlist.ok()) return ApiResponse::from_status(playlist.status());
        backfill_track_pics(playlist.value().tracks, meta_);
        json::Value data = json::Value::object();
        data.set("filename", share_safe_filename(playlist.value().name, "playlist") + ".rdl");
        data.set("playlist", share_rdl_from_playlist(playlist.value()));
        if (playlist.value().tracks.empty()) {
            data.set("empty", true);
        }
        RM_LOG_INFO("api", "分享歌单 " + id + "（" + std::to_string(playlist.value().tracks.size()) + " 首）");
        return ApiResponse::success(data);
    }

    // POST /music/share/export
    //   {mode:"folder"|"package", shas:[…], playlist_id?, name?, description?}
    //   playlist_id 存在时按歌单曲目导出（shas 为空则取歌单全部可定位曲目）
    if (action == "export") {
        if (request.method != "POST") {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "请使用 POST /music/share/export");
        }
        ShareExportOptions options;
        options.name = request.body.get_string("name");
        options.as_package = request.body.get_string("mode", "folder") == "package";
        options.author = request.body.get_string("author");
        options.password = request.body.get_string("password");
        if (!options.as_package) options.password.clear();   // 只有 .rdm 能加密，普通文件导出忽略密码
        std::vector<std::string> shas = string_array(request.body, "shas");

        const std::string playlist_id = request.body.get_string("playlist_id");
        if (!playlist_id.empty()) {
            if (!playlists_) return ApiResponse::failure(ErrorCode::RequestFailed, "歌单模块未装配");
            auto playlist = playlists_->get(playlist_id);
            if (!playlist.ok()) return ApiResponse::from_status(playlist.status());
            const Playlist& value = playlist.value();
            if (shas.empty()) {
                // 歌单里可能存的是在线引用：按 platform+item_id 反查同一首歌的本地文件
                for (const auto& track : value.tracks) {
                    if (!track.sha.empty()) {
                        shas.push_back(track.sha);
                        continue;
                    }
                    auto found = meta_.find_by_platform_id(track.platform, track.item_id);
                    if (!found.has_value()) continue;
                    auto base = meta_.read(*found);
                    if (base.ok() && !base.value().sha.empty()) shas.push_back(base.value().sha);
                }
            }
            if (options.name.empty()) options.name = value.name;
            options.playlist_name = value.name;
            options.playlist_description = value.description;
        }
        if (shas.empty()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "没有选择要导出的曲目");
        }

        auto exported = share_export_tracks(paths_, meta_, shas, options);
        if (!exported.ok()) return ApiResponse::from_status(exported.status());
        RM_LOG_INFO("api", std::string("导出曲目 ") + (options.as_package ? "(.rdm)" : "(文件)") + " " +
                             std::to_string(exported.value().count) + " 首 → " +
                             (exported.value().file.empty() ? exported.value().dir : exported.value().file));
        return ApiResponse::success(share_export_to_json(exported.value()));
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知分享操作: " + action);
}

// ---------------------------------------------------------------- 用户数据备份 / 迁移
//
// POST /music/backup/export {parts:[...], cookies:[...], note}
//   → 打包 .rdmbak 到 <root>/exports/，回下载地址与各类别数量
// POST /music/backup/import（原始字节，?dry_run=1 只预览）
ApiResponse ApiDispatcher::h_backup(const ApiRequest& request) {
    const std::string action = request.segment(2);
    if (action != "export") {
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知备份操作: " + action);
    }
    if (!playlists_ || !albums_ || !settings_) {
        return ApiResponse::failure(ErrorCode::RequestFailed, "备份模块未装配");
    }
    const json::Value* parts = request.body.find("parts");
    if (parts == nullptr || !parts->is_array() || parts->as_array().empty()) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "请至少勾选一个要导出的类别（parts）");
    }
    BackupSelection selection;
    for (const json::Value& part : parts->as_array()) {
        const std::string id = part.as_string();
        if (id == "library") {
            selection.library = true;
        } else if (id == "playlists") {
            selection.playlists = true;
        } else if (id == "cookies") {
            selection.cookies = true;
        } else if (id == "settings") {
            selection.settings = true;
        } else if (id == "skins" || id == "skin") {
            selection.skins = true;
        } else {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "未知的数据类别: " + id);
        }
    }
    BackupContext ctx{paths_, meta_, index_, *playlists_, *albums_, *settings_, &plugins_, plugin_dirs_};
    const json::Value* cookies = request.body.find("cookies");
    const json::Value external = (cookies != nullptr && cookies->is_array()) ? *cookies : json::Value::array();
    auto exported = export_user_data(ctx, selection, external, request.body.get_string("note"));
    if (!exported.ok()) return ApiResponse::from_status(exported.status());

    const BackupExportResult& value = exported.value();
    json::Value data = json::Value::object();
    data.set("name", value.name);
    data.set("bytes", value.bytes);
    data.set("download_url", "/music/share/download?name=" + value.name);
    data.set("tracks", static_cast<long long>(value.tracks));
    data.set("covers", static_cast<long long>(value.covers));
    data.set("playlists", static_cast<long long>(value.playlists));
    data.set("albums", static_cast<long long>(value.albums));
    data.set("cookies", static_cast<long long>(value.cookies));
    data.set("skins", static_cast<long long>(value.skins));
    data.set("settings", value.settings);
    json::Value part_list = json::Value::array();
    for (const std::string& id : selection.ids()) part_list.push_back(id);
    data.set("parts", part_list);
    return ApiResponse::success(data);
}

ApiResponse ApiDispatcher::backup_import(std::string_view filename, const std::string& data, bool dry_run) {
    (void)filename;   // 扩展名不参与判断：内容由 backup.json 自描述
    if (!playlists_ || !albums_ || !settings_) {
        return ApiResponse::failure(ErrorCode::RequestFailed, "备份模块未装配");
    }
    BackupContext ctx{paths_, meta_, index_, *playlists_, *albums_, *settings_, &plugins_, plugin_dirs_};
    auto imported = import_user_data(ctx, data, dry_run);
    if (!imported.ok()) return ApiResponse::from_status(imported.status());

    const BackupImportResult& value = imported.value();
    json::Value out = json::Value::object();
    out.set("dry_run", value.dry_run);
    out.set("format", value.format);
    out.set("created_at", value.created_at);
    out.set("tracks", static_cast<long long>(value.tracks));
    out.set("tracks_skipped", static_cast<long long>(value.tracks_skipped));
    out.set("playlists", static_cast<long long>(value.playlists));
    out.set("playlists_skipped", static_cast<long long>(value.playlists_skipped));
    out.set("albums", static_cast<long long>(value.albums));
    out.set("covers", static_cast<long long>(value.covers));
    out.set("cookies", static_cast<long long>(value.cookies));
    out.set("skins", static_cast<long long>(value.skins));
    out.set("settings", value.settings);
    json::Value parts = json::Value::array();
    for (const std::string& id : value.parts) parts.push_back(id);
    out.set("parts", parts);
    json::Value messages = json::Value::array();
    for (const std::string& message : value.messages) messages.push_back(message);
    out.set("messages", messages);
    return ApiResponse::success(out);
}

// 原始字节导入：按扩展名分流（.rdl 歌单 / .rdm 音频包 / 其它按普通音频）
ApiResponse ApiDispatcher::share_import(std::string_view filename, const std::string& data,
                                        const std::string& password) {
    const std::string kind = share_kind_of_filename(filename);
    if (data.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "上传内容为空");

    if (kind == "playlist") {
        if (!playlists_) return ApiResponse::failure(ErrorCode::RequestFailed, "歌单模块未装配");
        json::ParseError parse_error;
        json::Value parsed = json::Value::parse(data, &parse_error);
        if (parsed.is_null()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                        "歌单文件不是合法 JSON: " + parse_error.message);
        }
        auto playlist = share_playlist_from_rdl(parsed);
        if (!playlist.ok()) return ApiResponse::from_status(playlist.status());

        auto created = playlists_->create(playlist.value().name, playlist.value().description, "local",
                                          std::string(), playlist.value().pic);
        if (!created.ok()) return ApiResponse::from_status(created.status());
        const size_t total = playlist.value().tracks.size();
        auto updated = playlists_->add_tracks(created.value().id, playlist.value().tracks);
        if (!updated.ok()) return ApiResponse::from_status(updated.status());

        json::Value result = json::Value::object();
        result.set("kind", "playlist");
        result.set("playlist_id", created.value().id);
        result.set("name", created.value().name);
        result.set("track_count", static_cast<long long>(updated.value().tracks.size()));
        result.set("declared_tracks", static_cast<long long>(total));
        result.set("imported", 0);
        result.set("skipped", 0);
        result.set("failed", 0);
        RM_LOG_INFO("api", "导入歌单文件 " + std::string(filename) + " → " + created.value().id + "（" +
                             std::to_string(updated.value().tracks.size()) + " 首）");
        return ApiResponse::success(result);
    }

    if (kind == "package") {
        if (!importer_) return ApiResponse::failure(ErrorCode::RequestFailed, "导入模块未装配");
        auto opened = share_open_package(paths_, data, password);
        if (!opened.ok()) return ApiResponse::from_status(opened.status());
        SharePackage package = opened.value();
        const size_t covers = share_import_covers(paths_, package);

        // 音频统一交给导入模块（copy + skip 冲突；标签解析失败时回退文件名）
        json::Value paths = json::Value::array();
        paths.push_back(package.audio_dir.u8string());
        json::Value import_request = json::Value::object();
        import_request.set("paths", paths);
        import_request.set("mode", std::string("copy"));
        import_request.set("conflict", std::string("skip"));
        import_request.set("tag_fallback", std::string("filename"));
        import_request.set("recursive", true);

        int imported = 0;
        int skipped = 0;
        int failed = 0;
        std::map<std::string, std::string> sha_by_file;   // 文件名（小写）→ 导入后的 sha
        auto report = importer_->run(import_request);
        if (!report.ok()) {
            share_discard_package(package);
            return ApiResponse::from_status(report.status());
        }
        imported = static_cast<int>(report.value().get_int("imported", 0));
        skipped = static_cast<int>(report.value().get_int("skipped", 0));
        failed = static_cast<int>(report.value().get_int("failed", 0));
        if (const json::Value* items = report.value().find("items"); items != nullptr && items->is_array()) {
            for (const auto& item : items->as_array()) {
                const std::string path = item.get_string("path");
                const std::string sha = item.get_string("sha");
                if (path.empty() || sha.empty()) continue;
                sha_by_file[lower_basename(path)] = sha;
            }
        }

        // 用清单还原歌单（sha 匹配为主，文件名兜底）
        std::vector<PlaylistTrack> tracks;
        const json::Value* list = package.manifest.find("tracks");
        if (list != nullptr && list->is_array()) {
            for (const auto& entry : list->as_array()) {
                if (!entry.is_object()) continue;
                std::string sha = entry.get_string("sha");
                auto found = sha.empty() ? std::optional<MetaPath>() : meta_.find_by_sha(sha);
                if (!found.has_value()) {
                    const auto by_name = sha_by_file.find(lower_basename(entry.get_string("file")));
                    if (by_name != sha_by_file.end()) {
                        sha = by_name->second;
                        found = meta_.find_by_sha(sha);
                    }
                }
                PlaylistTrack track;
                if (found.has_value()) {
                    auto base = meta_.read(*found);
                    if (base.ok()) track = PlaylistTrack::from_base(base.value());
                }
                if (track.name.empty()) {
                    // 曲库里找不到（比如导入被跳过且本机没有）：按清单字段还原引用
                    track.platform = entry.get_string("platform", "local");
                    track.sha = sha;
                    track.item_id = entry.get_string("item_id", sha);
                    track.name = entry.get_string("name");
                    track.author = entry.get_string("author");
                    track.pic = entry.get_string("cover", entry.get_string("pic"));
                    track.duration_seconds = static_cast<int>(entry.get_int("duration", 0));
                    track.group_key = entry.get_string("group_key");
                }
                if (track.name.empty()) continue;
                if (track.pic.empty()) track.pic = entry.get_string("cover", entry.get_string("pic"));
                track.added_at = collections_now_seconds();
                tracks.push_back(std::move(track));
            }
        }

        std::string playlist_id;
        std::string playlist_name;
        if (playlists_ && !tracks.empty()) {
            playlist_name = package.playlist_name.empty() ? package.name : package.playlist_name;
            if (playlist_name.empty()) playlist_name = "导入的音频包";
            auto created = playlists_->create(playlist_name, package.playlist_description, "local");
            if (created.ok()) {
                auto updated = playlists_->add_tracks(created.value().id, tracks);
                if (updated.ok()) playlist_id = created.value().id;
            }
        }

        json::Value result = json::Value::object();
        result.set("kind", "package");
        result.set("name", package.name.empty() ? std::string(filename) : package.name);
        result.set("declared_tracks", static_cast<long long>(package.declared_tracks));
        result.set("imported", imported);
        result.set("skipped", skipped);
        result.set("failed", failed);
        result.set("covers", static_cast<long long>(covers));
        result.set("playlist_id", playlist_id);
        result.set("playlist_name", playlist_id.empty() ? std::string() : playlist_name);
        result.set("track_count", static_cast<long long>(tracks.size()));
        result.set("author", package.author);
        result.set("signature_ok", package.signature_ok);
        result.set("encrypted", package.encrypted);
        RM_LOG_INFO("api", "导入音频包 " + std::string(filename) + "：导入 " + std::to_string(imported) +
                             " 首（跳过 " + std::to_string(skipped) + "，失败 " + std::to_string(failed) +
                             "），歌单 " + (playlist_id.empty() ? std::string("未创建") : playlist_id));
        share_discard_package(package);
        return ApiResponse::success(result);
    }

    // 其它扩展名按普通音频处理（与上传导入同一条路径）
    return import_upload(filename, data);
}

// 导出产物（exports/<name>）→ 绝对路径；只允许 exports 下的单层文件名
Result<std::string> ApiDispatcher::export_file_for(std::string_view name) const {
    std::string text(name);
    std::replace(text.begin(), text.end(), '\\', '/');
    if (text.empty() || text.find('/') != std::string::npos || text.find("..") != std::string::npos) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "导出文件名不合法: " + text);
    }
    const std::filesystem::path file = paths_.exports() / text;
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file, ec) || ec) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "导出文件不存在: " + text);
    }
    return Result<std::string>::success(file.u8string());
}

// ---------------------------------------------------------------- 皮肤自动备份
//
// 自定义外观改一次就往 <root>/skins/ 里落一份 .rsk，用户改崩了能一键还原。
// 只保留最近 kSkinBackupKeep 份，避免每拖一次滑块就堆一个文件。

namespace {

constexpr size_t kSkinBackupKeep = 12;
// 视频壁纸的皮肤包可以到 60 MB 上下（前端打包上限 64 MB），24 MB 会直接把「含视频的皮肤」
// 挡在自动备份之外 —— 用户看到的就是「自动备份只存了配色，壁纸没进来」。
constexpr size_t kSkinBackupMaxBytes = 96u * 1024u * 1024u;

std::filesystem::path skin_backup_dir(const LibraryPaths& paths) { return paths.root / "skins"; }

std::string skin_path_text(const std::filesystem::path& path) { return path.generic_u8string(); }

bool ends_with_ci(const std::string& text, const std::string& suffix) {
    if (text.size() < suffix.size()) return false;
    for (size_t i = 0; i < suffix.size(); ++i) {
        const char a = static_cast<char>(std::tolower(static_cast<unsigned char>(text[text.size() - suffix.size() + i])));
        const char b = static_cast<char>(std::tolower(static_cast<unsigned char>(suffix[i])));
        if (a != b) return false;
    }
    return true;
}

// 备份文件名：去掉非法字符、限定单层、补 .rsk 后缀
std::string skin_backup_name(std::string_view raw) {
    std::string name = share_safe_filename(raw.empty() ? "backup.rsk" : std::string(raw), "backup.rsk");
    const size_t slash = name.find_last_of("/\\");
    if (slash != std::string::npos) name = name.substr(slash + 1);
    if (!ends_with_ci(name, ".rsk")) name += ".rsk";
    return name;
}

long long file_time_seconds(const std::filesystem::path& file) {
    std::error_code ec;
    const auto stamp = std::filesystem::last_write_time(file, ec);
    if (ec) return 0;
    const auto sys = std::chrono::time_point_cast<std::chrono::system_clock::duration>(
        stamp - std::filesystem::file_time_type::clock::now() + std::chrono::system_clock::now());
    return static_cast<long long>(std::chrono::system_clock::to_time_t(sys));
}

}  // namespace

ApiResponse ApiDispatcher::skin_backup_upload(std::string_view filename, const std::string& data) {
    if (data.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "备份内容为空");
    if (data.size() > kSkinBackupMaxBytes) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "皮肤包超过 96 MB，不做自动备份");
    }
    // 只收 zip（.rsk 就是 zip）：前两字节必须是 PK
    if (data.size() < 8 || data[0] != 'P' || data[1] != 'K') {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "不是有效的 .rsk 皮肤包");
    }
    const std::filesystem::path dir = skin_backup_dir(paths_);
    std::error_code ec;
    std::filesystem::create_directories(dir, ec);
    if (ec) return ApiResponse::failure(ErrorCode::RequestFailed, "无法创建备份目录: " + ec.message());

    const std::string name = skin_backup_name(filename);
    const std::filesystem::path target = dir / std::filesystem::u8path(name);
    {
        std::ofstream out(target, std::ios::binary | std::ios::trunc);
        if (!out) return ApiResponse::failure(ErrorCode::RequestFailed, "无法写入备份文件");
        out.write(data.data(), static_cast<std::streamsize>(data.size()));
        out.flush();
        if (!out.good()) return ApiResponse::failure(ErrorCode::RequestFailed, "备份文件写入失败（磁盘满？）");
    }

    // 按修改时间清理旧备份：只清「自动备份-时间戳」这一族，保留 12 份。
    // 分皮肤备份（皮肤-<名字>.rsk）每套皮肤只有一个文件、会被新内容覆盖，
    // 不能被总量上限顺手删掉 —— 否则皮肤越多、越早的那几套越先消失。
    struct Item { long long at; std::filesystem::path path; };
    std::vector<Item> items;
    std::vector<Item> auto_items;
    std::filesystem::directory_iterator it(dir, ec);
    const std::filesystem::directory_iterator end;
    while (!ec && it != end) {
        const auto path = it->path();
        std::error_code fec;
        const bool regular = it->is_regular_file(fec);
        it.increment(ec);
        if (regular && ends_with_ci(path.filename().u8string(), ".rsk")) {
            Item item{file_time_seconds(path), path};
            items.push_back(item);
            if (path.filename().u8string().rfind("自动备份-", 0) == 0) auto_items.push_back(item);
        }
    }
    if (auto_items.size() > kSkinBackupKeep) {
        std::sort(auto_items.begin(), auto_items.end(), [](const Item& a, const Item& b) { return a.at < b.at; });
        const size_t extra = auto_items.size() - kSkinBackupKeep;
        for (size_t i = 0; i < extra; ++i) {
            std::error_code rm_ec;
            std::filesystem::remove(auto_items[i].path, rm_ec);
        }
    }

    json::Value result = json::Value::object();
    result.set("saved", true);
    result.set("name", name);
    result.set("dir", skin_path_text(dir));
    result.set("bytes", static_cast<long long>(data.size()));
    result.set("at", file_time_seconds(target));
    long long remaining = 0;
    for (const auto& entry : items) {
        std::error_code exists_ec;
        if (std::filesystem::is_regular_file(entry.path, exists_ec) && !exists_ec) ++remaining;
    }
    result.set("total", remaining);
    RM_LOG_INFO("api", "皮肤自动备份 " + name + "（" + std::to_string(data.size()) + " 字节）");
    return ApiResponse::success(result);
}

Result<std::string> ApiDispatcher::skin_backup_path_for(std::string_view name) const {
    std::string text(name);
    std::replace(text.begin(), text.end(), '\\', '/');
    if (text.empty() || text.find('/') != std::string::npos || text.find("..") != std::string::npos) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "备份文件名不合法: " + text);
    }
    const std::filesystem::path file = skin_backup_dir(paths_) / std::filesystem::u8path(text);
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file, ec) || ec) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "备份文件不存在: " + text);
    }
    return Result<std::string>::success(file.u8string());
}

// ---------------------------------------------------------------- 动态壁纸（GIF / MP4）
//
// 动图 / 视频壁纸动辄几十 MB，塞不进去 localStorage（多数环境 5 MB 配额），
// 所以统一落到 <root>/skins/wallpapers/，前端只把 URL 写进 appearance.bg_image。
// 读取走 /music/wallpaper/<name>（http 层，支持 Range：<video> 循环播放与拖动都需要 206）。

namespace {

constexpr size_t kWallpaperMaxBytes = 96u * 1024u * 1024u;
constexpr size_t kWallpaperKeep = 8;   // 目录里最多留 8 份，换图不会堆垃圾

std::filesystem::path wallpaper_dir(const LibraryPaths& paths) {
    return paths.root / "skins" / "wallpapers";
}

std::string lower_text(std::string text) {
    for (char& c : text) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return text;
}

// 扩展名（小写、不含点）；没有扩展名返回空
std::string wallpaper_ext(std::string_view raw) {
    std::string name(raw);
    const size_t slash = name.find_last_of("/\\");
    if (slash != std::string::npos) name = name.substr(slash + 1);
    const size_t dot = name.find_last_of('.');
    if (dot == std::string::npos || dot + 1 >= name.size()) return std::string();
    return lower_text(name.substr(dot + 1));
}

bool wallpaper_ext_supported(const std::string& ext) {
    return ext == "gif" || ext == "mp4" || ext == "webm" || ext == "m4v" ||
           ext == "png" || ext == "jpg" || ext == "jpeg" || ext == "webp";
}

// 前端按这个值决定用 <video>、逐帧解码还是普通背景图
std::string wallpaper_kind_of_ext(const std::string& ext) {
    if (ext == "gif") return "gif";
    if (ext == "mp4" || ext == "webm" || ext == "m4v") return "video";
    return "image";
}

// 内容嗅探：防止把任意文件改个后缀就当壁纸塞进来（前端 <video> 拿到假文件只会黑屏）
bool wallpaper_magic_ok(const std::string& ext, const std::string& data) {
    const auto has = [&data](size_t at, const char* sig, size_t len) {
        return data.size() >= at + len && std::memcmp(data.data() + at, sig, len) == 0;
    };
    if (ext == "gif") return has(0, "GIF8", 4);
    if (ext == "mp4" || ext == "m4v") return has(4, "ftyp", 4);
    if (ext == "webm") return has(0, "\x1A\x45\xDF\xA3", 4);
    if (ext == "png") return has(0, "\x89PNG", 4);
    if (ext == "jpg" || ext == "jpeg") return has(0, "\xFF\xD8\xFF", 3);
    if (ext == "webp") return has(0, "RIFF", 4) && has(8, "WEBP", 4);
    return false;
}

// 只允许单层文件名：壁纸名由服务端生成，这里再兜一层防路径穿越
bool wallpaper_name_safe(std::string_view raw) {
    const std::string text(raw);
    if (text.empty() || text.size() > 128) return false;
    if (text.find('/') != std::string::npos || text.find('\\') != std::string::npos) return false;
    if (text.find("..") != std::string::npos) return false;
    return true;
}

}  // namespace

ApiResponse ApiDispatcher::wallpaper_upload(std::string_view filename, const std::string& data) {
    if (data.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "壁纸内容为空");
    if (data.size() > kWallpaperMaxBytes) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "壁纸超过 96 MB，换个小一点的文件");
    }
    const std::string ext = wallpaper_ext(filename);
    if (!wallpaper_ext_supported(ext)) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "只支持 GIF / MP4 / WebM / PNG / JPG / WebP");
    }
    if (!wallpaper_magic_ok(ext, data)) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "文件内容与扩展名不匹配，可能不是真正的 ." + ext);
    }

    const std::filesystem::path dir = wallpaper_dir(paths_);
    std::error_code ec;
    std::filesystem::create_directories(dir, ec);
    if (ec) return ApiResponse::failure(ErrorCode::RequestFailed, "无法创建壁纸目录: " + ec.message());

    // 内容hash命名：同一张图重复上传不会产生多余文件
    const std::string name = "wall-" + crypto::sha256_hex(data).substr(0, 20) + "." + ext;
    const std::filesystem::path target = dir / std::filesystem::u8path(name);
    {
        std::ofstream out(target, std::ios::binary | std::ios::trunc);
        if (!out) return ApiResponse::failure(ErrorCode::RequestFailed, "无法写入壁纸文件");
        out.write(data.data(), static_cast<std::streamsize>(data.size()));
        out.flush();
        if (!out.good()) return ApiResponse::failure(ErrorCode::RequestFailed, "壁纸写入失败（磁盘满？）");
    }

    // 清理：只保留最近 kWallpaperKeep 份，刚写入的这份永远保留
    struct Item { long long at; std::filesystem::path path; };
    std::vector<Item> items;
    std::filesystem::directory_iterator it(dir, ec);
    const std::filesystem::directory_iterator end;
    while (!ec && it != end) {
        const auto path = it->path();
        std::error_code fec;
        const bool regular = it->is_regular_file(fec);
        it.increment(ec);
        if (!regular || path.filename() == target.filename()) continue;
        if (!wallpaper_ext_supported(wallpaper_ext(path.filename().u8string()))) continue;
        items.push_back({file_time_seconds(path), path});
    }
    if (items.size() >= kWallpaperKeep) {
        std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.at < b.at; });
        const size_t extra = items.size() + 1 - kWallpaperKeep;
        for (size_t i = 0; i < extra && i < items.size(); ++i) {
            std::error_code rm_ec;
            std::filesystem::remove(items[i].path, rm_ec);
        }
    }

    json::Value result = json::Value::object();
    result.set("url", "/music/wallpaper/" + name);
    result.set("name", name);
    result.set("kind", wallpaper_kind_of_ext(ext));
    result.set("bytes", static_cast<long long>(data.size()));
    result.set("dir", skin_path_text(dir));
    RM_LOG_INFO("api", "动态壁纸已保存 " + name + "（" + std::to_string(data.size()) + " 字节）");
    return ApiResponse::success(result);
}

Result<std::string> ApiDispatcher::wallpaper_path_for(std::string_view name) const {
    if (!wallpaper_name_safe(name)) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "壁纸文件名不合法");
    }
    const std::filesystem::path file = wallpaper_dir(paths_) / std::filesystem::u8path(std::string(name));
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file, ec) || ec) {
        return Result<std::string>::failure(ErrorCode::FileNotFound, "壁纸不存在: " + std::string(name));
    }
    return Result<std::string>::success(file.u8string());
}

ApiResponse ApiDispatcher::wallpaper_remove(std::string_view name) {
    if (!wallpaper_name_safe(name)) {
        return ApiResponse::failure(ErrorCode::InvalidMetadata, "壁纸文件名不合法");
    }
    const std::filesystem::path target = wallpaper_dir(paths_) / std::filesystem::u8path(std::string(name));
    std::error_code ec;
    const bool removed = std::filesystem::remove(target, ec);
    json::Value result = json::Value::object();
    result.set("removed", removed);
    result.set("name", std::string(name));
    return ApiResponse::success(result);
}

ApiResponse ApiDispatcher::h_wallpaper(const ApiRequest& request) {
    const std::string action = request.segment(2);
    if (action == "remove" || action == "delete") {
        const std::string name = request.body.get_string("name");
        if (name.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少壁纸文件名");
        return wallpaper_remove(name);
    }
    return ApiResponse::failure(ErrorCode::RequestFailed, "未知壁纸接口: " + request.path);
}

ApiResponse ApiDispatcher::h_skin(const ApiRequest& request) {
    const std::string action = request.segment(2);
    const std::filesystem::path dir = skin_backup_dir(paths_);

    // GET /music/skin/backups：列出备份（新的在前）
    if (action == "backups" || action == "list") {
        if (request.method == "POST") {
            // POST /music/skin/backups {action:"delete", name:"xxx.rsk"}
            const std::string op = request.body.get_string("action");
            const std::string name = request.body.get_string("name");
            if (op != "delete") return ApiResponse::failure(ErrorCode::InvalidMetadata, "未知备份操作: " + op);
            if (name.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少备份文件名");
            const std::string safe = skin_backup_name(name);
            const std::filesystem::path target = dir / std::filesystem::u8path(safe);
            std::error_code ec;
            const bool removed = std::filesystem::remove(target, ec);
            if (!removed) return ApiResponse::failure(ErrorCode::FileNotFound, "备份不存在或已被删除");
            json::Value result = json::Value::object();
            result.set("deleted", true);
            result.set("name", safe);
            return ApiResponse::success(result);
        }
        json::Value list = json::Value::array();
        std::error_code ec;
        std::filesystem::directory_iterator it(dir, ec);
        const std::filesystem::directory_iterator end;
        struct Item { long long at; std::string name; long long bytes; };
        std::vector<Item> items;
        while (!ec && it != end) {
            const auto path = it->path();
            std::error_code fec;
            const bool regular = it->is_regular_file(fec);
            it.increment(ec);
            if (!regular || !ends_with_ci(path.filename().u8string(), ".rsk")) continue;
            std::error_code sec;
            const auto size = std::filesystem::file_size(path, sec);
            items.push_back({file_time_seconds(path), path.filename().u8string(),
                             sec ? 0 : static_cast<long long>(size)});
        }
        std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.at > b.at; });
        for (const auto& item : items) {
            json::Value entry = json::Value::object();
            entry.set("name", item.name);
            entry.set("bytes", item.bytes);
            entry.set("at", item.at);
            list.push_back(entry);
        }
        json::Value data = json::Value::object();
        data.set("dir", skin_path_text(dir));
        data.set("items", list);
        data.set("keep", static_cast<long long>(kSkinBackupKeep));
        return ApiResponse::success(data);
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知皮肤接口: " + request.path);
}

// ---------------------------------------------------------------- 多语言（.rlan 语言包）
//
// 内置语言包是静态文件（web/langs/*.rlan），随前端一起发版；用户导入的包落在
// <root>/langs/，两者同名时以数据目录里的为准（官方包可以不发版就更新）。
// 包里就是 JSON（中文原文 → 译文），服务端不解释内容，只做体积/id 校验与存取。
namespace {

constexpr size_t kLangPackMaxBytes = 4u * 1024u * 1024u;

std::filesystem::path lang_dir(const LibraryPaths& paths) {
    return paths.root / "langs";
}

// 语言包 id 同时是文件名，必须是安全字符，避免路径穿越
bool lang_id_safe(std::string_view raw) {
    if (raw.size() < 2 || raw.size() > 32) return false;
    for (char c : raw) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '-' || c == '_';
        if (!ok) return false;
    }
    return true;
}

std::string lang_str(const json::Value& pack, const char* key, size_t max_len) {
    std::string value = pack.get_string(key);
    if (value.size() > max_len) value.resize(max_len);
    return value;
}

json::Value lang_meta(const json::Value& pack, long long bytes, long long at) {
    json::Value meta = json::Value::object();
    meta.set("id", lang_str(pack, "id", 32));
    meta.set("name", lang_str(pack, "name", 80));
    meta.set("native_name", lang_str(pack, "native_name", 80));
    meta.set("author", lang_str(pack, "author", 80));
    meta.set("version", lang_str(pack, "version", 32));
    meta.set("description", lang_str(pack, "description", 300));
    meta.set("inherit", lang_str(pack, "inherit", 32));
    long long count = 0;
    if (const json::Value* strings = pack.find("strings"); strings && strings->is_object()) {
        count += static_cast<long long>(strings->as_object().size());
    }
    if (const json::Value* patterns = pack.find("patterns"); patterns && patterns->is_array()) {
        count += static_cast<long long>(patterns->as_array().size());
    }
    meta.set("count", count);
    meta.set("bytes", bytes);
    meta.set("at", at);
    return meta;
}

}  // namespace

ApiResponse ApiDispatcher::h_langs(const ApiRequest& request) {
    const std::filesystem::path dir = lang_dir(paths_);
    const std::string action = request.segment(2);

    // GET /music/langs/content?id=en-US —— 取整包（前端解析成词表）
    if (action == "content" || action == "get") {
        const std::string id = request.query_value("id", "");
        if (!lang_id_safe(id)) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "语言包 id 不合法: " + id);
        }
        const std::filesystem::path file = dir / std::filesystem::u8path(id + ".rlan");
        std::error_code ec;
        if (!std::filesystem::exists(file, ec) || ec) {
            return ApiResponse::failure(ErrorCode::FileNotFound, "语言包不存在: " + id);
        }
        auto text = read_text_file(file);
        if (!text.ok()) return ApiResponse::from_status(text.status());
        json::Value parsed = json::Value::parse(text.value());
        if (!parsed.is_object()) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "语言包内容不是合法 JSON: " + id);
        }
        json::Value data = json::Value::object();
        data.set("pack", parsed);
        return ApiResponse::success(data);
    }

    if (request.method == "POST") {
        // POST /music/langs/remove {id}
        if (action == "remove" || action == "delete") {
            const std::string id = request.body.get_string("id");
            if (!lang_id_safe(id)) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "语言包 id 不合法: " + id);
            }
            const std::filesystem::path file = dir / std::filesystem::u8path(id + ".rlan");
            std::error_code ec;
            const bool removed = std::filesystem::remove(file, ec);
            if (!removed) {
                return ApiResponse::failure(ErrorCode::FileNotFound, "语言包不存在: " + id);
            }
            json::Value data = json::Value::object();
            data.set("removed", true);
            data.set("id", id);
            return ApiResponse::success(data);
        }

        // POST /music/langs/import {filename, pack:{...}}
        if (action == "import" || action == "save") {
            const json::Value* pack = request.body.find("pack");
            if (!pack || !pack->is_object()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少 pack 字段（语言包内容）");
            }
            const std::string id = pack->get_string("id");
            if (!lang_id_safe(id)) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata,
                                            "语言包 id 只能用字母 / 数字 / - / _（2-32 位）: " + id);
            }
            const std::string name = pack->get_string("name");
            if (name.empty()) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "语言包缺少 name（显示名）");
            }
            const std::string text = pack->dump(2);
            if (text.size() > kLangPackMaxBytes) {
                return ApiResponse::failure(ErrorCode::InvalidMetadata, "语言包超过 4 MB，太大了");
            }
            std::error_code ec;
            std::filesystem::create_directories(dir, ec);
            if (ec) {
                return ApiResponse::failure(ErrorCode::RequestFailed, "无法创建语言包目录: " + ec.message());
            }
            auto written = write_text_file_atomic(dir, dir / std::filesystem::u8path(id + ".rlan"), text);
            if (!written.ok()) return ApiResponse::from_status(written);
            const std::filesystem::path saved = dir / std::filesystem::u8path(id + ".rlan");
            json::Value data = json::Value::object();
            data.set("item", lang_meta(*pack, static_cast<long long>(text.size()), file_time_seconds(saved)));
            RM_LOG_INFO("langs", "导入语言包 " + id + "（" + std::to_string(text.size()) + " 字节）");
            return ApiResponse::success(data);
        }

        return ApiResponse::failure(ErrorCode::RequestFailed, "未知语言包接口: " + request.path);
    }

    // GET /music/langs —— 列出数据目录里已导入的包（内置包由前端静态加载）
    json::Value items = json::Value::array();
    std::error_code ec;
    std::filesystem::directory_iterator it(dir, ec);
    const std::filesystem::directory_iterator end;
    struct Item { long long at; json::Value meta; };
    std::vector<Item> collected;
    while (!ec && it != end) {
        const auto path = it->path();
        std::error_code fec;
        const bool regular = it->is_regular_file(fec);
        it.increment(ec);
        if (!regular || !ends_with_ci(path.filename().u8string(), ".rlan")) continue;
        auto text = read_text_file(path);
        if (!text.ok()) continue;
        json::Value parsed = json::Value::parse(text.value());
        if (!parsed.is_object()) continue;
        std::error_code sec;
        const auto size = std::filesystem::file_size(path, sec);
        collected.push_back({file_time_seconds(path),
                             lang_meta(parsed, sec ? 0 : static_cast<long long>(size), file_time_seconds(path))});
    }
    std::sort(collected.begin(), collected.end(),
              [](const Item& a, const Item& b) { return a.at > b.at; });
    for (auto& item : collected) items.push_back(item.meta);

    json::Value data = json::Value::object();
    data.set("dir", dir.u8string());
    data.set("items", items);
    return ApiResponse::success(data);
}

// 本地账户会话 / 曲库权限的前置校验（供 HTTP 层原始字节上传路径调用）
ApiResponse ApiDispatcher::authorize_upload(const std::string& token, bool library_write) {
    if (accounts_ == nullptr) return ApiResponse::success();
    if (!accounts_->initialized()) {
        return ApiResponse::failure(ErrorCode::Unauthorized, "尚未注册本地账户，请先完成首次注册并设置密码");
    }
    std::string active_account;
    if (accounts_->require_login()) {
        auto resolved = accounts_->resolve_session(token);
        if (!resolved.has_value()) {
            return ApiResponse::failure(ErrorCode::Unauthorized, "未登录或会话已过期，请重新登录");
        }
        active_account = *resolved;
    } else {
        active_account = accounts_->context_account();
        if (active_account.empty() || !accounts_->account_exists(active_account)) {
            active_account = accounts_->owner_account_id();
        }
    }
    accounts_->set_context_account(active_account);
    if (library_write && accounts_->library_access_level(active_account) == "none") {
        return ApiResponse::failure(ErrorCode::PermissionDenied,
                                    "曲库未向当前账户开放，请让曲库所有者在 设置 → 账号 → 曲库权限 中开放");
    }
    return ApiResponse::success();
}

namespace {

bool account_plugin_capable(const PluginManifest& manifest) {
    for (const auto& cap : manifest.capabilities) {
        if (cap == "check_login" || cap == "login_cookie" || cap == "login_qr_start" ||
            cap == "login_qr_check" || cap == "login_phone") {
            return true;
        }
    }
    return false;
}

std::string manifest_platform(const PluginManifest& manifest) {
    return manifest.platforms.empty() ? manifest.id : manifest.platforms.front();
}

void strip_account_secrets(json::Value& value) {
    if (!value.is_object()) return;
    value.erase("credential");
    value.erase("cookie");
    value.erase("_host_account");
}

std::vector<std::string> json_string_list(const json::Value* value) {
    std::vector<std::string> out;
    if (value == nullptr || !value->is_array()) return out;
    for (const auto& item : value->as_array()) {
        if (item.is_string() && !item.as_string().empty()) out.push_back(item.as_string());
    }
    return out;
}

}  // namespace

// /music/accounts 系列：账号设置项的后端（本地账户 / 插件账户 / 曲库归属）
ApiResponse ApiDispatcher::h_accounts(const ApiRequest& request) {
    if (accounts_ == nullptr) {
        return ApiResponse::failure(ErrorCode::RequestFailed, "宿主账户模块未装配");
    }
    const std::string sub = request.segment(2);    // status / register / login / logout / plugins / library / create / update ...
    const std::string seg3 = request.segment(3);
    const std::string seg4 = request.segment(4);

    // ---- 解析当前登录账户（会话仅存在宿主内存；未开启登录锁时回退到最近账户 / 所有者） ----
    auto resolved = accounts_->resolve_session(request.account_token);
    const bool lock_disabled = accounts_->initialized() && !accounts_->require_login();
    std::string current;
    if (resolved.has_value()) {
        current = *resolved;
    } else if (lock_disabled) {
        current = accounts_->context_account();
        if (current.empty() || !accounts_->account_exists(current)) current = accounts_->owner_account_id();
    }
    const bool authed = resolved.has_value() || lock_disabled;
    if (!current.empty()) accounts_->set_context_account(current);

    auto auth_failure = [&]() {
        return ApiResponse::failure(ErrorCode::Unauthorized, "未登录或会话已过期，请重新登录");
    };
    auto account_of = [&](const std::string& id) -> const LocalAccountInfo* {
        return accounts_->find_account(id);
    };
    auto require_admin = [&]() -> const LocalAccountInfo* {
        const LocalAccountInfo* me = account_of(current);
        return (me != nullptr && me->is_admin()) ? me : nullptr;
    };
    auto find_source = [&](const std::string& plugin_id) -> std::shared_ptr<ISourcePlugin> {
        for (const auto& source : plugins_.enabled_sources()) {
            if (source != nullptr && source->manifest().id == plugin_id) return source;
        }
        return nullptr;
    };
    auto request_plugin = [&](const std::shared_ptr<ISourcePlugin>& source, const std::string& plugin_id,
                              const std::string& op, const json::Value& params) {
        json::Value forwarded = accounts_->augment_plugin_params(plugin_id, op, params);
        return source->request(op, forwarded);
    };
    auto import_legacy_cookies = [&](const std::string& owner_id) {
        // 老版本插件把 Cookie 存在插件目录的 cookie.txt：首次建立本地账户时迁移进宿主账户
        for (const auto& manifest : plugins_.manifests()) {
            if (!account_plugin_capable(manifest) || manifest.dir.empty()) continue;
            const std::filesystem::path cookie_file = std::filesystem::path(manifest.dir) / "cookie.txt";
            std::error_code ec;
            if (!std::filesystem::exists(cookie_file, ec)) continue;
            auto text = read_text_file(cookie_file);
            if (!text.ok()) continue;
            std::string cookie = text.value();
            while (!cookie.empty() && (cookie.back() == '\n' || cookie.back() == '\r' || cookie.back() == ' ')) {
                cookie.pop_back();
            }
            if (cookie.empty()) continue;
            auto added = accounts_->add_plugin_account(owner_id, manifest.id, manifest_platform(manifest),
                                                       "从插件迁移", cookie, json::Value::object());
            if (added.ok()) {
                const std::filesystem::path archived = cookie_file.string() + ".imported";
                std::filesystem::rename(cookie_file, archived, ec);
            }
        }
    };

    // ------------------------------------------------------------ 状态（公开）
    if (sub == "status") {
        json::Value data = json::Value::object();
        data.set("initialized", accounts_->initialized());
        data.set("require_login", accounts_->require_login());
        data.set("authenticated", authed);
        if (!current.empty()) {
            if (const LocalAccountInfo* me = account_of(current)) {
                data.set("account", accounts_->public_account_json(*me));
                data.set("library_access", accounts_->library_access_level(current));
                const LocalAccountInfo* owner = account_of(accounts_->library_owner());
                data.set("library_owner_name", owner ? (owner->display_name.empty() ? owner->username
                                                                                     : owner->display_name)
                                                     : std::string());
                // 当前会话信息：本机会话默认永不失效；管理员可在设置页改固定失效日期
                if (auto session = accounts_->find_session(request.account_token)) {
                    json::Value session_data = json::Value::object();
                    session_data.set("local", session->local);
                    session_data.set("expires_at", session->expires_at);
                    session_data.set("created_at", session->created_at);
                    data.set("session", session_data);
                }
            }
        }
        return ApiResponse::success(data);
    }

    // ------------------------------------------------------------ 首次 / 追加注册
    if (sub == "register" && request.method == "POST") {
        const bool first = !accounts_->initialized();
        if (!first) {
            if (!authed) return auth_failure();
            if (require_admin() == nullptr) {
                return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以新增本地账户");
            }
        }
        auto created = accounts_->create_account(
            request.body.get_string("username"), request.body.get_string("password"),
            request.body.get_string("display_name"),
            first ? std::string("owner") : request.body.get_string("role", "member"));
        if (!created.ok()) return ApiResponse::from_status(created.status());
        json::Value data = json::Value::object();
        data.set("account", accounts_->public_account_json(created.value()));
        if (first) {
            accounts_->ensure_library_owner(created.value().id);
            accounts_->set_context_account(created.value().id);
            import_legacy_cookies(created.value().id);
            data.set("token", accounts_->create_session(created.value().id, request.client_ip));
            data.set("first_account", true);
        }
        return ApiResponse::success(data);
    }

    // ------------------------------------------------------------ 登录 / 退出
    if (sub == "login" && request.method == "POST") {
        auto verified = accounts_->verify_login(request.body.get_string("username"),
                                                request.body.get_string("password"));
        if (!verified.ok()) return ApiResponse::from_status(verified.status());
        const std::string token = accounts_->create_session(verified.value().id, request.client_ip);
        accounts_->set_context_account(verified.value().id);
        json::Value data = json::Value::object();
        data.set("token", token);
        data.set("account", accounts_->public_account_json(verified.value()));
        data.set("library", accounts_->library_info_json(verified.value().id));
        return ApiResponse::success(data);
    }
    if (sub == "logout" && request.method == "POST") {
        if (!request.account_token.empty()) accounts_->destroy_session(request.account_token);
        json::Value data = json::Value::object();
        data.set("logged_out", true);
        return ApiResponse::success(data);
    }

    // 以下接口都需要登录（或未启用登录锁时的当前回退账户）
    if (!authed || current.empty()) return auth_failure();
    const LocalAccountInfo* me = account_of(current);
    if (me == nullptr) return auth_failure();

    // ------------------------------------------------------------ 总览（本地账户 + 当前账户 + 曲库）
    if (sub.empty() && request.method == "GET") {
        json::Value data = json::Value::object();
        data.set("current", accounts_->public_account_json(*me));
        json::Value list = json::Value::array();
        for (const auto& item : accounts_->accounts()) list.push_back(accounts_->public_account_json(item));
        data.set("accounts", list);
        data.set("require_login", accounts_->require_login());
        data.set("is_admin", me->is_admin());
        data.set("library", accounts_->library_info_json(current));
        if (auto session = accounts_->find_session(request.account_token)) {
            json::Value session_data = json::Value::object();
            session_data.set("local", session->local);
            session_data.set("expires_at", session->expires_at);
            session_data.set("created_at", session->created_at);
            data.set("session", session_data);
        }
        return ApiResponse::success(data);
    }

    // ------------------------------------------------------------ 登录会话管理（管理员）
    // 本机会话默认永不失效；远程会话 30 天活跃窗口。管理员可为单个会话指定固定失效日期
    // （或改回默认策略），也可以直接吊销。列表只下发 8 位令牌前缀用于定位，不泄露完整令牌。
    const long long now_epoch = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    auto prefix_find_session = [&](const std::string& prefix) -> std::optional<SessionInfo> {
        if (prefix.empty()) return std::nullopt;
        for (const SessionInfo& item : accounts_->sessions()) {
            if (item.token == prefix || item.token.rfind(prefix, 0) == 0) return item;
        }
        return std::nullopt;
    };
    if (sub == "sessions" && seg3.empty() && request.method == "GET") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以查看登录会话");
        }
        json::Value list = json::Value::array();
        for (const SessionInfo& session : accounts_->sessions()) {
            const bool expired = session.expires_at > 0 && now_epoch > session.expires_at;
            if (expired) continue;   // 已过期只是尚未被惰性清理的会话不展示
            const LocalAccountInfo* owner = account_of(session.account_id);
            json::Value item = json::Value::object();
            item.set("token_prefix", session.token.substr(0, 8));
            item.set("account_id", session.account_id);
            item.set("account_name", owner ? (owner->display_name.empty() ? owner->username : owner->display_name)
                                           : std::string());
            item.set("account_username", owner ? owner->username : std::string());
            item.set("created_at", session.created_at);
            item.set("last_seen", session.last_seen);
            item.set("expires_at", session.expires_at);
            item.set("local", session.local);
            item.set("current", session.token == request.account_token);
            list.push_back(item);
        }
        json::Value data = json::Value::object();
        data.set("items", list);
        data.set("ttl_days", 30);
        return ApiResponse::success(data);
    }
    if (sub == "sessions" && seg3 == "set-expiry" && request.method == "POST") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以修改会话失效日期");
        }
        auto found = prefix_find_session(request.body.get_string("token_prefix"));
        if (!found.has_value()) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "会话不存在或已失效");
        }
        const long long expires_at = request.body.get_int("expires_at", 0);
        if (expires_at > 0 && expires_at <= now_epoch) {
            return ApiResponse::failure(ErrorCode::InvalidMetadata, "失效日期必须晚于当前时间（吊销请用「下线」）");
        }
        Status updated = accounts_->set_session_expiry(found->token, expires_at);
        if (!updated.ok()) return ApiResponse::from_status(updated);
        json::Value data = json::Value::object();
        data.set("updated", true);
        data.set("token_prefix", found->token.substr(0, 8));
        data.set("expires_at", expires_at);
        return ApiResponse::success(data);
    }
    if (sub == "sessions" && seg3 == "revoke" && request.method == "POST") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以下线登录会话");
        }
        auto found = prefix_find_session(request.body.get_string("token_prefix"));
        if (!found.has_value()) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "会话不存在或已失效");
        }
        accounts_->destroy_session(found->token);
        json::Value data = json::Value::object();
        data.set("revoked", true);
        return ApiResponse::success(data);
    }

    // ------------------------------------------------------------ 本地账户管理
    if (sub == "create" && request.method == "POST") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以新增本地账户");
        }
        auto created = accounts_->create_account(request.body.get_string("username"),
                                                 request.body.get_string("password"),
                                                 request.body.get_string("display_name"),
                                                 request.body.get_string("role", "member"));
        if (!created.ok()) return ApiResponse::from_status(created.status());
        json::Value data = json::Value::object();
        data.set("account", accounts_->public_account_json(created.value()));
        return ApiResponse::success(data);
    }
    if (sub == "update" && request.method == "POST") {
        const std::string target_id = request.body.get_string("id", current);
        const bool admin = require_admin() != nullptr;
        if (target_id != current && !admin) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以修改其它本地账户");
        }
        const std::string role = admin ? request.body.get_string("role") : std::string();
        Status updated = accounts_->update_account(target_id, request.body.get_string("display_name"), role);
        if (!updated.ok()) return ApiResponse::from_status(updated);
        const LocalAccountInfo* target = account_of(target_id);
        if (target == nullptr) return ApiResponse::failure(ErrorCode::RequestFailed, "本地账户不存在");
        json::Value data = json::Value::object();
        data.set("account", accounts_->public_account_json(*target));
        return ApiResponse::success(data);
    }
    if (sub == "password" && request.method == "POST") {
        Status changed = accounts_->change_password(current, request.body.get_string("old_password"),
                                                    request.body.get_string("new_password"), true);
        if (!changed.ok()) return ApiResponse::from_status(changed);
        json::Value data = json::Value::object();
        data.set("changed", true);
        return ApiResponse::success(data);
    }
    if (sub == "reset-password" && request.method == "POST") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以重置密码");
        }
        const std::string target_id = request.body.get_string("id");
        if (target_id.empty() || account_of(target_id) == nullptr) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "本地账户不存在");
        }
        Status changed = accounts_->change_password(target_id, "", request.body.get_string("new_password"), false);
        if (!changed.ok()) return ApiResponse::from_status(changed);
        json::Value data = json::Value::object();
        data.set("reset", true);
        return ApiResponse::success(data);
    }
    if (sub == "settings" && request.method == "POST") {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以修改登录设置");
        }
        if (request.body.contains("require_login")) {
            accounts_->set_require_login(request.body.get_bool("require_login", true));
            auto saved = accounts_->save();
            if (!saved.ok()) return ApiResponse::from_status(saved);
        }
        json::Value data = json::Value::object();
        data.set("require_login", accounts_->require_login());
        return ApiResponse::success(data);
    }
    if (sub == "library") {
        if (request.method == "POST") {
            const std::vector<std::string> shared = json_string_list(request.body.find("shared_with"));
            Status updated = accounts_->set_library_sharing(current, shared);
            if (!updated.ok()) return ApiResponse::from_status(updated);
        }
        return ApiResponse::success(accounts_->library_info_json(current));
    }
    if (request.method == "DELETE" && !sub.empty()) {
        if (require_admin() == nullptr) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "只有管理员可以删除本地账户");
        }
        if (sub == current) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "不能删除当前登录的账户");
        }
        Status removed = accounts_->delete_account(sub);
        if (!removed.ok()) return ApiResponse::from_status(removed);
        json::Value data = json::Value::object();
        data.set("deleted", true);
        data.set("id", sub);
        return ApiResponse::success(data);
    }

    // ------------------------------------------------------------ 插件账户
    if (sub == "plugins") {
        // 新增 / 登录插件账户：POST /music/accounts/plugins/login-cookie | qr-start | qr-check
        if (request.method == "POST" && (seg3 == "login-cookie" || seg3 == "qr-start" || seg3 == "qr-check")) {
            const std::string plugin_id = request.body.get_string("plugin_id");
            const PluginManifest* manifest = plugins_.manifest_of(plugin_id);
            if (manifest == nullptr) {
                return ApiResponse::failure(ErrorCode::PluginNotFound, "插件不存在: " + plugin_id);
            }
            if (!account_plugin_capable(*manifest)) {
                return ApiResponse::failure(ErrorCode::UnsupportedCapability, "该插件不提供账号登录能力");
            }
            const std::string platform = manifest_platform(*manifest);
            auto source = find_source(plugin_id);
            if (source == nullptr) {
                return ApiResponse::failure(ErrorCode::PluginDisabled, "插件未启用或尚未就绪: " + plugin_id);
            }
            const std::string existing_id = request.body.get_string("account_id");
            if (!existing_id.empty()) {
                const PluginAccountInfo* existing = accounts_->find_plugin_account(existing_id);
                if (existing == nullptr || existing->owner != current || existing->plugin_id != plugin_id) {
                    return ApiResponse::failure(ErrorCode::PermissionDenied, "只能修改自己的插件账户");
                }
            }

            if (seg3 == "login-cookie") {
                const std::string cookie = request.body.get_string("cookie");
                if (cookie.empty()) {
                    return ApiResponse::failure(ErrorCode::InvalidMetadata, "请填写 Cookie");
                }
                json::Value params = json::Value::object();
                params.set("cookie", cookie);
                auto login = request_plugin(source, plugin_id, "login_cookie", params);
                if (!login.ok()) return ApiResponse::from_status(login.status());
                json::Value value = login.value();
                if (value.is_object() && value.contains("logged_in") && !value.get_bool("logged_in", false)) {
                    return ApiResponse::failure(ErrorCode::Unauthorized, "Cookie 未通过校验，请确认未过期");
                }
                std::string credential = value.get_string("credential");
                if (credential.empty()) {
                    return ApiResponse::failure(ErrorCode::RequestFailed,
                                                "插件未回传登录凭据（请确认插件版本支持宿主托管账号）");
                }
                json::Value profile = value.is_object() ? value : json::Value::object();
                strip_account_secrets(profile);
                if (!profile.get_bool("logged_in", false) && profile.is_object()) {
                    profile.set("logged_in", true);
                }
                const std::string label = request.body.get_string("label");
                Result<PluginAccountInfo> saved = existing_id.empty()
                    ? accounts_->add_plugin_account(current, plugin_id, platform, label, credential, profile)
                    : Result<PluginAccountInfo>::failure(ErrorCode::RequestFailed, "");
                if (!existing_id.empty()) {
                    Status up1 = accounts_->update_plugin_account(existing_id, label, credential, true);
                    if (!up1.ok()) return ApiResponse::from_status(up1);
                    Status up2 = accounts_->update_plugin_profile(existing_id, profile);
                    if (!up2.ok()) return ApiResponse::from_status(up2);
                    accounts_->set_forced_plugin_account("");
                    Status act = accounts_->set_active_plugin_account(current, plugin_id, existing_id);
                    if (!act.ok()) return ApiResponse::from_status(act);
                    const PluginAccountInfo* item = accounts_->find_plugin_account(existing_id);
                    saved = item ? Result<PluginAccountInfo>::success(*item)
                                 : Result<PluginAccountInfo>::failure(ErrorCode::RequestFailed, "插件账户不存在");
                }
                if (!saved.ok()) return ApiResponse::from_status(saved.status());
                json::Value data = json::Value::object();
                data.set("account", accounts_->plugin_account_json(saved.value(), current));
                data.set("login", profile);
                return ApiResponse::success(data);
            }

            if (seg3 == "qr-start") {
                auto started = request_plugin(source, plugin_id, "login_qr_start", json::Value::object());
                if (!started.ok()) return ApiResponse::from_status(started.status());
                json::Value data = started.value();
                strip_account_secrets(data);
                return ApiResponse::success(data);
            }

            // qr-check
            const std::string key = request.body.get_string("key");
            if (key.empty()) return ApiResponse::failure(ErrorCode::InvalidMetadata, "缺少二维码 key");
            json::Value params = json::Value::object();
            params.set("key", key);
            auto polled = request_plugin(source, plugin_id, "login_qr_check", params);
            if (!polled.ok()) return ApiResponse::from_status(polled.status());
            json::Value value = polled.value();
            const std::string status = value.get_string("status", value.get_string("state"));
            json::Value out = value.is_object() ? value : json::Value::object();
            const std::string credential = out.get_string("credential");
            strip_account_secrets(out);
            if ((status == "success" || out.get_bool("logged_in", false)) && !credential.empty()) {
                json::Value profile = value.is_object() ? value : json::Value::object();
                if (const json::Value* login_state = profile.find("login"); login_state && login_state->is_object()) {
                    profile = *login_state;
                }
                strip_account_secrets(profile);
                if (!profile.is_object()) profile = json::Value::object();
                const std::string label = request.body.get_string("label");
                const PluginAccountInfo* result_item = nullptr;
                if (existing_id.empty()) {
                    auto added = accounts_->add_plugin_account(current, plugin_id, platform, label, credential, profile);
                    if (!added.ok()) return ApiResponse::from_status(added.status());
                    result_item = accounts_->find_plugin_account(added.value().id);
                } else {
                    Status up1 = accounts_->update_plugin_account(existing_id, label, credential, true);
                    if (!up1.ok()) return ApiResponse::from_status(up1);
                    Status up2 = accounts_->update_plugin_profile(existing_id, profile);
                    if (!up2.ok()) return ApiResponse::from_status(up2);
                    Status act = accounts_->set_active_plugin_account(current, plugin_id, existing_id);
                    if (!act.ok()) return ApiResponse::from_status(act);
                    result_item = accounts_->find_plugin_account(existing_id);
                }
                out.set("status", "success");
                if (result_item != nullptr) out.set("account", accounts_->plugin_account_json(*result_item, current));
            }
            return ApiResponse::success(out);
        }

        // GET /music/accounts/plugins：可见插件账户 + 支持账号的插件列表
        if (request.method == "GET") {
            const std::string filter = request.query_value("plugin_id", request.body.get_string("plugin_id"));
            json::Value items = json::Value::array();
            for (const auto& item : accounts_->visible_plugin_accounts(current)) {
                if (!filter.empty() && item.plugin_id != filter) continue;
                items.push_back(accounts_->plugin_account_json(item, current));
            }
            json::Value plugins_list = json::Value::array();
            for (const auto& manifest : plugins_.manifests()) {
                if (!account_plugin_capable(manifest)) continue;
                if (!filter.empty() && manifest.id != filter) continue;
                json::Value p = json::Value::object();
                p.set("id", manifest.id);
                p.set("name", manifest.name.empty() ? manifest.id : manifest.name);
                p.set("platform", manifest_platform(manifest));
                p.set("version", manifest.version);
                p.set("enabled", plugins_.is_enabled(manifest.id));
                p.set("ready", find_source(manifest.id) != nullptr);
                bool cookie = false, qr = false, phone = false;
                for (const auto& cap : manifest.capabilities) {
                    if (cap == "login_cookie") cookie = true;
                    if (cap == "login_qr_start") qr = true;
                    if (cap == "login_phone") phone = true;
                }
                if (qr) {
                    bool has_check = false;
                    for (const auto& cap : manifest.capabilities) {
                        if (cap == "login_qr_check") has_check = true;
                    }
                    qr = has_check;
                }
                json::Value methods = json::Value::object();
                methods.set("cookie", cookie);
                methods.set("qr", qr);
                methods.set("phone", phone);
                p.set("login_methods", methods);
                plugins_list.push_back(p);
            }
            json::Value active = json::Value::object();
            if (me->active_plugin_accounts.is_object()) {
                for (const auto& kv : me->active_plugin_accounts.as_object()) {
                    active.set(kv.first, kv.second);
                }
            }
            json::Value data = json::Value::object();
            data.set("items", items);
            data.set("plugins", plugins_list);
            data.set("active", active);
            return ApiResponse::success(data);
        }
        if (seg3.empty()) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "未知插件账户操作");
        }
    }

    // /music/accounts/plugins/{id}/{action} 与 DELETE /music/accounts/plugins/{id}
    if (!seg3.empty()) {
        const std::string plugin_account_id = seg3;
        const std::string action = seg4;
        const PluginAccountInfo* item = accounts_->find_plugin_account(plugin_account_id);
        if (item == nullptr) {
            return ApiResponse::failure(ErrorCode::RequestFailed, "插件账户不存在");
        }
        if (!accounts_->can_use_plugin_account(current, *item)) {
            return ApiResponse::failure(ErrorCode::PermissionDenied, "无权访问该插件账户");
        }
        const PluginManifest* manifest = plugins_.manifest_of(item->plugin_id);
        const std::string platform = manifest ? manifest_platform(*manifest) : item->platform;

        auto refresh_account_json = [&]() {
            const PluginAccountInfo* latest = accounts_->find_plugin_account(plugin_account_id);
            json::Value data = json::Value::object();
            data.set("account", latest ? accounts_->plugin_account_json(*latest, current) : json::Value());
            return data;
        };

        if (request.method == "DELETE" && action.empty()) {
            if (item->owner != current) {
                return ApiResponse::failure(ErrorCode::PermissionDenied, "只有插件账户的所有者可以删除");
            }
            Status removed = accounts_->remove_plugin_account(plugin_account_id, current);
            if (!removed.ok()) return ApiResponse::from_status(removed);
            json::Value data = json::Value::object();
            data.set("deleted", true);
            data.set("id", plugin_account_id);
            return ApiResponse::success(data);
        }
        if (request.method != "POST") {
            return ApiResponse::failure(ErrorCode::RequestFailed, "不支持的请求方法");
        }
        if (action == "activate") {
            Status act = accounts_->set_active_plugin_account(current, item->plugin_id, plugin_account_id);
            if (!act.ok()) return ApiResponse::from_status(act);
            json::Value data = refresh_account_json();
            data.set("active", true);
            return ApiResponse::success(data);
        }
        if (action == "access") {
            if (item->owner != current) {
                return ApiResponse::failure(ErrorCode::PermissionDenied, "只有插件账户的所有者可以修改访问权限");
            }
            const std::string mode = request.body.get_string("mode", "private");
            const std::vector<std::string> shared = json_string_list(request.body.find("shared_with"));
            Status updated = accounts_->set_plugin_access(plugin_account_id, current, mode, shared);
            if (!updated.ok()) return ApiResponse::from_status(updated);
            return ApiResponse::success(refresh_account_json());
        }
        if (action == "update") {
            if (item->owner != current) {
                return ApiResponse::failure(ErrorCode::PermissionDenied, "只有插件账户的所有者可以修改");
            }
            const std::string label = request.body.get_string("label");
            const std::string cookie = request.body.get_string("cookie");
            if (!cookie.empty()) {
                auto source = find_source(item->plugin_id);
                if (source == nullptr) {
                    return ApiResponse::failure(ErrorCode::PluginDisabled, "插件未启用或尚未就绪");
                }
                json::Value params = json::Value::object();
                params.set("cookie", cookie);
                auto login = request_plugin(source, item->plugin_id, "login_cookie", params);
                if (!login.ok()) return ApiResponse::from_status(login.status());
                json::Value value = login.value();
                const std::string credential = value.get_string("credential");
                if (credential.empty()) {
                    return ApiResponse::failure(ErrorCode::RequestFailed, "插件未回传登录凭据");
                }
                json::Value profile = value.is_object() ? value : json::Value::object();
                strip_account_secrets(profile);
                Status up1 = accounts_->update_plugin_account(plugin_account_id, label, credential, true);
                if (!up1.ok()) return ApiResponse::from_status(up1);
                Status up2 = accounts_->update_plugin_profile(plugin_account_id, profile);
                if (!up2.ok()) return ApiResponse::from_status(up2);
                json::Value data = refresh_account_json();
                data.set("login", profile);
                return ApiResponse::success(data);
            }
            Status up = accounts_->update_plugin_account(plugin_account_id, label, "", false);
            if (!up.ok()) return ApiResponse::from_status(up);
            return ApiResponse::success(refresh_account_json());
        }
        if (action == "check" || action == "logout") {
            auto source = find_source(item->plugin_id);
            if (source == nullptr) {
                return ApiResponse::failure(ErrorCode::PluginDisabled, "插件未启用或尚未就绪");
            }
            accounts_->set_forced_plugin_account(plugin_account_id);
            json::Value params = json::Value::object();
            if (action == "check") {
                params.set("refresh", true);
                auto checked = request_plugin(source, item->plugin_id, "check_login", params);
                accounts_->set_forced_plugin_account("");
                if (!checked.ok()) return ApiResponse::from_status(checked.status());
                json::Value profile = checked.value();
                strip_account_secrets(profile);
                Status up = accounts_->update_plugin_profile(plugin_account_id, profile);
                if (!up.ok()) return ApiResponse::from_status(up);
                json::Value data = refresh_account_json();
                data.set("login", profile);
                return ApiResponse::success(data);
            }
            // logout：通知插件清除内存态（凭据仍由宿主保管，仅作为退出登录 / 清理用）
            auto result = request_plugin(source, item->plugin_id, "logout", params);
            accounts_->set_forced_plugin_account("");
            json::Value data = refresh_account_json();
            data.set("logged_out", result.ok());
            return ApiResponse::success(data);
        }
        return ApiResponse::failure(ErrorCode::RequestFailed, "未知插件账户操作: " + action);
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知账户接口: " + request.path);
}

ApiResponse ApiDispatcher::h_settings(const ApiRequest& request) {
    if (!settings_) {
        AppSettings defaults;
        json::Value data = defaults.to_json();
        return ApiResponse::success(data);
    }
    if (request.method == "POST") {
        settings_->values().merge_json(request.body);
        auto saved = settings_->save();
        if (!saved.ok()) return ApiResponse::from_status(saved);
        // 关「下载后自动安装」必须立刻生效：该设置平时靠 GET /music/update 同步到
        // UpdateService，而自动安装倒计时可能在那之前就到点。这里直接捅过去，
        // 保证关开关的瞬间取消倒计时，绝不出现「都关了还重启」。
        if (update_ != nullptr && request.body.contains("update_auto_apply")) {
            update_->set_auto_apply(settings_->values().update_auto_apply);
        }
    }
    return ApiResponse::success(settings_->values().to_json());
}

// 听歌统计跨设备同步（listen_stats.hpp）：
// 手机端连接电脑端后，各设备把本地听歌统计推送上来按设备分桶合并，拿回合并后的
// 全量状态整体回填本地。桌面 / 手机浏览器直连本机走 /music/listen-stats/*；
// 局域网远程走 /lan/v1/stats（鉴权）与 /music/lan/client/stats（客户端代理）。
ApiResponse ApiDispatcher::h_listen_stats(const ApiRequest& request) {
    const std::string& method = request.method;
    const std::string action = request.segment(2);

    // GET /music/listen-stats → 合并后的全量状态（只拉不推）
    if (action.empty() && method == "GET") {
        return ApiResponse::success(listen_stats_.state_json());
    }

    // POST /music/listen-stats/sync → 提交本机贡献，返回合并后状态
    if (action == "sync" && method == "POST") {
        std::string device_id = request.body.get_string("device_id", request.device_id);
        std::string device_name = request.body.get_string("device_name", request.device_name);
        if (device_id.empty()) device_id = "local";
        if (device_name.empty()) device_name = "本机";
        json::Value merged = listen_stats_.sync(device_id, device_name, request.body);
        merged.set("device_id", device_id);
        return ApiResponse::success(merged);
    }

    // POST /music/listen-stats/clear → 清空服务端统计（下次同步各端重新上传）
    if (action == "clear" && method == "POST") {
        const Status cleared = listen_stats_.clear();
        if (!cleared.ok()) return ApiResponse::from_status(cleared);
        return ApiResponse::success(listen_stats_.state_json());
    }

    return ApiResponse::failure(ErrorCode::RequestFailed, "未知听歌统计接口: " + request.path);
}

}  // namespace radmusic
