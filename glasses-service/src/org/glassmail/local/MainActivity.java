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
 * The setup code never comes through here (any app can start this screen); it comes through
 * SetupReceiver, which only the computer over USB can reach.
 */
public class MainActivity extends Activity {
    private TextView label;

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
        if (done(getIntent())) return;
        refresh();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        MailService.start(this);
        if (done(intent)) return;
        refresh();
    }

    // The installer is done: close this screen so it is not left showing 「设置中」.
    private boolean done(Intent intent) {
        if (intent == null || !intent.getBooleanExtra("setup_done", false)) return false;
        finish();
        return true;
    }

    @Override protected void onResume() {
        super.onResume();
        refresh();
    }

    private void refresh() {
        Store store = Store.get(this);
        if (store.setupPending()) {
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
