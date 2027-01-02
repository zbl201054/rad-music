package com.radmusic.app.plugin;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.Charset;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * 插件 HTTP 服务（跑在 app 进程内的线程里，只监听 127.0.0.1）。
 *
 * 目的：让 C++ 服务端继续用「HTTP JSON-RPC 调插件」这套既有协议，
 * 而插件实现换成 Java —— 协议没变，服务端零改动。
 *
 * 端点：
 *   GET  /health          探活（宿主启动时 ping）
 *   POST /request         {"op":"search","params":{...}} → {"code":0,"data":{...}}
 *   GET  /media?u=...     媒体流代理（bilibili 音频校验 Referer，必须由这里代转）
 */
final class PluginServer {

    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final int MAX_BODY = 4 * 1024 * 1024;

    private final int port;
    private final Source source;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private volatile boolean running;

    /**
     * 请求处理线程池：连接不再「一连接一线程」地无限新建。
     *
     * 每个 /media 是在线音频的流式代理，一条连接会占住线程直到这一整段音频传完，
     * 所以不能用小固定池（会把并发流和 /request 搜索请求互相堵死）；这里用
     * 0 核心 + 32 上限的弹性池：空闲 30s 自动回收，突发时按需扩到最多 32 条并发。
     * 线程用守护线程，随进程退出；超出上限的新连接直接关闭，返回可预期的快速失败。
     */
    private static final int MAX_WORKERS = 32;
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(
            0, MAX_WORKERS, 30L, TimeUnit.SECONDS,
            new SynchronousQueue<Runnable>(),
            new ThreadFactory() {
                @Override
                public Thread newThread(Runnable runnable) {
                    Thread thread = new Thread(runnable, "plugin-" + source.platform() + "-req");
                    thread.setDaemon(true);
                    return thread;
                }
            });

    PluginServer(int port, Source source) {
        this.port = port;
        this.source = source;
    }

    int port() {
        return port;
    }

    /** 让插件丢掉内存里的 Cookie 缓存（导入用户数据后调用） */
    void reloadCookie() {
        try {
            source.reloadCookie();
        } catch (Throwable ignored) {
            // 插件实现里的异常不影响其他插件
        }
    }

