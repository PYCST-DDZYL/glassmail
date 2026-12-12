package org.glassmail.local;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Settings and contacts, kept in this app's private storage on the glasses.
 * Nothing here leaves the glasses except the mail itself (to the user's own
 * SMTP server) and the sentence sent to the user's own AI service.
 */
final class Store {
    static final Pattern EMAIL = Pattern.compile("^[^@\\s<>\"]+@[^@\\s<>\"]+\\.[^@\\s<>\"]+$");
    private static Store instance;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final File configFile, contactsFile, recentFile;
    private final ArrayList<String> recent = new ArrayList<>();
    private int rev;
    private JSONObject lastChange = new JSONObject();
    private JSONObject config;
    private final LinkedHashMap<String, String> contacts = new LinkedHashMap<>();
    private String setupNonce;
    private long setupNonceUntil;

    static synchronized Store get(Context context) {
        if (instance == null) instance = new Store(context.getApplicationContext());
        return instance;
    }

    private Store(Context context) {
        configFile = new File(context.getFilesDir(), "config.json");
        contactsFile = new File(context.getFilesDir(), "contacts.json");
        recentFile = new File(context.getFilesDir(), "recent.json");
        config = readJson(configFile);
        JSONObject c = readJson(contactsFile);
        for (Iterator<String> it = c.keys(); it.hasNext(); ) {
            String name = it.next();
            String mail = c.optString(name, "");
            if (!name.trim().isEmpty() && EMAIL.matcher(mail).matches()) contacts.put(name.trim(), mail.trim());
        }
        JSONArray r = readJson(recentFile).optJSONArray("names");
        for (int i = 0; r != null && i < r.length(); i++) if (contacts.containsKey(r.optString(i))) recent.add(r.optString(i));
    }

    // ---- settings -----------------------------------------------------------
    synchronized String get(String key) { return config.optString(key, ""); }
    synchronized int getInt(String key, int fallback) { return config.optInt(key, fallback); }
    synchronized JSONObject aiExtra() {
        JSONObject extra = config.optJSONObject("ai_extra");
        return extra == null ? new JSONObject() : extra;
    }
    synchronized boolean configured() {
        return !get("token").isEmpty() && !get("smtp_user").isEmpty() && !get("smtp_pass").isEmpty()
                && !get("ai_base").isEmpty() && !get("ai_model").isEmpty();
    }

    /** Applies a setup request. Empty secret fields keep the saved value, so setup can be re-run. */
    synchronized void applySetup(JSONObject in) throws Exception {
        JSONObject next = new JSONObject(config.toString());
        for (String key : new String[]{"smtp_host", "smtp_user", "from_name", "ai_base", "ai_model"}) {
            if (in.has(key)) next.put(key, in.optString(key, "").trim());
        }
        if (in.has("smtp_port")) next.put("smtp_port", in.optInt("smtp_port", 465));
        for (String key : new String[]{"smtp_pass", "ai_key"}) {
            String v = in.optString(key, "");
            if (!v.isEmpty()) next.put(key, v);
        }
        if (in.has("ai_extra")) next.put("ai_extra", in.optJSONObject("ai_extra") == null ? new JSONObject() : in.optJSONObject("ai_extra"));
        if (next.optString("token", "").isEmpty() || in.optBoolean("new_token", false)) next.put("token", newToken());
        if (!EMAIL.matcher(next.optString("smtp_user", "")).matches()) throw new IllegalArgumentException("邮箱地址不对");
        if (!next.optString("ai_base", "").matches("^https?://.+")) throw new IllegalArgumentException("AI 地址要以 https:// 开头");
        config = next;
        writeJson(configFile, config);
        JSONObject add = in.optJSONObject("contacts");
        if (add != null) {
            for (Iterator<String> it = add.keys(); it.hasNext(); ) {
                String name = it.next();
                putContact(name, add.optString(name, ""));
            }
        }
    }

    private static String newToken() {
        byte[] b = new byte[24];
        RANDOM.nextBytes(b);
        return "gm_" + android.util.Base64.encodeToString(b, android.util.Base64.URL_SAFE | android.util.Base64.NO_PADDING | android.util.Base64.NO_WRAP);
    }

