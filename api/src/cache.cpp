// Rad music API - 缓存管理实现（Readme.md 1.9 / 2.11）
//
// 不抛异常：所有文件系统操作均使用 error_code 重载，失败以 Status 表达。
#include "radmusic/cache.hpp"

#include <algorithm>
#include <chrono>
#include <system_error>

#include "radmusic/groupkey.hpp"
#include "radmusic/json.hpp"
#include "radmusic/log.hpp"
#include "radmusic/quality.hpp"

namespace radmusic {
namespace {

// 层顺序固定：meta, audio, stream, lyric, cover, tmp（1.9「缓存分层」）
const char* const kLayers[] = {"meta", "audio", "stream", "lyric", "cover", "tmp"};
constexpr size_t kLayerCount = sizeof(kLayers) / sizeof(kLayers[0]);
const char* const kConfigFile = "cache.json";

std::string path_to_utf8(const std::filesystem::path& p) {
    const auto u8 = p.u8string();
    return u8.empty() ? std::string() : std::string(reinterpret_cast<const char*>(u8.c_str()));
}

std::string lower_ascii(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        out.push_back(static_cast<char>((c >= 'A' && c <= 'Z') ? (c - 'A' + 'a') : c));
    }
    return out;
}

std::string_view trim(std::string_view s) {
    while (!s.empty() && (s.front() == ' ' || s.front() == '\t')) s.remove_prefix(1);
    while (!s.empty() && (s.back() == ' ' || s.back() == '\t')) s.remove_suffix(1);
    return s;
}

// 递归列出目录下的普通文件（顺序稳定：按路径字典序）
std::vector<std::filesystem::path> list_files_recursive(const std::filesystem::path& dir) {
    std::vector<std::filesystem::path> out;
    std::error_code ec;
    if (!std::filesystem::exists(dir, ec)) return out;
    std::filesystem::recursive_directory_iterator it(
        dir, std::filesystem::directory_options::skip_permission_denied, ec);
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

// 删除空的子目录（自底向上），层目录自身保留
void prune_empty_dirs(const std::filesystem::path& dir) {
    std::error_code ec;
    if (!std::filesystem::exists(dir, ec)) return;
    std::vector<std::filesystem::path> dirs;
    std::filesystem::recursive_directory_iterator it(
        dir, std::filesystem::directory_options::skip_permission_denied, ec);
    if (ec) return;
    for (; it != std::filesystem::recursive_directory_iterator(); it.increment(ec)) {
        if (ec) break;
        std::error_code dec;
        if (it->is_directory(dec) && !dec) dirs.push_back(it->path());
    }
    std::sort(dirs.begin(), dirs.end(), [](const std::filesystem::path& a, const std::filesystem::path& b) {
        return path_to_utf8(a).size() > path_to_utf8(b).size();
    });
    for (const auto& d : dirs) {
        std::error_code rec;
        if (std::filesystem::is_empty(d, rec) && !rec) std::filesystem::remove(d, rec);
    }
}

// 解析层的名字列表；支持 "a,b,c" 与 ""/"all"；未知层名返回 false
bool parse_layers(std::string_view type, std::vector<std::string>* out) {
    const std::string_view t = trim(type);
    auto push_all = [out]() {
        for (const char* name : kLayers) {
            if (std::find(out->begin(), out->end(), name) == out->end()) out->push_back(name);
        }
    };
    if (t.empty() || lower_ascii(t) == "all") {
        push_all();
        return true;
    }
    size_t start = 0;
    for (;;) {
        const size_t comma = t.find(',', start);
        const std::string_view token =
            trim(comma == std::string_view::npos ? t.substr(start) : t.substr(start, comma - start));
        if (!token.empty()) {
            const std::string name = lower_ascii(token);
            if (name == "all") {
                push_all();
            } else {
                bool known = false;
                for (const char* layer : kLayers) {
                    if (name == layer) {
                        known = true;
                        if (std::find(out->begin(), out->end(), name) == out->end()) out->push_back(name);
                        break;
                    }
                }
                if (!known) return false;
            }
        }
        if (comma == std::string_view::npos) break;
        start = comma + 1;
    }
    return !out->empty();
}

std::uintmax_t dir_bytes(const std::filesystem::path& dir) {
    std::uintmax_t total = 0;
    for (const auto& f : list_files_recursive(dir)) {
        std::error_code ec;
        const auto size = std::filesystem::file_size(f, ec);
        if (!ec) total += size;
    }
    return total;
}

}  // namespace

// ---------------------------------------------------------------- CacheConfig

json::Value CacheConfig::to_json() const {
    json::Value v = json::Value::object();
    v.set("limit_meta", static_cast<unsigned long long>(limit_meta));
    v.set("limit_audio", static_cast<unsigned long long>(limit_audio));
    v.set("limit_lyric", static_cast<unsigned long long>(limit_lyric));
    v.set("limit_cover", static_cast<unsigned long long>(limit_cover));
    v.set("preload", preload);
    return v;
}

CacheConfig CacheConfig::from_json(const json::Value& v) {
    CacheConfig c;
    if (!v.is_object()) return c;
    auto read_limit = [&v](const char* key, std::uintmax_t fallback) -> std::uintmax_t {
        const json::Value* n = v.find(key);
        if (!n || !n->is_number()) return fallback;
        const int64_t value = n->as_int(static_cast<int64_t>(fallback));
        return value < 0 ? 0 : static_cast<std::uintmax_t>(value);
    };
    c.limit_meta = read_limit("limit_meta", c.limit_meta);
    c.limit_audio = read_limit("limit_audio", c.limit_audio);
    c.limit_lyric = read_limit("limit_lyric", c.limit_lyric);
    c.limit_cover = read_limit("limit_cover", c.limit_cover);
    c.preload = v.get_bool("preload", c.preload);
    return c;
}

// ---------------------------------------------------------------- CacheManager

CacheManager::CacheManager(const LibraryPaths& paths, MetaCache& meta, LibraryIndex& index)
    : paths_(paths), meta_(meta), index_(index) {
    load_config();   // 配置位于 <root>/cache/cache.json；缺失/损坏时用默认值
}

Status CacheManager::ensure_layout() {
    const Status layout = paths_.ensure_layout();
    if (!layout.ok()) return layout;
    load_config();
    return Status::success();
}

bool CacheManager::load_config() {
    const auto file = paths_.cache() / kConfigFile;
    std::error_code ec;
    if (!std::filesystem::exists(file, ec)) return false;
    const auto text = read_text_file(file);
    if (!text.ok()) return false;
    json::ParseError err;
    const json::Value parsed = json::Value::parse(text.value(), &err);
    if (!parsed.is_object()) return false;
    config_ = CacheConfig::from_json(parsed);
    return true;
}

std::filesystem::path CacheManager::layer_path(std::string_view layer) const {
    if (layer == "meta") return paths_.meta();
    if (layer == "audio") return paths_.audio_cache();
    if (layer == "stream") return paths_.stream_cache();
    if (layer == "lyric") return paths_.lyric_cache();
    if (layer == "cover") return paths_.cover_cache();
    if (layer == "tmp") return paths_.tmp();
    return {};
}

bool CacheManager::key_in_use(std::string_view key) const {
    if (key.empty()) return false;
    return std::find(in_use_.begin(), in_use_.end(), key) != in_use_.end();
}

bool CacheManager::file_in_use(const std::filesystem::path& file) const {
    const std::string name = path_to_utf8(file.filename());
    const std::string stem = path_to_utf8(file.stem());
    return key_in_use(name) || key_in_use(stem);
}

CacheStats CacheManager::stats() const {
    CacheStats out;
    for (const char* name : kLayers) {
        CacheLayerStats layer;
        layer.name = name;
        for (const auto& file : list_files_recursive(layer_path(name))) {
            std::error_code ec;
            const auto size = std::filesystem::file_size(file, ec);
            ++layer.entries;
            if (!ec) layer.bytes += size;
        }
        // meta 层的条目数照常统计（设置页要显示曲库元数据有多大、有没有损坏），
        // 但它不是缓存：不计入「缓存总占用」，否则用户看到的总量里混着曲库本身的数据。
        if (std::string_view(name) != "meta") out.usage_bytes += layer.bytes;
        out.layers.push_back(layer);
    }
    out.limit_bytes = config_.limit_meta + config_.limit_audio + config_.limit_lyric + config_.limit_cover;
    out.broken_meta = meta_.broken_paths().size();
    out.pending_eviction = in_use_.size();
    return out;
}

Result<size_t> CacheManager::clear(std::string_view type, size_t* skipped) {
    std::vector<std::string> layers;
    if (!parse_layers(type, &layers)) {
        return Result<size_t>::failure(ErrorCode::InvalidMetadata, "未知缓存层: " + std::string(type));
    }

    size_t removed = 0;
    size_t skipped_count = 0;

    for (const auto& layer : layers) {
        if (layer == "meta") {
            // 曲库元数据不是缓存：base.json 是每个曲库条目的唯一来源 —— 本地曲目还能靠
            // tracks/ 里的音频重建，在线曲目连音频都在 CDN 上，meta 一删这首歌就永久消失
            // （历史 bug：点「清理全部缓存」会把在线曲目从曲库整条抹掉）。
            // 统计层仍然保留（容量面板还在显示它的大小），但清理一律跳过；
            // 真要删请走「数据管理 → 曲目与元数据」的显式清除。
            ++skipped_count;
            RM_LOG_WARN("cache", "已忽略对 meta 的清理请求：曲库元数据请用「数据管理」里的清除");
            continue;
        }

        // 其余层：逐文件删除（绝不触碰 tracks/、presets/、index/、usec.json、library.lock）
        const auto dir = layer_path(layer);
        if (dir.empty()) continue;
        for (const auto& file : list_files_recursive(dir)) {
            if (file_in_use(file)) {
                ++skipped_count;
                continue;
            }
            std::error_code rec;
            std::filesystem::remove(file, rec);
            if (!rec) ++removed;
        }
        prune_empty_dirs(dir);
    }

    if (skipped) *skipped = skipped_count;
    return Result<size_t>::success(removed);
}

Status CacheManager::rebuild_meta(std::string_view song_key, std::string_view quality_key) {
    const bool full = song_key.empty() && quality_key.empty();
    size_t matched = 0;
    for (const auto& entry : meta_.list_all_with_paths()) {
        const MetaPath& path = entry.first;
        if (!full) {
            if (!song_key.empty() && path.song_key != song_key) continue;
            if (!quality_key.empty() && path.quality_key != quality_key) continue;
        }
        // 重建必须落在同一 song_key/quality_key 路径（1.9 规则 8）：同内容重写 → Skipped/Merged
        const auto outcome = meta_.put(entry.second, ConflictPolicy::Skip);
        if (!outcome.ok()) return outcome.status();
        ++matched;
    }
    if (!full && matched == 0) {
        return Status(ErrorCode::BaseRebuildFailed,
                      "无可重建的 base.json 条目: song_key=" + std::string(song_key) +
                          " quality_key=" + std::string(quality_key));
    }
    return index_.rebuild_from_disk(meta_);
}

Status CacheManager::set_config(const CacheConfig& config) {
    config_ = config;
    const Status saved = write_text_file_atomic(paths_.cache(), paths_.cache() / kConfigFile,
                                                config_.to_json().dump(2));
    if (!saved.ok()) return saved;
    // 2.11 规则 6：缩小上限时按 LRU 立即淘汰（in_use 的条目仍被跳过）
    if (dir_bytes(paths_.audio_cache()) > config_.limit_audio) {
        const auto evicted = evict_audio_to_limit();
        if (!evicted.ok()) return evicted.status();
    }
    return Status::success();
}

CacheConfig CacheManager::config() const { return config_; }

void CacheManager::mark_in_use(std::string_view key) {
    if (key.empty()) return;
    const std::string value(key);
    if (std::find(in_use_.begin(), in_use_.end(), value) == in_use_.end()) in_use_.push_back(value);
}

void CacheManager::release_in_use(std::string_view key) {
    const std::string value(key);
    in_use_.erase(std::remove(in_use_.begin(), in_use_.end(), value), in_use_.end());
}

std::vector<std::string> CacheManager::in_use() const { return in_use_; }

Result<size_t> CacheManager::evict_audio_to_limit() {
    struct Entry {
        std::filesystem::path path;
        std::filesystem::file_time_type stamp;
        std::uintmax_t bytes = 0;
    };

    std::vector<Entry> entries;
    std::uintmax_t total = 0;
    for (const auto& file : list_files_recursive(paths_.audio_cache())) {
        std::error_code sec;
        const auto size = std::filesystem::file_size(file, sec);
        if (sec) continue;
        std::error_code tec;
        auto stamp = std::filesystem::last_write_time(file, tec);
        if (tec) stamp = std::filesystem::file_time_type::min();
        entries.push_back(Entry{file, stamp, size});
        total += size;
    }
    if (total <= config_.limit_audio) return Result<size_t>::success(0);

    std::sort(entries.begin(), entries.end(), [](const Entry& a, const Entry& b) {
        if (a.stamp != b.stamp) return a.stamp < b.stamp;   // mtime 最旧优先
        return path_to_utf8(a.path) < path_to_utf8(b.path);
    });

    size_t evicted = 0;
    for (const auto& entry : entries) {
        if (total <= config_.limit_audio) break;
        if (file_in_use(entry.path)) continue;   // 1.9 规则 2：正在播放/下载的条目不得淘汰
        std::error_code rec;
        std::filesystem::remove(entry.path, rec);
        if (rec) continue;
        total = (total > entry.bytes) ? (total - entry.bytes) : 0;
        ++evicted;
    }
    prune_empty_dirs(paths_.audio_cache());
    return Result<size_t>::success(evicted);
}

Status CacheManager::touch_audio(std::string_view sha) {
    if (sha.empty()) return Status(ErrorCode::FileNotFound, "音频缓存键为空");
    const std::string key(sha);
    size_t touched = 0;
    for (const auto& file : list_files_recursive(paths_.audio_cache())) {
        if (path_to_utf8(file.stem()) != key && path_to_utf8(file.filename()) != key) continue;
        std::error_code ec;
        std::filesystem::last_write_time(file, std::filesystem::file_time_type::clock::now(), ec);
        if (!ec) ++touched;
    }
    if (touched == 0) {
        return Status(ErrorCode::FileNotFound, "音频缓存不存在: " + key);
    }
    return Status::success();
}

}  // namespace radmusic
