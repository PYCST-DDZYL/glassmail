package org.glassmail.local;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.IBinder;
import android.util.Log;

/** Keeps the local GlassMail API running in the background on the glasses. */
public class MailService extends Service {
    private static Server server;

    static void start(Context context) {
        Intent i = new Intent(context, MailService.class);
        try {
            context.startForegroundService(i);
        } catch (Exception e) {
            Log.w("GlassMail", "could not start service: " + e.getClass().getSimpleName());
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel("glassmail", "GlassMail", NotificationManager.IMPORTANCE_MIN));
        Notification n = new Notification.Builder(this, "glassmail")
                .setContentTitle("GlassMail").setContentText("本地邮件服务运行中")
                .setSmallIcon(getApplicationInfo().icon).build();
        startForeground(1, n);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        synchronized (MailService.class) {
            try {
                if (server == null) server = new Server(this);
                server.start();
            } catch (Exception e) {
                Log.w("GlassMail", "server start failed: " + e.getClass().getSimpleName());
            }
        }
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