    synchronized void start() throws IOException {
        if (running) return;
        serverSocket = new ServerSocket();
        serverSocket.setReuseAddress(true);
        serverSocket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 16);
        running = true;
        acceptThread = new Thread(new Runnable() {
            @Override
            public void run() {
                acceptLoop();
            }
        }, "plugin-" + source.platform());
        acceptThread.setDaemon(true);
        acceptThread.start();
        Http.log("插件已监听 127.0.0.1:" + port + " (" + source.platform() + ")");
    }

    synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
                // 关闭失败无妨
            }
            serverSocket = null;
        }
        workers.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            try {
                final Socket socket = serverSocket.accept();
                try {
                    workers.execute(new Runnable() {
                        @Override
                        public void run() {
                            handle(socket);
                        }
                    });
                } catch (RejectedExecutionException rejected) {
                    // 并发连接已满：立刻关掉这条连接，别让它继续占 fd
                    Http.log("插件请求线程已满，拒绝连接");
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                        // 忽略
                    }
                }
            } catch (IOException e) {
                if (running) Http.log("accept 失败：" + e.getMessage());
                else break;
            } catch (Throwable t) {
                // 线程池已关闭（服务停止中）等情况不要打崩 accept 线程
                if (!running) break;
                Http.log("accept 异常：" + t);
            }
        }
    }

    private void handle(Socket socket) {
        try {
            socket.setSoTimeout(Http.TIMEOUT);
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream rawOut = new BufferedOutputStream(socket.getOutputStream(), 64 * 1024);

            String head = readHead(in);
            if (head == null || head.isEmpty()) return;

            String[] lines = head.split("\r\n");
            String[] requestLine = lines[0].split(" ");
            if (requestLine.length < 3) return;
            String method = requestLine[0];
            String target = requestLine[1];

            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    headers.put(lines[i].substring(0, colon).trim().toLowerCase(),
                            lines[i].substring(colon + 1).trim());
                }
            }

            String path = target;
            String query = "";
            int question = target.indexOf('?');
            if (question >= 0) {
                path = target.substring(0, question);
                query = target.substring(question + 1);
            }

            if ("/health".equals(path)) {
                JSONObject data = new JSONObject();
                data.put("ok", true);
                data.put("platform", source.platform());
                data.put("version", "java-1.0");
                writeJson(rawOut, 0, "ok", data);
                return;
            }

            if ("/media".equals(path)) {
                handleMedia(rawOut, query, headers);
                return;
            }

            if ("/request".equals(path) && "POST".equalsIgnoreCase(method)) {
                int length = parseInt(headers.get("content-length"), 0);
                byte[] body = readBody(in, length);
                String text = body.length == 0 ? "{}" : new String(body, UTF8);
                JSONObject payload;
                try {
                    payload = new JSONObject(text);
                } catch (Exception e) {
                    writeJson(rawOut, 1007, "请求体不是合法 JSON", null);
                    return;
                }
                String op = payload.optString("op", "");
                JSONObject params = payload.optJSONObject("params");
                if (params == null) params = new JSONObject();
                try {
                    Object result = source.request(op, params);
                    writeJsonRaw(rawOut, 0, "ok", result);
                } catch (Source.PluginError e) {
                    writeJson(rawOut, e.code, e.getMessage(), null);
                } catch (Exception e) {
                    Http.log("处理 " + op + " 失败：" + e);
                    writeJson(rawOut, 1011, "插件内部错误：" + e.getMessage(), null);
                }
                return;
            }

            writeJson(rawOut, 1011, "未知接口: " + path, null);
        } catch (Exception e) {
            Http.log("处理请求异常：" + e);
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
                // 忽略
            }
        }
    }

    // ------------------------------------------------------------ 媒体代理

    private void handleMedia(OutputStream out, String query, Map<String, String> headers) throws IOException {
        Map<String, String> params = parseQuery(query);
        final String kind = params.get("k");
        String encoded = params.get("u");
        if (encoded == null || encoded.isEmpty()) {
            writeText(out, 400, "missing url");
            return;
        }
        String upstream;
        try {
            upstream = new String(android.util.Base64.decode(encoded,
                    android.util.Base64.URL_SAFE | android.util.Base64.NO_PADDING | android.util.Base64.NO_WRAP), UTF8);
        } catch (Exception e) {
            writeText(out, 400, "bad url");
            return;
        }
        // 只允许白名单域名，避免被当成任意代理
        if (!allowedHost(upstream)) {
            writeText(out, 403, "host not allowed");
            return;
        }

        Map<String, String> reqHeaders = Http.headers(
                "User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                // 媒体必须按原字节转发：HttpURLConnection 默认带 gzip 并透明解压，
                // 解压后的长度和上游 Content-Length 对不上，<audio> 会当成流被截断。
                "Accept-Encoding", "identity",
                "Referer", refererFor(upstream));
        String range = headers.get("range");
        if (range != null) reqHeaders.put("Range", range);

        Http.RangeInfo info = new Http.RangeInfo();
        java.net.HttpURLConnection conn;
        try {
            conn = Http.open(upstream, reqHeaders, info);
        } catch (Exception e) {
            writeText(out, 502, "upstream failed: " + e.getMessage());
            return;
        }
        if (info.status >= 400) {
            conn.disconnect();
            writeText(out, 502, "upstream " + info.status);
            return;
        }

        StringBuilder response = new StringBuilder();
        int status = info.status == 206 ? 206 : 200;
        response.append("HTTP/1.1 ").append(status).append(status == 206 ? " Partial Content\r\n" : " OK\r\n");
        response.append("Content-Type: ").append(playableMime(info.contentType, upstream, kind)).append("\r\n");
        if (info.contentLength >= 0) response.append("Content-Length: ").append(info.contentLength).append("\r\n");
        if (info.contentRange != null) response.append("Content-Range: ").append(info.contentRange).append("\r\n");
        response.append("Accept-Ranges: bytes\r\n");
        response.append("Access-Control-Allow-Origin: *\r\n");
        response.append("Connection: close\r\n\r\n");
        out.write(response.toString().getBytes(UTF8));
        try {
            // 边读边写给浏览器：MV / 无损音轨动辄上百 MB，整段读进内存会在手机上 OOM
            Http.drain(conn, out);
        } finally {
            conn.disconnect();
        }
        out.flush();
    }

    /** 取 URL 的主机名（小写）；解析失败返回空串 */
    private static String hostOf(String url) {
        try {
            String host = new java.net.URL(url).getHost();
            return host == null ? "" : host.toLowerCase();
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * 交给浏览器前修正 Content-Type。
     *
     * bilibili 的 *.bilivideo.com 和 *.mcdn.bilivideo.cn 对 .m4s 音频都回 application/octet-stream
     * （只有部分边缘节点回 video/mp4）。Chromium 拿到 octet-stream 直接判「不支持的类型」，
     * play() 抛 NotSupportedError（The element has no supported sources），跟网络完全无关。
     * 按 URL 后缀给出真实类型即可。
     */
    private static String playableMime(String contentType, String url, String kind) {
        String value = contentType == null ? "" : contentType.trim();
        String lower = value.toLowerCase();
        boolean unknown = lower.isEmpty()
                || lower.startsWith("application/octet-stream")
                || lower.startsWith("binary/octet-stream")
                || lower.startsWith("application/unknown");
        if (!unknown) return value;

        boolean video = "video".equalsIgnoreCase(kind);
        String path = url;
        int mark = path.indexOf('?');
        if (mark >= 0) path = path.substring(0, mark);
        path = path.toLowerCase();

        if (path.endsWith(".m4s") || path.endsWith(".mp4") || path.endsWith(".m4a")) {
            return video ? "video/mp4" : "audio/mp4";
        }
        if (video) return "video/mp4";
        if (path.endsWith(".flac")) return "audio/flac";
        if (path.endsWith(".aac")) return "audio/aac";
        if (path.endsWith(".ogg") || path.endsWith(".opus")) return "audio/ogg";
        if (path.endsWith(".wav")) return "audio/wav";
        return "audio/mpeg";
    }

    private static boolean hasSuffix(String host, String suffix) {
        return host.equals(suffix) || host.endsWith("." + suffix);
    }

    private static boolean isBilibiliHost(String host) {
        final String[] suffixes = {
                "bilibili.com", "bilivideo.com", "bilivideo.cn", "bilivideo.net",
                "hdslb.com", "mountaintoys.cn", "szbdyd.com", "akamaized.net",
        };
        for (String suffix : suffixes) {
            if (hasSuffix(host, suffix)) return true;
        }
        return false;
    }

    /**
     * 上游该带哪个 Referer。
     *
     * 不能用 url.contains("bilibili") 判断：B 站的音频 CDN 是 *.bilivideo.com / *.mcdn.bilivideo.cn，
     * 里面根本没有 "bilibili" 这个词，旧逻辑会把网易云的 Referer 发给 B 站 CDN，热门曲目直接 403。
     */
    private static String refererFor(String url) {
        return isBilibiliHost(hostOf(url)) ? "https://www.bilibili.com/" : "https://music.163.com/";
    }

    /**
     * 只允许音源自己的 CDN，避免 /media 被当成任意代理。
     *
     * 必须按「主机名后缀」判断，不能用 url.contains(...)：bilibili 从 2024 年起把音频大量
     * 切到 *.mcdn.bilivideo.cn（PCDN 边缘节点）和 mountaintoys.cn / szbdyd.com 这类合作域，
     * 旧的 contains("bilivideo.com") 一个都不认，播放时整条链只剩 403 host not allowed，
     * 前端 <audio> 于是报 "no supported sources"。
     */
    private static boolean allowedHost(String url) {
        final String host = hostOf(url);
        if (host.isEmpty()) return false;
        if (isBilibiliHost(host)) return true;
        final String[] suffixes = {
                // 网易云
                "126.net", "127.net", "163.com", "music.163.com",
                // 咪咕 / QQ 音乐
                "migu.cn", "migucloud.com", "miguvideo.com", "qq.com",
        };
        for (String suffix : suffixes) {
            if (hasSuffix(host, suffix)) return true;
        }
        return false;
    }

    // ------------------------------------------------------------ HTTP 细节

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int matched = 0;
        while (matched < 4) {
            int ch = in.read();
            if (ch < 0) return null;
            buffer.write(ch);
            if ((matched == 0 || matched == 2) && ch == '\r') matched++;
            else if ((matched == 1 || matched == 3) && ch == '\n') matched++;
            else matched = ch == '\r' ? 1 : 0;
            if (buffer.size() > 64 * 1024) return null;
        }
        String head = new String(buffer.toByteArray(), UTF8);
        return head.substring(0, head.length() - 4);
    }

    private static byte[] readBody(InputStream in, int length) throws IOException {
        if (length <= 0 || length > MAX_BODY) return new byte[0];
        byte[] data = new byte[length];
        int read = 0;
        while (read < length) {
            int got = in.read(data, read, length - read);
            if (got < 0) break;
            read += got;
        }
        return data;
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) return map;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            try {
                map.put(java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                        java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
            } catch (Exception ignored) {
                // 跳过坏参数
            }
        }
        return map;
    }

    private static int parseInt(String text, int fallback) {
        if (text == null) return fallback;
        try {
            return Integer.parseInt(text.trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private static void writeJson(OutputStream out, int code, String message, JSONObject data) throws IOException {
        writeJsonRaw(out, code, message, data);
    }

    private static void writeJsonRaw(OutputStream out, int code, String message, Object data) throws IOException {
        JSONObject body = new JSONObject();
        try {
            body.put("code", code);
            body.put("message", message);
            if (data != null) body.put("data", data);
        } catch (Exception ignored) {
            // 忽略
        }
        byte[] bytes = body.toString().getBytes(UTF8);
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 200 OK\r\n");
        head.append("Content-Type: application/json; charset=utf-8\r\n");
        head.append("Content-Length: ").append(bytes.length).append("\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(UTF8));
        out.write(bytes);
        out.flush();
    }

    private static void writeText(OutputStream out, int status, String text) throws IOException {
        byte[] bytes = text.getBytes(UTF8);
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(" Error\r\n");
        head.append("Content-Type: text/plain; charset=utf-8\r\n");
        head.append("Content-Length: ").append(bytes.length).append("\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(UTF8));
        out.write(bytes);
        out.flush();
    }
}
