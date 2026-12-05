package com.radmusic.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.ValueCallback;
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

    private static final String TAG = "RadMusicMedia";
    /** 页面桥还没就绪时的重试次数 / 间隔：页面重载完成后命令才不会白丢 */
    private static final int MAX_ATTEMPTS = 3;
    private static final long RETRY_DELAY_MS = 450;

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
        if (web == null || action == null) {
            android.util.Log.w(TAG, "系统命令被丢弃（WebView 已销毁）: " + action);
            return;
        }
        android.util.Log.i(TAG, "系统命令: " + action + " pos=" + positionMs);
        deliver(web, action, positionMs, 0);
    }

    private static void deliver(final WebView web, final String action, final long positionMs, final int attempt) {
        MAIN.post(new Runnable() {
            @Override
            public void run() {
                try {
                    // 用 IIFE 返回标记：页面桥还没注入（正在重载）时返回 '0'，
                    // 由 Java 侧重试，避免「点了下一首没反应」。
                    String script = "(function(){try{var b=window.RadMusicMedia;"
                            + "if(!b||typeof b.command!=='function')return '0';"
                            + "b.command(" + JSONObject.quote(action) + "," + positionMs + ");"
                            + "return '1';}catch(e){return '0';}})()";
                    web.evaluateJavascript(script, new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            final boolean ok = value != null && value.indexOf('1') >= 0;
                            if (ok) return;
                            if (attempt + 1 < MAX_ATTEMPTS) {
                                MAIN.postDelayed(new Runnable() {
                                    @Override
                                    public void run() {
                                        deliver(web, action, positionMs, attempt + 1);
                                    }
                                }, RETRY_DELAY_MS);
                            } else {
                                android.util.Log.w(TAG, "命令未送达页面（页面可能还在加载）: " + action);
                            }
                        }
                    });
                } catch (Throwable ignored) {
                    // WebView 正在销毁：命令丢掉即可，下一次页面加载会重建会话
                }
            }
        });
    }
}
