// Rad music API - 听歌统计的跨设备同步存储
//
// 目标：手机端连接电脑端（局域网）后，把各设备本地记录的听歌统计合并到一起，
// 每台设备都能看到合并后的完整听歌报告（统计页 / 主页卡片 / 推荐口味共用）。
//
// 数据模型（关键设计——按设备分桶，幂等合并）：
//   每台设备只提交「自己的贡献」，服务端按 device_id 分桶保存；总数 = 各设备贡献之和。
//   同一设备重复推送全量数据不会导致重复累加（幂等），因此客户端可以放心
//   「推送自己的脏数据 → 拿回合并后的全量状态 → 本地整体替换」。
//
//   days[key]        = { seconds, plays, dev: { device_id: {seconds, plays} } }
//   tracks[key]      = { ...曲目元数据, plays, seconds, dev: { device_id: {...} } }
//   artists[name]    = { plays, seconds, dev: { device_id: {...} } }
//   sources[label]   = { plays, seconds, dev: { device_id: {...} } }
//   recent[]         = 最近播放（按 playedAt 去重合并，各端统一）
//   devices[device_id] = { name, last_sync }
//
// 落盘：<数据根>/listen-stats.json（原子写）。单线程访问（与整个 API 层一致，无锁）。
#pragma once

#include <filesystem>
#include <string>

#include "radmusic/json.hpp"
#include "radmusic/storage.hpp"

namespace radmusic {

class ListenStatsStore {
public:
    explicit ListenStatsStore(std::filesystem::path file) : file_(std::move(file)) {}

    // 启动时读取；文件缺失 / 损坏时保持空状态（不视为错误）
    Status load();

    // 合并一台设备的贡献并落盘，返回合并后的完整状态（给客户端整体回填）
    // body 需要的字段：device_id / device_name / days / tracks / artists / sources / recent
    // （任何一块缺失都视为空，只合提交的部分）
    json::Value sync(const std::string& device_id, const std::string& device_name,
                     const json::Value& body);

    // 合并后的对外视图：各桶只含求和后的总数（不含 dev 分桶明细）
    json::Value state_json() const;

    // 清空全部统计（数据管理）
    Status clear();

private:
    std::filesystem::path file_;
    json::Value store_ = json::Value::object();   // {v, updated_at, devices, days, tracks, artists, sources, recent}
    bool dirty_ = false;                          // 有未落盘的合并结果（sync 内统一落盘，这里留作扩展）

    Status save();
};

// 数值规整：与前端 play-stats.js 的 round1 对齐（保留 1 位小数）
double listen_stats_round1(double value);

}  // namespace radmusic
