package org.glassmail.local;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The GlassMail API (same as the computer server) on 127.0.0.1:8788 for the glasses page,
 * plus a small contacts page for a phone on the same Wi-Fi, protected by a PIN that only
 * the glasses screen shows.
 */
final class Server {
    static final int PORT = 8788;
    static final String VERSION = "0.3.0-local";
    private static final String TAG = "GlassMail";
    private static final long DRAFT_TTL = 15 * 60 * 1000L;
    private static final int SENDS_PER_HOUR = 30;

    private final Store store;
    private final ExecutorService pool = Executors.newFixedThreadPool(6);
    private ServerSocket socket;
    private int wrongPins;
    private final Map<String, Draft> drafts = Collections.synchronizedMap(new HashMap<String, Draft>());
    private final ArrayDeque<Long> sends = new ArrayDeque<>();

    private static final class Draft {
        String contact, to, subject, body, text;
        long created;
        boolean used;
    }

    private static final class HttpError extends Exception {
        final int status; final String code;
        HttpError(int status, String code, String message) { super(message); this.status = status; this.code = code; }
    }

    Server(Context context) { store = Store.get(context); }

    synchronized void start() throws java.io.IOException {
        if (socket != null) return;
        socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new java.net.InetSocketAddress(PORT), 50);
        Thread t = new Thread(() -> {
            while (!socket.isClosed()) {
                try {
                    final Socket c = socket.accept();
                    pool.execute(() -> handle(c));
                } catch (java.io.IOException e) {
                    if (!socket.isClosed()) Log.w(TAG, "accept failed");
                }
            }
        }, "glassmail-http");
        t.setDaemon(true);
        t.start();
        Log.i(TAG, "listening on " + PORT);
    }

    // ---- HTTP plumbing ---------------------------------------------------------
    private void handle(Socket c) {
        try (Socket s = c) {
            s.setSoTimeout(20000);
            InputStream in = s.getInputStream();
            String head = readHead(in);
            if (head == null) return;
            String[] lines = head.split("\r\n");
            String[] first = lines[0].split(" ");
            if (first.length < 2) return;
            String method = first[0], target = first[1];
            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int k = lines[i].indexOf(':');
                if (k > 0) headers.put(lines[i].substring(0, k).trim().toLowerCase(java.util.Locale.ROOT), lines[i].substring(k + 1).trim());
            }
            int length = 0;
            try { length = Integer.parseInt(headers.containsKey("content-length") ? headers.get("content-length") : "0"); } catch (NumberFormatException ignored) { length = -1; }
            OutputStream out = s.getOutputStream();
            if (length < 0 || length > 1_000_000) { json(out, 400, err("bad_length", "请求太大或格式不对")); return; }
            byte[] body = readBody(in, length);
            String path = target.contains("?") ? target.substring(0, target.indexOf('?')) : target;
            boolean remote = !s.getInetAddress().isLoopbackAddress();
            route(out, method, path, headers, body, remote);
        } catch (Exception e) {
            Log.w(TAG, "request failed: " + e.getClass().getSimpleName());
        }
    }

    private static String readHead(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int prev3 = 0, b;
        while ((b = in.read()) >= 0) {
            buf.write(b);
            prev3 = ((prev3 << 8) | b);
            if ((prev3 & 0xFFFFFFFF) == 0x0D0A0D0A) return new String(buf.toByteArray(), StandardCharsets.UTF_8);
            if (buf.size() > 16384) return null;
        }
        return null;
    }

    private static byte[] readBody(InputStream in, int length) throws java.io.IOException {
        byte[] data = new byte[length];
        int off = 0;
        while (off < length) {
            int n = in.read(data, off, length - off);
            if (n < 0) break;
            off += n;
        }
        return data;
    }

    private static void send(OutputStream out, int status, String type, byte[] body) throws java.io.IOException {
        String reason = status == 200 ? "OK" : status == 204 ? "No Content" : "Error";
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Headers: Authorization, Content-Type\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static void json(OutputStream out, int status, JSONObject body) throws java.io.IOException {
        send(out, status, "application/json; charset=utf-8", body.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static JSONObject err(String code, String message) {
        try { return new JSONObject().put("error", code).put("message", message); } catch (Exception e) { return new JSONObject(); }
    }

    // ---- routes -----------------------------------------------------------------
    private void route(OutputStream out, String method, String path, Map<String, String> headers, byte[] body, boolean remote) throws java.io.IOException {
        try {
            if (method.equals("OPTIONS")) { send(out, 204, "text/plain", new byte[0]); return; }
            if (path.equals("/m") || path.equals("/m/")) { phonePage(out, method, body); return; }
            if (path.equals("/setup")) {
                if (remote) throw new HttpError(403, "forbidden", "只能在电脑上通过 USB 设置");
                json(out, 200, setup(parse(body)));
                return;
            }
            if (!path.startsWith("/api/")) throw new HttpError(404, "not_found", "没有这个接口");
            String auth = headers.containsKey("authorization") ? headers.get("authorization") : "";
            String token = store.get("token");
            if (token.isEmpty() || !auth.startsWith("Bearer ") || !Store.same(auth.substring(7), token)) {
                throw new HttpError(401, "unauthorized", "眼镜没有授权，请在电脑上重新运行设置");
            }
            if (method.equals("GET") && path.equals("/api/health")) {
                json(out, 200, new JSONObject().put("ok", true).put("version", VERSION).put("device", "glasses")
                        .put("local", true).put("configured", store.configured()).put("dry_run", false)
                        .put("demo_drafter", false).put("server_asr", false).put("telegram", false));
                return;
            }
            if (method.equals("GET") && path.equals("/api/contacts")) {
                json(out, 200, new JSONObject().put("contacts", new JSONArray(store.names())));
                return;
            }
            if (method.equals("GET") && path.equals("/api/phone")) {
                String ip = wifiAddress();
                json(out, 200, new JSONObject().put("url", ip == null ? "" : "http://" + ip + ":" + PORT + "/m").put("pin", store.phonePin()));
                return;
            }
            if (!method.equals("POST")) throw new HttpError(405, "method", "方法不对");
            JSONObject data = parse(body);
            if (path.equals("/api/draft")) { json(out, 200, draft(data)); return; }
            if (path.equals("/api/send")) { json(out, 200, sendDraft(data)); return; }
            if (path.equals("/api/cancel")) {
                Draft d = drafts.get(data.optString("draft_id"));
                if (d != null) d.used = true;
                json(out, 200, new JSONObject().put("cancelled", true));
                return;
            }
            throw new HttpError(404, "not_found", "没有这个接口");
        } catch (HttpError e) {
            json(out, e.status, err(e.code, e.getMessage()));
        } catch (Exception e) {
            Log.w(TAG, "route failed: " + e.getClass().getSimpleName());
            json(out, 500, err("internal", "眼镜上的 GlassMail 出错了"));
        }
    }

    private static JSONObject parse(byte[] body) throws HttpError {
        try {
            Object v = new org.json.JSONTokener(new String(body, StandardCharsets.UTF_8).isEmpty() ? "{}" : new String(body, StandardCharsets.UTF_8)).nextValue();
            if (v instanceof JSONObject) return (JSONObject) v;
        } catch (Exception ignored) { /* fall through */ }
        throw new HttpError(400, "bad_json", "请求格式不对");
    }

    private JSONObject setup(JSONObject in) throws Exception {
        if (!store.takeSetupNonce(in.optString("nonce"))) throw new HttpError(403, "bad_nonce", "设置码不对或已过期，请重新运行设置脚本");
        try {
            store.applySetup(in);
        } catch (IllegalArgumentException e) {
            throw new HttpError(400, "bad_setup", e.getMessage());
        }
        JSONObject checks = new JSONObject();
        try { Mailer.send(store, null, null, null, null); checks.put("mail", "ok"); } catch (Exception e) { checks.put("mail", e.getMessage()); }
        try { Drafter.check(store); checks.put("ai", "ok"); } catch (Exception e) { checks.put("ai", e.getMessage()); }
        return new JSONObject().put("token", store.get("token")).put("checks", checks)
                .put("contacts", new JSONArray(store.names()));
    }

    private JSONObject draft(JSONObject data) throws Exception {
        if (!store.configured()) throw new HttpError(503, "not_configured", "还没设置邮箱和 AI，请在电脑上运行设置");
        String text = data.optString("text", "").trim();
        if (data.has("pcm_base64") && text.isEmpty()) throw new HttpError(400, "no_server_asr", "眼镜自带的语音识别用不了，本地版不能识别录音");
        if (text.isEmpty()) throw new HttpError(400, "empty", "没有内容");
        if (text.length() > 1000) text = text.substring(0, 1000);
        String picked = null;
        if (data.has("contact") && !data.isNull("contact")) {
            Object c = data.opt("contact");
            if (!(c instanceof String) || store.mailOf((String) c) == null) throw new HttpError(400, "unknown_contact", "通讯录里没有这个人");
            picked = (String) c;
        }
        if (store.names().isEmpty()) throw new HttpError(422, "no_contacts", "通讯录是空的，先用手机添加联系人");
        JSONObject r;
        try {
            r = Drafter.draft(store, text, picked);
        } catch (Drafter.DraftError e) {
            throw new HttpError(422, e.noContact ? "no_contact" : "ai", e.getMessage());
        }
        purge();
        Draft d = new Draft();
        d.contact = r.getString("contact");
        d.to = store.mailOf(d.contact);
        d.subject = r.getString("subject");
        d.body = r.getString("body");
        d.text = text;
        d.created = System.currentTimeMillis();
        String id = java.util.UUID.randomUUID().toString();
        drafts.put(id, d);
        return new JSONObject().put("draft_id", id).put("transcript", text).put("contact", d.contact)
                .put("to_email", d.to).put("subject", d.subject).put("body", d.body).put("dry_run", false);
    }

    private JSONObject sendDraft(JSONObject data) throws Exception {
        Draft d;
        synchronized (drafts) {
            d = drafts.get(data.optString("draft_id"));
            if (d == null || System.currentTimeMillis() - d.created > DRAFT_TTL) throw new HttpError(404, "draft_not_found", "草稿过期了，请重说");
            if (d.used) throw new HttpError(409, "draft_already_used", "这封草稿已经发过或取消了");
            synchronized (sends) {
                long hourAgo = System.currentTimeMillis() - 3600_000L;
                while (!sends.isEmpty() && sends.peekFirst() < hourAgo) sends.pollFirst();
                if (sends.size() >= SENDS_PER_HOUR) throw new HttpError(429, "rate_limited", "一小时内发得太多了，稍后再发");
                sends.addLast(System.currentTimeMillis());
            }
            d.used = true; // claimed: a draft is sent at most once, even if the network fails midway
        }
        try {
            String ref = Mailer.send(store, d.to, d.contact, d.subject, d.body);
            Log.i(TAG, "mail sent");
            return new JSONObject().put("sent", true).put("dry_run", false).put("ref", ref);
        } catch (Mailer.SendError e) {
            throw new HttpError(502, "send_failed", e.getMessage());
        }
    }

    private void purge() {
        long now = System.currentTimeMillis();
        synchronized (drafts) {
            for (Iterator<Draft> it = drafts.values().iterator(); it.hasNext(); ) {
                if (now - it.next().created > DRAFT_TTL) it.remove();
            }
        }
    }

    // ---- phone contacts page ------------------------------------------------------
    private void phonePage(OutputStream out, String method, byte[] body) throws java.io.IOException {
        Map<String, String> form = new LinkedHashMap<>();
        if (method.equals("POST")) {
            for (String pair : new String(body, StandardCharsets.UTF_8).split("&")) {
                int k = pair.indexOf('=');
                if (k > 0) form.put(URLDecoder.decode(pair.substring(0, k), "UTF-8"), URLDecoder.decode(pair.substring(k + 1), "UTF-8"));
            }
        }
        String given = form.containsKey("pin") ? form.get("pin").trim() : "";
        String note = "";
        boolean ok = false;
        if (!given.isEmpty()) {
            synchronized (this) {
                if (Store.same(given, store.phonePin())) { ok = true; wrongPins = 0; }
                else if (++wrongPins >= 5) { store.newPhonePin(); wrongPins = 0; note = "密码错太多次，眼镜上已换了新密码"; }
                else note = "密码不对";
            }
        }
        if (ok) {
            String action = form.containsKey("action") ? form.get("action") : "";
            try {
                if (action.equals("add")) { store.putContact(form.get("name"), form.get("email")); note = "已保存：" + form.get("name"); }
                else if (action.equals("delete")) { store.removeContact(form.get("name")); note = "已删除：" + form.get("name"); }
            } catch (Exception e) {
                note = e.getMessage();
            }
        }
        StringBuilder h = new StringBuilder();
        h.append("<!doctype html><html lang=zh><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>")
                .append("<title>GlassMail 通讯录</title><style>body{font-family:sans-serif;max-width:520px;margin:20px auto;padding:0 14px;font-size:17px}")
                .append("input,button{font-size:17px;padding:10px;margin:4px 0;width:100%;box-sizing:border-box}li{margin:10px 0;list-style:none;display:flex;justify-content:space-between;gap:8px}")
                .append("li form{margin:0}li button{width:auto;padding:6px 12px}.note{color:#0a7;margin:8px 0}ul{padding:0}</style>")
                .append("<h2>GlassMail 通讯录</h2>");
        if (!note.isEmpty()) h.append("<p class=note>").append(esc(note)).append("</p>");
        if (!ok) {
            h.append("<form method=post><p>输入眼镜上显示的 6 位密码：</p><input name=pin inputmode=numeric autocomplete=off autofocus>")
                    .append("<button>进入</button></form>");
        } else {
            String p = esc(given);
            h.append("<form method=post><input type=hidden name=pin value='").append(p).append("'><input type=hidden name=action value=add>")
                    .append("<input name=name placeholder='名字（眼镜上会说的叫法，如：老王）' required maxlength=40>")
                    .append("<input name=email type=email placeholder='邮箱' required><button>添加 / 修改</button></form><ul>");
            for (Map.Entry<String, String> e : store.contacts().entrySet()) {
                h.append("<li><span>").append(esc(e.getKey())).append("<br><small>").append(esc(e.getValue())).append("</small></span>")
                        .append("<form method=post><input type=hidden name=pin value='").append(p).append("'><input type=hidden name=action value=delete>")
                        .append("<input type=hidden name=name value='").append(esc(e.getKey())).append("'><button>删除</button></form></li>");
            }
            h.append("</ul>");
        }
        send(out, 200, "text/html; charset=utf-8", h.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("'", "&#39;").replace("\"", "&quot;");
    }

    static String wifiAddress() {
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName();
                if (!name.startsWith("wlan") && !name.startsWith("ap") && !name.startsWith("swlan")) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && a.isSiteLocalAddress()) return a.getHostAddress();
                }
            }
        } catch (Exception ignored) { /* no network */ }
        return null;
    }
}
