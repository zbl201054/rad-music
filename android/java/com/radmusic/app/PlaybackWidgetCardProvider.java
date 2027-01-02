package com.radmusic.app;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;

/** 桌面小部件（大卡片 4x2，带功能入口）：与经典横条共用状态与刷新逻辑，只是布局与入口不同。 */
public class PlaybackWidgetCardProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        PlaybackWidget.refreshFromProvider(context);
    }

    @Override
    public void onEnabled(Context context) {
        PlaybackWidget.refreshFromProvider(context);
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
