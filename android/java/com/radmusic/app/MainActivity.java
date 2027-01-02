package com.radmusic.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * Rad Music Android 入口。
 *
 * 界面仍然是仓库里的 web/（同一套 HTML/JS/CSS，不做第二套 UI），
 * 用 WebView 直接加载本机 127.0.0.1:8765 —— 也就是把「浏览器」这一层换成应用内的内核，
 * 用户看到的是一个独立 App，不需要装浏览器、不需要手动开网页。
 *
 * 两种模式（一体两用）：
 *   local  —— App 内置交叉编译的 C++ 服务端，播放手机本地曲库（在线音源不可用，见 LocalServer）
 *   remote —— 连到同一局域网里电脑上跑的服务，功能与桌面端完全一致（网易云 / B站 都在）
 */
public class MainActivity extends Activity {

    static final String EXTRA_SWITCH_SERVER = "switch_server";
    /** 桌面小部件 / 通知等入口带来的页面深链（player / discover / search / fm / settings…） */
    static final String EXTRA_ROUTE = "route";
    private static final String PREFS = "radmusic";
    private static final String KEY_MODE = "mode";            // local | remote
    private static final String KEY_REMOTE_URL = "remote_url";

    private static final int REQ_FILE = 1001;
    private static final int REQ_PERMISSIONS = 1002;

    private static final String TAG = "RadMusicMain";

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private SharedPreferences prefs;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private long lastBackPressed = 0L;
    private boolean booting = false;
    // v0.21 预测返回：JS 的 BackController 通过 setBackEnabled 告诉我们当前是否有可关闭的层；
    // 有 → 注册回调接管返回并把手势进度交给前端预览；无 → 注销回调，让系统做预测回桌面。
    private volatile boolean webBackEnabled = false;
    private OnBackInvokedCallback backCallback;
    private boolean backCallbackRegistered = false;

    private FrameLayout contentRoot;
    private View loadingOverlay;            // 「正在启动…」（原生层，不进 WebView 历史）
    private View errorOverlay;              // 「打不开界面」
    private TextView errorMessageView;
    private boolean clearHistoryOnFinish = false;   // 重启/重试后清掉旧历史
    private static boolean startupUpdateScheduled = false;   // 同一进程只自动检测一次更新
    private String pendingRoute = null;      // 待应用到网页的路由（页面还没加载好时先存着）
    private int pendingRouteAttempts = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        CrashLog.install(getApplicationContext());
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        Window window = getWindow();
        window.setStatusBarColor(Color.parseColor("#0F0F12"));
        window.setNavigationBarColor(Color.parseColor("#0F0F12"));

        web = new WebView(this);
        contentRoot = new FrameLayout(this);
        contentRoot.setBackgroundColor(Color.parseColor("#0F0F12"));
        contentRoot.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        buildOverlays();
        setContentView(contentRoot);
        // 壁纸要铺到状态栏 / 手势条后面，否则竖屏时上下各留一条系统栏的底色（看着就是黑边）
        applyEdgeToEdge();

        configureWebView();

