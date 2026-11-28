package com.radmusic.app.plugin;

import android.content.Context;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;

/**
 * 内置音源插件的生命周期。
 *
 * Android 上没有 Python 运行时，所以把桌面端的 Python 插件换成本进程内的两个 HTTP 服务：
 *   8849 → bilibili
 *   8848 → netease
 * C++ 服务端仍然按原协议（plugin.json 里的 endpoint）去 ping / 调 op，无感知。
 */
public final class PluginBridge {

    public static final int NETEASE_PORT = 8848;
    public static final int BILIBILI_PORT = 8849;
    public static final int RECOMMEND_PORT = 8850;

    private static final String TAG = "RadMusicPlugin";
    private static final List<PluginServer> SERVERS = new ArrayList<>();

    private PluginBridge() {}

    /** 启动内置插件（幂等；端口已被占用时只记日志，不影响主流程） */
    public static synchronized void start(Context context) {
        if (!SERVERS.isEmpty()) return;

        final java.io.File dir = cookieDir(context);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        PluginServer bili = new PluginServer(BILIBILI_PORT,
                new BiliSource(BILIBILI_PORT, new java.io.File(dir, "bilibili.txt")));
        PluginServer netease = new PluginServer(NETEASE_PORT,
                new NeteaseSource(NETEASE_PORT, new java.io.File(dir, "netease.txt")));
        PluginServer recommend = new PluginServer(RECOMMEND_PORT,
                new RecommendSource(RECOMMEND_PORT, new java.io.File(dir, "recommend.json")));

        for (PluginServer server : new PluginServer[]{bili, netease, recommend}) {
            try {
                server.start();
                SERVERS.add(server);
            } catch (Exception e) {
                Log.w(TAG, "内置插件启动失败（端口 " + server.port() + "）：" + e.getMessage());
            }
        }
    }

    /**
     * Cookie 落点：<files>/radmusic-data/plugin-cookies/。
     *
     * 刻意放在数据根里（而不是上一版的 <files>/plugin-cookies）：服务端要能读到这些文件，
     * 「备份与迁移」才能把登录态一起导出 / 导入；旧目录首次启动时迁移过来，用户不用重新登录。
     */
    static java.io.File cookieDir(Context context) {
        final java.io.File files = context.getApplicationContext().getFilesDir();
        final java.io.File dir = new java.io.File(new java.io.File(files, "radmusic-data"), "plugin-cookies");
        final java.io.File legacy = new java.io.File(files, "plugin-cookies");
        try {
            if (!dir.exists()) {
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            }
            // 逐文件补：目录已经存在（例如先写过 recommend.json）时也要把缺的 Cookie 搬过来
            if (legacy.isDirectory() && dir.isDirectory()) {
                java.io.File[] olds = legacy.listFiles();
                int moved = 0;
                if (olds != null) {
                    for (java.io.File old : olds) {
                        if (!old.isFile()) continue;
                        java.io.File target = new java.io.File(dir, old.getName());
                        if (target.exists()) continue;
                        java.io.FileInputStream in = new java.io.FileInputStream(old);
                        java.io.FileOutputStream out = new java.io.FileOutputStream(target);
                        byte[] buffer = new byte[8192];
                        int read;
                        while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
                        in.close();
                        out.close();
                        ++moved;
                    }
                }
                if (moved > 0) Log.i(TAG, "已迁移 " + moved + " 个旧 Cookie 到 " + dir.getAbsolutePath());
            }
        } catch (Exception e) {
            Log.w(TAG, "迁移旧 Cookie 目录失败：" + e.getMessage());
        }
        return dir;
    }

    /** 把当前 Cookie 读成 JSON 字符串（{netease:"…", bilibili:"…"}），供「导出备份」使用 */
    public static synchronized String readCookies(Context context) {
        org.json.JSONObject out = new org.json.JSONObject();
        final java.io.File dir = cookieDir(context);
        final String[] names = {"netease", "bilibili"};
        for (String name : names) {
            java.io.File file = new java.io.File(dir, name + ".txt");
            if (!file.isFile()) continue;
            try {
                byte[] data = new byte[(int) file.length()];
                java.io.FileInputStream in = new java.io.FileInputStream(file);
                int read = in.read(data);
                in.close();
                if (read > 0) out.put(name, new String(data, 0, read, "UTF-8").trim());
            } catch (Exception e) {
                Log.w(TAG, "读取 Cookie 失败（" + name + "）：" + e.getMessage());
            }
        }
        return out.toString();
    }

    /** 导入备份后让插件重新读一次 Cookie 文件（否则内存里还是旧的登录态） */
    public static synchronized void reloadCookies() {
        for (PluginServer server : SERVERS) server.reloadCookie();
        Log.i(TAG, "已通知内置插件重新读取 Cookie");
    }

    public static synchronized void stop() {
        for (PluginServer server : SERVERS) server.stop();
        SERVERS.clear();
    }

    public static synchronized boolean running() {
        return !SERVERS.isEmpty();
    }
}
