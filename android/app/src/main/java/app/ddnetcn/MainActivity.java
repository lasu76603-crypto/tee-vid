package app.ddnetcn;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.view.ViewGroup;
import android.window.OnBackInvokedDispatcher;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONObject;

/** 主界面：全屏 WebView 加载打包进 APK 的前端，数据直连公开接口。 */
public class MainActivity extends Activity {
    private WebView webView;
    private final ExecutorService io = Executors.newFixedThreadPool(4);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#0b1026"));
        // 去掉右侧滚动条（保留滚动）：原生层关 + 前端 CSS 双保险
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setScrollBarStyle(android.view.View.SCROLLBARS_INSIDE_OVERLAY);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " " + WatchStore.userAgent(this));
        webView.setWebViewClient(new WebViewClient() {
            // 用虚拟 https 域名喂打包的前端：localStorage 和接口跨域都按正常网页走，
            // 比 file:// 在各家 WebView 上稳。
            @Override
            public WebResourceResponse shouldInterceptRequest(
                    WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("ddnet.local".equals(uri.getHost())) {
                    try {
                        InputStream stream = getAssets().open("index.html");
                        return new WebResourceResponse(
                                "text/html", "utf-8", 200, "OK", null, stream);
                    } catch (IOException e) {
                        return null;
                    }
                }
                return null;
            }
        });
        webView.setWebChromeClient(new WebChromeClient());
        webView.addJavascriptInterface(new Bridge(), "DDNetNative");
        setContentView(webView);
        if (savedInstanceState == null) {
            webView.loadUrl("https://ddnet.local/index.html");
        } else {
            webView.restoreState(savedInstanceState);
        }
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    this::handleSystemBack);
        }
        WatchService.startIfNeeded(this);
        handleUpdateIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleUpdateIntent(intent);
    }

    /** 点更新通知进来：直接打开更新页。 */
    private void handleUpdateIntent(Intent intent) {
        if (intent == null || !intent.getBooleanExtra("openUpdate", false)) return;
        webView.postDelayed(() -> webView.evaluateJavascript(
                "window.dispatchEvent(new Event('ddnet-open-update'))", null), 600);
    }

    /** 新版 APK 下载完拉起系统安装（覆盖装不丢数据）。 */
    private void watchDownloadInstall(long downloadId) {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                if (id != downloadId) return;
                try {
                    unregisterReceiver(this);
                } catch (Exception ignored) {
                }
                try {
                    DownloadManager manager =
                            (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    Uri uri = manager.getUriForDownloadedFile(downloadId);
                    if (uri == null) throw new Exception("下载文件找不到了");
                    Intent install = new Intent(Intent.ACTION_VIEW);
                    install.setDataAndType(uri, "application/vnd.android.package-archive");
                    install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(install);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this,
                            "下载好了，去下载文件夹点 APK 安装", Toast.LENGTH_LONG).show();
                }
            }
        };
        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(receiver, filter);
        }
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    /**
     * 系统返回键/手势逐层处理：转发给前端分层栈（皮肤详情→设置→
     * 查别人→登录跳过→根页双击退出）。前端返回 "exit" 才回桌面
     * （不销毁，保住状态）；JS 不可用时兜底回桌面，绝不卡死。
     */
    private void handleSystemBack() {
        if (webView == null) {
            moveTaskToBack(true);
            return;
        }
        webView.evaluateJavascript(
                "window.__teevidHandleBack ? window.__teevidHandleBack() : 'exit'",
                value -> {
                    if (value != null && value.contains("exit") && !value.contains("exit-hint")) {
                        moveTaskToBack(true);
                    }
                    // "handled" / "exit-hint"：前端已逐层处理或已提示，不退出
                });
    }

    @Override
    public void onBackPressed() {
        handleSystemBack();
    }

    @Override
    protected void onDestroy() {
        io.shutdownNow();
        super.onDestroy();
    }

    /** 前端调用的原生桥：抓文本（绕跨域）、复制、下载皮肤图、同步提醒名单。 */
    public class Bridge {
        @JavascriptInterface
        public void fetchText(final String id, final String url) {
            io.execute(() -> {
                String text = null;
                String error = null;
                try {
                    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(25000);
                    conn.setRequestProperty("User-Agent", WatchStore.userAgent(MainActivity.this));
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) throw new Exception("请求失败（HTTP " + code + "）");
                    StringBuilder sb = new StringBuilder();
                    try (BufferedReader reader = new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        char[] buf = new char[16384];
                        int n;
                        while ((n = reader.read(buf)) > 0) sb.append(buf, 0, n);
                    }
                    text = sb.toString();
                } catch (Exception e) {
                    error = e.getMessage() != null ? e.getMessage() : "请求失败";
                }
                final boolean ok = error == null;
                final String payload = ok ? text : error;
                runOnUiThread(() -> {
                    String js = "window.__ddnetCallbacks&&window.__ddnetCallbacks["
                            + JSONObject.quote(id) + "]&&window.__ddnetCallbacks["
                            + JSONObject.quote(id) + "](" + ok + "," + JSONObject.quote(payload) + ")";
                    webView.evaluateJavascript(js, null);
                });
            });
        }

        @JavascriptInterface
        public boolean copyText(String text) {
            try {
                ClipboardManager clipboard =
                        (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                clipboard.setPrimaryClip(ClipData.newPlainText("ddnet", text));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public boolean downloadFile(String url, String filename) {
            try {
                DownloadManager manager =
                        (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                request.setTitle(filename);
                request.setDescription("DDNet 皮肤图");
                request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS, filename);
                manager.enqueue(request);
                runOnUiThread(() -> Toast.makeText(
                        MainActivity.this, "正在下载 " + filename, Toast.LENGTH_SHORT).show());
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void setWatchList(String json) {
            WatchStore.saveWatchList(MainActivity.this, json);
            // 有了好友/收藏服才问通知权限，不一打开 app 就弹
            if (WatchStore.hasWatchTargets(MainActivity.this)) {
                runOnUiThread(MainActivity.this::requestNotificationPermission);
            }
            WatchService.startIfNeeded(MainActivity.this);
        }

        /** 设置页改提醒开关/间隔：两项都关就停后台服务，开任意一项就起。 */
        @JavascriptInterface
        public void setReminderSettings(String json) {
            boolean anyOn = true;
            try {
                JSONObject settings = new JSONObject(json);
                anyOn = settings.optBoolean("friendAlerts", true)
                        || settings.optBoolean("vacancyAlerts", true)
                        || settings.optBoolean("updateAlerts", true);
            } catch (Exception ignored) {
            }
            WatchStore.setRemindersEnabled(MainActivity.this, anyOn);
            if (anyOn) {
                if (WatchStore.hasWatchTargets(MainActivity.this)) {
                    runOnUiThread(MainActivity.this::requestNotificationPermission);
                }
                WatchService.startIfNeeded(MainActivity.this);
            } else {
                stopService(new android.content.Intent(MainActivity.this, WatchService.class));
            }
        }

        @JavascriptInterface
        public void setUpdateConfig(String json) {
            WatchStore.saveUpdateConfig(MainActivity.this, json);
            WatchService.startIfNeeded(MainActivity.this);
        }

        @JavascriptInterface
        public boolean downloadUpdate(String url, String filename) {
            try {
                DownloadManager manager =
                        (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                request.setTitle(filename);
                request.setDescription("TeeVid 新版");
                request.setMimeType("application/vnd.android.package-archive");
                request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS, filename);
                long id = manager.enqueue(request);
                runOnUiThread(() -> {
                    watchDownloadInstall(id);
                    Toast.makeText(MainActivity.this, "正在下载新版", Toast.LENGTH_SHORT).show();
                });
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void showUpdateNotification(String title, String text, int versionCode) {
            if (versionCode <= WatchStore.notifiedUpdateVersion(MainActivity.this)) return;
            WatchStore.setNotifiedUpdateVersion(MainActivity.this, versionCode);
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(
                        "watch_alerts", "上线与空位提醒", NotificationManager.IMPORTANCE_DEFAULT);
                manager.createNotificationChannel(channel);
            }
            Intent intent = new Intent(MainActivity.this, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            intent.putExtra("openUpdate", true);
            PendingIntent pending = PendingIntent.getActivity(MainActivity.this, 7, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(MainActivity.this, "watch_alerts")
                    : new Notification.Builder(MainActivity.this);
            manager.notify(3001, builder
                    .setSmallIcon(R.drawable.ic_launcher_foreground)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setStyle(new Notification.BigTextStyle().bigText(text))
                    .setAutoCancel(true)
                    .setContentIntent(pending)
                    .build());
        }

        @JavascriptInterface
        public boolean remindersEnabled() {
            return WatchStore.remindersEnabled(MainActivity.this);
        }
    }
}
