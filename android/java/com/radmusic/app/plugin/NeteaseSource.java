package com.radmusic.app.plugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/**
 * 网易云音乐音源（Java 版）。
 *
 * 播放地址走明文接口 /api/song/enhance/player/url/v1（与桌面端 Python 插件一致）：
 * 该接口只认 Cookie 里的 MUSIC_U，不需要 weapi / eapi 的 RSA + AES 加密，
 * 但登录后能返回会员 / 付费曲目的真实地址，也能给出真实编码与码率。
 * 旧实现用的 /song/media/outer/url 外链完全不看 Cookie，付费曲目只会 302 到
 * 一段 HTML 错误页 —— <audio> 拿到非音频内容就报 "no supported sources"。
 * 其余 op 的字段与 plugins/netease/main.py 保持一致。
 */
final class NeteaseSource implements Source {

    private static final String API = "https://music.163.com";
    private static final String UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/120.0.0.0 Safari/537.36";

    private final int port;
    /** Cookie 落盘位置（app 私有目录；插件目录在 Android 上只读） */
    private final java.io.File cookieFile;
    private String cookie = "";
    private boolean cookieLoaded = false;
    /** 扫码登录轮询用的 unikey（不传 key 时用它） */
    private String qrKey = "";

    NeteaseSource(int port, java.io.File cookieFile) {
        this.port = port;
        this.cookieFile = cookieFile;
    }

    /** 丢掉内存里的 Cookie，下次用到时重新读文件（导入备份 / 切换账号后用） */
    public void reloadCookie() {
        cookie = "";
        cookieLoaded = false;
    }

    private String cookie() {
        if (!cookieLoaded) {
            cookieLoaded = true;
            try {
                if (cookieFile != null && cookieFile.isFile()) {
                    byte[] data = new byte[(int) cookieFile.length()];
                    java.io.FileInputStream in = new java.io.FileInputStream(cookieFile);
                    int read = in.read(data);
                    in.close();
                    if (read > 0) cookie = new String(data, 0, read, "UTF-8").trim();
                }
            } catch (Exception e) {
                Http.log("读取网易云 Cookie 失败：" + e.getMessage());
            }
        }
        return cookie;
    }

    void saveCookie(String text) {
        cookie = text == null ? "" : text.trim();
        cookieLoaded = true;
        try {
            if (cookieFile == null) return;
            java.io.File parent = cookieFile.getParentFile();
            if (parent != null) parent.mkdirs();
            if (cookie.isEmpty()) {
                //noinspection ResultOfMethodCallIgnored
                cookieFile.delete();
                return;
            }
            java.io.FileOutputStream out = new java.io.FileOutputStream(cookieFile);
            out.write(cookie.getBytes("UTF-8"));
            out.close();
        } catch (Exception e) {
            Http.log("保存网易云 Cookie 失败：" + e.getMessage());
        }
    }

    @Override
    public String platform() {
        return "netease";
    }

    private Map<String, String> headers() {
        String stored = cookie();
        Map<String, String> h = Http.headers("User-Agent", UA, "Referer", "https://music.163.com/",
                "Accept", "application/json",
                "Cookie", stored.isEmpty() ? "os=pc; appver=2.9.7" : stored + "; os=pc");
        return h;
    }

    private JSONObject get(String path, Map<String, String> params) throws PluginError {
        StringBuilder url = new StringBuilder(API).append(path);
        if (params != null && !params.isEmpty()) {
            url.append(path.contains("?") ? "&" : "?");
            boolean first = true;
            for (Map.Entry<String, String> entry : params.entrySet()) {
                if (!first) url.append('&');
                first = false;
                url.append(BiliSource.encode(entry.getKey())).append('=').append(BiliSource.encode(entry.getValue()));
            }
        }
        try {
            return Http.getJson(url.toString(), headers());
        } catch (Http.HttpError e) {
            throw new PluginError(1011, "网易云请求失败：HTTP " + e.code);
        } catch (IOException e) {
            throw new PluginError(1011, "无法访问网易云：" + e.getMessage());
        }
    }

    @Override
    public Object request(String op, JSONObject params) throws PluginError {
        try {
        switch (op) {
            case "search": return search(params);
            case "get_song": return getSong(params);
            case "get_url": return getUrl(params);
            case "get_qualities": return getQualities(params);
            case "get_lyric": return getLyric(params);
            case "get_pic": return getPic(params);
            case "check_login": return checkLogin();
            case "login_cookie": return loginCookie(params);
            case "logout": return logout();
            case "settings": return settings();
            case "get_playlist": return getPlaylist(params);
            case "get_album": return getAlbum(params);
            case "search_playlist": return searchPlaylist(params);
            case "search_album": return searchAlbum(params);
            case "search_artist": return searchArtist(params);
            case "get_artist": return getArtist(params);
            case "search_mv": return searchMv(params);
            case "get_mv": return getMv(params);
            case "login_qr_start": return loginQrStart();
            case "login_qr_check": return loginQrCheck(params);
            case "login_phone": return loginPhone(params);
            case "report_play": return reportPlay(params);
            case "export_cookie": return exportCookie();
            default: throw new PluginError(1012, "该插件不支持 " + op);
        }
        } catch (PluginError e) {
            throw e;
        } catch (JSONException e) {
            throw new PluginError(1011, "构造响应失败：" + e.getMessage());
        } catch (Exception e) {
            throw new PluginError(1011, "插件内部错误：" + e.getMessage());
        }
    }

    // ------------------------------------------------------------ 搜索

    private JSONObject search(JSONObject params) throws PluginError, JSONException {
        String keyword = params.optString("keyword", params.optString("q", "")).trim();
        if (keyword.isEmpty()) throw new PluginError(1007, "搜索关键字不能为空");
        int page = Math.max(1, params.optInt("page", 1));
        int pageSize = Math.min(50, Math.max(1, params.optInt("page_size", 20)));

        // 用 cloudsearch 而不是旧的 /api/search/get/web：旧接口返回的 album 对象没有 picUrl
        //（只有 picId），搜索 / 推荐 / 播放入库都拿不到封面；cloudsearch 的 al 里带完整 picUrl。
        JSONObject payload = cloudSearch(keyword, 1, page, pageSize);

        JSONObject result = payload.optJSONObject("result");
        JSONArray songs = result == null ? null : result.optJSONArray("songs");
        JSONArray items = new JSONArray();
        if (songs != null) {
            for (int i = 0; i < songs.length(); i++) {
                JSONObject song = songs.optJSONObject(i);
                if (song != null) items.put(itemOf(song));
            }
        }
        JSONObject out = new JSONObject();
        int total = result == null ? items.length() : result.optInt("songCount", items.length());
        try {
            out.put("items", items);
            out.put("keyword", keyword);
            out.put("page", page);
            out.put("page_size", pageSize);
            out.put("total", total);
            out.put("has_more", page * pageSize < total);
        } catch (Exception ignored) {
            // 字段写入失败不影响返回
        }
        return out;
    }

    private JSONObject itemOf(JSONObject song) {
        JSONObject item = new JSONObject();
        try {
            String id = song.optString("id", "");
            String name = song.optString("name", "");
            String artist = artistOf(song);
            JSONObject album = albumOf(song);
            String albumName = album == null ? "" : album.optString("name", "");
            String pic = normalizeCover(album == null ? "" : album.optString("picUrl", ""));
            long durationMs = song.optLong("dt", song.optLong("duration", 0));
            int duration = Math.round(durationMs / 1000f);

            item.put("platform", "netease");
            item.put("id", id);
            item.put("item_id", id);
            item.put("sha", BiliSource.sha256Hex("netease:" + id));
            item.put("name", name);
            item.put("title", name);
            JSONArray artists = new JSONArray();
            if (!artist.isEmpty()) artists.put(artist);
            item.put("artists", artists);
            item.put("artist", artist);
            item.put("author", artist);
            item.put("album", albumName);
            item.put("duration", duration);
            item.put("duration_seconds", duration);
            item.put("pic", pic);
            item.put("cover", pic);
            // 音质按曲目的真实音轨 + 账号权限声明，不再一律写 standard
            putQualityFields(item, song, song.optJSONObject("privilege"));
        } catch (Exception ignored) {
            // 单个条目失败不影响整体
        }
        return item;
    }