    static String randomDigits(int n) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < n; i++) sb.append(RANDOM.nextInt(10));
        return sb.toString();
    }

    static boolean same(String a, String b) {
        if (a == null || b == null) return false;
        return java.security.MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    // ---- one-time setup code (set by the setup script through MainActivity) --
    synchronized void setSetupNonce(String nonce) {
        setupNonce = nonce;
        setupNonceUntil = System.currentTimeMillis() + 10 * 60 * 1000L;
    }
    synchronized boolean takeSetupNonce(String nonce) {
        boolean ok = setupNonce != null && System.currentTimeMillis() < setupNonceUntil && same(setupNonce, nonce);
        return ok;
    }

    /** PIN for the phone contacts page; shown only on the glasses screen. Kept across restarts so a
     *  phone bookmark keeps working; replaced after too many wrong tries. */
    synchronized String phonePin() {
        String pin = config.optString("phone_pin", "");
        if (pin.matches("\\d{6}")) return pin;
        return newPhonePin();
    }
    synchronized String newPhonePin() {
        String pin = randomDigits(6);
        try {
            JSONObject next = new JSONObject(config.toString()).put("phone_pin", pin);
            writeJson(configFile, next);
            config = next;
        } catch (Exception ignored) { /* keep it in memory only */ }
        return pin;
    }

    // ---- contacts -----------------------------------------------------------
    synchronized Map<String, String> contacts() { return new LinkedHashMap<>(contacts); }
    synchronized List<String> names() { return new ArrayList<>(contacts.keySet()); }
    synchronized String mailOf(String name) { return contacts.get(name); }

    /** Contacts for showing on screen: most recently mailed first, then the rest in the order added. */
    synchronized List<String> ordered() {
        ArrayList<String> out = new ArrayList<>();
        for (String n : recent) if (contacts.containsKey(n)) out.add(n);
        for (String n : contacts.keySet()) if (!out.contains(n)) out.add(n);
        return out;
    }
    synchronized int rev() { return rev; }
    synchronized JSONObject lastChange() { return lastChange; }

    synchronized void touchRecent(String name) {
        recent.remove(name);
        recent.add(0, name);
        while (recent.size() > 50) recent.remove(recent.size() - 1);
        try { writeJson(recentFile, new JSONObject().put("names", new JSONArray(recent))); } catch (Exception ignored) { /* order only */ }
    }

    private void changed(String action, String name, String mail) {
        rev++;
        try {
            lastChange = new JSONObject().put("action", action).put("name", name).put("email", mail == null ? "" : mail)
                    .put("rev", rev).put("at", System.currentTimeMillis());
        } catch (Exception ignored) { /* display only */ }
    }

    synchronized void putContact(String name, String mail) throws Exception {
        name = name == null ? "" : name.trim();
        mail = mail == null ? "" : mail.trim();
        if (name.isEmpty() || name.length() > 40 || name.startsWith("_")) throw new IllegalArgumentException("名字不能为空");
        if (!EMAIL.matcher(mail).matches()) throw new IllegalArgumentException("邮箱格式不对");
        if (contacts.size() >= 300 && !contacts.containsKey(name)) throw new IllegalArgumentException("联系人太多了");
        contacts.put(name, mail);
        saveContacts();
        changed("add", name, mail);
    }

    synchronized void removeContact(String name) throws Exception {
        String mail = contacts.remove(name);
        if (mail == null) return;
        recent.remove(name);
        saveContacts();
        changed("remove", name, mail);
    }

    private void saveContacts() throws Exception {
        JSONObject out = new JSONObject();
        for (Map.Entry<String, String> e : contacts.entrySet()) out.put(e.getKey(), e.getValue());
        writeJson(contactsFile, out);
    }

    // ---- files --------------------------------------------------------------
    private static JSONObject readJson(File f) {
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] data = new byte[(int) f.length()];
            int off = 0;
            while (off < data.length) {
                int n = in.read(data, off, data.length - off);
                if (n < 0) break;
                off += n;
            }
            return new JSONObject(new String(data, 0, off, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static void writeJson(File f, JSONObject json) throws Exception {
        File tmp = new File(f.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(json.toString(2).getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
        if (!tmp.renameTo(f)) throw new IllegalStateException("保存失败");
    }
}
