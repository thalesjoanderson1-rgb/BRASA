package com.nyx.nova;

import android.util.Base64;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.Cookie;
import okhttp3.CookieJar;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Proxy de mídia dentro do próprio app (127.0.0.1).
 * Substitui o server.mjs: resolve headers/referer/cookies que os sites exigem.
 *
 * rotas:
 *   /ping
 *   /hls/{uuid}/{...}      -> choramais.com (HLS do xv)
 *   /mp4?p={pagina}        -> resolve a página e faz stream do mp4
 *   /px/{host}/{arquivo}   -> hosts com hotlink (referer por host)
 *   /vazouxx/{...}         -> vazouxx.com com referer do xamadores
 */
public class LocalProxy {

    private static final String TAG = "BRASA";
    public static final int[] PORTS = {8791, 8792, 8793, 8794, 8795};

    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    private static final String XV_SITE = "https://xvideosputaria.com/";
    private static final String HLS_UPSTREAM = "https://choramais.com/hls";

    private static final Pattern UUID_RE = Pattern.compile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", Pattern.CASE_INSENSITIVE);
    private static final Pattern SAFE_SEG = Pattern.compile("^[A-Za-z0-9._-]+$");
    private static final Pattern SAFE_PATH = Pattern.compile("^[A-Za-z0-9._\\-/]+$");
    private static final Pattern PAGE_URL = Pattern.compile("^https://(clubeadulto\\.net|tubepussy\\.org|xvideosonly\\.com|www\\.mixputaria\\.com)/[^\\s]+$");

    private static final java.util.Set<String> LF_HOSTS = new java.util.HashSet<>(java.util.Arrays.asList(
        "vazadosporno.com", "famosasnuas.net", "www.famosasnuas.net", "xvideospacks.com",
        "putariaxvideos.com", "eromeporn.com", "hotperisvideo.com", "vazounudes.com",
        "mulherpelada.blog", "mixputaria.com", "www.mixputaria.com", "xamadores.com",
        "www.xsafadas.net", "xsafadas.net", "pornobengala.com", "www.pornobengala.com",
        "fansporno.com", "www.fansporno.com",
        "xvideosputaria.com", "clubeadulto.net", "buceteiro.com", "playernc.com",
        "tubepussy.org", "xvideosonly.com", "cdnv1.pornobengala.com", "vazounudes.net"
    ));

    private static final Map<String, String> PX_HOSTS = new HashMap<>();

    static {
        PX_HOSTS.put("videos.xsafadas.net", "https://www.xsafadas.net/");
        PX_HOSTS.put("videos.mixputaria.com", "https://www.mixputaria.com/");
        PX_HOSTS.put("vazouxx.com", "https://xamadores.com/");
        PX_HOSTS.put("www.vazouxx.com", "https://xamadores.com/");
        PX_HOSTS.put("premium.playernc.com", "https://playernc.com/");
        PX_HOSTS.put("cdn1.xvideospacks.com", "https://xvideospacks.com/");
    }

    private ServerSocket server;
    private int port;
    private final ExecutorService pool = Executors.newCachedThreadPool();

    private final Map<String, List<Cookie>> cookieJar = new ConcurrentHashMap<>();

