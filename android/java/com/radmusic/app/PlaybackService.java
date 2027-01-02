package com.radmusic.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * 系统媒体服务：把 WebView 里的播放状态映射成 Android MediaSession。
 *
 * 为什么需要它：
 *   · 锁屏 / 通知栏 / 蓝牙耳机按键要有播放控制；
 *   · 小米 HyperOS 的「超级岛」直接读取标准的媒体通知（MediaStyle + MediaSession +
 *     PlaybackState 的 Action），接入后会自动上岛，不需要私有参数；
 *   · 前台服务类型 mediaPlayback 能让系统在后台保留播放进程。
 *
 * 数据流：web/media.js → RadMusicNative.mediaUpdate(k=v&…) → 本服务 → MediaSession；
 * 系统按钮 → MediaSession.Callback → MediaBridge → window.RadMusicMedia.command(...)。
 *
 * 播放本身仍在 WebView 的 <audio> 里，本服务不碰音频数据，只做「遥控 + 系统展示」。
 *
 * 音频焦点：本服务**刻意不申请** AudioManager 焦点。WebView 里的 Chromium 有自己的
 * AudioFocusDelegate，播放音频时会申请焦点；同一个应用里两边都申请就会互抢 —— 后申请的
 * 一方赢，输的一方收到焦点丢失：Chromium 直接暂停 <audio>，而我们的回调又会把 pause
 * 转给页面，表现就是「一点播放就自动暂停」。焦点统一交给真正出声的那一层（WebView），
 * 来电 / 其他 App 播放时由 Chromium 自己暂停与恢复。
 */
public class PlaybackService extends Service {

    private static final String TAG = "RadMusicPlayback";

    static final String ACTION_START = "com.radmusic.app.PLAYBACK_START";
    static final String ACTION_UPDATE = "com.radmusic.app.PLAYBACK_UPDATE";
    static final String ACTION_STOP = "com.radmusic.app.PLAYBACK_STOP";
    static final String EXTRA_STATE = "state";

    private static final String CHANNEL_ID = "radmusic_playback";
    private static final int NOTIFICATION_ID = 1002;

    private static volatile PlaybackService instance;

    private final Handler main = new Handler(Looper.getMainLooper());

    private MediaSession session;
    private AudioManager audioManager;

    private boolean playing = false;
    private boolean stopped = true;
    private boolean hasTrack = false;
    /** 是否已经调用过 startForeground（服务被通知按钮从后台重新拉起时要补一次） */
    private boolean foreground = false;
    private String title = "";
    private String artist = "";
    private String album = "";
    private volatile String coverUrl = "";
    private String lastAppliedCover = "";
    private long durationMs = 0;
    private long positionMs = 0;

    private Bitmap artwork;
    private volatile String loadingCover = "";

