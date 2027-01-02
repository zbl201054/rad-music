package com.radmusic.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Build;
import android.os.PowerManager;
import android.view.View;
import android.widget.RemoteViews;

import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * 桌面小部件（正在播放 + 上/下一首 + 播放/暂停）。
 *
 * 数据流：PlaybackService 每次状态变化 → update(...) → 这里做节流与渲染 → AppWidgetManager；
 * 冷启动 / 桌面重建时读 SharedPreferences 里上次落盘的状态与封面文件（widget_cover.png）。
 *
 * 性能上的几个约定：
 *   · 只有「换歌 / 播放状态 / 封面」变化才做完整更新与落盘；纯进度变化 2 秒最多一次、
 *     息屏时完全不刷，并且只发 partiallyUpdateAppWidget 局部更新（不重建整张 RemoteViews）；
 *   · 封面先缩到 192px 并加圆角再跨进程传（512px 原图接近 1MB，容易触发 Binder 事务上限）；
 *   · 封面落盘在单独的后台线程做，不占主线程；状态写 SharedPreferences 用 apply() 异步提交。
 *
 * 所有 static 方法只在主线程调用（PlaybackService 主 Handler / AppWidgetProvider 回调）。
 */
final class PlaybackWidget {

    static final String PREFS = "radmusic_widget";

    /** 小部件样式：经典横条 / 大卡片（带功能入口）/ 方形 / 迷你 */
    static final int STYLE_STANDARD = 0;
    static final int STYLE_CARD = 1;
    static final int STYLE_SQUARE = 2;
    static final int STYLE_MINI = 3;
    private static final int STYLE_COUNT = 4;
    private static final Class<?>[] PROVIDERS = {
            PlaybackWidgetProvider.class,
            PlaybackWidgetCardProvider.class,
            PlaybackWidgetSquareProvider.class,
            PlaybackWidgetMiniProvider.class
    };
    private static final int[] LAYOUTS = {
            R.layout.widget_playback,
            R.layout.widget_playback_card,
            R.layout.widget_playback_square,
            R.layout.widget_playback_mini
    };
    private static final String KEY_HAS = "has";
    private static final String KEY_PLAYING = "playing";
    private static final String KEY_TITLE = "title";
    private static final String KEY_ARTIST = "artist";
    private static final String KEY_DURATION = "duration";
    private static final String KEY_POSITION = "position";
    private static final String KEY_COVER = "cover";

    private static final String COVER_FILE = "widget_cover.png";
    /** 纯进度刷新最小间隔 */
    private static final long PROGRESS_MIN_INTERVAL_MS = 2000L;
    /** 进度落盘最小间隔（冷启动时进度大致准确即可，别频繁写盘） */
    private static final long POSITION_PERSIST_INTERVAL_MS = 10000L;
    /** 小部件封面位图边长（px）：52dp × 3 左右的高密度也够清晰，体积只有 512px 的 1/7 */
    private static final int COVER_PX = 192;
    /** 圆角相对边长（≈ 12dp / 52dp） */
    private static final float COVER_RADIUS_RATIO = 0.235f;

