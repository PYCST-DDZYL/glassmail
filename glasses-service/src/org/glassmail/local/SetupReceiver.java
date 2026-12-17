package org.glassmail.local;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Takes the one-time setup code from the computer. The manifest guards this receiver with
 * android.permission.DUMP, which the adb shell holds and ordinary apps cannot get, so only a
 * computer connected over USB debugging can start a setup; other apps on the glasses cannot.
 */
public class SetupReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        String nonce = intent == null ? null : intent.getStringExtra("setup_nonce");
        if (nonce != null && nonce.matches("[A-Za-z0-9]{16,64}")) Store.get(context).setSetupNonce(nonce);
        MailService.start(context);
    }
}