    /**
     * 播放期间的 CPU / Wi-Fi 锁。
     *
     * 音频解码在 WebView 里，前台服务只能保证「进程不被回收」，管不住设备熄屏后的
     * 省电策略：CPU 进 suspend 会让解码线程断断续续（卡顿），Wi-Fi 进 power save /
     * 断连会让在线音源的分段请求超时（表现为唱到一半突然断流，下一首也起不来）。
     * 只在实际播放时持有，暂停 / 停止立刻释放。
     */
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    // 主线程读、封面线程写：普通 HashMap 在多线程下会损坏；
    // 又因为长时播放会把封面一路累积在内存里，这里用访问序 LinkedHashMap 做 LRU，
    // 超过上限自动淘汰最久没用的（一张 512px 封面约 1MB，16 张 ≈ 16MB）。
    private static final int ARTWORK_CACHE_MAX = 16;
    private final Map<String, Bitmap> artworkCache = Collections.synchronizedMap(
            new LinkedHashMap<String, Bitmap>(ARTWORK_CACHE_MAX + 1, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Bitmap> eldest) {
                    return size() > ARTWORK_CACHE_MAX;
                }
            });
    /**
     * 封面下载专用线程池（独立于主线程与 WebView 解码线程）。
     * 2 个线程：一首歌的封面在下载时，下一首的封面可以并行开始，不会被上一条慢连接堵死；
     * 守护线程随进程退出，不阻止系统回收。
     */
    private final ExecutorService artworkExecutor = Executors.newFixedThreadPool(2, new ThreadFactory() {
        @Override
        public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, "media-artwork");
            thread.setDaemon(true);
            return thread;
        }
    });
    /** 上次下载失败的封面 URL → 失败时间。失败后短时间内别再重试，避免每 700ms 一个下载线程。 */
    private final Map<String, Long> coverFailedAt = new java.util.concurrent.ConcurrentHashMap<>();
    private static final long COVER_RETRY_MS = 5 * 60 * 1000L;
    private String lastAppliedTitle = "";
    private String lastAppliedArtist = "";
    private String lastAppliedAlbum = "";
    /** 上次真正重建通知时用的关键字段：进度每秒都在变，没必要跟着重画通知 */
    private String lastNotificationKey = "";

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) return;
            // 部分 ROM 在音频路由切换（扬声器 ↔ 蓝牙 / 免持）时也会发这条广播，此时耳机还在。
            // 只有真的没有任何耳机类输出时才当成「拔掉了」，否则会把正在放的歌误停。
            if (stillHasHeadset()) {
                Log.i(TAG, "收到 becoming-noisy 但耳机仍在，忽略");
                return;
            }
            Log.i(TAG, "耳机已断开，暂停播放");
            MediaBridge.command(PlaybackService.this, "pause", 0);
        }
    };

    // ------------------------------------------------------------ 生命周期

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);

        session = new MediaSession(this, "RadMusic");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS |
                MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setSessionActivity(openAppIntent());
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                reflectCommand(MediaBridge.ACTION_PLAY);
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_PLAY, 0);
            }

            @Override
            public void onPause() {
                reflectCommand(MediaBridge.ACTION_PAUSE);
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_PAUSE, 0);
            }

            @Override
            public void onSkipToNext() {
                reflectCommand(MediaBridge.ACTION_NEXT);
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_NEXT, 0);
            }

            @Override
            public void onSkipToPrevious() {
                reflectCommand(MediaBridge.ACTION_PREV);
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_PREV, 0);
            }

            @Override
            public void onSeekTo(long position) {
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_SEEK, position);
            }

            @Override
            public void onStop() {
                MediaBridge.command(PlaybackService.this, MediaBridge.ACTION_STOP, 0);
            }
        });
        session.setActive(true);

        try {
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(noisyReceiver, filter);
            }
        } catch (Throwable t) {
            Log.w(TAG, "耳机拔出监听注册失败", t);
        }

        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        final String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopMedia();
            return START_NOT_STICKY;
        }
        // 通知上的上一首 / 播放 / 下一首按钮：和锁屏按钮一样，转给页面执行
        if (MediaBridge.ACTION_PLAY.equals(action) || MediaBridge.ACTION_PAUSE.equals(action) ||
                MediaBridge.ACTION_NEXT.equals(action) || MediaBridge.ACTION_PREV.equals(action) ||
                MediaBridge.ACTION_TOGGLE.equals(action)) {
            // 服务可能是被这条 PendingIntent 从后台重新拉起来的：这时还没进前台，
            // 不补 startForeground 的话系统很快就会把它当普通后台服务收掉，
            // 通知和媒体会话一起消失（页面里的歌还在放，两边就彻底断了）。
            reflectCommand(action);
            if (!foreground) {
                startForegroundSafely();
                // 被通知按钮从后台拉起、但页面已经不在（或没有任何曲目）时，
                // 别留一条「空通知」常驻：几秒内还没有页面状态就自己收掉。
                main.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (!hasTrack && instance == PlaybackService.this) stopMedia();
                    }
                }, 4000);
            }
            MediaBridge.command(this, action, 0);
            return START_STICKY;
        }

        // 先解析再 startForeground，通知一出现就是正确的歌名（避免先闪一帧空通知）
        final String payload = intent == null ? null : intent.getStringExtra(EXTRA_STATE);
        if (payload != null && !payload.isEmpty()) parse(payload);
        startForegroundSafely();

        // 启动时就带状态（update 在没有实例时把 payload 塞进 Intent）
        applyStateToSystem();
        if (stopped) {
            stopMedia();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // 划掉最近任务：播放页已经没了，通知和会话也一起收掉
        stopMedia();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        main.removeCallbacks(releaseLocksTask);
        releaseRuntimeLocks();
        artworkExecutor.shutdownNow();
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Throwable ignored) {
            // 没注册成功过
        }
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ------------------------------------------------------------ 对外入口（JS 桥）

    /**
     * 页面每次状态变化都会调用（播放 / 暂停 / 切歌 / 进度）。
     * 没有实例时只有「正在播放」才拉起前台服务，避免暂停状态凭空常驻一条通知。
     */
    static void update(Context context, String payload) {
        if (context == null || payload == null) return;
        final Context app = context.getApplicationContext();
        PlaybackService service = instance;
        if (service != null) {
            service.main.post(new Runnable() {
                @Override
                public void run() {
                    PlaybackService current = instance;
                    if (current == null) {
                        update(app, payload);
                        return;
                    }
                    if (!current.foreground) current.startForegroundSafely();
                    current.parse(payload);
                    current.applyStateToSystem();
                    if (current.stopped) current.stopMedia();
                }
            });
            return;
        }
        if (!payload.contains("state=playing")) return;
        Intent intent = new Intent(app, PlaybackService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_STATE, payload);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent);
            } else {
                app.startService(intent);
            }
        } catch (Throwable t) {
            // 后台启动前台服务受限（极少见：用户刚在页面点了播放，应用应当在前台）
            Log.w(TAG, "启动播放服务失败", t);
        }
    }

    static void stop(Context context) {
        PlaybackService service = instance;
        if (service != null) {
            service.stopMedia();
            return;
        }
        if (context == null) return;
        try {
            context.stopService(new Intent(context, PlaybackService.class));
        } catch (Throwable ignored) {
            // 服务没在跑
        }
    }

    /**
     * 桌面小部件挂载 / 重建时调用（AppWidgetProvider.onUpdate 在主线程）。
     * 服务活着就用内存里的实时状态强制刷一遍小部件（包括新加的那一个），返回 true；
     * 服务没起来时返回 false，由调用方读 SharedPreferences 里的上次快照渲染。
     */
    static boolean syncWidgetNow(Context context) {
        final PlaybackService service = instance;
        if (service == null) return false;
        final Context app = context == null ? service.getApplicationContext()
                : context.getApplicationContext();
        if (Looper.myLooper() == Looper.getMainLooper()) {
            PlaybackService current = instance;
            if (current == null) {
                PlaybackWidget.refresh(app);
                return false;
            }
            current.pushWidgetState(true);
            return true;
        }
        service.main.post(new Runnable() {
            @Override
            public void run() {
                PlaybackService current = instance;
                if (current == null) {
                    PlaybackWidget.refresh(app);
                    return;
                }
                current.pushWidgetState(true);
            }
        });
        return true;
    }

    /** 把当前状态推给桌面小部件（主线程；小部件内部自己节流，不会每次重绘） */
    private void pushWidgetState(boolean force) {
        try {
            final boolean active = hasTrack && !stopped;
            final boolean widgetPlaying = active && playing;
            if (force) {
                PlaybackWidget.forceUpdate(this, active, widgetPlaying, title, artist,
                        positionMs, durationMs, artwork);
            } else {
                PlaybackWidget.update(this, active, widgetPlaying, title, artist,
                        positionMs, durationMs, artwork);
            }
        } catch (Throwable t) {
            Log.w(TAG, "更新桌面小部件失败", t);
        }
    }

    // ------------------------------------------------------------ 状态解析 / 应用

    private void parse(String payload) {
        Map<String, String> values = new HashMap<>();
        for (String pair : payload.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String key = pair.substring(0, eq);
            String value = pair.substring(eq + 1);
            try {
                value = URLDecoder.decode(value, "UTF-8");
            } catch (Exception ignored) {
                // 保留原值
            }
            values.put(key, value);
        }
        hasTrack = "1".equals(values.get("has"));
        String state = values.containsKey("state") ? values.get("state") : "";
        playing = "playing".equals(state);
        stopped = !hasTrack || (!"playing".equals(state) && !"paused".equals(state));
        title = values.containsKey("title") ? values.get("title") : title;
        artist = values.containsKey("artist") ? values.get("artist") : artist;
        album = values.containsKey("album") ? values.get("album") : album;
        String nextCover = values.containsKey("cover") ? values.get("cover") : coverUrl;
        if (!nextCover.equals(coverUrl) && !artworkCache.containsKey(nextCover)) {
            artwork = null;          // 切歌后先别继续显示上一首的封面
            lastAppliedCover = "";
        }
        coverUrl = nextCover;
        durationMs = number(values.get("duration"), durationMs);
        positionMs = number(values.get("position"), positionMs);
        if (!hasTrack) {
            title = "";
            artist = "";
            album = "";
            coverUrl = "";
            durationMs = 0;
            positionMs = 0;
            artwork = null;
            lastAppliedCover = "";
        }
    }

    private static long number(String text, long fallback) {
        if (text == null || text.isEmpty()) return fallback;
        try {
            return (long) Double.parseDouble(text);
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    /**
     * 系统按钮按下时先把「播放 / 暂停」翻过来。
     *
     * 真正的播放仍在 WebView 里，页面执行完会通过 mediaUpdate 把准确状态推回来覆盖它。
     * 之所以要先翻：通知栏 / 锁屏 / 超级岛的按钮样式是按 PlaybackState 画的，
     * 页面执行慢半拍（切歌要解析地址、封面）时按钮会一直停在旧状态 ——
     * 用户再按一次，系统发出的还是同一个「旧指令」，看起来就是「按了没反应」。
     */
    private void reflectCommand(String action) {
        if (!hasTrack) return;
        boolean changed = false;
        if (MediaBridge.ACTION_PLAY.equals(action)) {
            playing = true;
            changed = true;
        } else if (MediaBridge.ACTION_PAUSE.equals(action) || MediaBridge.ACTION_STOP.equals(action)) {
            playing = false;
            changed = true;
        } else if (MediaBridge.ACTION_TOGGLE.equals(action)) {
            playing = !playing;
            changed = true;
        } else if (MediaBridge.ACTION_NEXT.equals(action) || MediaBridge.ACTION_PREV.equals(action)) {
            // 系统按钮切歌的预期是「切过去接着放」：先把状态立成播放中，页面解析期间
            // 继续持有唤醒锁 / Wi-Fi 锁，锁屏状态下后台才能完成解析并起播。
            playing = true;
            changed = true;
        }
        if (changed) applyStateToSystem();
    }

    private void applyStateToSystem() {
        // 小部件先刷：即使服务马上要停（stopped），也要让它切回「空闲」状态，
        // 不能停在上一首的标题和播放图标上。
        pushWidgetState(false);
        if (session == null || stopped) return;

        // 先把封面准备好，再看要不要重建 metadata。
        // 快速连续切歌时新封面很可能已经在缓存里：原来的顺序是「先写 metadata、后查缓存」，
        // 命中缓存时会把上一首的 bitmap 写进新歌的 metadata，之后条件不再满足、
        // 也不会再重建 —— 表现就是「向左切快了，通知栏 / 锁屏的图片还是上一首」。
        Bitmap cachedArtwork = (coverUrl == null || coverUrl.isEmpty()) ? null : artworkCache.get(coverUrl);
        if (cachedArtwork != null) artwork = cachedArtwork;
        loadArtwork(coverUrl);

        if (!title.equals(lastAppliedTitle) || !artist.equals(lastAppliedArtist) ||
                !album.equals(lastAppliedAlbum) || !coverUrl.equals(lastAppliedCover) || artwork == null) {
            MediaMetadata.Builder meta = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                    .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, Math.max(0, durationMs));
            if (artwork != null) {
                // ALBUM_ART 给通知大图，ART 给锁屏 / 超级岛；两处都填，兼容不同 ROM
                meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork);
                meta.putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
            }
            session.setMetadata(meta.build());
            lastAppliedTitle = title;
            lastAppliedArtist = artist;
            lastAppliedAlbum = album;
            lastAppliedCover = coverUrl;
        }

        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE |
                PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP |
                PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS |
                PlaybackState.ACTION_SEEK_TO;
        int state = playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        PlaybackState.Builder playback = new PlaybackState.Builder()
                .setActions(actions)
                .setState(state, Math.max(0, positionMs), playing ? 1f : 0f,
                        SystemClock.elapsedRealtime())
                .setBufferedPosition(Math.max(0, positionMs));
        session.setPlaybackState(playback.build());

        syncRuntimeLocks();
        updateNotification();
    }

    /**
     * 按当前状态持有 / 释放 CPU 与 Wi-Fi 锁。
     * 熄屏后如果不持有 PARTIAL_WAKE_LOCK，WebView 的解码线程会被省电策略挂起，
     * 声音就会一顿一顿；Wi-Fi 同理，在线音源会在分段请求处超时断流。
     *
     * 暂停后延迟一小段时间再释放：切歌瞬间状态可能短暂落到 paused（旧歌停了、新歌还在解析），
     * 立刻放锁会让锁屏状态下的 CPU / Wi-Fi 休眠，后面的 /music/load 与起播就再也起不来。
     */
    private final Runnable releaseLocksTask = new Runnable() {
        @Override
        public void run() {
            if (!playing || !hasTrack || stopped) releaseRuntimeLocks();
        }
    };

    private void syncRuntimeLocks() {
        final boolean needed = playing && hasTrack && !stopped;
        main.removeCallbacks(releaseLocksTask);
        if (needed) {
            try {
                if (wakeLock == null) {
                    PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (power != null) {
                        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RadMusic:playback");
                        wakeLock.setReferenceCounted(false);
                    }
                }
                if (wakeLock != null && !wakeLock.isHeld()) {
                    wakeLock.acquire();
                }
                if (wifiLock == null) {
                    WifiManager wifi = (WifiManager) getApplicationContext()
                            .getSystemService(Context.WIFI_SERVICE);
                    if (wifi != null) {
                        // Android 10+ 用 LOW_LATENCY：同样不断 Wi-Fi，但功耗和延迟优于 HIGH_PERF，
                        // 长时间播放更省电、更稳。
                        int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                                ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                                : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                        wifiLock = wifi.createWifiLock(mode, "RadMusic:stream");
                        wifiLock.setReferenceCounted(false);
                    }
                }
                if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
            } catch (Throwable t) {
                Log.w(TAG, "获取播放锁失败", t);
            }
        } else {
            main.postDelayed(releaseLocksTask, 15000L);
        }
    }

    private void releaseRuntimeLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {
            // 已经释放
        }
        try {
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Throwable ignored) {
            // 已经释放
        }
    }


    // ------------------------------------------------------------ 设备 / 通知

    /** 当前是否还有耳机类输出设备（有线 / USB / 蓝牙）。用来过滤 becoming-noisy 的误报。 */
    private boolean stillHasHeadset() {
        if (audioManager == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            for (AudioDeviceInfo device : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                switch (device.getType()) {
                    case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
                    case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                    case AudioDeviceInfo.TYPE_USB_HEADSET:
                    case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                    case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
                        return true;
                    default:
                        break;
                }
            }
            return false;
        }
        return audioManager.isWiredHeadsetOn() || audioManager.isBluetoothA2dpOn();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                getString(R.string.channel_playback),
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription(getString(R.string.channel_playback_desc));
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private void startForegroundSafely() {
        Notification notification = buildNotification();
        try {
            startForeground(NOTIFICATION_ID, notification);
            foreground = true;
        } catch (Throwable t) {
            Log.e(TAG, "startForeground 失败", t);
            CrashLog.write(this, t);
            foreground = false;
            // 前台服务起不来就不要留一个后台服务（系统会以「未调用 startForeground」杀掉进程）
            stopSelf();
        }
    }

    private void updateNotification() {
        if (stopped) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        // 只有通知上真正会变的东西才触发重建：标题 / 歌手 / 专辑 / 播放状态 / 封面。
        // media.js 每 700ms～1s 推一次状态，每次都 notify 会让通知栏（尤其 MIUI）无谓抖动。
        final String key = title + "\u0001" + artist + "\u0001" + album + "\u0001" + playing + "\u0001" +
                (artwork != null ? System.identityHashCode(artwork) : 0);
        if (key.equals(lastNotificationKey)) return;
        try {
            manager.notify(NOTIFICATION_ID, buildNotification());
            lastNotificationKey = key;
        } catch (Throwable t) {
            Log.w(TAG, "更新媒体通知失败", t);
        }
    }

    private PendingIntent openAppIntent() {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, 20, open, flags);
    }

    private PendingIntent commandIntent(String action) {
        Intent intent = new Intent(this, PlaybackService.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, action.hashCode(), intent, flags);
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        String text = artist;
        if (!album.isEmpty() && !album.equals(artist)) {
            text = artist.isEmpty() ? album : artist + " · " + album;
        }
        if (text.isEmpty()) text = getString(R.string.notification_playback_unknown);

        builder.setContentTitle(title.isEmpty() ? getString(R.string.app_name) : title)
                .setContentText(text)
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentIntent(openAppIntent())
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setOngoing(playing)
                .setDeleteIntent(commandIntent(ACTION_STOP))
                .addAction(new Notification.Action.Builder(
                        Icon.createWithResource(this, R.drawable.ic_skip_previous),
                        getString(R.string.action_previous), commandIntent(MediaBridge.ACTION_PREV)).build())
                .addAction(new Notification.Action.Builder(
                        Icon.createWithResource(this, playing ? R.drawable.ic_pause : R.drawable.ic_play),
                        getString(playing ? R.string.action_pause : R.string.action_play),
                        commandIntent(playing ? MediaBridge.ACTION_PAUSE : MediaBridge.ACTION_PLAY)).build())
                .addAction(new Notification.Action.Builder(
                        Icon.createWithResource(this, R.drawable.ic_skip_next),
                        getString(R.string.action_next), commandIntent(MediaBridge.ACTION_NEXT)).build());

        if (artwork != null) builder.setLargeIcon(artwork);
        if (session != null) {
            Notification.MediaStyle style = new Notification.MediaStyle()
                    .setMediaSession(session.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2);
            builder.setStyle(style);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void stopMedia() {
        main.removeCallbacks(releaseLocksTask);
        releaseRuntimeLocks();
        // 停止后小部件回到空闲态（不再显示上一首的歌名和播放按钮）
        try {
            PlaybackWidget.update(this, false, false, "", "", 0, 0, null);
        } catch (Throwable ignored) {
            // 小部件宿主异常不影响停止流程
        }
        if (session != null) {
            session.setPlaybackState(new PlaybackState.Builder()
                    .setState(PlaybackState.STATE_STOPPED, 0, 0f)
                    .build());
            session.setActive(false);
        }
        try {
            stopForeground(true);
        } catch (Throwable ignored) {
            // 已经不在前台
        }
        foreground = false;
        lastNotificationKey = "";
        stopSelf();
    }

    // ------------------------------------------------------------ 封面

    private void loadArtwork(String url) {
        if (url == null || url.isEmpty()) {
            artwork = null;
            return;
        }
        Bitmap cached = artworkCache.get(url);
        if (cached != null) {
            artwork = cached;
            return;
        }
        Long failedAt = coverFailedAt.get(url);
        if (failedAt != null && System.currentTimeMillis() - failedAt < COVER_RETRY_MS) {
            // 这张封面刚刚失败过：先空着，别每个状态推送都重新下一遍
            artwork = null;
            return;
        }
        if (url.equals(loadingCover)) return;
        loadingCover = url;
        final String target = url;
        // 用独立线程池而不是每次 new Thread：切歌频繁时不会反复创建/销毁线程，
        // 两条封面下载也能并行（旧的慢连接不阻塞新歌封面）。
        try {
            artworkExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    if (!target.equals(loadingCover) || !target.equals(coverUrl)) {
                        // 排队期间已经切到别的歌了：这张封面不再需要
                        if (target.equals(loadingCover)) loadingCover = "";
                        return;
                    }
                    Bitmap bitmap = downloadArtwork(target);
                    if (bitmap == null) {
                        if (target.equals(loadingCover)) loadingCover = "";
                        coverFailedAt.put(target, System.currentTimeMillis());
                        return;
                    }
                    artworkCache.put(target, bitmap);
                    coverFailedAt.remove(target);
                    main.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!target.equals(coverUrl)) return;   // 已经切歌
                            loadingCover = "";
                            artwork = bitmap;
                            if (session == null || stopped) return;
                            lastAppliedCover = "";   // 让 applyStateToSystem 重新写一次带封面的 metadata
                            applyStateToSystem();
                        }
                    });
                }
            });
        } catch (Throwable t) {
            // 服务销毁后线程池已关闭
            if (url.equals(loadingCover)) loadingCover = "";
        }
    }

    private static Bitmap downloadArtwork(String url) {
        if (url == null || url.isEmpty()) return null;
        // data:image/... 的封面（皮肤 / 内嵌图）不能走 HttpURLConnection，直接解码 base64
        if (url.startsWith("data:")) return decodeDataUrl(url);
        // 只直连，不再回落到本机 /music/img 代理：服务端是单线程的，图片代理会
        // 同步等对端 CDN（连接 4s + 读取 6s），期间 /music/load 之类的接口全部堵在后面。
        // 后台切歌时通知栏正好在换封面，一次代理就能让「下一首」卡上十秒 ——
        // 表现就是「只换了信息，歌没停也没换」。拿不到封面就空着，比卡住播放强。
        return fetchArtwork(url);
    }

    private static Bitmap decodeDataUrl(String url) {
        try {
            final int comma = url.indexOf(',');
            if (comma < 0) return null;
            final String meta = url.substring(5, comma);
            final String payload = url.substring(comma + 1);
            byte[] bytes = meta.contains(";base64")
                    ? android.util.Base64.decode(payload, android.util.Base64.DEFAULT)
                    : java.net.URLDecoder.decode(payload, "UTF-8").getBytes("UTF-8");
            return decodeBitmap(bytes);
        } catch (Throwable t) {
            Log.w(TAG, "data: 封面解码失败", t);
            return null;
        }
    }

    private static Bitmap fetchArtwork(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(6000);
            connection.setInstanceFollowRedirects(true);
            // 不少封面 CDN 会看 UA / Referer：用浏览器 UA，B 站与网易云的图带自家 Referer
            connection.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) "
                            + "Chrome/120.0.0.0 Mobile Safari/537.36 RadMusic/1.0");
            if (url.contains("hdslb.com") || url.contains("bilibili.com")) {
                connection.setRequestProperty("Referer", "https://www.bilibili.com/");
            } else if (url.contains("126.net") || url.contains("127.net") || url.contains("music.163.com")) {
                connection.setRequestProperty("Referer", "https://music.163.com/");
            }
            byte[] bytes;
            try (InputStream in = connection.getInputStream()) {
                java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                byte[] chunk = new byte[16 * 1024];
                int read;
                while ((read = in.read(chunk)) > 0) buffer.write(chunk, 0, read);
                bytes = buffer.toByteArray();
            }
            if (bytes.length == 0) return null;
            return decodeBitmap(bytes);
        } catch (Throwable t) {
            Log.w(TAG, "封面下载失败: " + url, t);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static Bitmap decodeBitmap(byte[] bytes) {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        int sample = 1;
        while (options.outWidth / sample > 512 || options.outHeight / sample > 512) sample *= 2;
        options.inJustDecodeBounds = false;
        options.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
    }
}
