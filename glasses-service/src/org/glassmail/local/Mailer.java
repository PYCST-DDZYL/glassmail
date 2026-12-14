package org.glassmail.local;

import android.util.Base64;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** Minimal SMTP client: SSL on 465, STARTTLS on other ports, AUTH LOGIN, one plain-text UTF-8 mail. */
final class Mailer {
    static final class SendError extends Exception {
        SendError(String message) { super(message); }
    }

    private BufferedReader in;
    private OutputStream out;

    /** TLS over an open connection, checked against the mail server's own name, so a fake
     *  server on a public Wi-Fi cannot take the password with some other valid certificate. */
    private static Socket secure(SSLSocketFactory ssl, Socket plain, String host, int port) throws java.io.IOException, SendError {
        SSLSocket t = (SSLSocket) ssl.createSocket(plain, host, port, true);
        t.startHandshake();
        if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, t.getSession())) {
            try { t.close(); } catch (java.io.IOException ignored) { /* closing anyway */ }
            throw new SendError("邮箱服务器的证书和地址对不上，可能网络不安全，已停止发送");
        }
        return t;
    }

    /** Logs in and sends; with {@code to == null} only checks the login. Returns the Message-ID. */
    static String send(Store s, String to, String toName, String subject, String body) throws SendError {
        String host = s.get("smtp_host");
        int port = s.getInt("smtp_port", 465);
        String user = s.get("smtp_user");
        Mailer m = new Mailer();
        Socket socket = null;
        try {
            SSLSocketFactory ssl = (SSLSocketFactory) SSLSocketFactory.getDefault();
            socket = new Socket();
            socket.connect(new InetSocketAddress(host, port), 15000);
            if (port == 465) socket = secure(ssl, socket, host, port);
            socket.setSoTimeout(30000);
            m.attach(socket);
            m.expect(220);
            m.cmd("EHLO glassmail.local", 250);
            if (port != 465) {
                m.cmd("STARTTLS", 220);
                socket = secure(ssl, socket, host, port);
                m.attach(socket);
                m.cmd("EHLO glassmail.local", 250);
            }
            m.cmd("AUTH LOGIN", 334);
            m.cmd(b64(user), 334);
            try {
                m.cmd(b64(s.get("smtp_pass")), 235);
            } catch (SendError e) {
                throw new SendError("邮箱登录失败：检查应用专用密码 / 授权码");
            }
            if (to == null) {
                m.cmd("QUIT", 221);
                return "";
            }
            String id = "<" + UUID.randomUUID() + "@glassmail.local>";
            m.cmd("MAIL FROM:<" + user + ">", 250);
            m.cmd("RCPT TO:<" + to + ">", 250);
            m.cmd("DATA", 354);
            m.write(message(s, user, to, toName, subject, body, id) + "\r\n.\r\n");
            m.expect(250);
            try { m.cmd("QUIT", 221); } catch (SendError ignored) { /* already accepted */ }
            return id;
        } catch (SendError e) {
            throw e;
        } catch (java.net.SocketTimeoutException e) {
            throw new SendError("邮箱服务器没有响应，请稍后再试");
        } catch (java.io.IOException e) {
            throw new SendError("连不上邮箱服务器（" + host + "），检查眼镜网络");
        } finally {
            if (socket != null) try { socket.close(); } catch (java.io.IOException ignored) { /* closing */ }
        }
    }

    private void attach(Socket socket) throws java.io.IOException {
        in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
        out = socket.getOutputStream();
    }

    private void write(String text) throws java.io.IOException {
        out.write(text.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private void cmd(String line, int code) throws java.io.IOException, SendError {
        write(line + "\r\n");
        expect(code);
    }

    private void expect(int code) throws java.io.IOException, SendError {
        String line;
        do {
            line = in.readLine();
            if (line == null) throw new java.io.IOException("closed");
        } while (line.length() > 3 && line.charAt(3) == '-');
        if (!line.startsWith(String.valueOf(code))) {
            throw new SendError("邮箱服务器拒绝了：" + (line.length() > 120 ? line.substring(0, 120) : line));
        }
    }

    static String b64(String s) {
        return Base64.encodeToString(s.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    static String header(String s) { return "=?UTF-8?B?" + b64(s) + "?="; }

    static String message(Store s, String from, String to, String toName, String subject, String body, String id) {
        String fromName = s.get("from_name");
        SimpleDateFormat date = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss Z", Locale.US);
        String text = body.replace("\r\n", "\n").replace("\n", "\r\n");
        String encoded = Base64.encodeToString(text.getBytes(StandardCharsets.UTF_8), Base64.DEFAULT).replace("\n", "\r\n");
        return "From: " + (fromName.isEmpty() ? "" : header(fromName) + " ") + "<" + from + ">\r\n"
                + "To: " + (toName == null || toName.isEmpty() ? "" : header(toName) + " ") + "<" + to + ">\r\n"
                + "Subject: " + header(subject) + "\r\n"
                + "Date: " + date.format(new Date()) + "\r\n"
                + "Message-ID: " + id + "\r\n"
                + "MIME-Version: 1.0\r\n"
                + "Content-Type: text/plain; charset=UTF-8\r\n"
                + "Content-Transfer-Encoding: base64\r\n"
                + "X-Mailer: GlassMail\r\n\r\n"
                + encoded.trim();
    }
}
