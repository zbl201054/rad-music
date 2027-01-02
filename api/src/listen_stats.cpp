// Rad music API - 听歌统计的跨设备同步存储（实现，见 listen_stats.hpp）
#include "radmusic/listen_stats.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <map>
#include <vector>

#include "radmusic/log.hpp"

namespace radmusic {
namespace {

constexpr size_t kMaxDays = 400;      // 日桶（前端只保留 180 天，这里放宽到 400 兼容多端时钟偏差）
constexpr size_t kMaxTracks = 300;    // 单曲排行
constexpr size_t kMaxArtists = 400;   // 歌手排行
constexpr size_t kMaxSources = 40;    // 音源桶
constexpr size_t kMaxRecent = 60;     // 最近播放
constexpr size_t kMaxDevices = 32;    // 参与同步的设备数上限
constexpr size_t kMaxKeyLen = 400;    // 桶键（platform|itemId|sha|title）长度上限

long long now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

bool valid_day_key(std::string_view key) {
    if (key.size() != 10) return false;
    for (size_t i = 0; i < key.size(); ++i) {
        if (i == 4 || i == 7) {
            if (key[i] != '-') return false;
        } else if (key[i] < '0' || key[i] > '9') {
            return false;
        }
    }
    return true;
}

std::string trim_text(std::string_view value, size_t max) {
    std::string out(value);
    // 去首尾空白（简单实现，兼容 UTF-8 多字节：只裁 ASCII 空白）
    size_t begin = 0, end = out.size();
    while (begin < end && (out[begin] == ' ' || out[begin] == '\t' || out[begin] == '\r' || out[begin] == '\n')) begin++;
    while (end > begin && (out[end - 1] == ' ' || out[end - 1] == '\t' || out[end - 1] == '\r' || out[end - 1] == '\n')) end--;
    out = out.substr(begin, end - begin);
    if (out.size() > max) out.resize(max);
    return out;
}

double clamp_positive(const json::Value& v, double def = 0.0) {
    const double value = v.as_double(def);
    if (!(value == value) || value < 0) return 0;   // NaN / 负数
    if (value > 1e9) return 1e9;
    return value;
}

// 贡献量（seconds/plays）：规整为非负数
json::Value sanitize_contribution(const json::Value& in) {
    json::Value out = json::Value::object();
    out.set("seconds", listen_stats_round1(clamp_positive(in.get("seconds"))));
    out.set("plays", static_cast<long long>(clamp_positive(in.get("plays"))));
    return out;
}

double weight_of(double plays, double seconds) { return plays * 90.0 + seconds; }

// 通用裁剪：按 weight(plays*90 + seconds) 从小到大淘汰超出上限的键
void prune_weighted(json::Value& obj, size_t max) {
    if (!obj.is_object() || obj.size() <= max) return;
    std::vector<std::pair<std::string, double>> weights;
    for (const auto& [key, entry] : obj.as_object()) {
        weights.emplace_back(key, weight_of(entry.get_double("plays"), entry.get_double("seconds")));
    }
    std::sort(weights.begin(), weights.end(),
              [](const auto& a, const auto& b) { return a.second < b.second; });
    for (size_t i = 0; i + max <= weights.size() && i < weights.size() - max; ++i) {
        obj.erase(weights[i].first);
    }
}

// 日桶裁剪：保留最新的 kMaxDays 天
void prune_days(json::Value& days) {
    if (!days.is_object() || days.size() <= kMaxDays) return;
    std::vector<std::string> keys;
    for (const auto& [key, entry] : days.as_object()) keys.push_back(key);
    std::sort(keys.begin(), keys.end());
    for (size_t i = 0; i + kMaxDays <= keys.size() && i < keys.size() - kMaxDays; ++i) {
        days.erase(keys[i]);
    }
}

// 设备分桶写入：bucket[key].dev[device_id] = contribution（整体替换，幂等）
void put_device_contribution(json::Value& bucket, const std::string& key,
                             const std::string& device_id, const json::Value& contribution) {
    if (!bucket.is_object()) return;
    json::Value& entry = bucket[key];
    if (!entry.is_object()) entry = json::Value::object();
    json::Value& dev = entry["dev"];
    if (!dev.is_object()) dev = json::Value::object();
    dev[device_id] = contribution;
}

// 按各设备贡献重算某桶全部条目的总数
void recompute_totals(json::Value& bucket) {
    if (!bucket.is_object()) return;
    for (auto& [key, entry] : bucket.as_object()) {
        double seconds = 0, plays = 0;
        if (const json::Value* dev = entry.find("dev"); dev && dev->is_object()) {
            for (const auto& [device_id, contrib] : dev->as_object()) {
                (void)device_id;
                seconds += clamp_positive(contrib.get("seconds"));
                plays += clamp_positive(contrib.get("plays"));
            }
        }
        entry.set("seconds", listen_stats_round1(seconds));
        entry.set("plays", static_cast<long long>(plays));
    }
}

// 曲目 / 最近播放的元数据：只保留白名单字段，长度收敛
json::Value sanitize_track_meta(const json::Value& in) {
    json::Value out = json::Value::object();
    static const struct { const char* key; size_t max; } kFields[] = {
        {"title", 120}, {"artist", 120}, {"album", 120}, {"pic", 2048},
        {"platform", 32}, {"itemId", 120}, {"sha", 80}, {"quality", 32}, {"sourceLabel", 32},
    };
    for (const auto& field : kFields) {
        if (const json::Value* v = in.find(field.key); v && v->is_string()) {
            const std::string value = trim_text(v->as_string(), field.max);
            if (!value.empty()) out.set(field.key, value);
        }
    }
    const double duration = clamp_positive(in.get("duration"));
    if (duration > 0) out.set("duration", static_cast<long long>(duration));
    return out;
}

}  // namespace

double listen_stats_round1(double value) {
    if (!(value == value) || value < 0) return 0;
    return std::round(value * 10.0) / 10.0;
}

Status ListenStatsStore::load() {
    std::error_code ec;
    if (!std::filesystem::exists(file_, ec) || ec) return Status::success();
    auto text = read_text_file(file_);
    if (!text.ok()) return Status::success();   // 读不动就当空库，避免阻断启动
    json::Value parsed;
    json::ParseError error;
    if (!json::Value::try_parse(text.value(), parsed, &error) || !parsed.is_object()) {
        RM_LOG_WARN("stats", "听歌统计文件损坏，已重置：" + file_.u8string());
        return Status::success();
    }
    store_ = parsed;
    if (!store_.contains("days")) store_.set("days", json::Value::object());
    if (!store_.contains("tracks")) store_.set("tracks", json::Value::object());
    if (!store_.contains("artists")) store_.set("artists", json::Value::object());
    if (!store_.contains("sources")) store_.set("sources", json::Value::object());
    if (!store_.contains("devices")) store_.set("devices", json::Value::object());
    if (!store_.contains("recent")) store_.set("recent", json::Value::array());
    return Status::success();
}

Status ListenStatsStore::save() {
    return write_text_file_atomic(file_.parent_path(), file_, store_.dump(2));
}

Status ListenStatsStore::clear() {
    store_ = json::Value::object();
    store_.set("v", 1);
    store_.set("updated_at", now_ms());
    store_.set("days", json::Value::object());
    store_.set("tracks", json::Value::object());
    store_.set("artists", json::Value::object());
    store_.set("sources", json::Value::object());
    store_.set("devices", json::Value::object());
    store_.set("recent", json::Value::array());
    return save();
}

json::Value ListenStatsStore::sync(const std::string& device_id, const std::string& device_name,
                                   const json::Value& body) {
    if (device_id.empty()) return state_json();
    std::string dev = trim_text(device_id, 80);
    if (dev.empty()) return state_json();

    if (!store_.contains("v")) store_.set("v", 1);
    store_.set("updated_at", now_ms());

    // reset:true：本端清空了统计（listen_stats 前端 clearListenStats），
    // 先把该设备的全部贡献从各桶里移除，再合并本次（通常为空的）推送
    if (body.get_bool("reset")) {
        for (const char* bucket_name : {"days", "tracks", "artists", "sources"}) {
            json::Value& bucket = store_[bucket_name];
            if (!bucket.is_object()) continue;
            std::vector<std::string> emptied;
            for (auto& [key, entry] : bucket.as_object()) {
                (void)key;
                if (json::Value* dev_map = entry.find("dev"); dev_map && dev_map->is_object()) {
                    dev_map->erase(dev);
                    if (dev_map->empty()) emptied.push_back(key);
                }
            }
            for (const std::string& key : emptied) bucket.erase(key);
        }
        recompute_totals(store_["days"]);
        recompute_totals(store_["tracks"]);
        recompute_totals(store_["artists"]);
        recompute_totals(store_["sources"]);
        RM_LOG_INFO("stats", "设备 " + dev + " 清空了自己的听歌统计贡献");
    }

    // 设备登记（名字可变）
    json::Value& devices = store_["devices"];
    if (!devices.is_object()) devices = json::Value::object();
    {
        json::Value info = json::Value::object();
        info.set("name", trim_text(device_name, 60));
        info.set("last_sync", now_ms());
        devices[dev] = info;
    }
    if (devices.size() > kMaxDevices) {
        // 淘汰最久未同步的设备（连同它的全部贡献）
        std::vector<std::pair<std::string, long long>> seen;
        for (const auto& [id, info] : devices.as_object()) {
            seen.emplace_back(id, info.get_int("last_sync"));
        }
        std::sort(seen.begin(), seen.end(),
                  [](const auto& a, const auto& b) { return a.second < b.second; });
        while (devices.size() > kMaxDevices) {
            const std::string stale = seen.front().first;
            seen.erase(seen.begin());
            devices.erase(stale);
            for (const char* bucket : {"days", "tracks", "artists", "sources"}) {
                json::Value& obj = store_[bucket];
                if (!obj.is_object()) continue;
                for (auto& [key, entry] : obj.as_object()) {
                    (void)key;
                    if (json::Value* group = entry.find("dev"); group && group->is_object()) {
                        group->erase(dev);
                    }
                }
            }
        }
    }

    // ---- days：按日合并
    if (const json::Value* days_in = body.find("days"); days_in && days_in->is_object()) {
        json::Value& days = store_["days"];
        if (!days.is_object()) days = json::Value::object();
        for (const auto& [key, value] : days_in->as_object()) {
            if (!valid_day_key(key) || !value.is_object()) continue;
            put_device_contribution(days, key, dev, sanitize_contribution(value));
        }
        prune_days(days);
        recompute_totals(days);
    }

    // ---- tracks：贡献合并 + 元数据刷新
    if (const json::Value* tracks_in = body.find("tracks"); tracks_in && tracks_in->is_object()) {
        json::Value& tracks = store_["tracks"];
        if (!tracks.is_object()) tracks = json::Value::object();
        for (const auto& [key, value] : tracks_in->as_object()) {
            if (!value.is_object() || key.empty() || key.size() > kMaxKeyLen) continue;
            json::Value& entry = tracks[key];
            if (!entry.is_object()) entry = json::Value::object();
            // 元数据以最新一次推送为准（只覆盖非空字段）
            const json::Value meta = sanitize_track_meta(value);
            for (const auto& [field, field_value] : meta.as_object()) {
                entry.set(field, field_value);
            }
            put_device_contribution(tracks, key, dev, sanitize_contribution(value));
        }
        prune_weighted(tracks, kMaxTracks);
        recompute_totals(tracks);
    }

    // ---- artists / sources
    for (const char* name : {"artists", "sources"}) {
        const json::Value* in = body.find(name);
        if (!in || !in->is_object()) continue;
        json::Value& bucket = store_[name];
        if (!bucket.is_object()) bucket = json::Value::object();
        const size_t max = name == std::string("artists") ? kMaxArtists : kMaxSources;
        for (const auto& [key, value] : in->as_object()) {
            const std::string clean = trim_text(key, name == std::string("artists") ? 60 : 32);
            if (clean.empty() || !value.is_object()) continue;
            put_device_contribution(bucket, clean, dev, sanitize_contribution(value));
        }
        prune_weighted(bucket, max);
        recompute_totals(bucket);
    }

    // ---- recent：按 key 去重，保留 playedAt 最新的一条元数据
    if (const json::Value* recent_in = body.find("recent"); recent_in && recent_in->is_array()) {
        std::map<std::string, json::Value> merged;
        json::Value& recent = store_["recent"];
        if (recent.is_array()) {
            for (const json::Value& item : recent.as_array()) {
                const std::string key = item.get_string("key");
                if (key.empty()) continue;
                merged[key] = item;
            }
        }
        for (const json::Value& item : recent_in->as_array()) {
            if (!item.is_object()) continue;
            const std::string key = trim_text(item.get_string("key"), kMaxKeyLen);
            if (key.empty()) continue;
            const auto it = merged.find(key);
            if (it == merged.end() || clamp_positive(item.get("playedAt")) >= clamp_positive(it->second.get("playedAt"))) {
                json::Value entry = sanitize_track_meta(item);
                entry.set("key", key);
                entry.set("playedAt", static_cast<long long>(clamp_positive(item.get("playedAt"))));
                merged[key] = entry;
            }
        }
        std::vector<std::pair<std::string, long long>> ordered;
        for (const auto& [key, entry] : merged) ordered.emplace_back(key, entry.get_int("playedAt"));
        std::sort(ordered.begin(), ordered.end(),
                  [](const auto& a, const auto& b) { return a.second > b.second; });
        json::Value out = json::Value::array();
        for (size_t i = 0; i < ordered.size() && i < kMaxRecent; ++i) out.push_back(merged[ordered[i].first]);
        recent = out;
    }

    dirty_ = false;
    const Status saved = save();
    if (!saved.ok()) {
        RM_LOG_WARN("stats", "听歌统计落盘失败：" + saved.message);
        dirty_ = true;
    }
    return state_json();
}

json::Value ListenStatsStore::state_json() const {
    json::Value out = json::Value::object();
    out.set("v", 2);
    out.set("updated_at", store_.get_int("updated_at"));

    json::Value days = json::Value::object();
    if (const json::Value* in = store_.find("days"); in && in->is_object()) {
        for (const auto& [key, entry] : in->as_object()) {
            json::Value value = json::Value::object();
            value.set("seconds", entry.get_double("seconds"));
            value.set("plays", entry.get_int("plays"));
            days[key] = value;
        }
    }
    out.set("days", days);

    for (const char* name : {"tracks", "artists", "sources"}) {
        json::Value bucket = json::Value::object();
        if (const json::Value* in = store_.find(name); in && in->is_object()) {
            for (const auto& [key, entry] : in->as_object()) {
                json::Value value = json::Value::object();
                for (const auto& [field, field_value] : entry.as_object()) {
                    if (field == "dev") continue;
                    value.set(field, field_value);
                }
                bucket[key] = value;
            }
        }
        out.set(name, bucket);
    }

    if (const json::Value* recent = store_.find("recent"); recent && recent->is_array()) {
        out.set("recent", *recent);
    } else {
        out.set("recent", json::Value::array());
    }

    json::Value devices = json::Value::object();
    if (const json::Value* in = store_.find("devices"); in && in->is_object()) {
        for (const auto& [id, info] : in->as_object()) {
            json::Value value = json::Value::object();
            value.set("name", info.get_string("name"));
            value.set("last_sync", info.get_int("last_sync"));
            devices[id] = value;
        }
    }
    out.set("devices", devices);
    out.set("device_count", static_cast<long long>(devices.size()));
    return out;
}

}  // namespace radmusic
