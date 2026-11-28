package com.radmusic.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;

import org.json.JSONObject;

import java.lang.ref.WeakReference;

/**
 * 系统媒体服务 ↔ WebView 的窄桥。
 *
 * 只做两件事：
 *   1. 记住当前的 WebView（弱引用，Activity 销毁后不会泄漏）；
 *   2. 把系统按钮（锁屏 / 蓝牙 / 通知 / 超级岛）转成页面能懂的
 *      window.RadMusicMedia.command(action, positionMs)。
 *
 * 播放状态的反方向（页面 → 服务）走 MainActivity 的 @JavascriptInterface，
 * 不在这里暴露额外接口，避免 JS 能直接碰 Service。
 */
final class MediaBridge {

    static final String ACTION_TOGGLE = "toggle";
    static final String ACTION_PLAY = "play";
    static final String ACTION_PAUSE = "pause";
    static final String ACTION_NEXT = "next";
    static final String ACTION_PREV = "prev";
    static final String ACTION_STOP = "stop";
    static final String ACTION_SEEK = "seek";

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static WeakReference<WebView> webRef = new WeakReference<>(null);

    private MediaBridge() {}

    static void attach(WebView web) {
        webRef = new WeakReference<>(web);
    }

    static void detach() {
        webRef = new WeakReference<>(null);
    }

    /** 系统侧发来的控制命令：转到页面执行（页面是播放状态的唯一真相）。 */
    static void command(Context context, String action, long positionMs) {
        final WebView web = webRef.get();
        if (web == null || action == null) return;
        android.util.Log.i("RadMusicMedia", "系统命令: " + action + " pos=" + positionMs);
        MAIN.post(new Runnable() {
            @Override
            public void run() {
                try {
                    String script = "window.RadMusicMedia&&RadMusicMedia.command(" +
                            JSONObject.quote(action) + "," + positionMs + ")";
                    web.evaluateJavascript(script, null);
                } catch (Throwable ignored) {
                    // WebView 正在销毁：命令丢掉即可，下一次页面加载会重建会话
                }
            }
        });
    }
}
