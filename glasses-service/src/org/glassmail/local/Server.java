package org.glassmail.local;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The GlassMail API (same as the computer server) on 127.0.0.1:8788 for the glasses page.
 * It listens on the loopback address only: nothing on the Wi-Fi (or any other network)
 * can reach it, and every /api call also needs the token that setup put on the glasses.
 */
final class Server {
    static final int PORT = 8788;
    static final String VERSION = "0.4.0-local";
    private static final String TAG = "GlassMail";
    private static final long DRAFT_TTL = 15 * 60 * 1000L;
    private static final int SENDS_PER_HOUR = 30;

    private final Store store;
    private final ExecutorService pool = Executors.newFixedThreadPool(6);
    private ServerSocket socket;
    private final Map<String, Draft> drafts = Collections.synchronizedMap(new HashMap<String, Draft>());
    private final ArrayDeque<Long> sends = new ArrayDeque<>();

    private static final class Draft {
        String contact, to, subject, body, text;
        long created;
        boolean used;
    }

    private static final class HttpError extends Exception {
        final int status; final String code, suggest;
        HttpError(int status, String code, String message) { this(status, code, message, null); }
        HttpError(int status, String code, String message, String suggest) { super(message); this.status = status; this.code = code; this.suggest = suggest; }
    }

    Server(Context context) { store = Store.get(context); }

    synchronized void start() throws java.io.IOException {
        if (socket != null) return;
        socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new java.net.InetSocketAddress(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}), PORT), 50);  // IPv4 loopback: what the page calls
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
            String query = target.contains("?") ? target.substring(target.indexOf('?') + 1) : "";
            boolean remote = !s.getInetAddress().isLoopbackAddress();
            route(out, method, path, query, headers, body, remote);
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
    private void route(OutputStream out, String method, String path, String query, Map<String, String> headers, byte[] body, boolean remote) throws java.io.IOException {
        try {
            if (method.equals("OPTIONS")) { send(out, 204, "text/plain", new byte[0]); return; }
            if (remote) throw new HttpError(403, "forbidden", "只接受眼镜自己的访问");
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
                json(out, 200, contactsJson());
                return;
            }
            if (!method.equals("POST")) throw new HttpError(405, "method", "方法不对");
            JSONObject data = parse(body);
            if (path.equals("/api/draft")) { json(out, 200, draft(data)); return; }
            if (path.equals("/api/send")) { json(out, 200, sendDraft(data)); return; }
            if (path.equals("/api/revise")) { json(out, 200, revise(data)); return; }
            if (path.equals("/api/contacts/add")) {
                try {
                    store.putContact(data.optString("name"), data.optString("email"));
                } catch (IllegalArgumentException e) {
                    throw new HttpError(400, "bad_contact", e.getMessage());
                }
                json(out, 200, contactsJson());
                return;
            }
            if (path.equals("/api/contacts/understand")) {
                String text = data.optString("text", "").trim();
                if (text.isEmpty()) throw new HttpError(400, "empty", "没听到内容");
                if (text.length() > 400) text = text.substring(0, 400);
                try {
                    json(out, 200, Drafter.understandContact(store, text, data.optString("name", ""), data.optString("email", "")));
                } catch (Drafter.DraftError e) {
                    throw new HttpError(422, "ai", e.getMessage());
                }
                return;
            }
            if (path.equals("/api/contacts/remove")) {
                if (store.mailOf(data.optString("name")) == null) throw new HttpError(404, "unknown_contact", "通讯录里没有这个人");
                store.removeContact(data.optString("name"));
                json(out, 200, contactsJson());
                return;
            }
            if (path.equals("/api/cancel")) {
                Draft d = drafts.get(data.optString("draft_id"));
                if (d != null) d.used = true;
                json(out, 200, new JSONObject().put("cancelled", true));
                return;
            }
            throw new HttpError(404, "not_found", "没有这个接口");
        } catch (HttpError e) {
            JSONObject body2 = err(e.code, e.getMessage());
            if (e.suggest != null) try { body2.put("suggest", e.suggest); } catch (Exception ignored) { /* optional */ }
            json(out, e.status, body2);
        } catch (Exception e) {
            Log.w(TAG, "route failed: " + e.getClass().getSimpleName());
            json(out, 500, err("internal", "眼镜上的 GlassMail 出错了"));
        }
    }

    private JSONObject contactsJson() throws Exception {
        JSONArray entries = new JSONArray();
        java.util.List<String> names = store.ordered();
        for (String n : names) entries.put(new JSONObject().put("name", n).put("email", store.mailOf(n)));
        return new JSONObject().put("contacts", new JSONArray(names)).put("entries", entries)
                .put("rev", store.rev()).put("last", store.lastChange());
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
        // The installer asks first what is set already (never the password or key).
        if (in.optBoolean("status_only", false)) {
            return new JSONObject().put("configured", store.configured()).put("smtp_user", store.get("smtp_user"))
                    .put("smtp_host", store.get("smtp_host")).put("ai_base", store.get("ai_base"))
                    .put("ai_model", store.get("ai_model")).put("from_name", store.get("from_name"))
                    .put("contacts", new JSONArray(store.names()));
        }
        try {
            store.applySetup(in);
        } catch (IllegalArgumentException e) {
            throw new HttpError(400, "bad_setup", e.getMessage());
        }
        store.endSetup();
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
        if (store.names().isEmpty()) throw new HttpError(422, "no_contacts", "通讯录是空的，先说「添加联系人」加一个人");
        JSONObject r;
        try {
            r = Drafter.draft(store, text, picked);
        } catch (Drafter.DraftError e) {
            if (e.noContact) throw new HttpError(422, "no_contact", e.getMessage(), e.suggest);
            throw new HttpError(422, "ai", e.getMessage());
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

    /** A spoken edit makes a new draft version; the old one stays valid so the page can undo. */
    private JSONObject revise(JSONObject data) throws Exception {
        String instruction = data.optString("instruction", "").trim();
        if (instruction.isEmpty()) throw new HttpError(400, "empty", "没听到修改要求");
        if (instruction.length() > 500) instruction = instruction.substring(0, 500);
        Draft old = drafts.get(data.optString("draft_id"));
        if (old == null || old.used || System.currentTimeMillis() - old.created > DRAFT_TTL) throw new HttpError(404, "draft_not_found", "草稿过期了，请重说");
        JSONObject r;
        try {
            r = Drafter.revise(store, old.subject, old.body, instruction);
        } catch (Drafter.DraftError e) {
            throw new HttpError(422, "revise", e.getMessage());
        }
        purge();
        Draft d = new Draft();
        d.contact = old.contact;
        d.to = old.to;
        d.subject = r.getString("subject");
        d.body = r.getString("body");
        d.text = old.text;
        d.created = System.currentTimeMillis();
        String id = java.util.UUID.randomUUID().toString();
        drafts.put(id, d);
        return new JSONObject().put("draft_id", id).put("transcript", d.text).put("contact", d.contact)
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
            store.touchRecent(d.contact);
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
}
