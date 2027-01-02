package com.radmusic.app;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;

/**
 * 桌面小部件入口。
 *
 * 小部件上的播控按钮直接用 PendingIntent 指到 PlaybackService（action 与通知栏按钮一致），
 * 这里只处理桌面挂载 / 重建时的状态回填：服务在跑就用内存里的实时状态，否则读上次落盘的快照。
 */
public class PlaybackWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        if (!PlaybackService.syncWidgetNow(context)) PlaybackWidget.refresh(context);
    }

    @Override
    public void onEnabled(Context context) {
        if (!PlaybackService.syncWidgetNow(context)) PlaybackWidget.refresh(context);
    }

    @Override
    public void onDisabled(Context context) {
        PlaybackWidget.onWidgetsChanged(context);
    }

    @Override
    public void onDeleted(Context context, int[] appWidgetIds) {
        PlaybackWidget.onWidgetsChanged(context);
    }
}
