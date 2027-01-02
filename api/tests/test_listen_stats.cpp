// 听歌统计跨设备同步存储测试（listen_stats.hpp）：
// 按设备分桶的幂等合并、贡献替换、reset 清空本设备贡献、recent 去重合并、落盘重载
#include <filesystem>
#include <map>
#include <string>

#include "radmusic/listen_stats.hpp"
#include "test_framework.hpp"

using namespace radmusic;

namespace {

std::filesystem::path stats_fresh_file(const std::string& name) {
    const auto dir = std::filesystem::path("build") / "tmp_stats" / name;
    std::error_code ec;
    std::filesystem::remove_all(dir, ec);
    std::filesystem::create_directories(dir, ec);
    return dir / "listen-stats.json";
}

json::Value make_contribution(double seconds, long long plays) {
    json::Value v = json::Value::object();
    v.set("seconds", seconds);
    v.set("plays", plays);
    return v;
}

// 组装一台设备的推送体（days: {day: [seconds, plays]} 的紧凑写法）
json::Value make_body(const std::string& device_id, const std::string& device_name,
                      const std::map<std::string, std::pair<double, long long>>& days,
                      bool reset = false) {
    json::Value body = json::Value::object();
    body.set("device_id", device_id);
    body.set("device_name", device_name);
    json::Value d = json::Value::object();
    for (const auto& [key, value] : days) {
        d[key] = make_contribution(value.first, value.second);
    }
    body.set("days", d);
    if (reset) body.set("reset", true);
    return body;
}

}  // namespace

TEST_CASE(listen_stats_idempotent_merge) {
    ListenStatsStore store(stats_fresh_file("merge"));
    CHECK(store.load().ok());

    // 设备 A 推两次相同数据（模拟重复推送）：总数不应翻倍
    auto days_a = std::map<std::string, std::pair<double, long long>>{
        {"2027-01-01", {600.0, 5}}, {"2027-01-02", {300.0, 3}}};
    store.sync("dev-a", "手机端", make_body("dev-a", "手机端", days_a));
    json::Value state = store.sync("dev-a", "手机端", make_body("dev-a", "手机端", days_a));
    CHECK_EQ(state["days"]["2027-01-01"]["seconds"].as_double(), 600.0);
    CHECK_EQ(state["days"]["2027-01-01"]["plays"].as_int(), 5);
    CHECK_EQ(state["device_count"].as_int(), 1);

    // 设备 B 加入：总数 = A + B
    auto days_b = std::map<std::string, std::pair<double, long long>>{
        {"2027-01-01", {120.0, 1}}};
    state = store.sync("dev-b", "电脑端", make_body("dev-b", "电脑端", days_b));
    CHECK_EQ(state["days"]["2027-01-01"]["seconds"].as_double(), 720.0);
    CHECK_EQ(state["days"]["2027-01-01"]["plays"].as_int(), 6);
    CHECK_EQ(state["days"]["2027-01-02"]["seconds"].as_double(), 300.0);
    CHECK_EQ(state["device_count"].as_int(), 2);

    // 设备 A 增量后再推全量：替换而非累加
    auto days_a2 = std::map<std::string, std::pair<double, long long>>{
        {"2027-01-01", {900.0, 7}}, {"2027-01-02", {300.0, 3}}};
    state = store.sync("dev-a", "手机端", make_body("dev-a", "手机端", days_a2));
    CHECK_EQ(state["days"]["2027-01-01"]["seconds"].as_double(), 1020.0);
    CHECK_EQ(state["days"]["2027-01-01"]["plays"].as_int(), 8);
}