    private final OkHttpClient http = new OkHttpClient.Builder()
        .cookieJar(new CookieJar() {
            @Override
            public void saveFromResponse(HttpUrl url, List<Cookie> cookies) {
                cookieJar.put(url.host(), new ArrayList<>(cookies));
            }

            @Override
            public List<Cookie> loadForRequest(HttpUrl url) {
                List<Cookie> list = cookieJar.get(url.host());
                return list != null ? list : new ArrayList<Cookie>();
            }
        })
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(40, TimeUnit.SECONDS)
        .writeTimeout(40, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();

    private final OkHttpClient httpNoRedirect = http.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build();

    private final Map<String, Slot> tokenCache = new ConcurrentHashMap<>();
    private static final long TOKEN_TTL = 10 * 60 * 1000L;

    /* fansporno: shortId -> m3u8 base assinada (hls/480p|720p|1080p) */
    private final Map<String, Slot> fpCache = new ConcurrentHashMap<>();
    private static final long FP_TTL = 6 * 60 * 1000L;
    private static final Pattern FP_SHORT = Pattern.compile("^[A-Za-z0-9]{4,12}$");
    private static final Pattern FP_TOKEN = Pattern.compile("\"token\"\\s*:\\s*\"([^\"]+)\"");
    private static final Pattern FP_URL = Pattern.compile("\"url\"\\s*:\\s*\"(https?:[^\"]+)\"");

    private static class Slot {
        String url;
        long ts;
    }

    public int getPort() {
        return port;
    }

    public void start() {
        for (int candidate : PORTS) {
            try {
                server = new ServerSocket(candidate, 50, InetAddress.getByName("127.0.0.1"));
                port = candidate;
                break;
            } catch (Exception e) {
                Log.w(TAG, "porta " + candidate + " ocupada");
            }
        }
        if (server == null) {
            Log.e(TAG, "proxy local não subiu");
            return;
        }

        Log.i(TAG, "proxy local em 127.0.0.1:" + port);

        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                while (!server.isClosed()) {
                    try {
                        final Socket s = server.accept();
                        pool.execute(new Runnable() {
                            @Override
                            public void run() {
                                handle(s);
                            }
                        });
                    } catch (Exception e) {
                        if (!server.isClosed()) Log.w(TAG, "accept: " + e.getMessage());
                    }
                }
            }
        }, "brasa-proxy-accept");
        t.setDaemon(true);
        t.start();
    }

    /* ---------------- http local ---------------- */

    private void handle(Socket s) {
        try {
            s.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();

            String head = readHead(in);
            if (head == null || head.isEmpty()) return;

            String[] lines = head.split("\r\n");
            String[] first = lines[0].split(" ");
            if (first.length < 2) return;

            String method = first[0].toUpperCase(Locale.ROOT);
            String target = first[1];

            Map<String, String> reqHeaders = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c > 0) {
                    reqHeaders.put(lines[i].substring(0, c).trim().toLowerCase(Locale.ROOT), lines[i].substring(c + 1).trim());
                }
            }

            if (method.equals("OPTIONS")) {
                writeEmpty(out, 204, "No Content", "text/plain", null, null);
                return;
            }

            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }

            String range = reqHeaders.get("range");
            boolean isHead = method.equals("HEAD");

            if (path.equals("/ping")) {
                byte[] body = "{\"app\":\"brasa\",\"local\":true}".getBytes(StandardCharsets.UTF_8);
                out.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
                    + "Access-Control-Allow-Origin: *\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
                if (!isHead) out.write(body);
                out.flush();
                return;
            }

            if (path.startsWith("/hls/")) {
                String rest = path.substring("/hls/".length());
                int slash = rest.indexOf('/');
                if (slash <= 0) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
                String uuid = rest.substring(0, slash);
                String tail = rest.substring(slash + 1);
                if (!UUID_RE.matcher(uuid).matches() || tail.isEmpty() || !SAFE_PATH.matcher(tail).matches()) {
                    writeEmpty(out, 400, "Bad Request", "text/plain", null, null);
                    return;
                }
                Map<String, String> h = new HashMap<>();
                h.put("user-agent", UA);
                h.put("referer", XV_SITE);
                h.put("origin", "https://xxx.choramais.com");
                streamUpstream(out, HLS_UPSTREAM + "/" + uuid + "/" + tail, h, range, isHead, null, false);
                return;
            }

            if (path.startsWith("/vazouxx/")) {
                String rest = path.substring("/vazouxx/".length());
                if (rest.isEmpty() || !SAFE_PATH.matcher(rest).matches()) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
                Map<String, String> h = new HashMap<>();
                h.put("user-agent", UA);
                h.put("referer", "https://xamadores.com/");
                h.put("origin", "https://xamadores.com");
                streamUpstream(out, "https://vazouxx.com/" + rest, h, range, isHead, null, false);
                return;
            }

            if (path.startsWith("/px/")) {
                String rest = path.substring("/px/".length());
                int slash = rest.indexOf('/');
                if (slash <= 0) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
                String host = rest.substring(0, slash);
                String file = rest.substring(slash + 1);
                String referer = PX_HOSTS.get(host);
                if (referer == null || !SAFE_PATH.matcher(file).matches()) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
                Map<String, String> h = new HashMap<>();
                h.put("user-agent", UA);
                h.put("referer", referer);
                h.put("origin", referer.replaceAll("/$", ""));
                streamUpstream(out, "https://" + host + "/" + file, h, range, isHead, null, false);
                return;
            }

            if (path.startsWith("/fp/")) {
                fpRoute(out, path, query, range, isHead);
                return;
            }

            if (path.equals("/lf")) {
                lfRoute(out, query, range, isHead);
                return;
            }

            /* buceteiro: resolve o player playernc (301 -> mp4 em premium.playernc.com) sem redirecionar */
            if (path.equals("/bcurl")) {
                bcurlRoute(out, query, isHead);
                return;
            }

            if (path.equals("/mp4")) {
                String pageUrl = queryParam(query, "p");
                if (pageUrl == null || !PAGE_URL.matcher(pageUrl).matches()) {
                    writeEmpty(out, 400, "Bad Request", "text/plain", null, null);
                    return;
                }
                proxyMp4(out, pageUrl, range, isHead);
                return;
            }

            writeEmpty(out, 404, "Not Found", "text/plain", null, null);
        } catch (Exception e) {
            Log.w(TAG, "proxy: " + e);
        } finally {
            try { s.close(); } catch (Exception ignored) { }
        }
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int state = 0;
        int c;
        int max = 64 * 1024;
        while ((c = in.read()) >= 0) {
            buf.write(c);
            if (buf.size() > max) break;
            if ((state == 0 || state == 2) && c == '\r') state++;
            else if ((state == 1 || state == 3) && c == '\n') state++;
            else state = 0;
            if (state == 4) break;
        }
        return buf.size() == 0 ? null : new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static String queryParam(String query, String name) {
        if (query == null || query.isEmpty()) return null;
        for (String part : query.split("&")) {
            int eq = part.indexOf('=');
            String k = eq >= 0 ? part.substring(0, eq) : part;
            String v = eq >= 0 ? part.substring(eq + 1) : "";
            if (k.equals(name)) {
                try { return URLDecoder.decode(v, "UTF-8"); } catch (Exception e) { return v; }
            }
        }
        return null;
    }

    /* ---------------- /mp4 ---------------- */

    private void proxyMp4(OutputStream out, String pageUrl, String range, boolean isHead) throws IOException {
        HttpUrl purl = HttpUrl.parse(pageUrl);
        if (purl == null) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }

        String host = purl.host();
        boolean cookieHost = host.endsWith("xvideosonly.com") || host.endsWith("tubepussy.org");

        String target = resolvePage(pageUrl);
        if (target == null) { writeEmpty(out, 404, "Not Found", "text/plain", null, null); return; }

        Response up = fetchMedia(target, pageUrl, host, cookieHost, range);
        if (up != null && (up.code() == 403 || up.code() == 404 || up.code() == 410)) {
            up.close();
            tokenCache.remove(pageUrl);
            target = resolvePage(pageUrl);
            if (target == null) { writeEmpty(out, 404, "Not Found", "text/plain", null, null); return; }
            up = fetchMedia(target, pageUrl, host, cookieHost, range);
        }

        if (up == null) { writeEmpty(out, 502, "Bad Gateway", "text/plain", null, null); return; }
        if (!up.isSuccessful() && up.code() != 206) {
            int code = up.code();
            up.close();
            writeEmpty(out, code > 0 ? code : 502, "Upstream", "text/plain", null, null);
            return;
        }

        writeStream(out, up, "video/mp4", isHead);
    }

    private String resolvePage(String pageUrl) {
        Slot hit = tokenCache.get(pageUrl);
        if (hit != null && System.currentTimeMillis() - hit.ts < TOKEN_TTL) return hit.url;

        try {
            HttpUrl u = HttpUrl.parse(pageUrl);
            if (u == null) return null;
            String origin = u.scheme() + "://" + u.host() + "/";
            String ua = u.host().endsWith("tubepussy.org") ? "Mozilla/5.0 Chrome/126.0" : UA;

            Request req = new Request.Builder()
                .url(pageUrl)
                .header("user-agent", ua)
                .header("referer", origin)
                .header("accept-language", "pt-BR,pt;q=0.9,en;q=0.8")
                .build();

            Response r = http.newCall(req).execute();
            try {
                if (!r.isSuccessful()) return null;
                ResponseBody body = r.body();
                if (body == null) return null;
                String html = body.string();
                String url = extractVideoUrl(html);
                if (url == null) return null;
                Slot s = new Slot();
                s.url = url;
                s.ts = System.currentTimeMillis();
                tokenCache.put(pageUrl, s);
                return url;
            } finally {
                r.close();
            }
        } catch (Exception e) {
            Log.w(TAG, "resolve page: " + e.getMessage());
            return null;
        }
    }

    private Response fetchMedia(String target, String pageUrl, String host, boolean cookieHost, String range) {
        try {
            String origin = "https://" + host + "/";
            Request.Builder b = new Request.Builder()
                .url(target)
                .header("user-agent", UA)
                .header("referer", cookieHost ? pageUrl : origin)
                .header("accept", "*/*")
                .header("accept-language", "pt-BR,pt;q=0.9,en;q=0.8");
            if (range != null && !range.isEmpty()) b.header("range", range);
            return http.newCall(b.build()).execute();
        } catch (Exception e) {
            Log.w(TAG, "media: " + e.getMessage());
            return null;
        }
    }

    private static final Pattern P_VIDEO_URL = Pattern.compile("video_url\\s*:\\s*['\"]([^'\"]+\\.mp4[^'\"]*)['\"]");
    private static final Pattern P_CONTENT_URL = Pattern.compile("\"contentUrl\"\\s*:\\s*\"([^\"]+\\.mp4[^\"]*)\"");
    private static final Pattern P_GET_FILE = Pattern.compile("https://[a-z0-9.-]+/get_file/[^\"'\\s<>\\\\]+");

    static String extractVideoUrl(String html) {
        String flat = html == null ? "" : html.replace("\\/", "/");

        Matcher m = P_VIDEO_URL.matcher(flat);
        if (m.find()) return m.group(1);

        m = P_CONTENT_URL.matcher(flat);
        if (m.find()) return m.group(1);

        List<String> urls = new ArrayList<>();
        m = P_GET_FILE.matcher(flat);
        while (m.find()) {
            String u = m.group(0);
            if (u.contains("_preview") || u.contains("_vpreview") || u.contains("download=true") || !u.contains(".mp4")) continue;
            if (!urls.contains(u)) urls.add(u);
        }
        String best = null;
        for (String u : urls) if (best == null || u.length() > best.length()) best = u;
        return best;
    }

    /* ---------------- live update (/lf?u=url) ----------------
       o app consulta as APIs dos sites pelo proxy local (sem CORS/referer)
       só hosts da lista branca; GET; repassa status e corpo.
     */

    private void lfRoute(OutputStream out, String query, String range, boolean isHead) throws IOException {
        String target = queryParam(query, "u");
        if (target == null || target.isEmpty()) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
        HttpUrl u = HttpUrl.parse(target);
        if (u == null || !(u.scheme().equals("https") || u.scheme().equals("http")) || !LF_HOSTS.contains(u.host())) {
            writeEmpty(out, 400, "Bad Request", "text/plain", null, null);
            return;
        }
        String ref = u.host().equals("famosasnuas.net") || u.host().equals("www.famosasnuas.net")
            ? "https://www.famosasnuas.net/"
            : u.scheme() + "://" + u.host() + "/";
        Map<String, String> h = new HashMap<>();
        h.put("user-agent", UA);
        h.put("referer", ref);
        h.put("accept", "*/*");
        h.put("accept-language", "pt-BR,pt;q=0.9,en;q=0.8");
        streamUpstream(out, target, h, range, isHead, "application/octet-stream", false);
    }

    private void bcurlRoute(OutputStream out, String query, boolean isHead) throws IOException {
        String uuid = queryParam(query, "uuid");
        if (uuid == null || !uuid.matches("^[0-9a-fA-F-]{36}$")) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
        String loc = "";
        int code = 0;
        try {
            Request req = new Request.Builder().url("https://playernc.com/player/video.php?uuid=" + uuid)
                .header("user-agent", UA).header("referer", "https://playernc.com/").header("accept", "*/*").build();
            Response up = httpNoRedirect.newCall(req).execute();
            try {
                code = up.code();
                String h = up.header("Location");
                if (h != null) loc = h;
            } finally { up.close(); }
        } catch (Exception e) {
            writeEmpty(out, 502, "Bad Gateway", "text/plain", null, null);
            return;
        }
        String json = "{\"code\":" + code + ",\"loc\":\"" + loc.replace("\\", "\\\\").replace("\"", "\\\"") + "\"}";
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String h = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
            + "Access-Control-Allow-Origin: *\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.ISO_8859_1));
        if (!isHead) out.write(body);
        out.flush();
    }

    /* ---------------- fansporno (/fp/{shortId}/index.m3u8) ----------------
       o token do player é resolvido aqui no aparelho: POST /videos/playback
       devolve um m3u8 assinado (h=, e=, ip= do próprio celular). o m3u8 é
       reescrito para os segmentos passarem por /fp/{id}/s?u=...
     */

    private String resolveFpPlaylist(String shortId) {
        Slot hit = fpCache.get(shortId);
        if (hit != null && System.currentTimeMillis() - hit.ts < FP_TTL) return hit.url;

        try {
            String embed = "https://fansporno.com/videos/" + shortId + "/embed";
            Request req = new Request.Builder().url(embed)
                .header("user-agent", UA)
                .header("referer", "https://fansporno.com/")
                .header("accept", "text/html,*/*")
                .build();
            String html;
            Response r = http.newCall(req).execute();
            try {
                if (!r.isSuccessful()) return null;
                ResponseBody b = r.body();
                if (b == null) return null;
                html = b.string();
            } finally {
                r.close();
            }

            Matcher tm = FP_TOKEN.matcher(html);
            if (!tm.find()) return null;
            String token = tm.group(1);

            String body = "{\"token\":\"" + token + "\"}";
            Request preq = new Request.Builder().url("https://fansporno.com/videos/playback")
                .header("user-agent", UA)
                .header("referer", embed)
                .header("origin", "https://fansporno.com")
                .header("accept", "application/json")
                .header("x-requested-with", "XMLHttpRequest")
                .post(RequestBody.create(body, MediaType.parse("application/json")))
                .build();
            String json;
            Response pr = http.newCall(preq).execute();
            try {
                if (!pr.isSuccessful()) return null;
                ResponseBody b = pr.body();
                if (b == null) return null;
                json = b.string();
            } finally {
                pr.close();
            }

            Matcher um = FP_URL.matcher(json);
            if (!um.find()) return null;
            String url = um.group(1).replace("\\/", "/");

            /* tenta a melhor qualidade disponível */
            String best = url;
            if (url.contains("/480p/")) {
                for (String q : new String[]{"1080p", "720p"}) {
                    String cand = url.replace("/480p/", "/" + q + "/");
                    if (fpPlaylistOk(cand)) { best = cand; break; }
                }
            }

            Slot s = new Slot();
            s.url = best;
            s.ts = System.currentTimeMillis();
            fpCache.put(shortId, s);
            return best;
        } catch (Exception e) {
            Log.w(TAG, "fp resolve: " + e.getMessage());
            return null;
        }
    }

    private boolean fpPlaylistOk(String url) {
        try {
            Request req = new Request.Builder().url(url)
                .header("user-agent", UA)
                .header("referer", "https://fansporno.com/")
                .build();
            Response r = http.newCall(req).execute();
            try {
                if (!r.isSuccessful()) return false;
                ResponseBody b = r.body();
                return b != null && b.string().startsWith("#EXTM3U");
            } finally {
                r.close();
            }
        } catch (Exception e) {
            return false;
        }
    }

    private void fpRoute(OutputStream out, String path, String query, String range, boolean isHead) throws IOException {
        String rest = path.substring("/fp/".length());
        int slash = rest.indexOf('/');
        if (slash <= 0) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
        String shortId = rest.substring(0, slash);
        String tail = rest.substring(slash + 1);
        if (!FP_SHORT.matcher(shortId).matches()) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }

        if (tail.equals("index.m3u8")) {
            String signed = resolveFpPlaylist(shortId);
            if (signed == null) { writeEmpty(out, 502, "Bad Gateway", "text/plain", null, null); return; }

            Response up = null;
            String baseDir = "";
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    Request req = new Request.Builder().url(signed)
                        .header("user-agent", UA)
                        .header("referer", "https://fansporno.com/")
                        .build();
                    up = http.newCall(req).execute();
                    if (up.isSuccessful()) break;
                    up.close();
                    up = null;
                } catch (Exception e) {
                    up = null;
                }
                fpCache.remove(shortId);
                signed = resolveFpPlaylist(shortId);
                if (signed == null) break;
            }
            if (up == null || signed == null) { writeEmpty(out, 502, "Bad Gateway", "text/plain", null, null); return; }

            baseDir = signed.substring(0, signed.lastIndexOf('/') + 1);

            String pl;
            try {
                ResponseBody b = up.body();
                pl = b == null ? "" : b.string();
            } finally {
                up.close();
            }

            StringBuilder sb = new StringBuilder();
            for (String line : pl.split("\n")) {
                String l = line.trim();
                if (l.isEmpty()) continue;
                if (l.startsWith("#")) { sb.append(l).append("\n"); continue; }
                String abs;
                if (l.startsWith("http://") || l.startsWith("https://")) abs = l;
                else if (l.startsWith("/")) abs = "https://kore.fansporno.com" + l;
                else abs = baseDir + l;
                String enc = Base64.encodeToString(abs.getBytes(StandardCharsets.UTF_8), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
                sb.append("/fp/").append(shortId).append("/s?u=").append(enc).append("\n");
            }

            byte[] body = sb.toString().getBytes(StandardCharsets.UTF_8);
            String h = "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\n"
                + "Cache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n"
                + "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
            out.write(h.getBytes(StandardCharsets.ISO_8859_1));
            if (!isHead) out.write(body);
            out.flush();
            return;
        }

        if (tail.equals("s")) {
            String enc = queryParam(query, "u");
            if (enc == null || enc.isEmpty()) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }
            String abs;
            try {
                byte[] raw = Base64.decode(enc, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
                abs = new String(raw, StandardCharsets.UTF_8);
            } catch (Exception e) { writeEmpty(out, 400, "Bad Request", "text/plain", null, null); return; }

            HttpUrl u = HttpUrl.parse(abs);
            if (u == null || !u.host().endsWith("fansporno.com") || !u.encodedPath().startsWith("/media/")) {
                writeEmpty(out, 400, "Bad Request", "text/plain", null, null);
                return;
            }
            Map<String, String> h = new HashMap<>();
            h.put("user-agent", UA);
            h.put("referer", "https://fansporno.com/");
            streamUpstream(out, abs, h, range, isHead, "video/mp2t", false);
            return;
        }

        writeEmpty(out, 404, "Not Found", "text/plain", null, null);
    }

    /* ---------------- upstream ----------------

       streamUpstream: chamada direta (hls/vazouxx/px)
       proxyMp4:       já tem Response em mãos
     */

    private void streamUpstream(OutputStream out, String targetUrl, Map<String, String> headers, String range, boolean isHead, String fallbackType, boolean unused) throws IOException {
        try {
            Request.Builder b = new Request.Builder().url(targetUrl).header("accept", "*/*");
            for (Map.Entry<String, String> e : headers.entrySet()) b.header(e.getKey(), e.getValue());
            if (range != null && !range.isEmpty()) b.header("range", range);

            Response up = http.newCall(b.build()).execute();
            if (!up.isSuccessful() && up.code() != 206) {
                int code = up.code();
                up.close();
                writeEmpty(out, code > 0 ? code : 502, "Upstream", "text/plain", null, null);
                return;
            }
            writeStream(out, up, fallbackType, isHead);
        } catch (Exception e) {
            Log.w(TAG, "upstream: " + e.getMessage());
            writeEmpty(out, 502, "Bad Gateway", "text/plain", null, null);
        }
    }

    private void writeStream(OutputStream out, Response up, String fallbackType, boolean isHead) throws IOException {
        ResponseBody body = up.body();
        try {
            String type = up.header("Content-Type");
            if (type == null || type.isEmpty()) type = fallbackType != null ? fallbackType : "application/octet-stream";
            if (fallbackType != null && !type.startsWith("video") && !type.contains("mpegurl") && !type.contains("octet-stream")) {
                type = type;
            }

            String len = up.header("Content-Length");
            String crange = up.header("Content-Range");

            StringBuilder h = new StringBuilder();
            h.append("HTTP/1.1 ").append(up.code()).append(" ").append(statusText(up.code())).append("\r\n");
            h.append("Content-Type: ").append(type).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            h.append("Cache-Control: no-store\r\n");
            h.append("Access-Control-Allow-Origin: *\r\n");
            h.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
            if (crange != null) h.append("Content-Range: ").append(crange).append("\r\n");

            boolean chunked = (len == null);
            if (!chunked) h.append("Content-Length: ").append(len).append("\r\n");
            else h.append("Transfer-Encoding: chunked\r\n");
            h.append("Connection: close\r\n\r\n");
            out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));

            if (isHead || body == null) { out.flush(); return; }

            InputStream in = body.byteStream();
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n == 0) continue;
                if (chunked) {
                    out.write((Integer.toHexString(n) + "\r\n").getBytes(StandardCharsets.ISO_8859_1));
                    out.write(buf, 0, n);
                    out.write("\r\n".getBytes(StandardCharsets.ISO_8859_1));
                } else {
                    out.write(buf, 0, n);
                }
                out.flush();
            }
            if (chunked) {
                out.write("0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                out.flush();
            }
        } finally {
            try { up.close(); } catch (Exception ignored) { }
        }
    }

    private void writeEmpty(OutputStream out, int code, String reason, String type, String extra, String unused) throws IOException {
        String h = "HTTP/1.1 " + code + " " + reason + "\r\n"
            + "Content-Type: " + type + "\r\n"
            + "Content-Length: 0\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Access-Control-Allow-Headers: *\r\n"
            + "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static String statusText(int code) {
        switch (code) {
            case 200: return "OK";
            case 206: return "Partial Content";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 304: return "Not Modified";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 410: return "Gone";
            case 416: return "Range Not Satisfiable";
            case 502: return "Bad Gateway";
            case 503: return "Service Unavailable";
            default: return "OK";
        }
    }
}
