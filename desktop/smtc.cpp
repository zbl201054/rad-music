// Rad Music - Windows SMTC 实现（WinRT ABI，MinGW 可直接编译）
//
// 走的是桌面应用唯一受支持的入口：ISystemMediaTransportControlsInterop::GetForWindow。
// 这里不引 C++/WinRT（MinGW 没有那套头文件），而是直接用 MinGW 自带的 WinRT ABI 头
// （windows.media.h / windows.storage.streams.h），手写两个事件回调。
//
// 线程模型：
//   · SMTC 在主窗口的 UI 线程（STA）创建，之后所有调用都在 UI 线程（WebView 消息回调）；
//   · 按钮 / 进度事件由系统在别的线程触发，回调里只 PostMessage，不碰 UI 与 WebView。

#include "smtc.hpp"

#include <winstring.h>
#include <roapi.h>
#include <systemmediatransportcontrolsinterop.h>
#include <windows.media.h>
#include <windows.storage.streams.h>
#include <windows.foundation.h>

#include <cstdio>

using namespace ABI::Windows::Media;
using namespace ABI::Windows::Foundation;
using namespace ABI::Windows::Storage::Streams;

namespace {

HWND g_hwnd = nullptr;
ISystemMediaTransportControls* g_smtc = nullptr;
ISystemMediaTransportControls2* g_smtc2 = nullptr;
ISystemMediaTransportControlsDisplayUpdater* g_updater = nullptr;
IMusicDisplayProperties* g_music = nullptr;
IMusicDisplayProperties2* g_music2 = nullptr;
ISystemMediaTransportControlsTimelineProperties* g_timeline = nullptr;
EventRegistrationToken g_button_token{};
EventRegistrationToken g_seek_token{};
bool g_has_button_token = false;
bool g_has_seek_token = false;

// 已应用的元数据：进度每秒都在变，只在标题 / 歌手 / 封面真的换了才重设，
// 否则每秒都会让系统重新拉一次封面。
std::wstring g_last_title;
std::wstring g_last_artist;
std::wstring g_last_album;
std::wstring g_last_cover;
bool g_last_has_track = false;
int g_last_status = -1;

HSTRING make_string(const std::wstring& text) {
    HSTRING value = nullptr;
    if (text.empty()) {
        WindowsCreateString(L"", 0, &value);
        return value;
    }
    WindowsCreateString(text.c_str(), static_cast<UINT32>(text.size()), &value);
    return value;
}

void put_text(const std::wstring& text, HRESULT (STDMETHODCALLTYPE* setter)(void*, HSTRING), void* target) {
    if (target == nullptr || setter == nullptr) return;
    HSTRING value = make_string(text);
    if (value != nullptr) {
        setter(target, value);
        WindowsDeleteString(value);
    }
}

// 事件回调：SMTC 要求对象 QI 到「这个具体泛型实例」的 IID，所以 QueryInterface
// 只认 IUnknown 与各自声明的 IID（IID 取自 windows.media.h 的 __FITypedEventHandler_* 声明）。
const GUID kButtonHandlerIid = {0x0557e996, 0x7b23, 0x5bae, {0xaa, 0x81, 0xea, 0x0d, 0x67, 0x11, 0x43, 0xa4}};
const GUID kSeekHandlerIid = {0x44e34f15, 0xbdc0, 0x50a7, {0xac, 0xe4, 0x39, 0xe9, 0x1f, 0xb7, 0x53, 0xf1}};

UINT command_for_button(SystemMediaTransportControlsButton button);

struct ButtonHandler : ITypedEventHandler<SystemMediaTransportControls*,
                                           SystemMediaTransportControlsButtonPressedEventArgs*> {
    LONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** out) override {
        if (out == nullptr) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kButtonHandlerIid)) {
            *out = static_cast<ITypedEventHandler<SystemMediaTransportControls*,
                                                  SystemMediaTransportControlsButtonPressedEventArgs*>*>(this);
            AddRef();
            return S_OK;
        }
        *out = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref)); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG left = InterlockedDecrement(&ref);
        if (left == 0) delete this;
        return static_cast<ULONG>(left);
    }

    HRESULT STDMETHODCALLTYPE Invoke(ISystemMediaTransportControls* sender,
                                     ISystemMediaTransportControlsButtonPressedEventArgs* args) override {
        (void)sender;
        if (g_hwnd == nullptr || args == nullptr) return S_OK;
        SystemMediaTransportControlsButton button{};
        if (FAILED(args->get_Button(&button))) return S_OK;
        const UINT command = command_for_button(button);
        if (command != 0) PostMessageW(g_hwnd, kSmtcMessage, command, 0);
        return S_OK;
    }
};

