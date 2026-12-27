// Rad music API - 宿主设置存储（设置页持久化）
//
// 前端设置页需要跨浏览器/跨设备保留的偏好（主题、视频源、音质偏好、播放栏圆角等）
// 统一落在 <root>/settings.json，由 HTTP API 读写（见 api.cpp 的 h_settings）。
// 这些都不是播放核心状态，缺失/损坏时回退到默认值，不影响曲库。
#pragma once

#include <map>
#include <string>
#include <string_view>

#include "radmusic/error.hpp"
#include "radmusic/json.hpp"
#include "radmusic/storage.hpp"
#include "radmusic/version.hpp"

namespace radmusic {

// 设置项（全部有默认值；前端只提交需要修改的字段）
struct AppSettings {
    // 外观：主题 id（前端 CSS 变量组）、明暗模式、播放条圆角半径（px）
    std::string theme = "violet";
    std::string color_scheme = "dark";
    int player_radius = 24;
    // 竖屏底部 dock（Liquid Glass 悬浮栏）的磨砂强度：0 = 不通透，40 = 强磨砂
    int dock_blur = 24;
    bool compact_player = false;
    // 组件主题：md3（Material 3 Expressive）/ miuix（HyperOS）/ fluent（Fluent 2）
    std::string ui_system = "md3";
    // 动效性格：smooth（默认平滑无回弹）/ expressive（主题原生弹性）/ reduced（减少动态）
    std::string motion_character = "smooth";
    // 主题切换过渡动画开关
    bool theme_transition = true;
    // 主页布局：grid（规整网格）/ expressive（Material 图形表现力）
    std::string home_layout = "grid";
    // 被隐藏的导航按钮 id（route id 或 plugin:<pakagename>；settings 永远不可隐藏）
    json::Value nav_hidden = json::Value::array();

    // 界面语言（.rlan 语言包 id，见 web/i18n.js）。zh-CN = 界面原始中文
    std::string language = "zh-CN";

    // 侧边栏：折叠为图标栏；被放进「更多」分组的导航项（route id 列表）
    bool sidebar_collapsed = false;
    json::Value nav_more = json::Value::array();
    // 自定义外观：背景 / 各区域颜色与形状 / 强调色（前端生成 CSS 变量用，见 web/appearance.js）
    json::Value appearance = json::Value::object();

    // 播放：首选音质（auto / hires / lossless / high / medium / low）、音量记忆、是否自动播放下一首
    std::string preferred_quality = "auto";
    double volume = 0.8;
    bool autoplay_next = true;

    // 视频源：MV 搜索/播放使用的插件 id（空表示自动选择第一个带 get_mv 能力的源）
    std::string mv_source;
    // 搜索：隐藏不可用音源、默认折叠
    bool hide_unavailable = false;
    bool fold_results = true;

    // 播放：切换曲目 / 暂停恢复时的淡入淡出（音量平滑过渡）
    bool fade_enabled = false;
    double fade_duration = 0.8;  // 秒，单次淡出/淡入时长

    // 播放：专辑 / 队列无缝播放——提前解析并缓冲下一首，在上一首结尾前接力，消除曲间停顿
    bool gapless_enabled = true;
    double gapless_lead = 0.3;   // 秒，提前多久启动下一首（覆盖 play() 的启动延迟）

    // 导入：导入本地文件后自动联网识别（匹配在线版本与海报）
    bool identify_on_import = true;

    // 检查更新：下载线程数（1-16，按 Range 分段并发下载；1 = 单线程）
    int update_threads = 4;
    // 检查更新：下载源（github 官方 / gitee 国内镜像）——只用同一个发布包命名
    std::string update_source = "github";
    // 检查更新：仓库地址（owner/name）。默认取构建宏，运行时可改（自建镜像 / fork）
    std::string update_repo = RADMUSIC_UPDATE_REPO;
    // 检查更新：Gitee 镜像仓库（owner/name）
    std::string update_gitee_repo = RADMUSIC_GITEE_REPO;
    // 检查更新：发布频道（release 正式 / dev 开发 / canary 金丝雀）
    std::string update_channel = "release";
    // 检查更新：下载完成后自动安装并重启（10 秒倒计时，期间可取消）
    bool update_auto_apply = true;
    // 检查更新：启动与后台自动检测新版本，发现后在界面推送提醒
    bool update_auto_check = true;

    // 外链音乐（网易云 / 哔哩哔哩）：播放时自动向对应平台上报听歌记录
    bool play_record_upload = true;

    // 收藏的歌手：[{platform, id, name, pic, avatar, alias[]}]
    // 前端「歌手」页收藏按钮写这里，重启 / 换设备（导入备份）后仍能还原。
    json::Value favorite_artists = json::Value::array();

    // 插件启用状态：{plugin_id: bool}
    json::Value plugin_enabled = json::Value::object();
    // 插件级持久化值：{plugin_id: {key: value, ...}}（设置页「插件设置」用）
    json::Value plugin_settings = json::Value::object();
    // 插件权限授权：{pakagename: {permission: "always" | "denied"}}（pluginapi.md 11.2）
    // 没有条目 = 未授权（受限服务返回 1053 并要求用户同意）；"session" 只存在于本次进程内，不落盘
    json::Value plugin_permissions = json::Value::object();

    json::Value to_json() const;
    // 只覆盖出现的字段（partial update）
    void merge_json(const json::Value& v);
    static AppSettings from_json(const json::Value& v);
};

class SettingsStore {
public:
    explicit SettingsStore(const LibraryPaths& paths);

    // 从 <root>/settings.json 读取；文件缺失/损坏时保持默认值（不算失败）
    Status load();
    // 原子写回 <root>/settings.json
    Status save();

    const AppSettings& values() const { return values_; }
    AppSettings& values() { return values_; }

    bool plugin_enabled(std::string_view plugin_id, bool def = true) const;
    void set_plugin_enabled(std::string_view plugin_id, bool enabled);
    void forget_plugin(std::string_view plugin_id);

    // 权限授权状态（pluginapi.md 11.2）：
    //   返回 "always" / "denied" / "ask"（= 未授权；"session" 由宿主进程内存单独管理）
    std::string plugin_permission(std::string_view pakagename, std::string_view permission) const;
    // mode ∈ always | denied | ask（ask 会删掉条目，回到「未授权」）
    void set_plugin_permission(std::string_view pakagename, std::string_view permission,
                               std::string_view mode);
    // 「仅本次允许」：只活在当前宿主进程里，重启后回到未授权（pluginapi.md 11.2 步骤 3）
    bool session_permission(std::string_view pakagename, std::string_view permission) const;
    void set_session_permission(std::string_view pakagename, std::string_view permission, bool grant);
    void clear_session_permissions(std::string_view pakagename);
    // 合并持久化与本次授权的有效状态：always / session / denied / ask
    std::string effective_permission(std::string_view pakagename, std::string_view permission) const;

    // 插件级持久化值（GET / POST）：plugin_id + 用户在面板里改过的字段
    void set_plugin_setting(std::string_view plugin_id, const json::Value& patch);
    void clear_plugin_setting(std::string_view plugin_id);

private:
    // 旧插件 id（netease.source …）→ 反向域名（com.radmusic.netease …）的设置迁移
    void migrate_legacy_plugin_ids();

    const LibraryPaths& paths_;
    AppSettings values_;
    // 仅本次授权（不落盘）：pakagename → 权限集合
    std::map<std::string, std::map<std::string, bool>> session_permissions_;
};

}  // namespace radmusic
