package org.glassmail.local;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Turns one spoken sentence into {contact, subject, body} with the user's own OpenAI-compatible AI. */
final class Drafter {
    /** The AI did not answer in time (a busy service); worth one more try. */
    static final class Slow extends DraftError {
        Slow() { super("AI 服务太慢了，请再试一次", false); }
    }

    static class DraftError extends Exception {
        final boolean noContact;
        final String suggest;
        DraftError(String message, boolean noContact) { this(message, noContact, null); }
        DraftError(String message, boolean noContact, String suggest) { super(message); this.noContact = noContact; this.suggest = suggest; }
    }

    static final String SYSTEM_PROMPT = "你把用户对着眼镜说的一句话整理成一封要发出去的邮件。\n"
            + "只输出一个 JSON 对象，不要任何别的文字，键为：\n"
            + "  contact: 收件人，必须是通讯录里的一个名字，原样照抄；用户说的人不在通讯录里就填 null，不要猜\n"
            + "  subject: 简短主题（不超过 30 个字）\n"
            + "  body: 邮件正文。只用用户说出的信息，语气自然得体，不添加用户没说的事实、时间、地点；%s\n"
            + "  problem: 用户没说给谁发、或没说要发什么内容时，用一句话说明缺什么，并把 body 填 null；否则填 null\n"
            + "邮件语言跟用户说话的语言一致：用户说英文就写英文，说中文就写中文。";

    static JSONObject draft(Store store, String text, String picked) throws Exception {
        Map<String, String> contacts = store.contacts();
        List<String> names = store.names();
        String name = store.get("from_name");
        String signature = name.isEmpty() ? "结尾不要署名" : "结尾署名「" + name + "」";
        String who = picked != null ? "收件人已选定：" + picked : "通讯录：" + new JSONArray(names).toString();
        JSONObject reply = ask(store, String.format(Locale.ROOT, SYSTEM_PROMPT, signature), who + "\n用户说：" + text);
        JSONObject r = normalize(extractJson(messageText(reply)), names, contacts, picked);
        String chosen = r.getString("contact");
        // Never send on a guess: the person must be named in what was said. The AI may map a
        // misheard name (张珊) onto a contact (张三); then the user confirms from the list instead.
        if (picked == null && !mentions(text, chosen, contacts.get(chosen), store.get("smtp_user"))) {
            throw new DraftError("没听准收件人，请确认发给谁", true, chosen);
        }
        return r;
    }

    static final String REVISE_PROMPT = "你是邮件修改助手。用户戴着眼镜看着这封邮件，口头说出一个修改要求。\n"
            + "严格按要求改：只改要求涉及的地方，其余文字、标点、换行一个字都不要动，不要润色，不要添加用户没说的内容。\n"
            + "要求可以是：加一句话、删掉某个字词或句子、替换文字、加减标点、改标题、调整语气等。\n"
            + "只输出一个 JSON 对象，不要任何别的文字，键为：\n"
            + "  subject: 修改后的主题（没要求改就原样照抄）\n"
            + "  body: 修改后的完整正文\n"
            + "  problem: 要求听不懂、找不到要改的文字、或有多处都符合而无法确定改哪一处时，用一句很短的话说明（如：信里有两处「好的」，要改哪一处？），并把 subject、body 原样照抄；否则填 null\n"
            + "要求是换收件人时，problem 填「换收件人请点“换人”」。";

    /** Applies one spoken edit ("在开会后面加一句…", "删掉最后一句") to the current draft. */
    static JSONObject revise(Store store, String subject, String body, String instruction) throws Exception {
        JSONObject current = new JSONObject().put("subject", subject).put("body", body);
        JSONObject r = extractJson(messageText(ask(store, REVISE_PROMPT,
                "当前邮件（JSON）：" + current.toString() + "\n修改要求：" + instruction)));
        String problem = clean(r.opt("problem"));
        if (!problem.isEmpty()) throw new DraftError(cut(problem, 80), false);
        String newSubject = clean(r.opt("subject"));
        String newBody = r.opt("body") instanceof String ? ((String) r.opt("body")).trim() : "";
        if (newBody.isEmpty()) throw new DraftError("没改成功，请换个说法再说一次", false);
        if (newSubject.isEmpty()) newSubject = subject;
        return new JSONObject().put("subject", cut(newSubject, 80)).put("body", cut(newBody, 5000));
    }

