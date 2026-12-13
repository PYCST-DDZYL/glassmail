package org.glassmail.local;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.widget.TextView;

import org.json.JSONObject;

/**
 * Launcher entry: starts the local service and opens the GlassMail page.
 * Also shows the address and PIN for adding contacts from a phone.
 */
public class MainActivity extends Activity {
    static final String AGENT_ID = "develop.rokid.agent.e360c762-0bf8-428d-8995-aee62da52b8f";
    private TextView label;
    private boolean setupMode;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        label = new TextView(this);
        label.setTextColor(Color.rgb(80, 255, 80));
        label.setBackgroundColor(Color.BLACK);
        label.setTextSize(20);
        label.setGravity(Gravity.CENTER);
        label.setPadding(24, 24, 24, 24);
        setContentView(label);
        takeSetupNonce(getIntent());
        MailService.start(this);
        refresh();
    }

    // Setup run again while this screen is still open in the background: the code arrives here.
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        takeSetupNonce(intent);
        MailService.start(this);
        refresh();
    }

    private void takeSetupNonce(Intent intent) {
        String nonce = intent == null ? null : intent.getStringExtra("setup_nonce");
        if (nonce != null && nonce.matches("[A-Za-z0-9]{16,64}")) {
            Store.get(this).setSetupNonce(nonce);
            setupMode = true;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        refresh();
    }

    private void refresh() {
        Store store = Store.get(this);
        if (setupMode) {
            label.setText("GlassMail 设置中\n\n请在电脑上按提示填写");
            return;
        }
        if (!store.configured()) {
            label.setText("GlassMail 还没设置\n\n请用 USB 连电脑，运行一次设置脚本");
            return;
        }
        String ip = Server.wifiAddress();
        String phone = ip == null ? "眼镜没连 Wi-Fi，暂时不能用手机加联系人"
                : "手机加联系人（同一个 Wi-Fi）：\nhttp://" + ip + ":" + Server.PORT + "/m\n密码 " + store.phonePin();
        label.setText("GlassMail 已就绪\n\n单击触摸板：开始写邮件\n\n" + phone);
    }

    @Override public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_DPAD_CENTER) {
            openPage();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override public boolean onTouchEvent(android.view.MotionEvent e) {
        if (e.getAction() == android.view.MotionEvent.ACTION_UP) { openPage(); return true; }
        return super.onTouchEvent(e);
    }

    private void openPage() {
        if (!Store.get(this).configured()) return;
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            try {
                JSONObject req = new JSONObject().put("agentId", AGENT_ID).put("path", "pages/index/index")
                        .put("target", "_blank").put("params", new JSONObject());
                Bundle r = getContentResolver().call(Uri.parse("content://com.rokid.aiui.develop"), "open", req.toString(), null);
                String result = r == null ? "" : String.valueOf(r.get("result_data"));
                Log.i("GlassMail", "open: " + (result.contains("\"FAILED\"") ? "failed" : "ok"));
                if (result.contains("\"FAILED\"")) label.setText("打不开 GlassMail 页面\n\n请在电脑上重新运行一次设置");
            } catch (Exception e) {
                Log.w("GlassMail", "open failed: " + e.getClass().getSimpleName());
                label.setText("这台眼镜不允许软件直接打开页面\n\n请对乐奇说「打开 GlassMail」");
            }
        }, 150);
    }
}
