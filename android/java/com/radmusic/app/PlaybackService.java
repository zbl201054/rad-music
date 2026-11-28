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
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;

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
 */
public class PlaybackService extends Service {

    private static final String TAG = "RadMusicPlayback";

    static final String ACTION_START = "com.radmusic.app.PLAYBACK_START";
    static final String ACTION_UPDATE = "com.radmusic.app.PLAYBACK_UPDATE";
    static final String ACTION_STOP = "com.radmusic.app.PLAYBACK_STOP";
    static final String EXTRA_STATE = "state";

    private static final String CHANNEL_ID = "radmusic_playback";
    private static final int NOTIFICATION_ID = 1002;

    private static PlaybackService instance;

    private final Handler main = new Handler(Looper.getMainLooper());

    private MediaSession session;
    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    private boolean hasAudioFocus = false;

    private boolean playing = false;
    private boolean stopped = true;
    private boolean hasTrack = false;
    private String title = "";
    private String artist = "";
    private String album = "";
    private String coverUrl = "";
    private String lastAppliedCover = "";
    private long durationMs = 0;
    private long positionMs = 0;

    private Bitmap artwork;
    private volatile String loadingCover = "";
    private final Map<String, Bitmap> artworkCache = new HashMap<>();
    private String lastAppliedTitle = "";
    private String lastAppliedArtist = "";
    private String lastAppliedAlbum = "";

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                MediaBridge.command(PlaybackService.this, "pause", 0);
            }
        }
    };

    private final AudioManager.OnAudioFocusChangeListener focusListener = new AudioManager.OnAudioFocusChangeListener() {
        @Override
        public void onAudioFocusChange(int change) {
            if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                // 焦点已经不在我们这里：清掉标记，恢复播放时才会重新申请
                hasAudioFocus = false;
                MediaBridge.command(PlaybackService.this, "pause", 0);
            }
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
                MediaBridge.command(PlaybackService.this, "play", 0);
            }

            @Override
            public void onPause() {
                MediaBridge.command(PlaybackService.this, "pause", 0);
            }

            @Override
            public void onSkipToNext() {
                MediaBridge.command(PlaybackService.this, "next", 0);
            }

            @Override
            public void onSkipToPrevious() {
                MediaBridge.command(PlaybackService.this, "prev", 0);
            }

            @Override
            public void onSeekTo(long position) {
                MediaBridge.command(PlaybackService.this, "seek", position);
            }

            @Override
            public void onStop() {
                MediaBridge.command(PlaybackService.this, "stop", 0);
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
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Throwable ignored) {
            // 没注册成功过
        }
        abandonFocus();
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

    private void applyStateToSystem() {
        if (session == null || stopped) return;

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
        loadArtwork(coverUrl);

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

        if (playing) requestFocus();
        else abandonFocus();

        updateNotification();
    }


    // ------------------------------------------------------------ 焦点 / 通知

    private void requestFocus() {
        if (audioManager == null || hasAudioFocus) return;
        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (focusRequest == null) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                .build())
                        .setOnAudioFocusChangeListener(focusListener)
                        .setWillPauseWhenDucked(true)
                        .build();
            }
            result = audioManager.requestAudioFocus(focusRequest);
        } else {
            result = audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN);
        }
        hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }

    private void abandonFocus() {
        if (audioManager == null || !hasAudioFocus) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusRequest != null) {
            audioManager.abandonAudioFocusRequest(focusRequest);
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
        hasAudioFocus = false;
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
        } catch (Throwable t) {
            Log.e(TAG, "startForeground 失败", t);
            CrashLog.write(this, t);
            // 前台服务起不来就不要留一个后台服务（系统会以「未调用 startForeground」杀掉进程）
            stopSelf();
        }
    }

    private void updateNotification() {
        if (stopped) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.notify(NOTIFICATION_ID, buildNotification());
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
        abandonFocus();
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
        if (url.equals(loadingCover)) return;
        loadingCover = url;
        final String target = url;
        new Thread(new Runnable() {
            @Override
            public void run() {
                Bitmap bitmap = downloadArtwork(target);
                if (bitmap == null) {
                    if (target.equals(loadingCover)) loadingCover = "";
                    return;
                }
                artworkCache.put(target, bitmap);
                main.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!target.equals(coverUrl)) return;   // 已经切歌
                        loadingCover = "";
                        artwork = bitmap;
                        if (session == null || stopped) return;
                        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                                .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                                .putLong(MediaMetadata.METADATA_KEY_DURATION, Math.max(0, durationMs))
                                .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bitmap)
                                .putBitmap(MediaMetadata.METADATA_KEY_ART, bitmap);
                        session.setMetadata(meta.build());
                        updateNotification();
                    }
                });
            }
        }, "media-artwork").start();
    }

    private static Bitmap downloadArtwork(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(6000);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestProperty("User-Agent", "RadMusic");
            byte[] bytes;
            try (InputStream in = connection.getInputStream()) {
                java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                byte[] chunk = new byte[16 * 1024];
                int read;
                while ((read = in.read(chunk)) > 0) buffer.write(chunk, 0, read);
                bytes = buffer.toByteArray();
            }
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            int sample = 1;
            while (options.outWidth / sample > 512 || options.outHeight / sample > 512) sample *= 2;
            options.inJustDecodeBounds = false;
            options.inSampleSize = sample;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        } catch (Throwable t) {
            Log.w(TAG, "封面下载失败: " + url, t);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