    static final String CONTACT_PROMPT = "你帮用户用语音在通讯录里添加联系人。用户的话由语音识别转成文字，可能有同音字、空格和标点。\n"
            + "把它整理成联系人的名字和邮箱，只输出一个 JSON 对象，不要任何别的文字，键为：\n"
            + "  name: 联系人名字，照用户说的写（如 张三、Lucas、王小明），不要加「先生」等称呼\n"
            + "  email: 邮箱地址，全部小写，不含空格；没说后缀时只写 @ 前面的部分\n"
            + "  problem: 缺名字、没说是哪个邮箱后缀、或听不懂时，用一句很短的中文说明（如：没听到是哪个邮箱，QQ、163 还是 Gmail？）；否则填 null\n"
            + "规则：\n"
            + "- 「字母 L」「L 是 Lucy 的 L」「大写 L」都表示字母 l；中文读音也要认：诶/艾=a，比=b，西=c，迪=d，伊/衣=e，艾弗=f，吉=g，艾尺=h，爱/挨=i，杰=j，开=k，艾勒/艾欧=l，艾姆=m，恩=n，欧=o，屁/皮=p，扣=q，啊=r，艾斯=s，提=t，优/尤=u，维=v，达不溜=w，艾克斯=x，歪/外=y，贼/Z=z\n"
            + "- 数字：零〇0 一幺1 二两2 三3 四4 五5 六6 七7 八8 九9；艾特/at=@，点/dot=.，下划线=_，横杠/中划线/减号=-\n"
            + "- 后缀：谷歌邮箱/Gmail=gmail.com，QQ邮箱/扣扣=qq.com，Foxmail=foxmail.com，网易163=163.com，网易126=126.com，yeah=yeah.net，搜狐=sohu.com，新浪=sina.com，微软/Outlook=outlook.com，Hotmail=hotmail.com，Live=live.com，苹果/iCloud=icloud.com，雅虎=yahoo.com，139=139.com，阿里云=aliyun.com；用户直接念出的后缀照念的写\n"
            + "- 只说了一串数字但没说是哪家邮箱时，不要自己猜 QQ，按没说后缀处理\n"
            + "- 如果给了「当前联系人」，用户说的是对它的修改（如：第三个字母改成 f；把 ale 后面的 e 改成 f；去掉最后一个字母；后缀换成 163；名字改成李四）。只改要求的地方，其余原样保留。\n"
            + "  「第几个字母」按 @ 前面部分从左往右数，数字和符号也算一位；用给出的逐位编号定位，不要自己重新数。\n"
            + "  「ALE 后面那个 E」「ALE 的 E」：如果 ALE 本身以 E 结尾，指的就是 ALE 里这个 E；字母不分大小写。\n"
            + "  要求有歧义（如有两个 l 不知道改哪个）就在 problem 里问清楚，name 和 email 原样照抄。";

    /** Turns a spoken "添加联系人…" (or a spoken change to the current one) into a name and an address. */
    static JSONObject understandContact(Store store, String text, String name, String email) throws Exception {
        StringBuilder user = new StringBuilder();
        if (name != null && (!name.isEmpty() || !email.isEmpty())) {
            user.append("当前联系人：").append(new JSONObject().put("name", name).put("email", email)).append('\n');
            String local = email.contains("@") ? email.substring(0, email.indexOf('@')) : email;
            user.append("@ 前面逐位编号：");
            for (int i = 0; i < local.length(); i++) user.append(i + 1).append('=').append(local.charAt(i)).append(' ');
            user.append("\n用户要求修改：").append(text);
        } else {
            user.append("用户说：").append(text);
        }
        JSONObject r = extractJson(messageText(ask(store, CONTACT_PROMPT, user.toString())));
        String newName = cut(clean(r.opt("name")), 30);
        String newMail = clean(r.opt("email")).toLowerCase(Locale.ROOT).replaceAll("\\s+", "");
        newMail = cut(newMail, 120);
        String problem = clean(r.opt("problem"));
        boolean valid = Store.EMAIL.matcher(newMail).matches() && newMail.matches("^[a-z0-9._%+\\-]+@[a-z0-9\\-]+(\\.[a-z0-9\\-]+)+$");
        if (problem.isEmpty() && newName.isEmpty()) problem = "没听到名字，请说「添加联系人，名字，邮箱……」";
        if (problem.isEmpty() && !valid) problem = newMail.contains("@") ? "邮箱格式不对，请点修改" : "没听到是哪个邮箱，QQ、163 还是 Gmail？";
        // valid = can be saved as it is; a question about a further change does not make it unsavable.
        return new JSONObject().put("name", newName).put("email", newMail).put("valid", valid && !newName.isEmpty())
                .put("problem", problem.isEmpty() ? JSONObject.NULL : cut(problem, 60));
    }