        final boolean wantSwitch = getIntent() != null && getIntent().getBooleanExtra(EXTRA_SWITCH_SERVER, false);
        setPendingRoute(getIntent());
        if (!showLastCrashIfAny()) {
            startFlow(wantSwitch);
        }
        requestRuntimePermissions();
    }

    /** 上次崩过就先让用户看到原因（截图就能反馈），关闭后再走正常流程 */
    private boolean showLastCrashIfAny() {
        // 如果是「装新版本之前」留下的记录，直接丢掉：
        // 否则用户更新后一打开就看到旧崩溃，会以为新版本还在崩。
        final java.io.File log = CrashLog.file(this);
        if (log.isFile() && log.length() > 0) {
            try {
                final long updated = getPackageManager().getPackageInfo(getPackageName(), 0).lastUpdateTime;
                if (log.lastModified() < updated) {
                    CrashLog.clear(this);
                    return false;
                }
            } catch (Exception ignored) {
                // 拿不到安装时间就照常显示
            }
        }
        final String crash = CrashLog.read(this);
        if (crash == null || crash.trim().isEmpty()) return false;
        final String tail = crash.length() > 1600 ? crash.substring(crash.length() - 1600) : crash;
        new AlertDialog.Builder(this)
                .setTitle(R.string.crash_title)
                .setMessage("（如果已经更新过 App，这条记录可能来自旧版本，点「知道了」即可\n"
                        + "清掉；若仍反复出现，把下面内容截图反馈。）\n\n" + tail)
                .setPositiveButton(R.string.crash_dismiss, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        CrashLog.clear(MainActivity.this);
                        final boolean wantSwitch = getIntent() != null
                                && getIntent().getBooleanExtra(EXTRA_SWITCH_SERVER, false);
                        startFlow(wantSwitch);
                    }
                })
                .setCancelable(false)
                .show();
        return true;
    }

    private void startFlow(boolean wantSwitch) {
        if (wantSwitch || !prefs.contains(KEY_MODE)) {
            showStartupTip();
        } else {
            boot();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent == null) return;
        setIntent(intent);
        if (intent.getBooleanExtra(EXTRA_SWITCH_SERVER, false)) {
            showSwitchDialog();
        }
        final String route = intent.getStringExtra(EXTRA_ROUTE);
        if (route != null && !route.isEmpty()) {
            pendingRoute = route;
            pendingRouteAttempts = 0;
            applyPendingRoute();
        }
    }

    private void setPendingRoute(Intent intent) {
        final String route = intent == null ? null : intent.getStringExtra(EXTRA_ROUTE);
        if (route != null && !route.isEmpty()) {
            pendingRoute = route;
            pendingRouteAttempts = 0;
        }
    }

    /**
     * 把桌面小部件 / 通知带进来的路由交给网页（window.RadMusicRoute.open）。
     * 页面可能还在启动（登录门 / 语言包加载），拿不到返回值时延后重试；
     * 返回 '2' 表示网页不认这个路由，直接清掉，别无限重试。
     */
    private void applyPendingRoute() {
        final String route = pendingRoute;
        if (route == null || route.isEmpty() || web == null) return;
        final String script = "(function(){try{var r=window.RadMusicRoute;"
                + "if(!r||typeof r.open!=='function')return '0';"
                + "return r.open(" + JSONObject.quote(route) + ") ? '1' : '2';"
                + "}catch(e){return '0';}})()";
        try {
            web.evaluateJavascript(script, new ValueCallback<String>() {
                @Override
                public void onReceiveValue(String value) {
                    if (value != null && (value.indexOf('1') >= 0 || value.indexOf('2') >= 0)) {
                        if (route.equals(pendingRoute)) {
                            pendingRoute = null;
                            // 路由只消费一次：避免 Activity 重建时从旧 Intent 里再触发一遍
                            Intent intent = getIntent();
                            if (intent != null) intent.removeExtra(EXTRA_ROUTE);
                        }
                        return;
                    }
                    if (route.equals(pendingRoute) && pendingRouteAttempts < 30) {
                        pendingRouteAttempts += 1;
                        handler.postDelayed(new Runnable() {
                            @Override
                            public void run() {
                                applyPendingRoute();
                            }
                        }, 350);
                    }
                }
            });
        } catch (Throwable ignored) {
            // WebView 正在销毁：交给下次启动
        }
    }

    // ------------------------------------------------------------ WebView 配置

    private void configureWebView() {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);            // 前端大量使用 localStorage
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);   // 播放页自动续播
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // 封面全是远程图：显式打开图片加载 / 关闭「省流不载图」，避免个别 ROM 的 WebView
        // 记住上一次的省流开关后整片封面空白
        settings.setLoadsImagesAutomatically(true);
        settings.setBlockNetworkImage(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setLoadWithOverviewMode(false);
        settings.setUseWideViewPort(false);             // 用设备宽度，不模拟 980px 视口
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString() + " RadMusicApp/1.0");

        CookieManager.getInstance().setAcceptCookie(true);

        // 后台播放的关键：默认策略在 WebView 不可见时把渲染进程降为 WAIVED（等同普通后台
        // 进程，随时可被冻结 / 回收）。声音在 WebView 的 <audio> 与 WebAudio 图里，进程一被
        // 降级，解码与音频线程就抢不到 CPU，缓冲欠载 —— 表现就是切到后台 / 锁屏后卡顿、
        // 夹「呲呲」爆音。IMPORTANT + 不可见也不 waive，才会按前台优先级养着这个渲染进程。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        web.setBackgroundColor(Color.parseColor("#0F0F12"));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    String host = uri.getHost();
                    // 只拦外部链接（曲目详情里可能有人贴链接），本机与局域网服务留在 WebView 里
                    if (host != null && !host.equals("127.0.0.1") && !host.equals("localhost")
                            && !host.equals(remoteHost())) {
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, uri));
                            return true;
                        } catch (ActivityNotFoundException ignored) {
                            return false;
                        }
                    }
                }
                return false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showErrorOverlay(getString(R.string.err_load_failed, String.valueOf(error.getDescription())));
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                booting = false;
                hideLoadingOverlay();
                // 每次打开应用自动检测更新，有新版本时弹窗提醒（等首屏渲染稳定后再发请求）
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    scheduleStartupUpdateCheck();
                }
                // 每次导航完都推一次：新文档的行内 CSS 变量是空的（首帧会顶到状态栏下面）
                pushSafeInsets();
                applyPendingRoute();
                // 切换服务器 / 重试之后，历史里还留着上一次的页面和失败页。
                // 这里只在页面真正加载完成时清一次，正常首次启动不碰历史。
                if (clearHistoryOnFinish) {
                    clearHistoryOnFinish = false;
                    try {
                        view.clearHistory();
                    } catch (Exception ignored) {
                        // 个别 ROM 的 WebView 在加载完成瞬间清历史会抛，忽略即可
                    }
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(chooserIntent(params), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    // 部分 ROM 的 accept 过滤过严（.rdm / .rsk 之类自定义扩展），退回任意文件
                    Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                    fallback.addCategory(Intent.CATEGORY_OPENABLE);
                    fallback.setType("*/*");
                    try {
                        startActivityForResult(Intent.createChooser(fallback, getString(R.string.pick_file)), REQ_FILE);
                    } catch (ActivityNotFoundException ignored) {
                        fileCallback = null;
                        Toast.makeText(MainActivity.this, R.string.no_file_picker, Toast.LENGTH_SHORT).show();
                        return false;
                    }
                }
                return true;
            }
        });

        web.addJavascriptInterface(new NativeBridge(), "RadMusicNative");
        MediaBridge.attach(web);

        // 导出音频包 / 歌单文件时走系统下载器，落到「下载」目录
        web.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                try {
                    DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                    request.addRequestHeader("User-Agent", userAgent);
                    request.setNotificationVisibility(
                            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    String name = guessFileName(contentDisposition, url);
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                    DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (manager != null) manager.enqueue(request);
                    Toast.makeText(MainActivity.this, getString(R.string.download_started, name),
                            Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Log.e(TAG, "下载失败", e);
                    Toast.makeText(MainActivity.this, R.string.download_failed, Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    /**
     * 给网页里的 &lt;input type=file&gt; 配一个系统选择器。
     *
     * .rsk（皮肤包）/ .rlan（语言包）是自定义扩展，WebView 会把认不出的扩展名直接从 accept
     * 里丢掉，只把 application/zip / application/json 交给系统。DocumentsUI 按 MIME 过滤之后，
     * 下载目录里的 .rsk 一个都不显示 —— 用户看到的就是「点了导入没反应」。
     * 这类「按扩展名约定」的文件一律放开成通配，内容由导入逻辑自己校验；
     * 图片 / 音频仍用 WebView 生成的 intent，保留它们该有的过滤。
     */
    private Intent chooserIntent(WebChromeClient.FileChooserParams params) {
        Intent intent = params != null ? params.createIntent() : null;
        if (intent == null) {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
        }
        boolean loose = false;
        String[] accepts = params != null ? params.getAcceptTypes() : null;
        if (accepts != null) {
            for (String accept : accepts) {
                if (accept == null) continue;
                String value = accept.trim().toLowerCase();
                if ("application/zip".equals(value) || "application/json".equals(value)
                        || "application/octet-stream".equals(value)) {
                    loose = true;
                    break;
                }
            }
        }
        if (loose) {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
        } else {
            String type = intent.getType();
            // 个别 ROM 不认 "a/b,c/d" 这种多类型写法，直接放开
            if (type != null && type.indexOf(',') >= 0) {
                intent.setType("*/*");
                intent.removeExtra(Intent.EXTRA_MIME_TYPES);
            }
        }
        if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        return intent;
    }

    // ------------------------------------------------------------ 全面屏（edge-to-edge）
    //
    // 默认「decor 装下系统栏」时，WebView 只占状态栏与导航栏之间那一块：竖屏下壁纸按 cover
    // 铺满的其实只有中间这段，屏幕最上/最下各留一条系统栏底色 —— 用户看到的就是「壁纸
    // 上下有黑边」。这里把窗口改成 edge-to-edge，壁纸层（position:fixed; inset:0）就能
    // 一直铺到屏幕边缘；系统栏的实际高度通过 CSS 变量 --safe-top / --safe-bottom 交给网页，
    // 让顶栏、底部 tab bar / 播放栏自己躲开状态栏和手势条（见 styles.css 的 :root）。
    private int safeTopDp = -1;
    private int safeBottomDp = -1;

    private void applyEdgeToEdge() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
        } else {
            window.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // 透明系统栏在浅色壁纸上会被系统加一层半透明遮罩（scrim），关掉才是真透明
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams attrs = window.getAttributes();
            attrs.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(attrs);
        }
        // 深色壳 + 彩色壁纸：状态栏 / 导航栏图标固定用浅色，不跟页面主题走
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(0,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        }

        contentRoot.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View view, WindowInsets insets) {
                int top;
                int bottom;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    android.graphics.Insets bars = insets.getInsets(
                            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    top = bars.top;
                    bottom = bars.bottom;
                } else {
                    // 30 以下没有分类型 API；stableInset 不会被输入法弹起撑大
                    top = insets.getStableInsetTop();
                    bottom = insets.getStableInsetBottom();
                }
                float density = getResources().getDisplayMetrics().density;
                int topDp = density > 0 ? Math.round(top / density) : 0;
                int bottomDp = density > 0 ? Math.round(bottom / density) : 0;
                if (topDp != safeTopDp || bottomDp != safeBottomDp) {
                    safeTopDp = topDp;
                    safeBottomDp = bottomDp;
                    pushSafeInsets();
                }
                applyImeInset(insets);
                return insets;
            }
        });
        contentRoot.requestApplyInsets();
    }

    /** 系统栏高度写进网页的 CSS 变量（安卓 dp 就是 CSS px，不用再换算） */
    private void pushSafeInsets() {
        if (web == null || safeTopDp < 0) return;
        String js = "(function(){var r=document.documentElement;if(!r)return;"
                + "r.style.setProperty('--safe-top','" + safeTopDp + "px');"
                + "r.style.setProperty('--safe-bottom','" + safeBottomDp + "px');})();";
        try {
            web.evaluateJavascript(js, null);
        } catch (Exception ignored) {
            // 页面还没起来 / WebView 已销毁：onPageFinished 里会再推一次
        }
    }

    /**
     * edge-to-edge 之后 windowSoftInputMode="adjustResize" 不再自动生效，
     * 这里手动把输入法高度垫到 WebView 底部，等价于原来的「软键盘顶起页面」。
     */
    private void applyImeInset(WindowInsets insets) {
        if (web == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        int ime = insets.getInsets(WindowInsets.Type.ime()).bottom;
        if (web.getPaddingBottom() != ime) web.setPadding(0, 0, 0, Math.max(0, ime));
    }

    /** 页面通过 saveFile 落盘时用：去掉路径分隔符与 Windows/Android 都不接受的字符 */
    private static String sanitizeFileName(String name) {
        String clean = name == null ? "" : name.trim();
        clean = clean.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_");
        if (clean.isEmpty()) clean = "radmusic-" + System.currentTimeMillis();
        if (clean.length() > 120) {
            int dot = clean.lastIndexOf('.');
            String ext = dot > 0 && clean.length() - dot <= 12 ? clean.substring(dot) : "";
            clean = clean.substring(0, 120 - ext.length()) + ext;
        }
        return clean;
    }

    private static String mimeOf(String name) {
        String lower = name == null ? "" : name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".rsk") || lower.endsWith(".zip") || lower.endsWith(".rdmbak")) {
            return "application/zip";
        }
        if (lower.endsWith(".rlan") || lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".txt")) return "text/plain";
        if (lower.endsWith(".mp4")) return "video/mp4";
        if (lower.endsWith(".gif")) return "image/gif";
        return "application/octet-stream";
    }

    private void toastOnUi(final int resId) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(MainActivity.this, resId, Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void toastOnUi(final String text) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(MainActivity.this, text, Toast.LENGTH_LONG).show();
            }
        });
    }

    private String guessFileName(String contentDisposition, String url) {        String fallback = "radmusic-" + System.currentTimeMillis();
        if (contentDisposition != null) {
            String[] parts = contentDisposition.split(";");
            for (String part : parts) {
                String piece = part.trim();
                if (piece.startsWith("filename*=")) {
                    String value = piece.substring("filename*=".length());
                    int quote = value.indexOf("''");
                    if (quote >= 0) value = value.substring(quote + 2);
                    try {
                        return java.net.URLDecoder.decode(value, "UTF-8");
                    } catch (Exception ignored) {
                        return value;
                    }
                }
                if (piece.startsWith("filename=")) {
                    String value = piece.substring("filename=".length()).replace("\"", "");
                    if (!value.isEmpty()) return value;
                }
            }
        }
        int slash = url.lastIndexOf('/');
        if (slash >= 0 && slash + 1 < url.length()) {
            String tail = url.substring(slash + 1);
            if (tail.contains(".")) return tail;
        }
        return fallback;
    }

    // ------------------------------------------------------------ 启动流程

    private void showStartupTip() {
        showLoadingOverlay();
        new AlertDialog.Builder(this)
                .setTitle(R.string.choose_mode_title)
                .setMessage(R.string.choose_mode_message)
                .setPositiveButton(R.string.mode_local, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        prefs.edit().putString(KEY_MODE, "local").apply();
                        boot();
                    }
                })
                .setNegativeButton(R.string.mode_remote, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        askRemoteAddress();
                    }
                })
                .setCancelable(false)
                .show();
    }

    private void showSwitchDialog() {
        String mode = prefs.getString(KEY_MODE, "local");
        String[] items = {
                getString(R.string.mode_local) + ("local".equals(mode) ? "  ✓" : ""),
                getString(R.string.mode_remote) + ("remote".equals(mode) ? "  ✓" : ""),
        };
        new AlertDialog.Builder(this)
                .setTitle(R.string.action_switch_server)
                .setItems(items, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        if (which == 0) {
                            prefs.edit().putString(KEY_MODE, "local").apply();
                            rebootWebView();
                        } else {
                            askRemoteAddress();
                        }
                    }
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private void askRemoteAddress() {
        EditText input = new EditText(this);
        input.setHint(R.string.remote_hint);
        input.setText(prefs.getString(KEY_REMOTE_URL, ""));
        input.setSingleLine(true);
        new AlertDialog.Builder(this)
                .setTitle(R.string.remote_title)
                .setMessage(R.string.remote_message)
                .setView(input)
                .setPositiveButton(android.R.string.ok, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        String url = normalizeUrl(input.getText().toString());
                        if (url == null) {
                            Toast.makeText(MainActivity.this, R.string.remote_invalid, Toast.LENGTH_SHORT).show();
                            return;
                        }
                        prefs.edit().putString(KEY_MODE, "remote").putString(KEY_REMOTE_URL, url).apply();
                        rebootWebView();
                    }
                })
                .setNegativeButton(android.R.string.cancel, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        if (!prefs.contains(KEY_MODE)) showStartupTip();
                    }
                })
                .show();
    }

    private String normalizeUrl(String input) {
        String text = input == null ? "" : input.trim();
        if (text.isEmpty()) return null;
        if (!text.startsWith("http://") && !text.startsWith("https://")) text = "http://" + text;
        int schemeEnd = text.indexOf("://") + 3;
        if (text.indexOf(':', schemeEnd) < 0) {
            // 没写端口：补默认 8765（https 除外，443 是默认值）
            text = text.endsWith("/") ? text.substring(0, text.length() - 1) : text;
            if (!text.startsWith("https://")) text = text + ":" + LocalServer.PORT;
        }
        if (!text.endsWith("/")) text = text + "/";
        return text;
    }

    private String remoteHost() {
        String url = prefs.getString(KEY_REMOTE_URL, "");
        try {
            return Uri.parse(url).getHost();
        } catch (Exception e) {
            return "";
        }
    }

    private void rebootWebView() {
        booting = false;                 // 上一次启动可能还没收尾，允许重新走一遍
        clearHistoryOnFinish = true;     // 旧服务器/失败页的历史不再有意义
        if ("local".equals(prefs.getString(KEY_MODE, "local"))) {
            boot();
        } else {
            String url = prefs.getString(KEY_REMOTE_URL, "");
            if (url.isEmpty()) {
                showSwitchDialog();
                return;
            }
            showLoadingOverlay();
            web.loadUrl(url);
        }
    }

    private void boot() {
        if (booting) return;
        booting = true;

        String mode = prefs.getString(KEY_MODE, "local");
        if ("remote".equals(mode)) {
            String url = prefs.getString(KEY_REMOTE_URL, "");
            if (url.isEmpty()) {
                showSwitchDialog();
                booting = false;
                return;
            }
            showLoadingOverlay();
            web.loadUrl(url);
            return;
        }

        showLoadingOverlay();
        startServerService();

        final long deadline = System.currentTimeMillis() + 25_000;
        waitForPort(deadline);
    }

    /** Activity 已经销毁时别再碰视图（启动线程可能在退出之后才回调） */
    private boolean alive() {
        return !isFinishing() && !isDestroyed();
    }

    /**
     * 等本地服务端口就绪。
     * 注意：socket 探测是网络操作，**必须**放在后台线程 ——
     * 在主线程里 connect 会抛 NetworkOnMainThreadException 直接崩掉。
     */
    private void waitForPort(final long deadline) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                while (System.currentTimeMillis() < deadline) {
                    if (LocalServer.portReady(300)) {
                        handler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (!alive() || web == null) return;
                                web.loadUrl("http://127.0.0.1:" + LocalServer.PORT + "/");
                            }
                        });
                        return;
                    }
                    try {
                        Thread.sleep(200);
                    } catch (InterruptedException e) {
                        return;
                    }
                }
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!alive()) return;
                        // 把进程状态与日志末尾一起显示，真机上排查不用连电脑
                        showErrorOverlay(getString(R.string.err_server_timeout) + "\n\n"
                                + LocalServer.diagnose(MainActivity.this));
                    }
                });
            }
        }, "port-wait").start();
    }

    private void startServerService() {
        Intent intent = new Intent(this, ServerService.class);
        intent.setAction(ServerService.ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent);
        } else {
            startService(intent);
        }
    }

    private void stopServerService() {
        Intent intent = new Intent(this, ServerService.class);
        intent.setAction(ServerService.ACTION_STOP);
        startService(intent);
    }

    // ------------------------------------------------------------ 启动 / 错误覆盖层
    //
    // 这两屏刻意用原生 View，而不是像以前那样往 WebView 里 loadData 一段 HTML：
    // loadData 会被当成一次「页面访问」压进 WebView 的历史栈，用户从应用页面侧滑返回
    // 就退回到这张静态的「正在启动 Rad Music…」图 —— 没有按钮、没有脚本，本地服务其实
    // 已经在后面跑着，界面却永远停在那里，只能杀进程。改成覆盖层之后 WebView 的历史里
    // 只有真正的应用页面，侧滑/返回键才会落到该有的分支上。

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static boolean isShown(View v) {
        return v != null && v.getVisibility() == View.VISIBLE;
    }

    private void buildOverlays() {
        final int bg = Color.parseColor("#0F0F12");

        // ---- 正在启动
        LinearLayout loading = new LinearLayout(this);
        loading.setOrientation(LinearLayout.VERTICAL);
        loading.setGravity(Gravity.CENTER);
        loading.setBackgroundColor(bg);
        loading.setClickable(true);      // 吃掉触摸，别透传到下面的 WebView
        loading.setFocusable(true);

        ProgressBar spinner = new ProgressBar(this);
        loading.addView(spinner, new LinearLayout.LayoutParams(dp(44), dp(44)));

        TextView tip = new TextView(this);
        tip.setText(R.string.starting_tip);
        tip.setTextSize(14f);
        tip.setTextColor(Color.parseColor("#8B87A0"));
        LinearLayout.LayoutParams tipParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tipParams.topMargin = dp(18);
        loading.addView(tip, tipParams);
        loading.setVisibility(View.GONE);
        contentRoot.addView(loading, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        loadingOverlay = loading;

        // ---- 打不开界面（标题在上、信息可滚动、按钮固定在底部）
        LinearLayout error = new LinearLayout(this);
        error.setOrientation(LinearLayout.VERTICAL);
        error.setBackgroundColor(bg);
        error.setPadding(dp(22), dp(30), dp(22), dp(24));
        error.setClickable(true);
        error.setFocusable(true);

        TextView title = new TextView(this);
        title.setText(R.string.error_title);
        title.setTextSize(18f);
        title.setTextColor(Color.parseColor("#E8E6F0"));
        title.setGravity(Gravity.CENTER);
        error.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        errorMessageView = new TextView(this);
        errorMessageView.setTextSize(13f);
        errorMessageView.setTextColor(Color.parseColor("#9D99B3"));
        errorMessageView.setLineSpacing(dp(3), 1f);

        ScrollView textScroll = new ScrollView(this);
        textScroll.addView(errorMessageView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams textParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        textParams.topMargin = dp(14);
        error.addView(textScroll, textParams);

        Button retry = new Button(this);
        retry.setText(R.string.retry);
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                retryBoot();
            }
        });
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        retryParams.topMargin = dp(16);
        retryParams.gravity = Gravity.CENTER_HORIZONTAL;
        error.addView(retry, retryParams);

        Button switchButton = new Button(this);
        switchButton.setText(R.string.action_switch_server);
        switchButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                showSwitchDialog();
            }
        });
        LinearLayout.LayoutParams switchParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        switchParams.topMargin = dp(4);
        switchParams.gravity = Gravity.CENTER_HORIZONTAL;
        error.addView(switchButton, switchParams);

        error.setVisibility(View.GONE);
        contentRoot.addView(error, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        errorOverlay = error;
    }

    private void showLoadingOverlay() {
        hideErrorOverlay();
        if (loadingOverlay != null) loadingOverlay.setVisibility(View.VISIBLE);
    }

    private void hideLoadingOverlay() {
        if (isShown(loadingOverlay)) loadingOverlay.setVisibility(View.GONE);
    }

    private void hideErrorOverlay() {
        if (isShown(errorOverlay)) errorOverlay.setVisibility(View.GONE);
    }

    private void showErrorOverlay(String message) {
        booting = false;                 // 否则「重试」会被 boot() 里的 booting 挡掉
        hideLoadingOverlay();
        if (errorMessageView != null) errorMessageView.setText(message == null ? "" : message);
        if (errorOverlay != null) errorOverlay.setVisibility(View.VISIBLE);
    }

    /** 错误页的「重试」：清掉失败那次留下的历史，再走一遍启动流程 */
    private void retryBoot() {
        booting = false;
        hideErrorOverlay();
        clearHistoryOnFinish = true;
        boot();
    }

    public class NativeBridge {
        @JavascriptInterface
        public void switchServer() {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    showSwitchDialog();
                }
            });
        }

        @JavascriptInterface
        public String appVersion() {
            return BuildConfigVersion.NAME;
        }

        /** 前端 BackController 更新「当前是否有可返回的层」，据此注册 / 注销预测返回回调。 */
        @JavascriptInterface
        public void setBackEnabled(final boolean enabled) {
            webBackEnabled = enabled;
            runOnUiThread(new Runnable() {
                @Override
                public void run() { updateBackCallback(); }
            });
        }

        /**
         * 系统媒体控制：页面每秒钟把播放状态推过来（k=v&…，值已 encodeURIComponent）。
         * 这里只做转发，真正的 MediaSession / 通知在 PlaybackService 里。
         */
        @JavascriptInterface
        public void mediaUpdate(String payload) {
            PlaybackService.update(MainActivity.this, payload);
        }

        /** 系统语言（用于首次启动自动选择界面语言；用户手动选过以后以用户选择为准） */
        @JavascriptInterface
        public String systemLanguage() {
            return java.util.Locale.getDefault().toString().replace('_', '-');
        }

        /**
         * 导出备份用：把内置插件的 Cookie 读成 JSON（{netease:"…", bilibili:"…"}）。
         * 页面的「数据 → 备份与迁移」勾了 Cookie 时先调它，再把结果一起交给 /music/backup/export。
         */
        @JavascriptInterface
        public String readCookies() {
            return com.radmusic.app.plugin.PluginBridge.readCookies(MainActivity.this);
        }

        /** 导入备份后让插件重新读 Cookie 文件（否则内存里还是旧登录态） */
        @JavascriptInterface
        public void reloadCookies() {
            com.radmusic.app.plugin.PluginBridge.reloadCookies();
        }

        /**
         * 把页面生成的二进制（.rsk 皮肤包 / .rlan 语言包 / Cookie 文本）保存到系统「下载」。
         *
         * WebView 里 &lt;a download href="blob:…"&gt; 的下载监听只会拿到一个 blob: 地址，
         * DownloadManager 取不了，表现就是「点了导出没反应」。安卓不支持直接写文件，
         * 由页面把字节转 base64 交给这里写 MediaStore。
         */
        @JavascriptInterface
        public void saveFile(final String filename, final String base64) {
            if (filename == null || filename.trim().isEmpty() || base64 == null || base64.isEmpty()) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        Toast.makeText(MainActivity.this, R.string.download_failed, Toast.LENGTH_SHORT).show();
                    }
                });
                return;
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    final String safeName = sanitizeFileName(filename);
                    byte[] bytes;
                    try {
                        bytes = Base64.decode(base64, Base64.DEFAULT);
                    } catch (Throwable t) {
                        Log.e(TAG, "保存文件：base64 解码失败", t);
                        toastOnUi(R.string.download_failed);
                        return;
                    }
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            ContentValues values = new ContentValues();
                            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
                            values.put(MediaStore.MediaColumns.MIME_TYPE, mimeOf(safeName));
                            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                            if (uri == null) throw new java.io.IOException("MediaStore 未返回 uri");
                            try (java.io.OutputStream out = getContentResolver().openOutputStream(uri)) {
                                if (out == null) throw new java.io.IOException("无法打开输出流");
                                out.write(bytes);
                            }
                            toastOnUi(getString(R.string.download_started, safeName));
                            return;
                        }
                        // Android 9 及以下：能写公共下载目录就写，不能写就落到应用外部目录并告知路径
                        java.io.File target = null;
                        if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                                == PackageManager.PERMISSION_GRANTED) {
                            target = new java.io.File(
                                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), safeName);
                        } else {
                            java.io.File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                            if (dir != null) target = new java.io.File(dir, safeName);
                        }
                        if (target == null) throw new java.io.IOException("没有可写目录");
                        java.io.File parent = target.getParentFile();
                        if (parent != null && !parent.exists() && !parent.mkdirs()) {
                            throw new java.io.IOException("无法创建目录");
                        }
                        try (java.io.FileOutputStream out = new java.io.FileOutputStream(target)) {
                            out.write(bytes);
                        }
                        toastOnUi("已保存：" + target.getAbsolutePath());
                    } catch (Throwable t) {
                        Log.e(TAG, "保存文件失败：" + safeName, t);
                        toastOnUi(R.string.download_failed);
                    }
                }
            }, "save-file").start();
        }

        /**
         * 打开系统文件管理器。应用私有目录（曲库 / 皮肤备份）不在 DocumentsUI 的可见范围，
         * 能做的只有把用户带到「下载」或存储根目录；私有路径由页面另行展示与复制。
         */
        @JavascriptInterface
        public void openFolder(final String path) {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    String text = path == null ? "" : path;
                    String[] candidates = text.toLowerCase().contains("download")
                            ? new String[]{
                                "content://com.android.externalstorage.documents/document/primary%3ADownload",
                                "content://com.android.externalstorage.documents/root/primary"}
                            : new String[]{
                                "content://com.android.externalstorage.documents/root/primary",
                                "content://com.android.externalstorage.documents/document/primary%3ADownload"};
                    for (String candidate : candidates) {
                        try {
                            Intent intent = new Intent(Intent.ACTION_VIEW);
                            intent.setDataAndType(Uri.parse(candidate),
                                    candidate.contains("/root/") ? "vnd.android.document/root"
                                                                 : "vnd.android.document/directory");
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                            return;
                        } catch (Throwable ignored) {
                            // 换下一个入口
                        }
                    }
                    // 没有可用的文件管理器：至少给出系统下载目录
                    try {
                        Intent intent = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                        return;
                    } catch (Throwable ignored) {
                        // 继续兜底
                    }
                    Toast.makeText(MainActivity.this, R.string.no_file_picker, Toast.LENGTH_SHORT).show();
                }
            });
        }

        /**
         * 读取随 APK 打包的内置语言包。
         * 「连接电脑」模式下页面来自电脑端，如果那边版本较旧、没有 /langs/ 静态路由，
         * 语言切换就会失败；这里从 assets 里兜底，保证手机端始终能切语言。
         */
        @JavascriptInterface
        public String languagePack(String id) {
            if (id == null || !id.matches("[A-Za-z0-9_-]{1,24}")) return "";
            try (java.io.InputStream in = getAssets().open("web/langs/" + id + ".rlan")) {
                java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int read;
                while ((read = in.read(chunk)) > 0) buffer.write(chunk, 0, read);
                return new String(buffer.toByteArray(), "UTF-8");
            } catch (Exception e) {
                return "";
            }
        }

        // -------------------------------------------------------- 应用内更新
        //
        // 安卓不能像桌面端那样在服务端里替换自身：包必须交给系统安装器。所以更新流程
        // 拆成三步，全部异步（网络 / 下载都在后台线程），结果通过 evaluateJavascript
        // 回到页面的 window.RadMusicUpdate 上：
        //   updateCheck(repo, giteeRepo, channel, source) → RadMusicUpdate.onCheckResult(json)
        //   updateInstall(url, fileName, version)        → onProgress(pct, text) … onDownloadDone()
        //   updateInstallNow()                           → 拉起已下载包的系统安装器
        //
        // 字段与 GET /music/update 的降级状态对齐（mode=external），页面用同一套渲染逻辑。

        @JavascriptInterface
        public void updateCheck(final String repo, final String giteeRepo,
                                final String channel, final String source) {
            new Thread(new Runnable() {
                @Override
                public void run() {
                    JSONObject result = UpdateClient.check(MainActivity.this, repo, giteeRepo, channel, source);
                    runJs("window.RadMusicUpdate&&RadMusicUpdate.onCheckResult("
                            + JSONObject.quote(result.toString()) + ")");
                }
            }, "update-check").start();
        }

        @JavascriptInterface
        public void updateInstall(final String url, final String fileName, final String version) {
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        long id = UpdateClient.download(MainActivity.this, url, fileName, version);
                        runJs("window.RadMusicUpdate&&RadMusicUpdate.onProgress(0,\"已加入系统下载队列\")");
                        waitForDownload(id);
                    } catch (Exception e) {
                        Log.e(TAG, "更新包下载失败", e);
                        JSONObject payload = new JSONObject();
                        try {
                            payload.put("ok", false);
                            payload.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                        } catch (Exception ignored) {
                            // JSONObject.put 不会失败
                        }
                        runJs("window.RadMusicUpdate&&RadMusicUpdate.onDownloadDone("
                                + JSONObject.quote(payload.toString()) + ")");
                    }
                }
            }, "update-download").start();
        }

        @JavascriptInterface
        public void updateInstallNow() {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    installDownloadedPackage();
                }
            });
        }

        @JavascriptInterface
        public boolean updateCanInstall() {
            return UpdateClient.canInstallPackages(MainActivity.this);
        }

        @JavascriptInterface
        public void openInstallSettings() {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    if (!UpdateClient.openInstallSettings(MainActivity.this)) {
                        Toast.makeText(MainActivity.this, R.string.update_open_settings_failed,
                                Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }
    }

    /** 轮询 DownloadManager，直到下载结束（最多 10 分钟），把进度推给页面。 */
    private void waitForDownload(long id) {
        DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) return;
        DownloadManager.Query query = new DownloadManager.Query().setFilterById(id);
        long deadline = System.currentTimeMillis() + 10 * 60 * 1000L;
        while (System.currentTimeMillis() < deadline) {
            try (android.database.Cursor cursor = manager.query(query)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                    long done = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                    long total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                    int percent = total > 0 ? (int) (done * 100 / total) : 0;
                    runJs("window.RadMusicUpdate&&RadMusicUpdate.onProgress(" + percent + ","
                            + JSONObject.quote(total > 0 ? "下载中 " + percent + "%" : "下载中…") + ")");
                    if (status == DownloadManager.STATUS_SUCCESSFUL) {
                        runJs("window.RadMusicUpdate&&RadMusicUpdate.onDownloadDone("
                                + JSONObject.quote("{\"ok\":true}") + ")");
                        return;
                    }
                    if (status == DownloadManager.STATUS_FAILED) {
                        int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                        JSONObject payload = new JSONObject();
                        try {
                            payload.put("ok", false);
                            payload.put("error", "系统下载器失败（" + reason + "）");
                        } catch (Exception ignored) {
                            // JSONObject.put 不会失败
                        }
                        runJs("window.RadMusicUpdate&&RadMusicUpdate.onDownloadDone("
                                + JSONObject.quote(payload.toString()) + ")");
                        return;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "查询下载进度失败", e);
            }
            try {
                Thread.sleep(600);
            } catch (InterruptedException e) {
                return;
            }
        }
        runJs("window.RadMusicUpdate&&RadMusicUpdate.onDownloadDone("
                + JSONObject.quote("{\"ok\":false,\"error\":\"下载超时，请到通知栏查看\"}") + ")");
    }

    /** 下载完成后拉起系统安装器；没有「安装未知应用」权限时先引导用户授权。 */
    private void installDownloadedPackage() {
        if (!UpdateClient.canInstallPackages(this)) {
            new AlertDialog.Builder(this)
                    .setMessage(R.string.update_need_install_permission)
                    .setPositiveButton(R.string.update_go_settings, new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            UpdateClient.openInstallSettings(MainActivity.this);
                        }
                    })
                    .setNegativeButton(android.R.string.cancel, null)
                    .show();
            return;
        }
        if (!UpdateClient.installDownloaded(this)) {
            Toast.makeText(this, R.string.update_install_not_ready, Toast.LENGTH_SHORT).show();
        }
    }

    // ------------------------------------------------------------ 启动自动检测更新
    // 复刻桌面端策略：打开应用 → 自动检测（受 update_auto_check 开关约束）→ 有新版本弹窗；
    // 「稍后提醒」下次打开再弹，「忽略此版本」不再对同一版本弹窗。

    private void scheduleStartupUpdateCheck() {
        if (startupUpdateScheduled) return;
        startupUpdateScheduled = true;
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (alive()) checkUpdateOnStartup();
            }
        }, 1500);
    }

    private String serverBase() {
        String base;
        if ("remote".equals(prefs.getString(KEY_MODE, "local"))) {
            base = prefs.getString(KEY_REMOTE_URL, "");
        } else {
            base = "http://127.0.0.1:" + LocalServer.PORT + "/";
        }
        if (!base.isEmpty() && !base.endsWith("/")) base = base + "/";
        return base;
    }

    /** 从当前服务端（本机服务或远程电脑）读取更新相关设置，失败时返回空对象走默认值。 */
    private JSONObject fetchUpdateSettings() {
        String base = serverBase();
        if (base.isEmpty()) return new JSONObject();
        HttpURLConnection conn = null;
        try {
            URL url = new URL(base + "music/settings");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            if (conn.getResponseCode() != 200) return new JSONObject();
            InputStream input = conn.getInputStream();
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(input, "UTF-8"))) {
                String line;
                while ((line = reader.readLine()) != null) body.append(line);
            }
            JSONObject root = new JSONObject(body.toString());
            JSONObject data = root.optJSONObject("data");
            if (data == null) return new JSONObject();
            JSONObject settings = data.optJSONObject("settings");
            return settings != null ? settings : data;
        } catch (Exception e) {
            return new JSONObject();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void checkUpdateOnStartup() {
        final Context app = getApplicationContext();
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject settings = fetchUpdateSettings();
                    if (settings.has("update_auto_check") && !settings.optBoolean("update_auto_check", true)) {
                        return;
                    }
                    String repo = settings.optString("update_repo", "").trim();
                    if (repo.isEmpty()) repo = UpdateClient.DEFAULT_REPO;
                    String gitee = settings.optString("update_gitee_repo", "").trim();
                    if (gitee.isEmpty()) gitee = UpdateClient.DEFAULT_GITEE_REPO;
                    String configuredChannel = settings.optString("update_channel", "release");
                    // 开发版 / 金丝雀版构建自动看到同频道更新，并把订阅档位同步回去，
                    // 避免「装在手机上的 dev 包配默认 release 档位 → 永远查不到更新」
                    String channel = UpdateClient.effectiveChannel(configuredChannel, UpdateClient.currentVersion());
                    if (!channel.equals(configuredChannel)) {
                        persistUpdateChannel(channel);
                    }
                    String source = settings.optString("update_source", "github");
                    JSONObject info = UpdateClient.check(app, repo, gitee, channel, source);
                    String usedSource = source;
                    if (info == null || !info.optBoolean("ok", false)) {
                        // 一个发布源连不上（如 GitHub 在手机网络不可达）时自动换另一个源再试
                        String fallbackSource = "gitee".equals(source) ? "github" : "gitee";
                        JSONObject fallback = UpdateClient.check(app, repo, gitee, channel, fallbackSource);
                        if (fallback != null && fallback.optBoolean("ok", false)) {
                            info = fallback;
                            usedSource = fallbackSource;
                        }
                    }
                    if (info == null || !info.optBoolean("ok", false)) {
                        Log.w(TAG, "启动自动检测更新失败（" + usedSource + "）: "
                                + (info == null ? "空结果" : info.optString("error", "")));
                        return;
                    }
                    if (!info.optBoolean("has_update", false)) {
                        // 已是最新：不打扰用户
                        return;
                    }
                    String latest = info.optString("latest", "").trim();
                    if (latest.isEmpty() || latest.equals(UpdateClient.dismissedVersion(app))) return;
                    final JSONObject payload = info;
                    handler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (alive()) showStartupUpdateDialog(payload);
                        }
                    });
                } catch (Exception e) {
                    Log.w(TAG, "启动自动检测更新失败: " + e.getMessage());
                }
            }
        }, "update-startup-check").start();
    }

    /** 把自动修正后的订阅频道写回服务端设置，保证版本页与后续检测看到同一个频道。 */
    private void persistUpdateChannel(String channel) {
        String base = serverBase();
        if (base.isEmpty()) return;
        HttpURLConnection conn = null;
        try {
            URL url = new URL(base + "music/settings");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(3000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            byte[] body = ("{\"update_channel\":\"" + channel + "\"}").getBytes("UTF-8");
            java.io.OutputStream output = conn.getOutputStream();
            output.write(body);
            output.flush();
            conn.getResponseCode();
        } catch (Exception ignored) {
            // 写回失败不影响本次检测（本次已用有效频道）
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void showStartupUpdateDialog(final JSONObject info) {
        if (!alive()) return;
        final String latest = info.optString("latest", "");
        String current = info.optString("current", UpdateClient.currentVersion());
        String channelLabel = UpdateClient.channelLabel(info.optString("channel", "release"));
        String summary = UpdateClient.releaseNotesSummary(info.optString("notes", ""), 700);
        StringBuilder message = new StringBuilder()
                .append(getString(R.string.update_startup_versions, current, latest, channelLabel));
        if (!summary.isEmpty()) message.append("\n\n").append(summary);
        new AlertDialog.Builder(this)
                .setTitle(getString(R.string.update_found_title, latest))
                .setMessage(message.toString())
                .setPositiveButton(R.string.update_view, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        openVersionPage();
                    }
                })
                .setNegativeButton(R.string.update_later, null)
                .setNeutralButton(R.string.update_ignore_version, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        UpdateClient.dismissVersion(MainActivity.this, latest);
                    }
                })
                .show();
    }

    private void openVersionPage() {
        runJs("(function(){try{location.hash='#settings/version';}catch(e){}})()");
    }

    /** 在页面里执行一段 JS（必须在主线程）。 */
    private void runJs(final String script) {
        handler.post(new Runnable() {
            @Override
            public void run() {
                if (web != null) web.evaluateJavascript(script, null);
            }
        });
    }

    // ------------------------------------------------------------ 回调

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    List<Uri> uris = new ArrayList<>();
                    for (int i = 0; i < count; i++) uris.add(data.getClipData().getItemAt(i).getUri());
                    result = uris.toArray(new Uri[0]);
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            handleBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /** 侧滑手势在某些 ROM 上直接走 onBackPressed，这里兜住，行为与返回键一致 */
    @Override
    public void onBackPressed() {
        handleBack();
    }

    /**
     * 返回（返回键 / 侧滑手势）统一入口（API < 33 及未注册回调时的兜底）。
     *
     * 启动中或出错时直接按「要离开」处理；其余情况一律交给前端 BackController 的严格层级：
     * 瞬时菜单 → 对话框层 → 抽屉 → MV → 播放页 → 设置子页 → 详情页 → 一级页 → 主页 → 退出。
     * 前端会在处理完后调用 setBackEnabled 更新下一层的可返回状态。
     */
    private void handleBack() {
        if (isShown(loadingOverlay) || isShown(errorOverlay)) {
            confirmExit();
            return;
        }
        if (webBackEnabled) {
            jsBackInvoke();
            return;
        }
        confirmExit();
    }

    private void jsBackEval(String script) {
        if (web == null) return;
        web.evaluateJavascript("(function(){try{" + script + "}catch(e){}})()", null);
    }

    private void jsBackInvoke() { jsBackEval("window.RadMusicBack&&window.RadMusicBack.invoke();"); }

    /** 在主线程根据 webBackEnabled 注册 / 注销系统返回回调（API 33+）。 */
    private void updateBackCallback() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (web == null) return;
        OnBackInvokedDispatcher dispatcher = getOnBackInvokedDispatcher();
        if (webBackEnabled) {
            if (backCallback == null) {
                if (Build.VERSION.SDK_INT >= 34) {
                    backCallback = new OnBackAnimationCallback() {
                        @Override public void onBackStarted(BackEvent event) {
                            float progress = event != null ? event.getProgress() : 0f;
                            int edge = event != null ? event.getSwipeEdge() : 0;
                            jsBackEval("window.RadMusicBack&&window.RadMusicBack.start(" + progress + "," + edge + ");");
                        }
                        @Override public void onBackProgressed(BackEvent event) {
                            float progress = event != null ? event.getProgress() : 0f;
                            jsBackEval("window.RadMusicBack&&window.RadMusicBack.progress(" + progress + ");");
                        }
                        @Override public void onBackInvoked() {
                            jsBackEval("window.RadMusicBack&&window.RadMusicBack.commit();");
                        }
                        @Override public void onBackCancelled() {
                            jsBackEval("window.RadMusicBack&&window.RadMusicBack.cancel();");
                        }
                    };
                } else {
                    backCallback = new OnBackInvokedCallback() {
                        @Override public void onBackInvoked() { jsBackInvoke(); }
                    };
                }
            }
            if (!backCallbackRegistered) {
                dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
                backCallbackRegistered = true;
            }
        } else if (backCallbackRegistered && backCallback != null) {
            dispatcher.unregisterOnBackInvokedCallback(backCallback);
            backCallbackRegistered = false;
        }
    }

    private void unregisterBackCallback() {
        if (Build.VERSION.SDK_INT < 33 || web == null) return;
        if (backCallbackRegistered && backCallback != null) {
            try { getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback); } catch (Throwable ignored) { }
            backCallbackRegistered = false;
        }
    }

    private void confirmExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressed < 2000) {
            finish();
        } else {
            lastBackPressed = now;
            Toast.makeText(this, R.string.back_to_exit, Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (web == null) return;
        // 清单里声明了 orientation|screenSize，旋转时 Activity 不重建，WebView 只是换了个
        // 尺寸；部分 ROM 上合成层不会自己作废旧帧，横屏后原竖屏的内容（曲库列表这类
        // 长文本尤其明显）会残留在屏幕上。这里强制重新布局 + 重绘，并让页面按新视口
        // 跑一次 resize，让前端重新算一次跟尺寸相关的排版。
        web.requestLayout();
        web.invalidate();
        web.post(new Runnable() {
            @Override
            public void run() {
                if (web == null) return;
                web.evaluateJavascript(
                        "(function(){window.dispatchEvent(new Event('resize'));"
                                + "document.body && document.body.getBoundingClientRect();})()", null);
            }
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        // 刻意不调用 web.onPause()：部分 ROM 上它会连带暂停 <audio>，切到后台音乐就断了。
        // 只保留定时器运行，页面动画等由 WebView 自己按可见性降频。
        web.resumeTimers();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        web.resumeTimers();
        runOnUiThread(new Runnable() {
            @Override
            public void run() { updateBackCallback(); }
        });
    }

    @Override
    protected void onDestroy() {
        unregisterBackCallback();
        handler.removeCallbacksAndMessages(null);
        MediaBridge.detach();
        PlaybackService.stop(this);
        if (web != null) {
            web.loadUrl("about:blank");
            web.destroy();
        }
        // 本地服务跟随应用退出（远程模式没有本地进程，stop 是空操作）
        if ("local".equals(prefs.getString(KEY_MODE, "local"))) {
            stopServerService();
        }
        super.onDestroy();
    }

    // ------------------------------------------------------------ 权限

    private void requestRuntimePermissions() {
        List<String> wanted = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                wanted.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                wanted.add(Manifest.permission.READ_MEDIA_AUDIO);
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                wanted.add(Manifest.permission.READ_EXTERNAL_STORAGE);
            }
        }
        if (!wanted.isEmpty()) {
            requestPermissions(wanted.toArray(new String[0]), REQ_PERMISSIONS);
        }
    }
}