struct SeekHandler : ITypedEventHandler<SystemMediaTransportControls*,
                                         PlaybackPositionChangeRequestedEventArgs*> {
    LONG ref = 1;

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** out) override {
        if (out == nullptr) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kSeekHandlerIid)) {
            *out = static_cast<ITypedEventHandler<SystemMediaTransportControls*,
                                                  PlaybackPositionChangeRequestedEventArgs*>*>(this);
            AddRef();
            return S_OK;
        }
        *out = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref)); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG left = InterlockedDecrement(&ref);
        if (left == 0) delete this;
        return static_cast<ULONG>(left);
    }

    HRESULT STDMETHODCALLTYPE Invoke(ISystemMediaTransportControls* sender,
                                     IPlaybackPositionChangeRequestedEventArgs* args) override {
        (void)sender;
        if (g_hwnd == nullptr || args == nullptr) return S_OK;
        TimeSpan position{};
        if (SUCCEEDED(args->get_RequestedPlaybackPosition(&position))) {
            PostMessageW(g_hwnd, kSmtcMessage, kSmtcSeek,
                         static_cast<LPARAM>(position.Duration / 10000));
        }
        return S_OK;
    }
};

UINT command_for_button(SystemMediaTransportControlsButton button) {
    switch (button) {
        case SystemMediaTransportControlsButton_Play: return kSmtcPlay;
        case SystemMediaTransportControlsButton_Pause: return kSmtcPause;
        case SystemMediaTransportControlsButton_Next: return kSmtcNext;
        case SystemMediaTransportControlsButton_Previous: return kSmtcPrev;
        case SystemMediaTransportControlsButton_Stop: return kSmtcStop;
        default: return 0;
    }
}

IRandomAccessStreamReference* make_thumbnail(const std::wstring& url) {
    if (url.empty()) return nullptr;
    HSTRING uri_class = make_string(L"Windows.Foundation.Uri");
    IUriRuntimeClassFactory* uri_factory = nullptr;
    if (uri_class == nullptr ||
        FAILED(RoGetActivationFactory(uri_class, __uuidof(IUriRuntimeClassFactory),
                                      reinterpret_cast<void**>(&uri_factory))) ||
        uri_factory == nullptr) {
        if (uri_class != nullptr) WindowsDeleteString(uri_class);
        return nullptr;
    }
    WindowsDeleteString(uri_class);

    IUriRuntimeClass* uri = nullptr;
    HSTRING uri_text = make_string(url);
    if (uri_text != nullptr) {
        uri_factory->CreateUri(uri_text, &uri);
        WindowsDeleteString(uri_text);
    }
    uri_factory->Release();
    if (uri == nullptr) return nullptr;

    HSTRING ref_class = make_string(L"Windows.Storage.Streams.RandomAccessStreamReference");
    IRandomAccessStreamReferenceStatics* statics = nullptr;
    IRandomAccessStreamReference* reference = nullptr;
    if (ref_class != nullptr &&
        SUCCEEDED(RoGetActivationFactory(ref_class, __uuidof(IRandomAccessStreamReferenceStatics),
                                         reinterpret_cast<void**>(&statics))) &&
        statics != nullptr) {
        statics->CreateFromUri(uri, &reference);
        statics->Release();
    }
    if (ref_class != nullptr) WindowsDeleteString(ref_class);
    uri->Release();
    return reference;
}

}  // namespace

