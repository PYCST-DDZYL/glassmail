package org.glassmail.local;

import android.app.Activity;
import android.graphics.Color;
import android.content.Intent;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.TextView;

/**
 * Launcher entry: starts the local service and shows whether GlassMail is set up.
 * The mail page itself is opened by voice through Rokid (「乐奇，打开邮件助手」): Rokid does not
 * let an ordinary app open an AIUI page (its provider answers CALLER_UNAUTHORIZED).
 */
public class MainActivity extends Activity {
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
        MailService.start(this);
        if (getIntent() != null && getIntent().getBooleanExtra("setup_done", false)) { finish(); return; }
        takeSetupNonce(getIntent());
        refresh();
    }

    // Setup run again while this screen is still open in the background: the code arrives here.
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // The installer is done: close this screen so it is not left showing 「设置中」.
        if (intent != null && intent.getBooleanExtra("setup_done", false)) { finish(); return; }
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
        if (setupMode && !store.setupPending()) setupMode = false;   // saved, or the code ran out
        if (setupMode) {
            label.setText("GlassMail 设置中\n\n请在电脑上按提示填写");
            return;
        }
        if (!store.configured()) {
            label.setText("GlassMail 还没设置\n\n请用 USB 连电脑，运行一次设置脚本");
            return;
        }
        label.setText("GlassMail 已就绪\n\n对乐奇说「打开邮件助手」");
    }
}