    private static final ExecutorService COVER_IO = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, "widget-cover");
            thread.setDaemon(true);
            return thread;
        }
    });

    private static boolean sHasTrack = false;
    private static boolean sPlaying = false;
    private static String sTitle = "";
    private static String sArtist = "";
    private static long sDurationMs = 0;
    private static long sPositionMs = 0;
    /** 已准备好的 192px 圆角封面（null = 无封面 → 占位图） */
    private static Bitmap sCover = null;
    /** 生成 sCover 时对应的来源 Bitmap，用于按引用判断「换封面」 */
    private static Bitmap sCoverSource = null;
    /** 封面文件名版本（变化即触发完整刷新） */
    private static String sCoverKey = "";
    private static String sLastPushKey = "";
    private static long sLastPushAt = 0L;
    private static long sLastPositionPersistAt = 0L;

    private PlaybackWidget() {}

    // ------------------------------------------------------------ 对外入口

    /**
     * PlaybackService 状态推送（约每秒一次，可能更密）。
     * 内部自行判断是否需要真正刷桌面。
     */
    static void update(Context context, boolean hasTrack, boolean playing, String title, String artist,
                       long positionMs, long durationMs, Bitmap artwork) {
        if (context == null) return;
        final Context app = context.getApplicationContext();
        if (!hasWidgets(app)) return;

        // 封面变化：按引用比较（artworkCache 命中时是同一个 Bitmap 对象）
        if (artwork != sCoverSource) {
            sCoverSource = artwork;
            sCover = artwork != null ? prepareCover(artwork) : null;
            sCoverKey = artwork != null ? String.valueOf(System.currentTimeMillis()) : "";
            writeCoverFile(app, sCover);
        }

        final String titleText = title == null ? "" : title;
        final String artistText = artist == null ? "" : artist;
        final long safeDuration = Math.max(0L, durationMs);
        final long safePosition = Math.max(0L, Math.min(positionMs, safeDuration > 0 ? safeDuration : positionMs));
        final String key = (hasTrack ? "1" : "0") + (playing ? "1" : "0") + "\u0001" + titleText + "\u0001" +
                artistText + "\u0001" + safeDuration + "\u0001" + (hasTrack ? sCoverKey : "");
        final long now = System.currentTimeMillis();
        final boolean keyChanged = !key.equals(sLastPushKey);
        final boolean positionChanged = safePosition != sPositionMs;

        if (!keyChanged && !positionChanged) return;

        if (keyChanged || !hasTrack) {
            // 元数据 / 播放状态变化：立即完整刷新，并落盘（进程被杀后冷启动小部件仍能显示上次状态）
            sHasTrack = hasTrack;
            sPlaying = playing;
            sTitle = titleText;
            sArtist = artistText;
            sDurationMs = safeDuration;
            sPositionMs = safePosition;
            persistState(app, hasTrack, playing, titleText, artistText, safeDuration, safePosition);
            sLastPositionPersistAt = now;
            pushAll(app, hasTrack, playing, titleText, artistText, safePosition, safeDuration, sCover);
            sLastPushAt = now;
            sLastPushKey = key;
            return;
        }

        // 只有进度变化：限频 + 息屏不刷 + 局部更新
        if (now - sLastPushAt < PROGRESS_MIN_INTERVAL_MS) return;
        if (!isScreenInteractive(app)) return;
        sPositionMs = safePosition;
        sLastPushAt = now;
        if (safeDuration > 0) {
            final int progress = (int) Math.max(0L, Math.min(1000L, safePosition * 1000L / safeDuration));
            pushProgress(app, progress);
        }
        if (now - sLastPositionPersistAt >= POSITION_PERSIST_INTERVAL_MS) {
            sLastPositionPersistAt = now;
            sPositionMs = safePosition;
            persistPosition(app, safePosition);
        }
    }

    /** 强制按给定状态刷新一次（亮屏 / 小部件重新挂载 / 服务刚起时） */
    static void forceUpdate(Context context, boolean hasTrack, boolean playing, String title, String artist,
                            long positionMs, long durationMs, Bitmap artwork) {
        sLastPushKey = "";
        sLastPushAt = 0L;
        update(context, hasTrack, playing, title, artist, positionMs, durationMs, artwork);
    }

    /** 冷启动 / 桌面重建：读上次落盘的状态渲染（没有正在运行的服务时用） */
    static void refresh(Context context) {
        if (context == null) return;
        final Context app = context.getApplicationContext();
        final SharedPreferences prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        final boolean has = prefs.getBoolean(KEY_HAS, false);
        final boolean playing = prefs.getBoolean(KEY_PLAYING, false);
        final String title = prefs.getString(KEY_TITLE, "");
        final String artist = prefs.getString(KEY_ARTIST, "");
        final long duration = prefs.getLong(KEY_DURATION, 0L);
        long position = prefs.getLong(KEY_POSITION, 0L);
        final String coverKey = prefs.getString(KEY_COVER, "");
        Bitmap cover = null;
        if (has && !coverKey.isEmpty()) {
            cover = readCoverFile(app);
        }
        if (playing && duration > 0) {
            // 服务已不在时不会再有进度推送：按上次落盘时间外推一下，别让进度条停在旧位置
            long savedAt = prefs.getLong("saved_at", 0L);
            if (savedAt > 0) {
                long elapsed = System.currentTimeMillis() - savedAt;
                if (elapsed > 0 && elapsed < 3 * 60 * 60 * 1000L) position += elapsed;
            }
        }
        if (position > duration && duration > 0) position = duration;
        sHasTrack = has;
        sPlaying = playing;
        sTitle = title == null ? "" : title;
        sArtist = artist == null ? "" : artist;
        sDurationMs = duration;
        sPositionMs = position;
        sCover = cover;
        sCoverSource = cover;   // 服务若推来同一张封面（不同对象）会再准备一次，无妨
        sCoverKey = coverKey == null ? "" : coverKey;
        sLastPushKey = "";
        sLastPushAt = 0L;
        if (!hasWidgets(app)) return;
        pushAll(app, sHasTrack, sPlaying, sTitle, sArtist, sPositionMs, sDurationMs, sCover);
        sLastPushKey = (sHasTrack ? "1" : "0") + (sPlaying ? "1" : "0") + "\u0001" + sTitle + "\u0001" +
                sArtist + "\u0001" + sDurationMs + "\u0001" + (sHasTrack ? sCoverKey : "");
        sLastPushAt = System.currentTimeMillis();
    }

    /** 小部件宿主回调（挂载 / 重建）：服务活着推实时状态，否则读落盘快照 */
    static void refreshFromProvider(Context context) {
        if (!PlaybackService.syncWidgetNow(context)) refresh(context);
    }

    /** 无小部件被添加 / 移除时可调用（目前只用于释放静态封面引用） */
    static void onWidgetsChanged(Context context) {
        if (context == null) return;
        if (!hasWidgets(context.getApplicationContext()) && sCover != null) {
            sCover = null;
            sCoverSource = null;
            sCoverKey = "";
            sLastPushKey = "";
        }
    }

    // ------------------------------------------------------------ 渲染

    private static int[] widgetIds(Context app, int style) {
        try {
            return AppWidgetManager.getInstance(app)
                    .getAppWidgetIds(new ComponentName(app, PROVIDERS[style]));
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static boolean hasWidgets(Context app) {
        for (int style = 0; style < STYLE_COUNT; style++) {
            final int[] ids = widgetIds(app, style);
            if (ids != null && ids.length > 0) return true;
        }
        return false;
    }

    private static void pushAll(Context app, boolean hasTrack, boolean playing, String title, String artist,
                                long positionMs, long durationMs, Bitmap cover) {
        final AppWidgetManager manager = AppWidgetManager.getInstance(app);
        for (int style = 0; style < STYLE_COUNT; style++) {
            final int[] ids = widgetIds(app, style);
            if (ids == null || ids.length == 0) continue;
            try {
                manager.updateAppWidget(ids,
                        buildViews(app, style, hasTrack, playing, title, artist, positionMs, durationMs, cover));
            } catch (Throwable ignored) {
                // 某个小部件宿主异常不挡其它样式更新
            }
        }
    }

    private static void pushProgress(Context app, int progress) {
        final AppWidgetManager manager = AppWidgetManager.getInstance(app);
        for (int style = 0; style < STYLE_COUNT; style++) {
            if (style == STYLE_MINI) continue;
            final int[] ids = widgetIds(app, style);
            if (ids == null || ids.length == 0) continue;
            try {
                RemoteViews partial = new RemoteViews(app.getPackageName(), LAYOUTS[style]);
                partial.setProgressBar(R.id.widget_progress, 1000, progress, false);
                manager.partiallyUpdateAppWidget(ids, partial);
            } catch (Throwable ignored) {
                // 局部更新失败无妨，下次完整刷新会带上进度
            }
        }
    }

    private static boolean isScreenInteractive(Context app) {
        try {
            PowerManager power = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
            return power == null || power.isInteractive();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static RemoteViews buildViews(Context context, int style, boolean hasTrack, boolean playing,
                                          String title, String artist, long positionMs, long durationMs,
                                          Bitmap cover) {
        final RemoteViews views = new RemoteViews(context.getPackageName(), LAYOUTS[style]);
        final String titleText = (hasTrack && title != null && !title.isEmpty())
                ? title : context.getString(R.string.app_name);
        final String artistText;
        if (!hasTrack) {
            artistText = context.getString(R.string.widget_idle_hint);
        } else if (artist == null || artist.isEmpty()) {
            artistText = context.getString(R.string.notification_playback_unknown);
        } else {
            artistText = artist;
        }
        if (style != STYLE_MINI) {
            views.setTextViewText(R.id.widget_title, titleText);
        }
        if (style == STYLE_STANDARD || style == STYLE_CARD) {
            views.setTextViewText(R.id.widget_artist, artistText);
        }

        if (cover != null) {
            views.setViewVisibility(R.id.widget_cover, View.VISIBLE);
            views.setViewVisibility(R.id.widget_cover_placeholder, View.GONE);
            views.setImageViewBitmap(R.id.widget_cover, cover);
        } else {
            views.setViewVisibility(R.id.widget_cover, View.GONE);
            views.setViewVisibility(R.id.widget_cover_placeholder, View.VISIBLE);
        }

        views.setImageViewResource(R.id.widget_toggle, playing ? R.drawable.ic_pause : R.drawable.ic_play);
        views.setContentDescription(R.id.widget_toggle,
                context.getString(playing ? R.string.action_pause : R.string.action_play));

        if (style != STYLE_MINI) {
            if (hasTrack && durationMs > 0) {
                views.setViewVisibility(R.id.widget_progress, View.VISIBLE);
                final int progress = (int) Math.max(0L, Math.min(1000L, positionMs * 1000L / durationMs));
                views.setProgressBar(R.id.widget_progress, 1000, progress, false);
            } else {
                views.setViewVisibility(R.id.widget_progress, View.INVISIBLE);
            }
        }

        if (style == STYLE_STANDARD) {
            views.setOnClickPendingIntent(R.id.widget_root, openAppIntent(context));
        } else {
            // 新样式：点封面 / 空白处直接进播放页，点入口按钮进对应页面
            views.setOnClickPendingIntent(R.id.widget_root,
                    openRouteIntent(context, "player", 140));
            views.setOnClickPendingIntent(R.id.widget_cover,
                    openRouteIntent(context, "player", 145));
        }
        if (style == STYLE_CARD) {
            views.setOnClickPendingIntent(R.id.widget_entry_player,
                    openRouteIntent(context, "player", 141));
            views.setOnClickPendingIntent(R.id.widget_entry_discover,
                    openRouteIntent(context, "discover", 142));
            views.setOnClickPendingIntent(R.id.widget_entry_search,
                    openRouteIntent(context, "search", 143));
            views.setOnClickPendingIntent(R.id.widget_entry_fm,
                    openRouteIntent(context, "fm", 144));
        }
        if (style != STYLE_MINI) {
            views.setOnClickPendingIntent(R.id.widget_prev,
                    serviceIntent(context, MediaBridge.ACTION_PREV, 31));
            views.setOnClickPendingIntent(R.id.widget_next,
                    serviceIntent(context, MediaBridge.ACTION_NEXT, 33));
        }
        views.setOnClickPendingIntent(R.id.widget_toggle,
                serviceIntent(context, playing ? MediaBridge.ACTION_PAUSE : MediaBridge.ACTION_PLAY, 32));
        return views;
    }

    private static PendingIntent openAppIntent(Context context) {
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(context, 21, open, flags);
    }

    private static PendingIntent openRouteIntent(Context context, String route, int requestCode) {
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        open.putExtra(MainActivity.EXTRA_ROUTE, route);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(context, requestCode, open, flags);
    }

    /**
     * 按钮 → PlaybackService（和通知栏按钮走同一条 onStartCommand 指令链路）。
     * PlaybackService 会先翻本地状态刷通知 / 小部件，再把命令转给页面执行，反馈是即时的。
     */
    private static PendingIntent serviceIntent(Context context, String action, int requestCode) {
        Intent intent = new Intent(context, PlaybackService.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                return PendingIntent.getForegroundService(context, requestCode, intent, flags);
            } catch (Throwable ignored) {
                // 个别 ROM 限制：退回普通 getService
            }
        }
        return PendingIntent.getService(context, requestCode, intent, flags);
    }

    // ------------------------------------------------------------ 封面

    private static Bitmap prepareCover(Bitmap source) {
        if (source == null || source.isRecycled()) return null;
        try {
            final int size = COVER_PX;
            final Bitmap output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            final Canvas canvas = new Canvas(output);
            final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
            final float radius = size * COVER_RADIUS_RATIO;
            final Path clip = new Path();
            clip.addRoundRect(new RectF(0f, 0f, size, size), radius, radius, Path.Direction.CW);
            canvas.clipPath(clip);
            final int sw = source.getWidth();
            final int sh = source.getHeight();
            final int side = Math.min(sw, sh);
            final int left = (sw - side) / 2;
            final int top = (sh - side) / 2;
            canvas.drawBitmap(source, new Rect(left, top, left + side, top + side),
                    new Rect(0, 0, size, size), paint);
            return output;
        } catch (Throwable ignored) {
            // 尺寸异常 / OOM：退回不加圆角的缩略图，失败则当无封面
            try {
                final int side = Math.min(source.getWidth(), source.getHeight());
                final Bitmap square = Bitmap.createBitmap(source, (source.getWidth() - side) / 2,
                        (source.getHeight() - side) / 2, side, side);
                return Bitmap.createScaledBitmap(square, COVER_PX, COVER_PX, true);
            } catch (Throwable ignoredAgain) {
                return null;
            }
        }
    }

    private static void writeCoverFile(Context app, final Bitmap cover) {
        final File tmp = new File(app.getFilesDir(), COVER_FILE + ".tmp");
        final File target = new File(app.getFilesDir(), COVER_FILE);
        COVER_IO.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    if (cover == null) {
                        if (target.exists()) target.delete();
                        return;
                    }
                    FileOutputStream out = new FileOutputStream(tmp);
                    boolean ok = false;
                    try {
                        ok = cover.compress(Bitmap.CompressFormat.PNG, 100, out);
                    } finally {
                        try { out.close(); } catch (Throwable ignored) { }
                    }
                    if (!ok) {
                        tmp.delete();
                        return;
                    }
                    if (!tmp.renameTo(target)) {
                        // 某些文件系统不支持覆盖式 rename：先删再试
                        target.delete();
                        if (!tmp.renameTo(target)) tmp.delete();
                    }
                } catch (Throwable ignored) {
                    // 落盘失败只是冷启动时少了封面图
                }
            }
        });
    }

    private static Bitmap readCoverFile(Context app) {
        try {
            File file = new File(app.getFilesDir(), COVER_FILE);
            if (!file.isFile()) return null;
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inPreferredConfig = Bitmap.Config.ARGB_8888;
            return BitmapFactory.decodeFile(file.getAbsolutePath(), options);
        } catch (Throwable ignored) {
            return null;
        }
    }

    // ------------------------------------------------------------ 持久化

    private static void persistState(Context app, boolean hasTrack, boolean playing, String title, String artist,
                                     long durationMs, long positionMs) {
        try {
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(KEY_HAS, hasTrack)
                    .putBoolean(KEY_PLAYING, playing)
                    .putString(KEY_TITLE, title)
                    .putString(KEY_ARTIST, artist)
                    .putLong(KEY_DURATION, durationMs)
                    .putLong(KEY_POSITION, positionMs)
                    .putString(KEY_COVER, hasTrack ? sCoverKey : "")
                    .putLong("saved_at", System.currentTimeMillis())
                    .apply();
        } catch (Throwable ignored) {
            // 存储异常不影响小部件显示
        }
    }

    private static void persistPosition(Context app, long positionMs) {
        try {
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(KEY_POSITION, positionMs)
                    .putLong("saved_at", System.currentTimeMillis())
                    .apply();
        } catch (Throwable ignored) {
            // 忽略
        }
    }
}
