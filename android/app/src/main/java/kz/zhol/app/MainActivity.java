package kz.zhol.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Оболочка вокруг веб-приложения: открывает страницу пассажира или водителя из сервера,
 * просит доступ к геопозиции, открывает звонки и ссылки в других приложениях.
 * Адрес сервера вшивается при сборке или вводится на первом запуске.
 */
public class MainActivity extends Activity {
    static volatile boolean visible = false;

    private SharedPreferences prefs;
    private WebView web;
    private String base = "";
    private GeolocationPermissions.Callback geoCallback;
    private String geoOrigin;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("zhol", MODE_PRIVATE);
        if (BuildConfig.IS_DRIVER) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        base = prefs.getString("server", BuildConfig.DEFAULT_SERVER);
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 2);
        }
        if (base.isEmpty()) showSetup(); else showWeb();
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        if (web != null) web.onResume();
    }

    @Override
    protected void onPause() {
        visible = false;
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    /* ---------- ввод адреса сервера ---------- */

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }

    private void showSetup() {
        web = null;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));
        box.setBackgroundColor(Color.WHITE);

        TextView title = new TextView(this);
        title.setText("Адрес сервера");
        title.setTextSize(26);
        title.setTextColor(Color.BLACK);
        box.addView(title);

        TextView hint = new TextView(this);
        hint.setText("Введите адрес, по которому работает сервер такси, например https://zhol.example.com");
        hint.setTextColor(Color.GRAY);
        hint.setPadding(0, dp(8), 0, dp(16));
        box.addView(hint);

        final EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("https://");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(base);
        box.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button ok = new Button(this);
        ok.setText("Продолжить");
        ok.setOnClickListener(v -> {
            String url = normalize(input.getText().toString());
            if (url == null) {
                Toast.makeText(this, "Введите корректный адрес", Toast.LENGTH_SHORT).show();
                return;
            }
            base = url;
            prefs.edit().putString("server", url).apply();
            showWeb();
        });
        box.addView(ok);
        setContentView(box);
    }

    static String normalize(String raw) {
        String u = raw == null ? "" : raw.trim();
        if (u.isEmpty()) return null;
        if (!u.startsWith("http://") && !u.startsWith("https://")) u = "https://" + u;
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        Uri p = Uri.parse(u);
        return p.getHost() == null || p.getHost().isEmpty() ? null : u;
    }

    /* ---------- веб-страница ---------- */

    private void showWeb() {
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " ZholApp/" + BuildConfig.VERSION_NAME);
        web.addJavascriptInterface(new Bridge(), "ZholNative");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handle(request.getUrl());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    String html = "<html><body style='font-family:sans-serif;padding:32px'>"
                            + "<h2>Нет связи с сервером</h2><p>Проверьте интернет и адрес сервера.</p>"
                            + "<p><a href='zhol://retry'>Повторить</a></p>"
                            + "<p><a href='zhol://settings'>Изменить адрес сервера</a></p></body></html>";
                    view.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    callback.invoke(origin, true, false);
                } else {
                    geoCallback = callback;
                    geoOrigin = origin;
                    requestPermissions(new String[]{
                            android.Manifest.permission.ACCESS_FINE_LOCATION,
                            android.Manifest.permission.ACCESS_COARSE_LOCATION}, 1);
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.confirm()).show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Отмена", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                final EditText field = new EditText(MainActivity.this);
                field.setText(defaultValue);
                new AlertDialog.Builder(MainActivity.this).setMessage(message).setView(field)
                        .setPositiveButton("OK", (d, w) -> result.confirm(field.getText().toString()))
                        .setNegativeButton("Отмена", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });

        web.loadUrl(base + BuildConfig.START_PATH);
    }

    private boolean handle(Uri u) {
        String scheme = u.getScheme() == null ? "" : u.getScheme();
        if (scheme.equals("zhol")) {
            if ("settings".equals(u.getHost())) showSetup();
            else if (web != null) web.loadUrl(base + BuildConfig.START_PATH);
            return true;
        }
        Uri b = Uri.parse(base);
        boolean isWeb = scheme.equals("http") || scheme.equals("https");
        if (isWeb && b.getHost() != null && b.getHost().equalsIgnoreCase(u.getHost())) return false;   // наш сайт остаётся внутри приложения
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u));       // звонки, карты, чужие сайты открываются снаружи
        } catch (Exception ignored) {
            Toast.makeText(this, "Не удалось открыть ссылку", Toast.LENGTH_SHORT).show();
        }
        return true;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == 1 && geoCallback != null) {
            boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
            geoCallback.invoke(geoOrigin, ok, false);
            geoCallback = null;
        }
    }

    /* ---------- мост для веб-страницы ---------- */

    private class Bridge {
        /** Страница водителя сообщает, вошёл ли водитель и на линии ли он. От этого зависит фоновая проверка заказов. */
        @JavascriptInterface
        public void session(String token, boolean online) {
            String t = token == null ? "" : token;
            prefs.edit().putString("token", t).putBoolean("online", online).apply();
            Intent service = new Intent(MainActivity.this, OrderWatcher.class);
            if (BuildConfig.IS_DRIVER && online && !t.isEmpty()) {
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(service); else startService(service);
            } else {
                stopService(service);
            }
        }

        @JavascriptInterface
        public void share(String text) {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/plain");
            send.putExtra(Intent.EXTRA_TEXT, text);
            startActivity(Intent.createChooser(send, "Поделиться поездкой"));
        }
    }
}