    /** One JSON-mode chat request with the user's AI settings; falls back to plain mode if JSON mode is refused. */
    private static JSONObject ask(Store store, String system, String user) throws Exception {
        JSONObject req = new JSONObject();
        req.put("model", store.get("ai_model"));
        req.put("stream", false);
        req.put("temperature", 0.3);
        req.put("response_format", new JSONObject().put("type", "json_object"));
        JSONArray messages = new JSONArray();
        messages.put(new JSONObject().put("role", "system").put("content", system));
        messages.put(new JSONObject().put("role", "user").put("content", user));
        req.put("messages", messages);
        JSONObject extra = store.aiExtra();
        for (Iterator<String> it = extra.keys(); it.hasNext(); ) {
            String k = it.next();
            req.put(k, extra.get(k));
        }
        try {
            return chatRetry(store, req);
        } catch (HttpStatus e) {
            if (e.status != 400) throw new DraftError(e.getMessage(), false);
            req.remove("response_format"); // not every model supports JSON mode
            req.remove("temperature");     // nor a temperature (some thinking models)
            try {
                return chatRetry(store, req);
            } catch (HttpStatus again) {
                throw new DraftError(again.getMessage(), false);
            }
        }
    }

    /** One tiny request to check the key, address and model during setup. */
    static void check(Store store) throws Exception {
        JSONObject req = new JSONObject();
        req.put("model", store.get("ai_model"));
        req.put("stream", false);
        req.put("max_tokens", 5);
        req.put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", "回复 OK")));
        JSONObject extra = store.aiExtra();
        for (Iterator<String> it = extra.keys(); it.hasNext(); ) {
            String k = it.next();
            req.put(k, extra.get(k));
        }
        chat(store, req);
    }

    static final class HttpStatus extends Exception {
        final int status;
        HttpStatus(int status) {
            super(status == 401 ? "AI Key 不对或已失效" : status == 403 ? "AI Key 没有权限用这个模型"
                    : status == 404 ? "AI 接口地址或模型名不对" : status == 429 ? "AI 服务额度或频率超限"
                    : "AI 服务返回 HTTP " + status);
            this.status = status;
        }
    }

    /** A cloud AI is sometimes stuck for a minute; a fresh request usually answers in seconds. */
    private static JSONObject chatRetry(Store store, JSONObject req) throws Exception {
        try {
            return chat(store, req);
        } catch (Slow e) {
            android.util.Log.i("GlassMail", "AI slow, retrying once");
            return chat(store, req);
        }
    }

    private static JSONObject chat(Store store, JSONObject req) throws Exception {
        String base = store.get("ai_base").replaceAll("/+$", "");
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/chat/completions").openConnection();
        try {
            c.setConnectTimeout(8000);
            c.setReadTimeout(25000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            String key = store.get("ai_key");
            if (!key.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + key);
            c.setRequestProperty("User-Agent", "glassmail/0.3");
            // OpenCode Go asks every client to name itself and send a session id per conversation.
            if (base.contains("opencode.ai")) c.setRequestProperty("x-opencode-session", java.util.UUID.randomUUID().toString());
            byte[] body = req.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = c.getOutputStream()) { out.write(body); }
            int status = c.getResponseCode();
            if (status < 200 || status >= 300) throw new HttpStatus(status);
            try (InputStream in = c.getInputStream()) {
                return new JSONObject(readAll(in));
            }
        } catch (HttpStatus e) {
            throw e;
        } catch (java.net.SocketTimeoutException e) {
            throw new Slow();
        } catch (java.io.IOException e) {
            throw new DraftError("连不上 AI 服务，检查眼镜网络", false);
        } finally {
            c.disconnect();
        }
    }