    private static String artistOf(JSONObject song) {
        JSONArray artists = song.optJSONArray("artists");
        if (artists == null) artists = song.optJSONArray("ar");
        if (artists == null || artists.length() == 0) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < artists.length(); i++) {
            JSONObject entry = artists.optJSONObject(i);
            if (entry == null) continue;
            if (sb.length() > 0) sb.append(" / ");
            sb.append(entry.optString("name", ""));
        }
        return sb.toString();
    }

    // ------------------------------------------------------------ 详情

    // ------------------------------------------------------------ 详情与音质判定

    /**
     * v3 曲目详情：一次拿回曲目 + 权限（privileges 里的 plLevel / pl 决定当前账号最高能播哪一档）。
     * 旧接口 /api/song/detail 不带 privilege，音质只能靠猜 —— 之前干脆全部写死 standard，
     * 界面却按 get_qualities 的声明显示最高档，于是「声明 Hi-Res、实际放标准档」。
     */
    private JSONObject[] detailWithPrivilege(String id) throws PluginError {
        String numeric = id != null && id.matches("\\d+") ? id : "0";
        Map<String, String> form = new HashMap<>();
        form.put("c", "[{\"id\":" + numeric + "}]");
        String body;
        try {
            body = Http.postForm(API + "/api/v3/song/detail", form, headers());
        } catch (Http.HttpError e) {
            throw new PluginError(1011, "网易云请求失败：HTTP " + e.code);
        } catch (IOException e) {
            throw new PluginError(1011, "无法访问网易云：" + e.getMessage());
        }
        JSONObject payload;
        try {
            payload = new JSONObject(body);
        } catch (JSONException e) {
            throw new PluginError(1011, "网易云响应解析失败：" + e.getMessage());
        }
        JSONArray songs = payload.optJSONArray("songs");
        JSONObject song = (songs == null || songs.length() == 0) ? null : songs.optJSONObject(0);
        if (song == null) throw new PluginError(1004, "歌曲不存在: " + id);
        JSONArray privileges = payload.optJSONArray("privileges");
        JSONObject privilege = (privileges == null || privileges.length() == 0)
                ? null : privileges.optJSONObject(0);
        if (privilege == null) privilege = song.optJSONObject("privilege");
        return new JSONObject[]{song, privilege};
    }

    private JSONObject detail(String id) throws PluginError, JSONException {
        return detailWithPrivilege(id)[0];
    }

    /** 账号登录 / 会员状态（音质权限兜底推断用，60 秒缓存，避免每条曲目都查一次） */
    private long accountCheckedAt = 0L;
    private boolean accountLoggedIn = false;
    private boolean accountVip = false;

    private void ensureAccountState() {
        long now = System.currentTimeMillis();
        if (now - accountCheckedAt < 60000L) return;
        accountCheckedAt = now;
        try {
            JSONObject data = get("/api/nuser/account/get", null);
            JSONObject profile = data.optJSONObject("profile");
            accountLoggedIn = profile != null && profile.optLong("userId", 0) > 0;
            accountVip = profile != null && profile.optInt("vipType", 0) != 0;
        } catch (Exception ignored) {
            // 拿不到登录态就按未登录处理
        }
    }

    /** 音轨字段的码率：新版详情是对象（br / bitrate），旧接口与搜索结果是裸数字；两套字段都认 */
    private static int trackBitrate(JSONObject song, String plainKey, String musicKey) {
        int br = 0;
        Object plain = song != null ? song.opt(plainKey) : null;
        if (plain instanceof JSONObject) {
            JSONObject track = (JSONObject) plain;
            br = (int) track.optLong("br", track.optLong("bitrate", 0));
        } else if (plain instanceof Number) {
            br = ((Number) plain).intValue();
        } else if (plain instanceof String) {
            try { br = Integer.parseInt(((String) plain).trim()); } catch (Exception ignored) { br = 0; }
        }
        if (br <= 0) {
            Object music = song != null ? song.opt(musicKey) : null;
            if (music instanceof JSONObject) {
                JSONObject track = (JSONObject) music;
                br = (int) track.optLong("br", track.optLong("bitrate", 0));
            }
        }
        return br;
    }

    /** 该曲目在网易云侧存在的音质（不含账号权限过滤），高 → 低 */
    private static java.util.List<String> hardwareQualities(JSONObject song) {
        java.util.List<String> out = new java.util.ArrayList<>();
        if (trackBitrate(song, "hr", "hrMusic") > 0) out.add("hires");
        if (trackBitrate(song, "sq", "sqMusic") > 0) out.add("lossless");
        if (trackBitrate(song, "h", "hMusic") > 0) out.add("exhigh");
        if (trackBitrate(song, "m", "mMusic") > 0) out.add("higher");
        out.add("standard");
        return out;
    }

    private static final Map<String, Integer> PL_LEVEL_RANK = new HashMap<>();
    static {
        PL_LEVEL_RANK.put("none", 0);
        PL_LEVEL_RANK.put("standard", 1); PL_LEVEL_RANK.put("low", 1);
        PL_LEVEL_RANK.put("higher", 2); PL_LEVEL_RANK.put("medium", 2);
        PL_LEVEL_RANK.put("exhigh", 3); PL_LEVEL_RANK.put("high", 3);
        PL_LEVEL_RANK.put("lossless", 4); PL_LEVEL_RANK.put("sky", 4);
        PL_LEVEL_RANK.put("dolby", 4); PL_LEVEL_RANK.put("jyeffect", 4);
        PL_LEVEL_RANK.put("hires", 5); PL_LEVEL_RANK.put("jymaster", 5); PL_LEVEL_RANK.put("master", 5);
    }

    /** 当前账号对该曲目可播到的档位（0 = 无播放权限）；与 Python 插件 play_rank 保持一致 */
    private int playRank(JSONObject song, JSONObject privilege) {
        if (privilege == null && song != null) privilege = song.optJSONObject("privilege");
        if (privilege != null) {
            String level = privilege.optString("plLevel", "").trim().toLowerCase();
            if (!level.isEmpty()) {
                Integer rank = PL_LEVEL_RANK.get(level);
                if (rank != null) return rank;
                // 未知档位按「极高」保守处理：宁可显示低一档，也别谎报高音质
                return 3;
            }
            long pl = privilege.optLong("pl", 0);
            if (pl > 0) {
                if (pl >= 999000) return 5;
                if (pl >= 320000) return 3;
                if (pl >= 192000) return 2;
                return 1;
            }
        }
        // privilege 缺失：按付费类型 + 登录 / 会员态推断
        int fee = song == null ? 0 : song.optInt("fee", 0);
        if (fee == 0) return 5;
        if (fee == 8) return 3;
        if (fee == 1 || fee == 4 || fee == 16) {
            ensureAccountState();
            return accountVip ? 5 : 0;
        }
        return 3;
    }

    private static final Map<String, Integer> QUALITY_RANK = new HashMap<>();
    static {
        QUALITY_RANK.put("standard", 1);
        QUALITY_RANK.put("higher", 2);
        QUALITY_RANK.put("exhigh", 3);
        QUALITY_RANK.put("lossless", 4);
        QUALITY_RANK.put("hires", 5);
    }

    /** 当前账号真实可播的音质档位（高 → 低） */
    private java.util.List<String> playableQualities(JSONObject song, JSONObject privilege) {
        int limit = playRank(song, privilege);
        java.util.List<String> out = new java.util.ArrayList<>();
        for (String id : hardwareQualities(song)) {
            Integer rank = QUALITY_RANK.get(id);
            if (rank != null && rank <= limit) out.add(id);
        }
        return out;
    }

    /** 不可播原因（与 Python 插件 availability 对齐） */
    private String unavailableReason(JSONObject song, JSONObject privilege, boolean hasQualities) {
        if (song != null) {
            if (song.has("st") && !song.isNull("st") && song.optInt("st", 0) < 0) return "歌曲已下架";
        }
        if (hasQualities) return "";
        int fee = song == null ? 0 : song.optInt("fee", 0);
        if (fee == 4) return "需要购买数字专辑";
        if (fee == 1 || fee == 16) {
            ensureAccountState();
            if (!accountLoggedIn) return "需要登录（黑胶 VIP 曲目）";
            if (!accountVip) return "需要黑胶 VIP";
            return "无播放权限（可能为地区/版权限制）";
        }
        return "无播放权限";
    }

    private JSONArray qualitiesJson(java.util.List<String> ids) throws JSONException {
        JSONArray array = new JSONArray();
        for (String id : ids) array.put(qualityJson(id));
        return array;
    }

    /** 把曲目 + 权限写成条目里的 quality / qualities / available / reason 字段 */
    private void putQualityFields(JSONObject target, JSONObject song, JSONObject privilege) throws JSONException {
        java.util.List<String> ids = playableQualities(song, privilege);
        boolean available = !ids.isEmpty();
        target.put("quality", ids.isEmpty() ? new JSONObject() : qualityJson(ids.get(0)));
        target.put("qualities", qualitiesJson(ids));
        target.put("available", available);
        target.put("reason", unavailableReason(song, privilege, available));
    }

    private JSONObject getSong(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        JSONObject[] info = detailWithPrivilege(id);
        JSONObject song = info[0];
        String name = song.optString("name", "");
        String artist = artistOf(song);
        JSONObject album = albumOf(song);
        String albumName = album == null ? "" : album.optString("name", "");
        String pic = normalizeCover(album == null ? "" : album.optString("picUrl", ""));
        int duration = Math.round(song.optLong("dt", song.optLong("duration", 0)) / 1000f);

        JSONObject out = new JSONObject();
        try {
            out.put("platform", "netease");
            out.put("version", "1.0.0");
            out.put("location", "");
            out.put("sha", BiliSource.sha256Hex("netease:" + id));
            out.put("name", name);
            out.put("title", name);
            out.put("author", artist);
            out.put("pic", pic);
            out.put("secret", 0);
            out.put("duration", duration);
            out.put("duration_seconds", duration);
            out.put("album", albumName);
            out.put("item_id", id);
            // base.quality 决定宿主 /music/load 调 get_url 时请求哪一档：填真实可播的最高档
            putQualityFields(out, song, info[1]);
        } catch (Exception ignored) {
            // 忽略
        }
        return out;
    }

    // ------------------------------------------------------------ 播放地址

    /** 音质档位（低 → 高）。宿主传进来的可能是归一化 level 或历史码率，先映射再挑档。 */
    private static final String[] QUALITY_LEVELS = {"standard", "higher", "exhigh", "lossless", "hires"};

    /** 一档真正可用的音频：解析出来的 CDN 地址 + 实际编码 / 码率 */
    private static final class Media {
        final String url;
        final String type;
        final long bitrate;
        final long sampleRate;
        final long size;

        Media(String url, String type, long bitrate, long sampleRate, long size) {
            this.url = url == null ? "" : url;
            this.type = type == null ? "" : type;
            this.bitrate = bitrate;
            this.sampleRate = sampleRate;
            this.size = size;
        }
    }

    private JSONObject getUrl(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        String requested = levelOf(params.optString("quality", params.optString("quality_id", "")));
        String lastNote = "";

        // 带 Cookie 的 v1 接口是唯一能拿到会员 / 付费曲目的路径。按「请求档位 → 逐级降级 →
        // 再向上兜底」逐档尝试：单档返回空（没有该档权限）就继续，别把 null 当成失败。
        for (String level : levelOrder(requested)) {
            Media media;
            try {
                media = mediaUrl(id, level);
            } catch (PluginError error) {
                lastNote = error.getMessage();
                continue;
            }
            if (media == null || media.url.isEmpty()) continue;
            return playableJson(media);
        }

        // 一档都没拿到：把原因说清楚。旧实现这时会把外链拼出来的 HTML 当音频交给前端，
        // 结果只剩一句英文的 "The element has no supported sources"，完全看不出是权限问题。
        String stored = cookie();
        boolean loggedIn = stored != null && stored.indexOf("MUSIC_U=") >= 0;
        if (!loggedIn) {
            throw new PluginError(1021, (lastNote.isEmpty() ? "网易云没有返回可播放地址" : lastNote)
                    + "；当前未配置网易云 Cookie，会员 / 付费曲目需要先登录");
        }
        throw new PluginError(1021, lastNote.isEmpty()
                ? "网易云没有返回可播放地址（可能是数字专辑 / 版权受限 / 会员已过期）"
                : lastNote);
    }

    /** 把宿主传来的音质标识映射成网易云的 level；空串表示「没指定，按标准档起步」 */
    private static String levelOf(String raw) {
        String text = raw == null ? "" : raw.trim().toLowerCase();
        switch (text) {
            case "hires":
            case "hi-res":
            case "jymaster":
            case "sky":
                return "hires";
            case "lossless":
            case "flac":
                return "lossless";
            case "exhigh":
            case "high":
            case "320":
            case "320000":
                return "exhigh";
            case "higher":
            case "medium":
            case "192":
            case "192000":
                return "higher";
            case "standard":
            case "low":
            case "128":
            case "128000":
                return "standard";
            default:
                return "";
        }
    }

    /** 尝试顺序：请求档位 → 逐级降级 → 再向上兜底（权限信息可能过期，高一点的档反而有货） */
    private static java.util.List<String> levelOrder(String requested) {
        // 没指定（空 / auto）时从最高档试起：从标准档起步会让「自动音质」永远停在标准档
        int start = QUALITY_LEVELS.length - 1;
        for (int i = 0; i < QUALITY_LEVELS.length; i++) {
            if (QUALITY_LEVELS[i].equals(requested)) { start = i; break; }
        }
        java.util.List<String> order = new java.util.ArrayList<String>();
        for (int i = start; i >= 0; i--) order.add(QUALITY_LEVELS[i]);
        for (int i = start + 1; i < QUALITY_LEVELS.length; i++) order.add(QUALITY_LEVELS[i]);
        return order;
    }

    /** v1 接口取某一档的播放地址；url 为空表示当前账号没有这一档的权限 */
    private Media mediaUrl(String id, String level) throws PluginError {
        Map<String, String> query = new HashMap<>();
        query.put("ids", "[" + id + "]");
        query.put("level", level);
        query.put("encodeType", ("lossless".equals(level) || "hires".equals(level)) ? "flac" : "mp3");
        JSONObject payload = get("/api/song/enhance/player/url/v1", query);
        JSONArray data = payload.optJSONArray("data");
        JSONObject entry = (data == null || data.length() == 0) ? null : data.optJSONObject(0);
        if (entry == null) return null;
        String url = entry.optString("url", "");
        if (url.isEmpty()) return null;
        return new Media(url, entry.optString("type", ""), entry.optLong("br", 0),
                entry.optLong("sr", 0), entry.optLong("size", 0));
    }

    /** 交给前端的播放结构：地址统一指向插件自己的 /media（带 Referer，避免 CDN 防盗链） */
    private JSONObject playableJson(Media media) throws JSONException {
        String proxied = "http://127.0.0.1:" + port + "/media?u="
                + BiliSource.base64Url(media.url) + "&k=audio";
        String quality = qualityOf(media);
        JSONObject out = new JSONObject();
        out.put("url", proxied);
        out.put("location", proxied);
        out.put("quality", qualityJson(quality));
        out.put("quality_id", quality);
        out.put("mime", "flac".equalsIgnoreCase(media.type) ? "audio/flac" : "audio/mpeg");
        out.put("codec", media.type.isEmpty() ? "mp3" : media.type);
        out.put("bitrate", media.bitrate);
        out.put("sample_rate", media.sampleRate);
        out.put("size", media.size);
        out.put("audio_only", true);
        return out;
    }

    /** 按返回的真实编码 / 码率 / 采样率判定音质，不按请求档位谎报 */
    private static String qualityOf(Media media) {
        String type = media.type.toLowerCase();
        if (type.startsWith("flac") || type.startsWith("alac") || type.startsWith("wav")
                || type.startsWith("ape")) {
            return media.sampleRate >= 96000 ? "hires" : "lossless";
        }
        if (media.bitrate >= 256000) return "exhigh";
        if (media.bitrate >= 160000) return "higher";
        return "standard";
    }

    private JSONObject getQualities(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        JSONObject[] info = detailWithPrivilege(id);
        java.util.List<String> ids = playableQualities(info[0], info[1]);
        boolean available = !ids.isEmpty();
        String reason = unavailableReason(info[0], info[1], available);
        JSONArray all = qualitiesJson(ids);
        JSONObject out = new JSONObject();
        try {
            out.put("id", id);
            out.put("platform", "netease");
            out.put("qualities", all);
            out.put("available_qualities", all);
            out.put("available", available);
            out.put("reason", reason);
            out.put("max_quality", available ? ids.get(0) : "");
        } catch (Exception ignored) {
            // 忽略
        }
        return out;
    }

    // ------------------------------------------------------------ 歌词

    private JSONObject getLyric(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        Map<String, String> query = new HashMap<>();
        query.put("id", id);
        query.put("lv", "1");
        query.put("kv", "1");
        query.put("tv", "-1");
        JSONObject payload = get("/api/song/lyric", query);

        JSONObject lrc = payload.optJSONObject("lrc");
        String lyricText = lrc == null ? "" : lrc.optString("lyric", "");
        if (lyricText.trim().isEmpty()) throw new PluginError(1015, "该歌曲没有歌词");

        JSONArray lines = new JSONArray();
        Map<Long, String> translated = new HashMap<>();
        JSONObject tlyric = payload.optJSONObject("tlyric");
        if (tlyric != null) {
            for (String[] pair : parseLrc(tlyric.optString("lyric", ""))) {
                try {
                    translated.put(Long.parseLong(pair[0]), pair[1]);
                } catch (NumberFormatException ignored) {
                    // 忽略坏行
                }
            }
        }
        for (String[] pair : parseLrc(lyricText)) {
            try {
                long time = Long.parseLong(pair[0]);
                JSONObject line = new JSONObject();
                line.put("time_ms", time);
                line.put("text", pair[1]);
                String tr = translated.get(time);
                if (tr != null && !tr.isEmpty()) line.put("tr", tr);
                lines.put(line);
            } catch (Exception ignored) {
                // 忽略坏行
            }
        }
        if (lines.length() == 0) throw new PluginError(1015, "歌词内容为空");

        JSONObject out = new JSONObject();
        try {
            out.put("source", "netease");
            out.put("format", "lrc");
            out.put("timed", true);
            out.put("offset_ms", 0);
            out.put("lines", lines);
            out.put("lrc", lyricText);
        } catch (Exception ignored) {
            // 忽略
        }
        return out;
    }

    /** 解析 LRC 的 [mm:ss.xxx] 行 → {毫秒, 文本} */
    private static java.util.List<String[]> parseLrc(String text) {
        java.util.List<String[]> out = new java.util.ArrayList<>();
        if (text == null || text.isEmpty()) return out;
        for (String raw : text.split("\n")) {
            String line = raw.trim();
            if (!line.startsWith("[")) continue;
            int close = line.indexOf(']');
            if (close <= 0) continue;
            String stamp = line.substring(1, close);
            String content = line.substring(close + 1).trim();
            String[] parts = stamp.split(":");
            if (parts.length < 2) continue;
            try {
                long minutes = Long.parseLong(parts[0].trim());
                double seconds = Double.parseDouble(parts[1].trim());
                out.add(new String[]{String.valueOf((long) (minutes * 60000 + seconds * 1000)), content});
            } catch (NumberFormatException ignored) {
                // 跳过元信息行（[ti:] / [ar:] 等）
            }
        }
        return out;
    }

    private JSONObject getPic(JSONObject params) throws PluginError, JSONException {
        JSONObject song = detail(idOf(params));
        JSONObject album = albumOf(song);
        String pic = normalizeCover(album == null ? "" : album.optString("picUrl", ""));
        JSONObject out = new JSONObject();
        try {
            out.put("platform", "netease");
            out.put("id", idOf(params));
            out.put("pic", pic);
            out.put("url", pic);
        } catch (Exception ignored) {
            // 忽略
        }
        return out;
    }

    private JSONObject checkLogin() throws JSONException {
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        boolean loggedIn = false;
        try {
            JSONObject data = get("/api/nuser/account/get", null);
            JSONObject profile = data.optJSONObject("profile");
            loggedIn = profile != null && profile.optLong("userId", 0) > 0;
            out.put("logged_in", loggedIn);
            if (loggedIn) {
                out.put("nickname", profile.optString("nickname", ""));
                out.put("user_id", String.valueOf(profile.optLong("userId", 0)));
                out.put("avatar", profile.optString("avatarUrl", ""));
                out.put("vip", profile.optInt("vipType", 0) != 0);
                out.put("vip_label", profile.optInt("vipType", 0) != 0 ? "黑胶 VIP" : "普通用户");
            } else {
                out.put("vip", false);
                out.put("vip_label", "未登录（标准音质可直接使用）");
            }
        } catch (PluginError e) {
            out.put("logged_in", false);
            out.put("vip", false);
            out.put("vip_label", "未登录");
            out.put("note", e.getMessage());
        }
        String stored = cookie();
        out.put("cookie_configured", !stored.isEmpty());
        // 宿主设置面板读的是 cookie_present / cookie_masked（与 Python 插件字段对齐）
        out.put("cookie_present", !stored.isEmpty());
        out.put("cookie_masked", maskCookie(stored));
        return out;
    }

    /** 脱敏：只留 MUSIC_U 前 6 位（与 Python 插件 mask_cookie 对齐） */
    private static String maskCookie(String text) {
        String source = text == null ? "" : text;
        java.util.regex.Matcher matcher = java.util.regex.Pattern
                .compile("MUSIC_U=([^;]+)").matcher(source);
        if (!matcher.find()) return "(未配置)";
        String value = matcher.group(1);
        return "MUSIC_U=" + value.substring(0, Math.min(6, value.length())) + "…";
    }

    /**
     * 扫码专用请求头：不带已保存的 MUSIC_U。
     * 过期的旧 Cookie 会让 unikey 接口直接回 -462 风控（body 里没有 unikey，
     * 表现就是「未返回二维码 key」）；扫码本来就是要换一个新会话，用干净 Cookie 即可。
     */
    private Map<String, String> qrHeaders() {
        return Http.headers(
                "User-Agent", UA,
                "Referer", "https://music.163.com/",
                "Accept", "application/json, text/plain, */*",
                "Accept-Language", "zh-CN,zh;q=0.9",
                "Cache-Control", "no-cache",
                "Pragma", "no-cache",
                "Cookie", "os=pc; appver=2.9.7");
    }

    /** 扫码登录：生成 unikey + 登录页地址（二维码由前端本地绘制） */
    private JSONObject loginQrStart() throws JSONException, PluginError {
        JSONObject payload = null;
        String lastError = "";
        Map<String, String> form = new HashMap<>();
        form.put("type", "1");
        try {
            // POST 表单是网易云文档里的方式；失败时再退到 GET，两条路都带时间戳避免网关缓存
            String body = Http.postForm(API + "/api/login/qrcode/unikey?type=1&timestamp="
                    + System.currentTimeMillis(), form, qrHeaders());
            if (body != null && !body.trim().isEmpty()) payload = new JSONObject(body);
        } catch (Http.HttpError e) {
            lastError = "HTTP " + e.code;
        } catch (Exception e) {
            lastError = e.getMessage() == null ? e.toString() : e.getMessage();
        }
        String key = payload == null ? "" : payload.optString("unikey", "").trim();
        if (key.isEmpty()) {
            try {
                String body = Http.get(API + "/api/login/qrcode/unikey?type=1&timestamp="
                        + System.currentTimeMillis(), qrHeaders());
                if (body != null && !body.trim().isEmpty()) payload = new JSONObject(body);
            } catch (Exception e) {
                if (lastError.isEmpty()) lastError = e.getMessage() == null ? e.toString() : e.getMessage();
            }
            key = payload == null ? "" : payload.optString("unikey", "").trim();
        }
        if (key.isEmpty()) {
            int code = payload == null ? -1 : payload.optInt("code", -1);
            String message = payload == null ? "" : payload.optString("message", payload.optString("msg", ""));
            JSONObject data = payload == null ? null : payload.optJSONObject("data");
            String block = data == null ? "" : data.optString("blockText", "");
            String detail = block.isEmpty() ? message : block;
            if (detail.isEmpty() && lastError != null && !lastError.isEmpty()) detail = lastError;
            Http.log("生成网易云二维码失败：code=" + code + " body="
                    + (payload == null ? "(empty)" : payload.toString()));
            throw new PluginError(1011, "网易云未返回二维码 key" +
                    (code != -1 || !detail.isEmpty() ? "（code=" + code + (detail.isEmpty() ? "" : "，" + detail) + "）" : "") +
                    "，请稍后重试或改用 Cookie 登录");
        }
        qrKey = key;
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("key", key);
        // 前端统一读 url；qr_url 保留给内嵌登录页使用
        out.put("url", "https://music.163.com/login?codekey=" + BiliSource.encode(key));
        out.put("qr_url", "https://music.163.com/login?codekey=" + BiliSource.encode(key));
        out.put("status", "waiting");
        out.put("hint", "打开网易云音乐 App 扫码，并在手机上确认登录");
        out.put("expires_in", 300);
        out.put("poll_interval_ms", 2000);
        return out;
    }

    /** 轮询扫码状态：800 过期 / 801 待扫码 / 802 待确认 / 803 成功 / 8821 风控 */
    private JSONObject loginQrCheck(JSONObject params) throws JSONException, PluginError {
        String key = params.optString("key", qrKey).trim();
        if (key.isEmpty()) throw new PluginError(1007, "缺少二维码 key，请重新生成二维码");
        Http.Raw raw;
        try {
            // timestamp 是关键：轮询是 GET + 固定查询串，CDN / 网关会缓存第一次的 801，
            // 手机上确认完也一直拿不到 802/803（现象是「一直卡在等待扫码」）。
            raw = Http.getRaw(API + "/api/login/qrcode/client/login?key="
                    + BiliSource.encode(key) + "&type=1&timestamp=" + System.currentTimeMillis(), qrHeaders());
        } catch (IOException e) {
            throw new PluginError(1011, "查询扫码状态失败：" + e.getMessage());
        }
        JSONObject payload = new JSONObject();
        if (raw.body != null && !raw.body.trim().isEmpty()) {
            try {
                payload = new JSONObject(raw.body);
            } catch (JSONException e) {
                throw new PluginError(1011, "扫码状态返回的不是合法 JSON");
            }
        }
        int code = payload.optInt("code", -1);

        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("key", key);
        out.put("code", code);
        if (code == 800) {
            qrKey = "";
            out.put("status", "expired");
            out.put("hint", "二维码已过期，请刷新");
            return out;
        }
        if (code == 801) {
            out.put("status", "waiting");
            out.put("hint", "等待手机网易云扫码");
            return out;
        }
        if (code == 802) {
            out.put("status", "scanned");
            out.put("hint", "已扫码，请在手机上确认登录");
            return out;
        }
        if (code == 8821) {
            // 账号级风控：扫码链路是通的，但服务端拒绝签发 MUSIC_U，继续轮询没有意义
            qrKey = "";
            out.put("status", "blocked");
            out.put("hint", "网易云风控要求行为验证（8821），扫码登录被拒绝：请改用 Cookie 登录");
            return out;
        }

        // 803 = 成功；部分版本把登录凭据只放在 Set-Cookie 里
        String cookies = cookiesFromHeaders(raw.headers);
        if (code != 803 && !cookies.contains("MUSIC_U=")) {
            throw new PluginError(1011, "未知扫码状态 " + code);
        }
        if (!cookies.contains("MUSIC_U=")) {
            throw new PluginError(1011, "扫码成功但没拿到登录 Cookie，请改用粘贴 Cookie 登录");
        }
        saveCookie(cookies);
        qrKey = "";
        JSONObject login = checkLogin();
        out.put("status", "success");
        out.put("login", login);
        out.put("logged_in", login.optBoolean("logged_in", false));
        out.put("hint", login.optBoolean("logged_in", false)
                ? "登录成功" : "Cookie 已保存，但账号校验未通过（可能被风控，稍后再试）");
        Http.log("网易云扫码登录成功：" + login.optString("nickname", ""));
        return out;
    }

    /** 手机号登录（与桌面 Python 插件同一套明文接口；网易云对服务端 IP 常返回 -460 风控） */
    private JSONObject loginPhone(JSONObject params) throws PluginError, JSONException {
        String phone = params.optString("phone", "").trim();
        String password = params.optString("password", "");
        String captcha = params.optString("captcha", "").trim();
        String country = params.optString("country_code", params.optString("countrycode", "86")).trim();
        if (country.isEmpty()) country = "86";
        if (phone.isEmpty()) throw new PluginError(1007, "缺少 phone 参数");
        Map<String, String> form = new HashMap<>();
        form.put("phone", phone);
        form.put("countrycode", country);
        form.put("rememberLogin", "true");
        if (!password.isEmpty()) form.put("password", BiliSource.md5(password));
        else if (!captcha.isEmpty()) form.put("captcha", captcha);
        else throw new PluginError(1007, "手机号登录需要 password 或 captcha");

        Http.Raw raw;
        JSONObject payload;
        try {
            raw = Http.postFormRaw(API + "/api/login/cellphone", form, qrHeaders());
            payload = new JSONObject(raw.body == null ? "" : raw.body);
        } catch (Http.HttpError e) {
            throw new PluginError(1014, "手机号登录请求失败：HTTP " + e.code);
        } catch (Exception e) {
            throw new PluginError(1014, "手机号登录失败：" + e.getMessage());
        }
        int code = payload.optInt("code", -1);
        if (code != 200) {
            String note = payload.optString("message", payload.optString("msg", ""));
            if (code == -460 || code == 460) {
                throw new PluginError(1014, "网易云风控拒绝了密码登录（-460）：请改用扫码登录或导入 Cookie");
            }
            if (code == 401) {
                throw new PluginError(1014, "网易云要求加密登录（401），服务端明文接口已不可用：请改用扫码登录或导入 Cookie");
            }
            if (code == 502) {
                throw new PluginError(1014, "网易云已关闭该方式登录（502）：请改用扫码登录或导入 Cookie");
            }
            if (code == 400 || code == 501) {
                throw new PluginError(1007, "手机号或密码不正确（code=" + code + "）" + (note.isEmpty() ? "" : "：" + note));
            }
            if (code == 503) throw new PluginError(1007, "验证码不正确或已过期（503）");
            throw new PluginError(1007, "手机号登录失败（code=" + code + "）" + (note.isEmpty() ? "" : "：" + note));
        }
        String cookies = cookiesFromHeaders(raw.headers);
        if (!cookies.isEmpty()) saveCookie(cookies);
        qrKey = "";
        JSONObject account = checkLogin();
        account.put("platform", "netease");
        account.put("logged_in", account.optBoolean("logged_in", false));
        account.put("cookie_saved", !cookies.isEmpty());
        return account;
    }

    // ------------------------------------------------------------ 听歌记录上报（网易云「最近播放」+「听歌排行」）

    private static final String CLIENTLOG_BASE = "https://clientlog.music.163.com";
    private static final String WEBLOG_PATH = "/api/feedback/weblog";
    private static final String REPORT_EAPI_KEY = "e82ckenh8dichen8";

    private static String reportEapiEncrypt(String text) throws Exception {
        javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/ECB/PKCS5Padding");
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE,
                new javax.crypto.spec.SecretKeySpec(REPORT_EAPI_KEY.getBytes("UTF-8"), "AES"));
        byte[] encrypted = cipher.doFinal(text.getBytes("UTF-8"));
        StringBuilder hex = new StringBuilder(encrypted.length * 2);
        for (byte b : encrypted) hex.append(String.format("%02X", b));
        return hex.toString();
    }

    private static String reportEapiParams(String urlPath, String payloadText) throws Exception {
        String message = "nobody" + urlPath + "use" + payloadText + "md5forencrypt";
        String digest = BiliSource.md5(message);
        String data = urlPath + "-36cd479b6b5-" + payloadText + "-36cd479b6b5-" + digest;
        return reportEapiEncrypt(data);
    }

    private static Map<String, String> cookiePairMap(String raw) {
        Map<String, String> pairs = new java.util.LinkedHashMap<>();
        if (raw == null) return pairs;
        for (String chunk : raw.replace('\n', ';').split(";")) {
            int eq = chunk.indexOf('=');
            if (eq <= 0) continue;
            String name = chunk.substring(0, eq).trim();
            String value = chunk.substring(eq + 1).trim();
            if (!name.isEmpty() && !pairs.containsKey(name)) pairs.put(name, value);
        }
        return pairs;
    }

    private static String quoteForCookieHeader(String text) {
        String encoded = BiliSource.encode(text == null ? "" : text);
        return encoded.replace("+", "%20").replace("*", "%2A").replace("%7E", "~");
    }

    /** 向 clientlog 发送 eapi 加密的 weblog 日志（与桌面端 _weblog 一致） */
    private JSONObject weblog(String action, JSONObject jsonBody) {
        try {
            Map<String, String> pairs = cookiePairMap(cookie());
            String musicU = pairs.get("MUSIC_U");
            if (musicU == null || musicU.isEmpty()) {
                JSONObject fail = new JSONObject();
                fail.put("code", -1);
                fail.put("message", "未登录网易云（缺少 MUSIC_U）");
                return fail;
            }
            long nowMs = System.currentTimeMillis();
            JSONObject header = new JSONObject();
            header.put("osver", "15.5");
            header.put("deviceId", BiliSource.md5(musicU));
            header.put("os", "osx");
            header.put("appver", "3.1.10.5100");
            header.put("versioncode", "140");
            header.put("mobilename", "");
            String nowText = String.valueOf(nowMs);
            header.put("buildver", nowText.length() > 10 ? nowText.substring(0, 10) : nowText);
            header.put("resolution", "1920x1080");
            header.put("__csrf", pairs.containsKey("__csrf") ? pairs.get("__csrf") : "");
            header.put("channel", "netease");
            header.put("requestId", nowMs + "_" + String.format(java.util.Locale.ROOT, "%04d", nowMs % 10000));
            header.put("MUSIC_U", musicU);

            StringBuilder cookieHeader = new StringBuilder();
            java.util.Iterator<String> keys = header.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (cookieHeader.length() > 0) cookieHeader.append("; ");
                cookieHeader.append(quoteForCookieHeader(key)).append('=')
                        .append(quoteForCookieHeader(header.optString(key, "")));
            }

            JSONObject logEntry = new JSONObject();
            logEntry.put("action", action);
            logEntry.put("json", jsonBody);
            JSONArray logs = new JSONArray();
            logs.put(logEntry);
            JSONObject payload = new JSONObject();
            payload.put("logs", logs.toString());
            payload.put("e_r", false);
            payload.put("header", header);
            String params = reportEapiParams(WEBLOG_PATH, payload.toString());

            Map<String, String> form = new HashMap<>();
            form.put("params", params);
            Map<String, String> headers = Http.headers(
                    "User-Agent", UA,
                    "Referer", "https://music.163.com/",
                    "Accept", "application/json, text/plain, */*",
                    "Cookie", cookieHeader.toString());
            String url = CLIENTLOG_BASE + "/eapi" + WEBLOG_PATH.substring(4);
            String body = Http.postForm(url, form, headers);
            if (body == null || body.trim().isEmpty()) {
                JSONObject fail = new JSONObject();
                fail.put("code", -1);
                fail.put("message", "返回为空");
                return fail;
            }
            return new JSONObject(body);
        } catch (Http.HttpError e) {
            try {
                if (e.body != null && !e.body.trim().isEmpty()) return new JSONObject(e.body);
            } catch (Exception ignored) {
                // 解析失败按 HTTP 错误返回
            }
            JSONObject fail = new JSONObject();
            try { fail.put("code", -1); fail.put("message", "HTTP " + e.code); } catch (Exception ignored) { /* 忽略 */ }
            return fail;
        } catch (Exception e) {
            JSONObject fail = new JSONObject();
            try {
                fail.put("code", -1);
                fail.put("message", e.getMessage() == null ? e.toString() : e.getMessage());
            } catch (Exception ignored) { /* 忽略 */ }
            return fail;
        }
    }

    /** 上报一次播放：start 写入「最近播放」(startplay)，finish 累计听歌排行 (play) */
    private JSONObject reportPlay(JSONObject params) throws JSONException, PluginError {
        String key = params.optString("id", params.optString("item_id", "")).trim();
        if (key.isEmpty() || !key.matches("\\d+")) {
            throw new PluginError(1007, "曲目 id 不合法: " + (key.isEmpty() ? "(空)" : key));
        }
        String phase = params.optString("phase", "full").trim().toLowerCase();
        if (phase.isEmpty()) phase = "full";
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("id", key);
        out.put("phase", phase);
        String stored = cookie() == null ? "" : cookie();
        if (!stored.contains("MUSIC_U=")) {
            out.put("uploaded", false);
            out.put("reason", "未登录网易云");
            return out;
        }
        String src = params.optString("sourceid",
                params.optString("source_id", params.optString("sourceId", "0"))).trim();
        if (!src.matches("\\d+")) src = "0";
        double value = 0;
        if (params.has("seconds")) value = params.optDouble("seconds", 0);
        else if (params.has("time")) value = params.optDouble("time", 0);
        else value = params.optDouble("duration", 0);
        if (Double.isNaN(value) || Double.isInfinite(value)) value = 0;
        long duration = Math.max(0, Math.round(value));

        JSONObject base = new JSONObject();
        base.put("id", key);
        base.put("type", "song");
        base.put("mainsite", "1");
        base.put("mainsiteWeb", "1");
        base.put("content", "id=" + src);

        JSONObject codes = new JSONObject();
        StringBuilder reasons = new StringBuilder();
        if (phase.equals("start") || phase.equals("full")) {
            JSONObject reply = weblog("startplay", base);
            int code = reply.optInt("code", -1);
            codes.put("startplay", code);
            if (code != 200) {
                if (reasons.length() > 0) reasons.append("；");
                reasons.append("startplay: ").append(reply.optString("message", String.valueOf(code)));
            }
        }
        if (phase.equals("finish") || phase.equals("full")) {
            JSONObject playBody = new JSONObject(base.toString());
            playBody.put("download", 0);
            playBody.put("end", "playend");
            playBody.put("sourceId", src);
            playBody.put("time", duration);
            playBody.put("wifi", 0);
            playBody.put("source", "list");
            JSONObject reply = weblog("play", playBody);
            int code = reply.optInt("code", -1);
            codes.put("play", code);
            if (code != 200) {
                if (reasons.length() > 0) reasons.append("；");
                reasons.append("play: ").append(reply.optString("message", String.valueOf(code)));
            }
        }
        boolean uploaded = codes.length() > 0;
        java.util.Iterator<String> it = codes.keys();
        while (it.hasNext()) {
            if (codes.optInt(it.next(), -1) != 200) uploaded = false;
        }
        out.put("uploaded", uploaded);
        out.put("codes", codes);
        if (reasons.length() > 0) out.put("reason", reasons.toString());
        Http.log((uploaded ? "听歌记录上报成功 id=" : "听歌记录上报失败 id=") + key
                + " phase=" + phase + " time=" + duration + (uploaded ? "" : "：" + reasons));
        return out;
    }

    /** 从 Set-Cookie 里拼出整行 Cookie（只取 name=value，丢掉 Path/HttpOnly 等属性） */
    private static String cookiesFromHeaders(Map<String, java.util.List<String>> headers) {
        if (headers == null) return "";
        java.util.LinkedHashMap<String, String> jar = new java.util.LinkedHashMap<>();
        for (Map.Entry<String, java.util.List<String>> entry : headers.entrySet()) {
            if (entry.getKey() == null || !"set-cookie".equalsIgnoreCase(entry.getKey())) continue;
            for (String line : entry.getValue()) {
                if (line == null) continue;
                String pair = line.split(";", 2)[0].trim();
                int eq = pair.indexOf('=');
                if (eq <= 0) continue;
                jar.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
            }
        }
        StringBuilder out = new StringBuilder();
        for (Map.Entry<String, String> entry : jar.entrySet()) {
            if (out.length() > 0) out.append("; ");
            out.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return out.toString();
    }

    /** 导出当前生效的 Cookie 明文（备份 / 迁移到其它设备） */
    private JSONObject exportCookie() throws JSONException {
        String text = cookie() == null ? "" : cookie().trim();
        JSONArray names = new JSONArray();
        for (String chunk : text.replace('\n', ';').split(";")) {
            int eq = chunk.indexOf('=');
            if (eq <= 0) continue;
            String name = chunk.substring(0, eq).trim();
            boolean seen = false;
            for (int i = 0; i < names.length(); i++) {
                if (name.equals(names.optString(i))) { seen = true; break; }
            }
            if (!name.isEmpty() && !seen) names.put(name);
        }
        JSONObject login;
        try {
            login = checkLogin();
        } catch (Throwable t) {
            login = new JSONObject();
        }
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("cookie", text);
        out.put("cookie_present", !text.isEmpty());
        out.put("cookie_names", names);
        out.put("cookie_count", names.length());
        out.put("cookie_masked", maskCookie(text));
        out.put("cookie_source", cookieFile != null && cookieFile.isFile() ? "cookie.txt" : "运行时内存");
        out.put("cookie_file", cookieFile == null ? "" : cookieFile.getAbsolutePath());
        out.put("logged_in", login.optBoolean("logged_in", false));
        out.put("nickname", login.optString("nickname", ""));
        out.put("user_id", login.optString("user_id", ""));
        out.put("exported_at", new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.ROOT)
                .format(new java.util.Date()));
        out.put("filename", "netease-cookie-"
                + new java.text.SimpleDateFormat("yyyyMMdd-HHmm", java.util.Locale.ROOT)
                .format(new java.util.Date()) + ".txt");
        return out;
    }

    private JSONObject loginCookie(JSONObject params) throws JSONException, PluginError {
        String text = params.optString("cookie", params.optString("music_u", "")).trim();
        if (text.isEmpty()) throw new PluginError(1007, "Cookie 不能为空（至少需要 MUSIC_U）");
        if (!text.contains("=")) text = "MUSIC_U=" + text;
        if (!text.contains("MUSIC_U=")) throw new PluginError(1007, "Cookie 里没有 MUSIC_U，无法登录");
        final String previous = cookie();
        saveCookie(text);
        JSONObject state = checkLogin();
        if (!state.optBoolean("logged_in", false)) {
            saveCookie(previous);
            throw new PluginError(1003, "Cookie 无效或已过期（account/get 返回未登录）");
        }
        Http.log("网易云登录成功：" + state.optString("nickname", ""));
        return state;
    }

    private JSONObject logout() throws JSONException {
        saveCookie("");
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("logged_in", false);
        out.put("cookie_configured", false);
        out.put("cookie_present", false);
        return out;
    }

    private JSONObject settings() throws JSONException {
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("plugin_id", "netease.source");
        out.put("version", "1.4.1-java");
        out.put("endpoint", "http://127.0.0.1:" + port);
        out.put("login", checkLogin());
        out.put("values", new JSONObject());
        out.put("schema", new JSONArray());
        out.put("note", "Android 版插件：支持扫码登录（网易云音乐 App）或粘贴 MUSIC_U Cookie");
        return out;
    }

    // ------------------------------------------------------------ 搜索（cloudsearch）

    /** 网易云统一搜索：type 1 单曲 / 10 专辑 / 1000 歌单 / 100 歌手 / 1004 MV */
    private JSONObject cloudSearch(String keyword, int type, int page, int pageSize) throws PluginError {
        Map<String, String> form = new HashMap<>();
        form.put("s", keyword);
        form.put("type", String.valueOf(type));
        form.put("limit", String.valueOf(pageSize));
        form.put("offset", String.valueOf(Math.max(0, (page - 1) * pageSize)));
        try {
            return Http.postJson(API + "/api/cloudsearch/pc", form, headers());
        } catch (Http.HttpError e) {
            throw new PluginError(1011, "网易云搜索失败：HTTP " + e.code);
        } catch (IOException e) {
            throw new PluginError(1011, "无法访问网易云：" + e.getMessage());
        }
    }

    private static int pageOf(JSONObject params) {
        return Math.max(1, params.optInt("page", 1));
    }

    private static int pageSizeOf(JSONObject params, int fallback) {
        return Math.min(50, Math.max(1, params.optInt("page_size", fallback)));
    }

    private static String keywordOf(JSONObject params) throws PluginError {
        String keyword = params.optString("keyword", params.optString("q", "")).trim();
        if (keyword.isEmpty()) throw new PluginError(1007, "搜索关键字不能为空");
        return keyword;
    }

    private JSONObject searchPlaylist(JSONObject params) throws PluginError, JSONException {
        String keyword = keywordOf(params);
        int page = pageOf(params);
        int size = pageSizeOf(params, 20);
        JSONObject payload = cloudSearch(keyword, 1000, page, size);
        JSONObject result = payload.optJSONObject("result");
        JSONArray raw = result == null ? null : result.optJSONArray("playlists");
        JSONArray items = new JSONArray();
        if (raw != null) {
            for (int i = 0; i < raw.length(); i++) {
                JSONObject entry = raw.optJSONObject(i);
                if (entry == null) continue;
                String id = entry.optString("id", "");
                if (id.isEmpty()) continue;
                JSONObject creator = entry.optJSONObject("creator");
                JSONObject item = new JSONObject();
                item.put("platform", "netease");
                item.put("kind", "playlist");
                item.put("id", id);
                item.put("item_id", id);
                item.put("name", entry.optString("name", ""));
                item.put("creator", creator == null ? "" : creator.optString("nickname", ""));
                item.put("creator_id", creator == null ? "" : String.valueOf(creator.optLong("userId", 0)));
                item.put("pic", entry.optString("coverImgUrl", ""));
                item.put("track_count", entry.optInt("trackCount", 0));
                item.put("play_count", entry.optLong("playCount", 0));
                items.put(item);
            }
        }
        JSONObject out = new JSONObject();
        out.put("items", items);
        out.put("keyword", keyword);
        out.put("page", page);
        out.put("page_size", size);
        out.put("total", result == null ? items.length() : result.optInt("playlistCount", items.length()));
        out.put("has_more", result != null && result.optBoolean("hasMore", false));
        out.put("type", "playlist");
        return out;
    }

    private JSONObject searchAlbum(JSONObject params) throws PluginError, JSONException {
        String keyword = keywordOf(params);
        int page = pageOf(params);
        int size = pageSizeOf(params, 20);
        JSONObject payload = cloudSearch(keyword, 10, page, size);
        JSONObject result = payload.optJSONObject("result");
        JSONArray raw = result == null ? null : result.optJSONArray("albums");
        JSONArray items = new JSONArray();
        if (raw != null) {
            for (int i = 0; i < raw.length(); i++) {
                JSONObject entry = raw.optJSONObject(i);
                if (entry == null) continue;
                String id = entry.optString("id", "");
                if (id.isEmpty()) continue;
                JSONObject item = new JSONObject();
                item.put("platform", "netease");
                item.put("kind", "album");
                item.put("id", id);
                item.put("item_id", id);
                item.put("name", entry.optString("name", ""));
                item.put("artist", artistOf(entry));
                item.put("pic", entry.optString("picUrl", ""));
                int size2 = entry.optInt("size", 0);
                item.put("size", size2);
                item.put("track_count", size2);
                long publish = entry.optLong("publishTime", 0);
                item.put("publish_time", publish);
                item.put("year", publish > 0 ? new java.text.SimpleDateFormat("yyyy")
                        .format(new java.util.Date(publish)) : "0");
                items.put(item);
            }
        }
        JSONObject out = new JSONObject();
        out.put("items", items);
        out.put("keyword", keyword);
        out.put("page", page);
        out.put("page_size", size);
        out.put("total", result == null ? items.length() : result.optInt("albumCount", items.length()));
        out.put("has_more", result != null && result.optBoolean("hasMore", false));
        out.put("type", "album");
        return out;
    }

    private JSONObject searchArtist(JSONObject params) throws PluginError, JSONException {
        String keyword = keywordOf(params);
        int page = pageOf(params);
        int size = pageSizeOf(params, 20);
        JSONObject payload = cloudSearch(keyword, 100, page, size);
        JSONObject result = payload.optJSONObject("result");
        JSONArray raw = result == null ? null : result.optJSONArray("artists");
        JSONArray artists = new JSONArray();
        if (raw != null) {
            for (int i = 0; i < raw.length(); i++) {
                JSONObject entry = raw.optJSONObject(i);
                if (entry == null) continue;
                String id = entry.optString("id", "");
                if (id.isEmpty()) continue;
                JSONObject artist = new JSONObject();
                artist.put("id", id);
                artist.put("name", entry.optString("name", ""));
                String pic = normalizeCover(entry.optString("picUrl", entry.optString("img1v1Url", "")));
                artist.put("avatar", pic);
                artist.put("pic", pic);
                artist.put("alias", entry.optJSONArray("alias") == null ? new JSONArray()
                        : entry.optJSONArray("alias"));
                artist.put("platform", "netease");
                artist.put("fans", entry.optLong("fansSize", 0));
                artist.put("album_count", entry.optInt("albumSize", 0));
                artist.put("music_count", entry.optInt("musicSize", 0));
                artist.put("mv_count", entry.optInt("mvSize", 0));
                artist.put("brief_desc", entry.optString("briefDesc", ""));
                artists.put(artist);
            }
        }
        JSONObject out = new JSONObject();
        out.put("artists", artists);
        out.put("keyword", keyword);
        out.put("page", page);
        out.put("page_size", size);
        out.put("total", result == null ? artists.length() : result.optInt("artistCount", artists.length()));
        return out;
    }

    private JSONObject searchMv(JSONObject params) throws PluginError, JSONException {
        String keyword = keywordOf(params);
        int page = pageOf(params);
        int size = pageSizeOf(params, 20);
        JSONObject payload = cloudSearch(keyword, 1004, page, size);
        JSONObject result = payload.optJSONObject("result");
        JSONArray raw = result == null ? null : result.optJSONArray("mvs");
        JSONArray mvs = new JSONArray();
        if (raw != null) {
            for (int i = 0; i < raw.length(); i++) {
                JSONObject entry = raw.optJSONObject(i);
                if (entry == null) continue;
                String id = entry.optString("id", "");
                if (id.isEmpty()) continue;
                JSONObject mv = new JSONObject();
                mv.put("platform", "netease");
                mv.put("id", id);
                mv.put("item_id", id);
                mv.put("sha", BiliSource.sha256Hex("netease:mv:" + id));
                mv.put("title", entry.optString("name", ""));
                mv.put("name", entry.optString("name", ""));
                mv.put("artist", entry.optString("artistName", artistOf(entry)));
                mv.put("author", entry.optString("artistName", ""));
                mv.put("cover", entry.optString("cover", ""));
                mv.put("pic", entry.optString("cover", ""));
                mv.put("duration", entry.optLong("duration", 0) / 1000);
                mv.put("duration_seconds", entry.optLong("duration", 0) / 1000);
                mv.put("play_count", entry.optLong("playCount", 0));
                mvs.put(mv);
            }
        }
        JSONObject out = new JSONObject();
        out.put("mvs", mvs);
        out.put("items", mvs);
        out.put("total", result == null ? mvs.length() : result.optInt("mvCount", mvs.length()));
        out.put("keyword", keyword);
        out.put("page", page);
        out.put("page_size", size);
        return out;
    }

    // ------------------------------------------------------------ 详情

    /** 歌曲线上的专辑字段：cloudsearch / v1 用 al，旧接口用 album，两套都要认 */
    private static JSONObject albumOf(JSONObject song) {
        JSONObject album = song.optJSONObject("al");
        if (album == null) album = song.optJSONObject("album");
        return album;
    }

    private JSONObject trackOf(JSONObject song, String platform) throws JSONException {
        JSONObject track = new JSONObject();
        String id = song.optString("id", "");
        String name = song.optString("name", "");
        JSONObject album = albumOf(song);
        track.put("platform", platform);
        track.put("item_id", id);
        track.put("sha", BiliSource.sha256Hex("netease:" + id));
        track.put("name", name);
        track.put("author", artistOf(song));
        track.put("album", album == null ? "" : album.optString("name", ""));
        track.put("pic", normalizeCover(album == null ? "" : album.optString("picUrl", "")));
        long duration = song.optLong("dt", song.optLong("duration", 0));
        track.put("duration", Math.round(duration / 1000f));
        track.put("group_key", "");
        putQualityFields(track, song, song.optJSONObject("privilege"));
        return track;
    }

    private JSONObject getPlaylist(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        Map<String, String> query = new HashMap<>();
        query.put("id", id);
        query.put("n", "1000");
        JSONObject data = get("/api/v6/playlist/detail", query);
        JSONObject playlist = data.optJSONObject("playlist");
        if (playlist == null) throw new PluginError(1004, "歌单不存在: " + id);

        // 歌单详情同时回一份 privileges（id → 权限），逐曲音质判断要用到
        java.util.Map<String, JSONObject> privileges = new HashMap<>();
        JSONArray rawPrivileges = data.optJSONArray("privileges");
        if (rawPrivileges != null) {
            for (int i = 0; i < rawPrivileges.length(); i++) {
                JSONObject privilege = rawPrivileges.optJSONObject(i);
                if (privilege == null) continue;
                String key = privilege.optString("id", "");
                if (!key.isEmpty()) privileges.put(key, privilege);
            }
        }

        // 接口只回首页的 tracks，trackIds 才是完整列表（上千 / 上万首都靠它）。
        // 以前只用 tracks，歌单超过 1000 首就被截断；这里按 trackIds 补齐缺失的曲目详情。
        java.util.LinkedHashMap<String, JSONObject> byId = new java.util.LinkedHashMap<>();
        JSONArray rawTracks = playlist.optJSONArray("tracks");
        if (rawTracks != null) {
            for (int i = 0; i < rawTracks.length(); i++) {
                JSONObject song = rawTracks.optJSONObject(i);
                if (song == null) continue;
                String key = song.optString("id", song.optString("id_str", ""));
                if (song.optJSONObject("privilege") == null) {
                    JSONObject privilege = privileges.get(key);
                    if (privilege != null) song.put("privilege", privilege);
                }
                byId.put(key, song);
            }
        }
        java.util.List<String> order = new java.util.ArrayList<>();
        java.util.HashSet<String> seen = new java.util.HashSet<>();
        JSONArray trackIds = playlist.optJSONArray("trackIds");
        if (trackIds != null) {
            for (int i = 0; i < trackIds.length(); i++) {
                JSONObject entry = trackIds.optJSONObject(i);
                if (entry == null) continue;
                String key = entry.optString("id", "");
                if (key.isEmpty() || !seen.add(key)) continue;
                order.add(key);
            }
        }
        if (order.isEmpty()) order.addAll(byId.keySet());

        java.util.List<String> missing = new java.util.ArrayList<>();
        for (String key : order) {
            if (!byId.containsKey(key)) missing.add(key);
        }
        // 批量取详情：每次 200 个 id，走 v3（带 privileges，音质档位才准）
        for (int start = 0; start < missing.size(); start += 200) {
            int end = Math.min(start + 200, missing.size());
            StringBuilder c = new StringBuilder("[");
            for (int i = start; i < end; i++) {
                if (i > start) c.append(',');
                c.append("{\"id\":").append(missing.get(i)).append('}');
            }
            c.append(']');
            Map<String, String> form = new HashMap<>();
            form.put("c", c.toString());
            try {
                JSONObject payload = Http.postJson(API + "/api/v3/song/detail", form, headers());
                JSONArray privs = payload.optJSONArray("privileges");
                if (privs != null) {
                    for (int i = 0; i < privs.length(); i++) {
                        JSONObject privilege = privs.optJSONObject(i);
                        if (privilege == null) continue;
                        String key = privilege.optString("id", "");
                        if (!key.isEmpty()) privileges.put(key, privilege);
                    }
                }
                JSONArray songs = payload.optJSONArray("songs");
                if (songs != null) {
                    for (int i = 0; i < songs.length(); i++) {
                        JSONObject song = songs.optJSONObject(i);
                        if (song == null) continue;
                        String key = song.optString("id", "");
                        JSONObject privilege = privileges.get(key);
                        if (privilege != null) song.put("privilege", privilege);
                        byId.put(key, song);
                    }
                }
            } catch (Exception error) {
                // 单批失败不影响其它批：下架 / 无版权的曲目本来也拿不到
                Http.log("网易云歌单批量取详情失败（" + (end - start) + " 条）：" + error.getMessage());
            }
        }

        JSONArray tracks = new JSONArray();
        for (String key : order) {
            JSONObject song = byId.get(key);
            if (song != null) tracks.put(trackOf(song, "netease"));
        }
        JSONObject creator = playlist.optJSONObject("creator");
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("id", id);
        out.put("name", playlist.optString("name", ""));
        out.put("creator", creator == null ? "" : creator.optString("nickname", ""));
        out.put("pic", playlist.optString("coverImgUrl", ""));
        out.put("total", playlist.optInt("trackCount", tracks.length()));
        out.put("tracks", tracks);
        return out;
    }

    private JSONObject getAlbum(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        JSONObject data = get("/api/v1/album/" + id, null);
        JSONObject album = data.optJSONObject("album");
        if (album == null) throw new PluginError(1004, "专辑不存在: " + id);
        JSONArray rawTracks = data.optJSONArray("songs");
        JSONArray tracks = new JSONArray();
        if (rawTracks != null) {
            for (int i = 0; i < rawTracks.length(); i++) {
                JSONObject song = rawTracks.optJSONObject(i);
                if (song == null) continue;
                // /api/v1/album 的单曲字段是扁平结构（artists / album），补一层适配
                JSONObject track = new JSONObject();
                String sid = song.optString("id", "");
                track.put("platform", "netease");
                track.put("item_id", sid);
                track.put("sha", BiliSource.sha256Hex("netease:" + sid));
                track.put("name", song.optString("name", ""));
                track.put("author", artistOf(song));
                track.put("album", album.optString("name", ""));
                track.put("pic", album.optString("picUrl", ""));
                long duration = song.optLong("dt", song.optLong("duration", 0));
                track.put("duration", Math.round(duration / 1000f));
                track.put("group_key", "");
                putQualityFields(track, song, song.optJSONObject("privilege"));
                tracks.put(track);
            }
        }
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("id", id);
        out.put("name", album.optString("name", ""));
        out.put("artist", artistOf(album));
        out.put("pic", album.optString("picUrl", ""));
        out.put("publish_time", album.optLong("publishTime", 0));
        out.put("total", tracks.length());
        out.put("tracks", tracks);
        return out;
    }

    /** 批量取 v3 详情（带 privileges），返回 id → song（song 内已挂 privilege）；失败返回空表 */
    private Map<String, JSONObject> batchV3Details(java.util.List<String> ids) {
        Map<String, JSONObject> out = new HashMap<>();
        if (ids == null || ids.isEmpty()) return out;
        for (int start = 0; start < ids.size(); start += 200) {
            int end = Math.min(start + 200, ids.size());
            StringBuilder c = new StringBuilder("[");
            for (int i = start; i < end; i++) {
                if (i > start) c.append(',');
                String numeric = ids.get(i) != null && ids.get(i).matches("\\d+") ? ids.get(i) : "0";
                c.append("{\"id\":").append(numeric).append('}');
            }
            c.append(']');
            Map<String, String> form = new HashMap<>();
            form.put("c", c.toString());
            try {
                JSONObject payload = Http.postJson(API + "/api/v3/song/detail", form, headers());
                Map<String, JSONObject> privileges = new HashMap<>();
                JSONArray privs = payload.optJSONArray("privileges");
                if (privs != null) {
                    for (int i = 0; i < privs.length(); i++) {
                        JSONObject privilege = privs.optJSONObject(i);
                        if (privilege == null) continue;
                        String key = privilege.optString("id", "");
                        if (!key.isEmpty()) privileges.put(key, privilege);
                    }
                }
                JSONArray songs = payload.optJSONArray("songs");
                if (songs != null) {
                    for (int i = 0; i < songs.length(); i++) {
                        JSONObject song = songs.optJSONObject(i);
                        if (song == null) continue;
                        String key = song.optString("id", "");
                        if (key.isEmpty()) continue;
                        JSONObject privilege = privileges.get(key);
                        if (privilege == null) privilege = song.optJSONObject("privilege");
                        if (privilege != null) song.put("privilege", privilege);
                        out.put(key, song);
                    }
                }
            } catch (Exception error) {
                // 批量详情失败不影响歌单主体，音质按旧字段 / 账号态兜底
                Http.log("网易云歌手批量详情失败（" + (end - start) + " 条）：" + error.getMessage());
            }
        }
        return out;
    }

    private JSONObject getArtist(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        int offset = Math.max(0, params.optInt("song_offset", 0));
        int limit = params.optInt("song_limit", 50);
        if (limit <= 0) limit = 50;
        limit = Math.min(100, limit);
        String order = "time".equalsIgnoreCase(params.optString("song_order", "hot")) ? "time" : "hot";

        JSONObject info = null;
        JSONArray hotFallback = null;
        try {
            // /api/v1/artist/{id}：明文公开接口，给齐头像 / 别名 / 简介 / 作品数量。
            // 热门歌曲不再取这里的 hotSongs（只给 50 首），改用可翻页的 /api/v1/artist/songs。
            JSONObject payload = get("/api/v1/artist/" + BiliSource.encode(id), null);
            // 网易云对参数不合法只回 code=400 的 JSON（HTTP 仍是 200），不能只看有没有抛异常
            if (payload.optInt("code", 200) < 400) {
                info = payload.optJSONObject("artist");
                hotFallback = payload.optJSONArray("hotSongs");
            } else {
                Http.log("网易云歌手详情返回 " + payload.optInt("code", 0) + "：" + payload.optString("msg", ""));
            }
        } catch (PluginError e) {
            Http.log("网易云歌手详情接口失败，改试热门歌曲接口：" + e.getMessage());
        }

        JSONArray rawSongs = null;
        int total = 0;
        boolean more = false;
        try {
            Map<String, String> query = new HashMap<>();
            query.put("id", id);
            query.put("limit", String.valueOf(limit));
            query.put("offset", String.valueOf(offset));
            query.put("order", order);
            JSONObject songsPayload = get("/api/v1/artist/songs", query);
            if (songsPayload.optInt("code", 200) < 400) {
                rawSongs = songsPayload.optJSONArray("songs");
                total = songsPayload.optInt("total", 0);
                more = songsPayload.optBoolean("more", false);
            }
        } catch (PluginError e) {
            Http.log("网易云歌手歌曲分页接口失败，退回热门 50 首：" + e.getMessage());
        }
        boolean usedFallback = rawSongs == null;
        if (usedFallback) {
            // 老接口兜底：hotSongs（≤50）或 /api/artist/top/song
            JSONArray fallbackSongs = hotFallback;
            if (fallbackSongs == null || fallbackSongs.length() == 0) {
                try {
                    JSONObject top = get("/api/artist/top/song", single("id", id));
                    fallbackSongs = top.optInt("code", 200) < 400 ? top.optJSONArray("songs") : null;
                } catch (PluginError e) {
                    fallbackSongs = null;
                }
            }
            if (fallbackSongs == null) fallbackSongs = new JSONArray();
            JSONArray sliced = new JSONArray();
            for (int i = offset; i < fallbackSongs.length() && sliced.length() < limit; i++) {
                sliced.put(fallbackSongs.opt(i));
            }
            total = Math.max(fallbackSongs.length(), total);
            rawSongs = sliced;
        }

        // 分页接口返回旧字段结构且可能缺权限：用一笔批量 v3 详情补齐 privilege / 时长 / 音质字段
        java.util.List<String> ids = new java.util.ArrayList<>();
        for (int i = 0; i < rawSongs.length(); i++) {
            JSONObject song = rawSongs.optJSONObject(i);
            if (song == null) continue;
            String sid = song.optString("id", "");
            if (!sid.isEmpty()) ids.add(sid);
        }
        Map<String, JSONObject> details = usedFallback ? new HashMap<String, JSONObject>() : batchV3Details(ids);

        String name = info == null ? "" : info.optString("name", "");
        String pic = info == null ? ""
                : normalizeCover(info.optString("picUrl", info.optString("img1v1Url", "")));
        JSONArray alias = new JSONArray();
        if (info != null) {
            JSONArray rawAlias = info.optJSONArray("alias");
            if (rawAlias != null) {
                for (int i = 0; i < rawAlias.length() && alias.length() < 4; i++) {
                    String part = rawAlias.optString(i, "");
                    if (!part.isEmpty()) alias.put(part);
                }
            }
        }
        JSONArray hot = new JSONArray();
        for (int i = 0; i < rawSongs.length(); i++) {
            JSONObject rawSong = rawSongs.optJSONObject(i);
            if (rawSong == null) continue;
            String sid = rawSong.optString("id", "");
            if (sid.isEmpty()) continue;
            JSONObject detailSong = details.get(sid);
            // 详情（v3）字段更全（ar/al/dt/特权/音质），优先使用；没有则沿用列表数据
            JSONObject song = detailSong != null ? detailSong : rawSong;
            String songName = song.optString("name", rawSong.optString("name", ""));
            String author = artistOf(song);
            if (author.isEmpty()) author = artistOf(rawSong);
            JSONObject album = albumOf(song);
            if (album == null) album = albumOf(rawSong);
            long durationMs = song.optLong("dt", 0L);
            if (durationMs <= 0) durationMs = song.optLong("duration", 0L);
            if (durationMs <= 0) durationMs = rawSong.optLong("dt", rawSong.optLong("duration", 0L));
            if (name.isEmpty()) {
                JSONArray ar = song.optJSONArray("ar");
                if (ar == null) ar = song.optJSONArray("artists");
                if (ar != null && ar.length() > 0) {
                    JSONObject first = ar.optJSONObject(0);
                    if (first != null) name = first.optString("name", "");
                }
            }
            JSONObject privilege = detailSong != null ? detailSong.optJSONObject("privilege")
                    : rawSong.optJSONObject("privilege");
            JSONObject item = new JSONObject();
            item.put("platform", "netease");
            item.put("item_id", sid);
            item.put("id", sid);
            item.put("sha", BiliSource.sha256Hex("netease:" + sid));
            item.put("name", songName);
            item.put("author", author);
            item.put("album", album == null ? "" : album.optString("name", ""));
            long seconds = Math.round(durationMs / 1000f);
            item.put("duration", seconds);
            item.put("duration_seconds", seconds);
            item.put("pic", normalizeCover(album == null ? "" : album.optString("picUrl", "")));
            item.put("artist_id", id);
            // 音质按详情（同时含 h/m/sq/hr 与旧 *Music 字段）判定
            JSONObject qualitySource = detailSong != null ? detailSong : rawSong;
            putQualityFields(item, qualitySource, privilege);
            hot.put(item);
        }
        // 接口都查不到东西：宁可报错，也别返回一个「未知歌手」的空壳页
        if (name.isEmpty() && hot.length() == 0) {
            throw new PluginError(1004, "网易云没有这位歌手的信息（ID：" + id + "）");
        }
        if (total <= 0) total = offset + hot.length();
        boolean hasMore = more || (offset + hot.length() < total);
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("source_id", id);
        out.put("id", id);
        out.put("name", name.isEmpty() ? "未知歌手" : name);
        out.put("avatar", pic);
        out.put("pic", pic);
        out.put("alias", alias);
        out.put("brief_desc", info == null ? "" : info.optString("briefDesc", ""));
        out.put("album_count", info == null ? 0 : info.optInt("albumSize", 0));
        out.put("music_count", info == null ? total : Math.max(info.optInt("musicSize", 0), total));
        out.put("mv_count", info == null ? 0 : info.optInt("mvSize", 0));
        out.put("hot_songs", hot);
        out.put("hot_songs_total", total);
        out.put("hot_songs_offset", offset);
        out.put("hot_songs_limit", limit);
        out.put("song_order", order);
        out.put("has_more", hasMore);
        return out;
    }

    private JSONObject getMv(JSONObject params) throws PluginError, JSONException {
        String id = idOf(params);
        JSONObject data = get("/api/mv/detail", single("id", id));
        JSONObject mv = data.optJSONObject("data");
        if (mv == null) throw new PluginError(1004, "MV 不存在: " + id);
        // 播放地址需要登录态；未登录时只有封面和元信息
        String url = "";
        try {
            JSONObject play = get("/api/song/enhance/player/url/v1",
                    Http.headers("id", id, "level", "standard", "encodeType", "flac"));
            JSONArray list = play.optJSONArray("data");
            if (list != null && list.length() > 0) {
                JSONObject first = list.optJSONObject(0);
                if (first != null) url = first.optString("url", "");
            }
        } catch (PluginError ignored) {
            // 拿不到地址不影响返回元信息
        }
        if (!url.isEmpty()) {
            url = "http://127.0.0.1:" + port + "/media?u=" + BiliSource.base64Url(url) + "&k=video";
        } else {
            throw new PluginError(1021, "网易云 MV 播放地址需要登录（请在设置里粘贴 MUSIC_U Cookie）");
        }
        JSONObject out = new JSONObject();
        out.put("platform", "netease");
        out.put("id", id);
        out.put("item_id", id);
        out.put("sha", BiliSource.sha256Hex("netease:mv:" + id));
        out.put("title", mv.optString("name", ""));
        out.put("artist", mv.optString("artistName", ""));
        out.put("album", "");
        out.put("pic", mv.optString("cover", ""));
        out.put("cover", mv.optString("cover", ""));
        out.put("url", url);
        out.put("location", url);
        out.put("duration", mv.optLong("duration", 0) / 1000);
        out.put("duration_seconds", mv.optLong("duration", 0) / 1000);
        return out;
    }

    private static Map<String, String> single(String key, String value) {
        Map<String, String> query = new HashMap<>();
        query.put(key, value);
        return query;
    }

    // ------------------------------------------------------------ 工具

    private static String idOf(JSONObject params) throws PluginError {
        String id = params.optString("id", "");
        if (id.isEmpty()) id = params.optString("item_id", "");
        if (id.isEmpty()) throw new PluginError(1007, "缺少曲目 id");
        return bareId(id);
    }

    /**
     * 去掉音源前缀："netease:6452" → "6452"。
     *
     * 前端收藏 / 其它音源偶尔会把 source_id 整串当 id 传进来，而网易云对带前缀的 id
     * 只回 {"code":400,"msg":"参数错误"}（HTTP 200，不抛异常）—— 插件若不剥掉就会
     * 拿到空的数据结构，歌手页于是显示成「未知歌手」。
     */
    private static String bareId(String id) {
        int cut = id.indexOf(':');
        if (cut <= 0) return id;
        String head = id.substring(0, cut);
        if (head.matches("[a-zA-Z][a-zA-Z0-9_.-]{0,15}")) return id.substring(cut + 1);
        return id;
    }

    private static String normalizeCover(String url) {
        if (url == null || url.isEmpty()) return "";
        String text = url.trim();
        if (text.startsWith("//")) return "https:" + text;
        if (text.startsWith("http://")) return "https://" + text.substring(7);
        return text;
    }

    private static JSONObject qualityJson(String id) throws JSONException {
        JSONObject spec = new JSONObject();
        String codec = "mp3";
        String label = "标准";
        String level = "low";
        int bitrate = 128;
        int sampleRate = 44100;
        boolean lossless = false;
        switch (id == null ? "" : id) {
            case "hires":
                label = "Hi-Res"; level = "hires"; codec = "flac"; lossless = true;
                bitrate = 1500; sampleRate = 96000;
                break;
            case "lossless":
                label = "无损"; level = "lossless"; codec = "flac"; lossless = true;
                bitrate = 999;
                break;
            case "exhigh":
                label = "极高"; level = "high"; bitrate = 320;
                break;
            case "higher":
                label = "较高"; level = "medium"; bitrate = 192;
                break;
            default:
                break;
        }
        try {
            spec.put("id", id).put("quality_id", id).put("label", label).put("level", level)
                .put("codec", codec).put("lossless", lossless).put("bitrate", bitrate)
                .put("sample_rate", sampleRate).put("channels", 2);
        } catch (Exception ignored) {
            // 忽略
        }
        return spec;
    }
}
