// Rad Music - Windows 系统媒体传输控件（SMTC）
//
// 桌面壳把网页播放器的状态同步给 Windows，任务栏媒体浮层 / 音量面板 / 锁屏
// 就能显示歌名、歌手、封面并提供上一首 / 播放暂停 / 下一首 / 进度拖动。
//
// 没有 SMTC 不影响播放：初始化失败就静默降级，所有接口都是空操作。
#pragma once

#include <windows.h>
#include <string>

// 自定义窗口消息：SMTC 的按钮 / 进度事件发生在系统线程，统一 Post 回 UI 线程，
// 由 main.cpp 的窗口过程转成一段 JS 交给页面（wParam = 命令，lParam = seek 毫秒）。
constexpr UINT kSmtcMessage = WM_APP + 21;

enum SmtcCommand {
    kSmtcToggle = 1,
    kSmtcPlay,
    kSmtcPause,
    kSmtcNext,
    kSmtcPrev,
    kSmtcStop,
    kSmtcSeek,
};

struct SmtcState {
    bool has_track = false;
    bool playing = false;
    bool stopped = true;
    std::wstring title;
    std::wstring artist;
    std::wstring album;
    std::wstring cover_url;   // http(s) 地址，交给系统异步取图
    double duration_ms = 0;
    double position_ms = 0;
    bool can_next = false;
    bool can_prev = false;
};

// 用主窗口句柄创建 SMTC；返回 false 表示本机不可用（不影响其它功能）。
bool smtc_init(HWND hwnd);
void smtc_shutdown();
void smtc_apply(const SmtcState& state);