    static String readAll(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n;
        while ((n = in.read(b)) > 0) {
            buf.write(b, 0, n);
            if (buf.size() > 2_000_000) throw new java.io.IOException("too large");
        }
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }

    static String messageText(JSONObject data) throws DraftError {
        JSONArray choices = data.optJSONArray("choices");
        JSONObject msg = choices == null ? null : choices.optJSONObject(0) == null ? null : choices.optJSONObject(0).optJSONObject("message");
        Object content = msg == null ? null : msg.opt("content");
        if (content instanceof String) return (String) content;
        if (content instanceof JSONArray) {
            StringBuilder sb = new StringBuilder();
            JSONArray parts = (JSONArray) content;
            for (int i = 0; i < parts.length(); i++) {
                JSONObject p = parts.optJSONObject(i);
                if (p != null) sb.append(p.optString("text", ""));
            }
            return sb.toString();
        }
        throw new DraftError("AI 起草结果格式不对，请再说一次", false);
    }

    /** First JSON object in a model reply; tolerates think blocks, code fences and chatter. */
    static JSONObject extractJson(String text) throws DraftError {
        text = text == null ? "" : text.replaceAll("(?s)<think>.*?</think>", "");
        for (int i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
            try {
                Object v = new JSONTokener(text.substring(i)).nextValue();
                if (v instanceof JSONObject) return (JSONObject) v;
            } catch (Exception ignored) {
                // try the next brace
            }
        }
        throw new DraftError("AI 起草结果格式不对，请再说一次", false);
    }

    static String clean(Object value) {
        if (value == null || value == JSONObject.NULL) return "";
        String v = String.valueOf(value).trim();
        String l = v.toLowerCase(Locale.ROOT);
        return (l.isEmpty() || l.equals("null") || l.equals("none") || l.equals("no") || v.equals("无") || v.equals("没有") || l.equals("n/a")) ? "" : v;
    }

    static String matchContact(Object raw, List<String> names, Map<String, String> contacts) {
        String value = clean(raw);
        if (value.isEmpty()) return null;
        if (names.contains(value)) return value;
        String found = null;
        int hits = 0;
        for (Map.Entry<String, String> e : contacts.entrySet()) {
            if (e.getValue().equalsIgnoreCase(value)) { found = e.getKey(); hits++; }
        }
        if (hits == 1) return found;
        String stripped = value.replaceAll("\\s*[<（(].*$", "").trim();
        if (names.contains(stripped)) return stripped;
        String inside = null;
        int count = 0;
        for (String n : names) if (value.contains(n)) { inside = n; count++; }
        return count == 1 ? inside : null;
    }

    /** True when the spoken text names this contact (or says 自己 for the user's own address). */
    static boolean mentions(String text, String name, String mail, String self) {
        String t = squash(text), n = squash(name);
        if (!n.isEmpty() && t.contains(n)) return true;
        if (mail != null && !mail.isEmpty() && t.contains(squash(mail))) return true;
        return mail != null && mail.equalsIgnoreCase(self) && t.contains("自己");
    }

    private static String squash(String s) {
        return s == null ? "" : s.toLowerCase(Locale.ROOT).replaceAll("[\\s\\p{P}·・]", "");
    }

    static JSONObject normalize(JSONObject r, List<String> names, Map<String, String> contacts, String fixed) throws Exception {
        String contact = fixed != null ? fixed : matchContact(r.opt("contact"), names, contacts);
        String subject = clean(r.opt("subject"));
        String body = clean(r.opt("body"));
        String problem = clean(r.opt("problem"));
        if (subject.length() > 80) subject = subject.substring(0, 80);
        if (body.length() > 5000) body = body.substring(0, 5000);
        if (contact == null) throw new DraftError("没听出发给谁，请选收件人", true);
        if (fixed != null && !body.isEmpty()) problem = "";
        if (!problem.isEmpty() || body.isEmpty()) {
            throw new DraftError(!problem.isEmpty() ? cut(problem, 120) : "没听清要发什么内容，请再说一次", false);
        }
        if (subject.isEmpty()) subject = cut(body.split("\n", 2)[0], 20);
        return new JSONObject().put("contact", contact).put("subject", subject).put("body", body);
    }

    private static String cut(String s, int n) { return s.length() > n ? s.substring(0, n) : s; }

}