bool smtc_init(HWND hwnd) {
    if (hwnd == nullptr || g_smtc != nullptr) return g_smtc != nullptr;
    // UI 线程通常是 STA（WebView2 要求）。已经初始化过会返回 S_FALSE，同样是可用状态。
    if (FAILED(RoInitialize(RO_INIT_SINGLETHREADED))) {
        RoInitialize(RO_INIT_MULTITHREADED);
    }

    HSTRING cls = make_string(L"Windows.Media.SystemMediaTransportControls");
    if (cls == nullptr) return false;
    ISystemMediaTransportControlsInterop* interop = nullptr;
    const HRESULT factory = RoGetActivationFactory(
        cls, __uuidof(ISystemMediaTransportControlsInterop), reinterpret_cast<void**>(&interop));
    WindowsDeleteString(cls);
    if (FAILED(factory) || interop == nullptr) return false;

    const HRESULT created = interop->GetForWindow(
        hwnd, __uuidof(ISystemMediaTransportControls), reinterpret_cast<void**>(&g_smtc));
    interop->Release();
    if (FAILED(created) || g_smtc == nullptr) {
        g_smtc = nullptr;
        return false;
    }
    g_hwnd = hwnd;

    g_smtc->put_IsEnabled(TRUE);
    g_smtc->put_IsStopEnabled(FALSE);
    g_smtc->put_IsRecordEnabled(FALSE);
    g_smtc->put_IsFastForwardEnabled(FALSE);
    g_smtc->put_IsRewindEnabled(FALSE);
    g_smtc->put_IsChannelUpEnabled(FALSE);
    g_smtc->put_IsChannelDownEnabled(FALSE);
    g_smtc->put_PlaybackStatus(MediaPlaybackStatus_Closed);

    if (FAILED(g_smtc->get_DisplayUpdater(&g_updater))) g_updater = nullptr;
    if (g_updater != nullptr) {
        g_updater->put_Type(MediaPlaybackType_Music);
        if (FAILED(g_updater->get_MusicProperties(&g_music))) g_music = nullptr;
        if (g_music != nullptr) {
            g_music->QueryInterface(__uuidof(IMusicDisplayProperties2), reinterpret_cast<void**>(&g_music2));
        }
    }

    if (FAILED(g_smtc->QueryInterface(__uuidof(ISystemMediaTransportControls2),
                                      reinterpret_cast<void**>(&g_smtc2)))) {
        g_smtc2 = nullptr;
    }

    auto* buttons = new ButtonHandler();
    if (SUCCEEDED(g_smtc->add_ButtonPressed(buttons, &g_button_token))) {
        g_has_button_token = true;
    }
    buttons->Release();
    if (g_smtc2 != nullptr) {
        auto* seek = new SeekHandler();
        if (SUCCEEDED(g_smtc2->add_PlaybackPositionChangeRequested(seek, &g_seek_token))) {
            g_has_seek_token = true;
        }
        seek->Release();
    }
    return true;
}

// 系统按钮事件是否订阅成功：失败时面板只能显示、不能遥控，日志里要能看出来。
bool smtc_button_events_ok() {
    return g_has_button_token;
}

