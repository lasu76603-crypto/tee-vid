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
import java.io.File;
import java.io.FileOutputStream;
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
    private volatile boolean updateCancelled;
    private volatile HttpURLConnection updateConn;
    private volatile File downloadedUpdate;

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

    private void reportUpdate(String phase, long done, long total, String error) {
        JSONObject json = new JSONObject();
        try {
            json.put("phase", phase);
            json.put("downloaded", done);
            json.put("total", total);
            json.put("error", error);
        } catch (Exception ignored) {
        }
        String js = "window.__teevidUpdateProgress&&window.__teevidUpdateProgress("
                + JSONObject.quote(json.toString()) + ")";
        runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }

    /** 拉起系统安装器覆盖安装；没开「允许安装未知应用」先引导去设置开。 */
    private void installDownloadedUpdate() {
        File file = downloadedUpdate;
        if (file == null || !file.isFile()) {
            reportUpdate("error", 0, 0, "安装包找不到了，重新下载");
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            reportUpdate("need-permission", file.length(), file.length(), "");
            try {
                Intent settings = new Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                startActivity(settings);
            } catch (Exception e) {
                Toast.makeText(this, "去系统设置里允许 TeeVid 安装应用", Toast.LENGTH_LONG).show();
            }
            return;
        }
        try {
            Uri uri = Uri.parse("content://app.ddnetcn.files/" + file.getName());
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(uri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(install);
            reportUpdate("installing", file.length(), file.length(), "");
        } catch (Exception e) {
            reportUpdate("error", 0, 0, "安装器没拉起来，复制链接到浏览器下载也行");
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

        /** app 内下载新版：进度回调前端，可取消，下载完直接拉起系统安装器，不跳浏览器。 */
        @JavascriptInterface
        public boolean downloadUpdate(final String url, final String filename) {
            if (!url.startsWith("https://")) return false;
            updateCancelled = false;
            io.execute(() -> {
                File dir = new File(getCacheDir(), "updates");
                dir.mkdirs();
                String safe = filename.replaceAll("[^A-Za-z0-9._-]", "_");
                File part = new File(dir, safe + ".part");
                File dest = new File(dir, safe);
                try {
                    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                    updateConn = conn;
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setInstanceFollowRedirects(true);
                    conn.setRequestProperty("User-Agent", WatchStore.userAgent(MainActivity.this));
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) throw new Exception("下载失败（HTTP " + code + "）");
                    long total = conn.getContentLengthLong();
                    long done = 0;
                    long lastReport = 0;
                    try (InputStream in = conn.getInputStream();
                         FileOutputStream out = new FileOutputStream(part)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            if (updateCancelled) throw new Exception("cancelled");
                            out.write(buf, 0, n);
                            done += n;
                            long now = System.currentTimeMillis();
                            if (now - lastReport > 150 || done == total) {
                                lastReport = now;
                                reportUpdate("downloading", done, total, "");
                            }
                        }
                    }
                    if (updateCancelled) throw new Exception("cancelled");
                    if (done <= 0 || (total > 0 && done < total)) throw new Exception("下载不完整，再试一次");
                    if (dest.exists()) dest.delete();
                    if (!part.renameTo(dest)) throw new Exception("保存安装包失败");
                    downloadedUpdate = dest;
                    reportUpdate("downloaded", done, total > 0 ? total : done, "");
                    runOnUiThread(MainActivity.this::installDownloadedUpdate);
                } catch (Exception e) {
                    part.delete();
                    if (updateCancelled || "cancelled".equals(e.getMessage())) {
                        reportUpdate("cancelled", 0, 0, "");
                    } else {
                        reportUpdate("error", 0, 0,
                                e.getMessage() != null ? e.getMessage() : "下载失败");
                    }
                } finally {
                    updateConn = null;
                }
            });
            return true;
        }

        @JavascriptInterface
        public void cancelUpdateDownload() {
            updateCancelled = true;
            HttpURLConnection conn = updateConn;
            if (conn != null) conn.disconnect();
        }

        /** 允许未知来源后点「继续安装」走这里；没下载好返回 false。 */
        @JavascriptInterface
        public boolean installDownloadedUpdateBridge() {
            if (downloadedUpdate == null || !downloadedUpdate.isFile()) return false;
            runOnUiThread(MainActivity.this::installDownloadedUpdate);
            return true;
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