TEST_CASE(listen_stats_tracks_and_reset) {
    ListenStatsStore store(stats_fresh_file("reset"));
    CHECK(store.load().ok());

    // 两个设备各推一首歌（同一首歌）+ 元数据
    json::Value body_a = json::Value::object();
    body_a.set("device_id", "dev-a");
    body_a.set("device_name", "手机端");
    json::Value tracks_a = json::Value::object();
    {
        json::Value t = json::Value::object();
        t.set("title", "晴天");
        t.set("artist", "周杰伦");
        t.set("plays", 3);
        t.set("seconds", 630.0);
        tracks_a["netease|123||晴天"] = t;
    }
    body_a.set("tracks", tracks_a);
    json::Value artists_a = json::Value::object();
    {
        json::Value a = json::Value::object();
        a.set("plays", 3);
        a.set("seconds", 630.0);
        artists_a["周杰伦"] = a;
    }
    body_a.set("artists", artists_a);
    store.sync("dev-a", "手机端", body_a);

    json::Value body_b = json::Value::object();
    body_b.set("device_id", "dev-b");
    body_b.set("device_name", "电脑端");
    json::Value tracks_b = json::Value::object();
    {
        json::Value t = json::Value::object();
        t.set("title", "晴天");
        t.set("artist", "周杰伦");
        t.set("plays", 1);
        t.set("seconds", 210.0);
        tracks_b["netease|123||晴天"] = t;
    }
    body_b.set("tracks", tracks_b);
    body_b.set("artists", json::Value::object());
    json::Value state = store.sync("dev-b", "电脑端", body_b);
    CHECK_EQ(state["tracks"]["netease|123||晴天"]["plays"].as_int(), 4);
    CHECK_EQ(state["tracks"]["netease|123||晴天"]["seconds"].as_double(), 840.0);
    CHECK_EQ(state["artists"]["周杰伦"]["plays"].as_int(), 3);
    // 合并视图不含 dev 分桶
    CHECK_FALSE(state["tracks"]["netease|123||晴天"].contains("dev"));

    // dev-a reset：自己的贡献清零，dev-b 的保留
    json::Value reset_body = json::Value::object();
    reset_body.set("device_id", "dev-a");
    reset_body.set("device_name", "手机端");
    reset_body.set("reset", true);
    reset_body.set("days", json::Value::object());
    state = store.sync("dev-a", "手机端", reset_body);
    CHECK_EQ(state["tracks"]["netease|123||晴天"]["plays"].as_int(), 1);
    CHECK_EQ(state["tracks"]["netease|123||晴天"]["seconds"].as_double(), 210.0);
    CHECK_EQ(state["artists"]["周杰伦"]["plays"].as_int(), 0);
}

TEST_CASE(listen_stats_recent_merge_and_persist) {
    const auto file = stats_fresh_file("recent");
    {
        ListenStatsStore store(file);
        CHECK(store.load().ok());
        json::Value body = json::Value::object();
        body.set("device_id", "dev-a");
        body.set("device_name", "手机端");
        json::Value recent = json::Value::array();
        {
            json::Value item = json::Value::object();
            item.set("key", "netease|1||歌一");
            item.set("platform", "netease");
            item.set("title", "歌一");
            item.set("playedAt", 1000);
            recent.push_back(item);
            json::Value item2 = json::Value::object();
            item2.set("key", "netease|2||歌二");
            item2.set("platform", "netease");
            item2.set("title", "歌二");
            item2.set("playedAt", 2000);
            recent.push_back(item2);
        }
        body.set("recent", recent);
        store.sync("dev-a", "手机端", body);
        CHECK_EQ(store.state_json()["recent"].size(), 2u);

        // 同一首歌再推一次（playedAt 更新）：去重，保留最新并排到最前
        json::Value body2 = json::Value::object();
        body2.set("device_id", "dev-a");
        body2.set("device_name", "手机端");
        json::Value recent2 = json::Value::array();
        {
            json::Value item = json::Value::object();
            item.set("key", "netease|1||歌一");
            item.set("platform", "netease");
            item.set("title", "歌一");
            item.set("playedAt", 3000);
            recent2.push_back(item);
        }
        body2.set("recent", recent2);
        store.sync("dev-a", "手机端", body2);
        CHECK_EQ(store.state_json()["recent"].size(), 2u);
        CHECK_EQ(store.state_json()["recent"][0]["key"].as_string(), std::string("netease|1||歌一"));
        CHECK_EQ(store.state_json()["recent"][0]["playedAt"].as_int(), 3000);
    }
    // 重新加载：数据仍在（落盘成功）
    ListenStatsStore reloaded(file);
    CHECK(reloaded.load().ok());
    json::Value state = reloaded.state_json();
    CHECK_EQ(state["recent"].size(), 2u);
    CHECK_EQ(state["days"]["2027-01-01"]["seconds"].as_double(), 0.0);   // 没推过 days 时为空状态
    CHECK_EQ(state["device_count"].as_int(), 1);
}