void smtc_apply(const SmtcState& state) {
    if (g_smtc == nullptr) return;

    if (!state.has_track) {
        if (g_last_has_track) {
            g_smtc->put_PlaybackStatus(MediaPlaybackStatus_Stopped);
            g_smtc->put_IsPlayEnabled(FALSE);
            g_smtc->put_IsPauseEnabled(FALSE);
            g_smtc->put_IsNextEnabled(FALSE);
            g_smtc->put_IsPreviousEnabled(FALSE);
            if (g_updater != nullptr) {
                g_updater->ClearAll();
                g_updater->Update();
            }
            g_last_has_track = false;
            g_last_title.clear();
            g_last_artist.clear();
            g_last_album.clear();
            g_last_cover.clear();
            g_last_status = -1;
        }
        return;
    }

    const bool metadata_changed = !g_last_has_track || state.title != g_last_title ||
                                  state.artist != g_last_artist || state.album != g_last_album ||
                                  state.cover_url != g_last_cover;
    if (metadata_changed && g_updater != nullptr) {
        if (g_music != nullptr) {
            HSTRING title = make_string(state.title);
            HSTRING artist = make_string(state.artist);
            if (title != nullptr) {
                g_music->put_Title(title);
                WindowsDeleteString(title);
            }
            if (artist != nullptr) {
                g_music->put_Artist(artist);
                WindowsDeleteString(artist);
            }
        }
        if (g_music2 != nullptr) {
            HSTRING album = make_string(state.album);
            if (album != nullptr) {
                g_music2->put_AlbumTitle(album);
                WindowsDeleteString(album);
            }
        }
        if (!state.cover_url.empty() && state.cover_url != g_last_cover) {
            IRandomAccessStreamReference* thumbnail = make_thumbnail(state.cover_url);
            if (thumbnail != nullptr) {
                g_updater->put_Thumbnail(thumbnail);
                thumbnail->Release();
            }
        }
        g_updater->Update();
        g_last_title = state.title;
        g_last_artist = state.artist;
        g_last_album = state.album;
        g_last_cover = state.cover_url;
        g_last_has_track = true;
    }

    const int status = state.stopped ? MediaPlaybackStatus_Stopped
                                     : (state.playing ? MediaPlaybackStatus_Playing
                                                      : MediaPlaybackStatus_Paused);
    if (status != g_last_status) {
        g_smtc->put_PlaybackStatus(static_cast<MediaPlaybackStatus>(status));
        g_last_status = status;
    }
    g_smtc->put_IsPlayEnabled(state.stopped || !state.playing);
    g_smtc->put_IsPauseEnabled(state.playing);
    g_smtc->put_IsNextEnabled(state.can_next);
    g_smtc->put_IsPreviousEnabled(state.can_prev);

    if (g_smtc2 != nullptr) {
        if (g_timeline == nullptr) {
            HSTRING cls = make_string(L"Windows.Media.SystemMediaTransportControlsTimelineProperties");
            IInspectable* object = nullptr;
            if (cls != nullptr && SUCCEEDED(RoActivateInstance(cls, &object)) && object != nullptr) {
                object->QueryInterface(__uuidof(ISystemMediaTransportControlsTimelineProperties),
                                       reinterpret_cast<void**>(&g_timeline));
                object->Release();
            }
            if (cls != nullptr) WindowsDeleteString(cls);
        }
        if (g_timeline != nullptr) {
            const double duration = state.duration_ms > 0 ? state.duration_ms : 0;
            const double position = state.position_ms > 0 ? state.position_ms : 0;
            const TimeSpan start{0};
            const TimeSpan end{static_cast<INT64>(duration * 10000)};
            const TimeSpan current{static_cast<INT64>((position > duration ? duration : position) * 10000)};
            g_timeline->put_StartTime(start);
            g_timeline->put_EndTime(end);
            g_timeline->put_MinSeekTime(start);
            g_timeline->put_MaxSeekTime(end);
            g_timeline->put_Position(current);
            g_smtc2->UpdateTimelineProperties(g_timeline);
        }
    }
}

void smtc_reflect_command(UINT command) {
    if (g_smtc == nullptr) return;   // 没接系统媒体控件时什么都不用做
    int status = g_last_status;
    if (command == kSmtcPlay) status = MediaPlaybackStatus_Playing;
    else if (command == kSmtcPause || command == kSmtcStop) status = MediaPlaybackStatus_Paused;
    else return;   // 切歌 / 进度：等页面回推，别猜
    if (status == g_last_status) return;
    g_smtc->put_PlaybackStatus(static_cast<MediaPlaybackStatus>(status));
    const BOOL playing = status == MediaPlaybackStatus_Playing;
    g_smtc->put_IsPlayEnabled(!playing);
    g_smtc->put_IsPauseEnabled(playing);
    g_last_status = status;
}

void smtc_shutdown() {
    if (g_smtc != nullptr) {
        if (g_has_button_token) g_smtc->remove_ButtonPressed(g_button_token);
        g_smtc->put_IsEnabled(FALSE);
        g_smtc->put_PlaybackStatus(MediaPlaybackStatus_Closed);
    }
    if (g_smtc2 != nullptr && g_has_seek_token) {
        g_smtc2->remove_PlaybackPositionChangeRequested(g_seek_token);
    }
    if (g_timeline != nullptr) g_timeline->Release();
    if (g_music2 != nullptr) g_music2->Release();
    if (g_music != nullptr) g_music->Release();
    if (g_updater != nullptr) g_updater->Release();
    if (g_smtc2 != nullptr) g_smtc2->Release();
    if (g_smtc != nullptr) g_smtc->Release();
    g_timeline = nullptr;
    g_music2 = nullptr;
    g_music = nullptr;
    g_updater = nullptr;
    g_smtc2 = nullptr;
    g_smtc = nullptr;
    g_hwnd = nullptr;
    g_has_button_token = false;
    g_has_seek_token = false;
    g_last_has_track = false;
    g_last_status = -1;
    g_last_title.clear();
    g_last_artist.clear();
    g_last_album.clear();
    g_last_cover.clear();
}
