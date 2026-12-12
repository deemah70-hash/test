package kz.zhol.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashSet;
import java.util.Set;

/**
 * Фоновая служба водителя: пока водитель на линии, раз в несколько секунд спрашивает у сервера о новых заказах
 * и показывает уведомление, если приложение закрыто. Для тестовой сборки этого достаточно,
 * для боевой лучше подключить push через Firebase.
 */
public class OrderWatcher extends Service {
    private static final String CH_SERVICE = "watch";
    private static final String CH_ORDERS = "orders";

    private volatile boolean running = false;
    private Thread worker;
    private PowerManager.WakeLock wakeLock;
    private Set<String> seen = new HashSet<>();

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannels();
        Notification ongoing = ongoingNotification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(1, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(1, ongoing);
        }
        if (worker == null || !worker.isAlive()) {
            running = true;
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "zhol:watch");
            wakeLock.acquire(12L * 60 * 60 * 1000);
            worker = new Thread(this::loop, "zhol-watch");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    private void loop() {
        SharedPreferences p = getSharedPreferences("zhol", MODE_PRIVATE);
        while (running) {
            try {
                String token = p.getString("token", "");
                if (token.isEmpty() || !p.getBoolean("online", false)) {
                    stopSelf();
                    return;
                }
                poll(p.getString("server", BuildConfig.DEFAULT_SERVER), token, p);
                Thread.sleep(8000);
            } catch (InterruptedException e) {
                return;
            } catch (Exception ignored) {
                try {
                    Thread.sleep(8000);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
    }

    private void poll(String base, String token, SharedPreferences p) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/driver/state?online=1").openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(8000);
        c.setRequestProperty("Authorization", "Bearer " + token);
        int code = c.getResponseCode();
        if (code == 401) {                       // вход устарел: останавливаемся, водитель войдёт заново в приложении
            p.edit().putString("token", "").putBoolean("online", false).apply();
            stopSelf();
            return;
        }
        if (code != 200) return;
        StringBuilder body = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"))) {
            String line;
            while ((line = r.readLine()) != null) body.append(line);
        }
        JSONObject j = new JSONObject(body.toString());
        boolean busy = !j.isNull("active");
        JSONArray orders = j.optJSONArray("orders");
        Set<String> current = new HashSet<>();
        if (orders != null) {
            for (int i = 0; i < orders.length(); i++) {
                JSONObject o = orders.getJSONObject(i);
                String id = o.getString("id");
                current.add(id);
                if (!seen.contains(id) && !busy && !MainActivity.visible) notifyOrder(o);
            }
        }
        seen = current;
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel(CH_SERVICE, "Вы на линии", NotificationManager.IMPORTANCE_LOW));
        NotificationChannel orders = new NotificationChannel(CH_ORDERS, "Новые заказы", NotificationManager.IMPORTANCE_HIGH);
        orders.enableVibration(true);
        nm.createNotificationChannel(orders);
    }

    private PendingIntent openApp() {
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification.Builder builder(String channel) {
        return Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, channel) : new Notification.Builder(this);
    }

    private Notification ongoingNotification() {
        return builder(CH_SERVICE)
                .setSmallIcon(android.R.drawable.ic_menu_directions)
                .setContentTitle("Вы на линии")
                .setContentText("Ждём новые заказы")
                .setOngoing(true)
                .setContentIntent(openApp())
                .build();
    }

    private void notifyOrder(JSONObject o) {
        try {
            String from = o.getJSONObject("from").optString("address", "Точка отправления");
            String to = o.getJSONObject("to").optString("address", "Точка назначения");
            Notification.Builder b = builder(CH_ORDERS)
                    .setSmallIcon(android.R.drawable.ic_menu_directions)
                    .setContentTitle("Новый заказ · " + o.getInt("price") + " ₸")
                    .setContentText(from + " → " + to)
                    .setStyle(new Notification.BigTextStyle().bigText(from + " → " + to))
                    .setAutoCancel(true)
                    .setContentIntent(openApp());
            if (Build.VERSION.SDK_INT < 26) {
                b.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
            }
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.notify(Math.abs(o.getString("id").hashCode()), b.build());
        } catch (Exception ignored) {
            // уведомление не показалось: следующая проверка попробует снова с другими заказами
        }
    }
}
