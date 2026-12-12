package app.ddnetcn;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 好友在线 / 收藏服空位提醒。
 * 形态：一条常驻通知实时显示状态（最接近流体云胶囊的落地形态；
 * OPPO 流体云正式接入需要厂商申请审核，本 app 未获批，不假装已上岛），
 * 好友刚上线、收藏服刚空出位置时另外弹一条提醒。
 * 按设置里的刷新间隔拉服务器列表（默认 3 分钟），名单为空或用户关掉就停；
 * 好友上线、收藏服空位两项提醒可在设置里分别关。
 */
public class WatchService extends Service {
    private static final String CHANNEL_ONGOING = "watch_ongoing";
    private static final String CHANNEL_ALERTS = "watch_alerts";
    private static final int ONGOING_ID = 1001;
    // 四条官方 master 线路轮着试，哪条通走哪条，国内外网络都兼容。
    private static final String[] SERVERS_URLS = {
            "https://master1.ddnet.org/ddnet/15/servers.json",
            "https://master2.ddnet.org/ddnet/15/servers.json",
            "https://master3.ddnet.org/ddnet/15/servers.json",
            "https://master4.ddnet.org/ddnet/15/servers.json",
    };

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private boolean running = false;
    private boolean firstPoll = true;
    private final Set<String> onlineFriends = new HashSet<>();
    private final Map<String, Boolean> serverWasFull = new HashMap<>();
    private int alertSeq = 2000;

    private final Runnable pollTask = new Runnable() {
        @Override
        public void run() {
            io.execute(WatchService.this::pollOnce);
            handler.postDelayed(this, WatchStore.pollMs(WatchService.this));
        }
    };

    static void startIfNeeded(Context context) {
        boolean watch = WatchStore.remindersEnabled(context) && WatchStore.hasWatchTargets(context);
        boolean update = WatchStore.updateAlerts(context) && !WatchStore.manifestUrls(context).isEmpty();
        if (!watch && !update) return;
        Intent intent = new Intent(context, WatchService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
            else context.startService(intent);
        } catch (Exception ignored) {
            // 后台启动被系统拦时不崩，下次打开 app 再起
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannels();
        Notification notification = buildOngoing("正在看着好友和收藏服…", "");
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(ONGOING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(ONGOING_ID, notification);
        }
        if (!running) {
            running = true;
            handler.post(pollTask);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        handler.removeCallbacks(pollTask);
        io.shutdownNow();
        super.onDestroy();
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel ongoing = new NotificationChannel(
                CHANNEL_ONGOING, "好友与收藏服状态", NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("常驻显示好友在线和收藏服空位");
        manager.createNotificationChannel(ongoing);
        NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS, "上线与空位提醒", NotificationManager.IMPORTANCE_DEFAULT);
        alerts.setDescription("好友刚上线、收藏服刚空出位置时提醒");
        manager.createNotificationChannel(alerts);
    }

    private PendingIntent openAppIntent() {
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification buildOngoing(String title, String text) {
        Intent stopIntent = new Intent(this, StopWatchReceiver.class);
        PendingIntent stopPending = PendingIntent.getBroadcast(this, 1, stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ONGOING)
                : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openAppIntent())
                .addAction(new Notification.Action.Builder(null, "关闭提醒", stopPending).build());
        // 安卓 16 实时动态（Live Updates）：系统支持就申请上胶囊，不支持静默跳过
        try {
            Method promoted = Notification.Builder.class.getMethod(
                    "setRequestPromotedOngoing", boolean.class);
            promoted.invoke(builder, true);
            Method shortText = Notification.Builder.class.getMethod(
                    "setShortCriticalText", String.class);
            shortText.invoke(builder, title);
        } catch (Exception ignored) {
        }
        return builder.build();
    }

    private void notifyAlert(String title, String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ALERTS)
                : new Notification.Builder(this);
        Notification notification = builder
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setContentIntent(openAppIntent())
                .build();
        getSystemService(NotificationManager.class).notify(alertSeq++, notification);
    }

    private void pollOnce() {
        boolean friendAlerts = WatchStore.friendAlerts(this);
        boolean vacancyAlerts = WatchStore.vacancyAlerts(this);
        List<String> friends = friendAlerts ? WatchStore.friends(this) : java.util.Collections.emptyList();
        List<String[]> favorites = vacancyAlerts ? WatchStore.favoriteServers(this) : java.util.Collections.emptyList();
        maybeCheckUpdate();
        if (!WatchStore.remindersEnabled(this) || (friends.isEmpty() && favorites.isEmpty())) {
            if (WatchStore.updateAlerts(this) && !WatchStore.manifestUrls(this).isEmpty()) {
                // 只剩更新检查时保留服务低频查新版，常驻通知如实说明
                Notification notification = buildOngoing("更新提醒开着", "有新版会弹通知");
                getSystemService(NotificationManager.class).notify(ONGOING_ID, notification);
                return;
            }
            handler.post(() -> {
                stopForeground(true);
                stopSelf();
            });
            return;
        }
        try {
            JSONObject data = new JSONObject(fetchServersText());
            JSONArray servers = data.optJSONArray("servers");
            if (servers == null) return;
            Set<String> friendSet = new HashSet<>(friends);
            Map<String, String> friendWhere = new HashMap<>(); // 昵称 -> 服务器 · 地图
            Map<String, int[]> serverState = new HashMap<>(); // 地址 -> [人数, 上限]
            Map<String, String> serverMap = new HashMap<>();
            for (int i = 0; i < servers.length(); i++) {
                JSONObject server = servers.optJSONObject(i);
                if (server == null) continue;
                JSONObject info = server.optJSONObject("info");
                if (info == null) continue;
                JSONArray clients = info.optJSONArray("clients");
                int players = clients != null ? clients.length() : 0;
                int max = info.optInt("max_clients", 0);
                String address = pickAddress(server.optJSONArray("addresses"));
                if (!address.isEmpty()) {
                    serverState.put(address, new int[]{players, max});
                    JSONObject map = info.optJSONObject("map");
                    serverMap.put(address, map != null ? map.optString("name", "") : "");
                }
                if (clients == null) continue;
                for (int j = 0; j < clients.length(); j++) {
                    JSONObject client = clients.optJSONObject(j);
                    if (client == null) continue;
                    String name = client.optString("name", "");
                    if (friendSet.contains(name) && !friendWhere.containsKey(name)) {
                        JSONObject map = info.optJSONObject("map");
                        friendWhere.put(name, info.optString("name", "")
                                + " · " + (map != null ? map.optString("name", "") : ""));
                    }
                }
            }

            // 好友刚上线提醒（首轮只记状态不弹，避免一开 app 刷屏）
            for (String friend : friends) {
                boolean online = friendWhere.containsKey(friend);
                if (online && !onlineFriends.contains(friend) && !firstPoll) {
                    notifyAlert(friend + " 上线了", "正在 " + friendWhere.get(friend));
                }
                if (online) onlineFriends.add(friend);
                else onlineFriends.remove(friend);
            }
            // 收藏服刚空出位置提醒
            int vacancyCount = 0;
            StringBuilder vacancyText = new StringBuilder();
            for (String[] favorite : favorites) {
                int[] state = serverState.get(favorite[1]);
                if (state == null || state[1] <= 0) continue;
                boolean full = state[0] >= state[1];
                Boolean wasFull = serverWasFull.get(favorite[1]);
                if (!full) {
                    vacancyCount++;
                    if (vacancyText.length() > 0) vacancyText.append("；");
                    vacancyText.append(favorite[0]).append(" ").append(state[0])
                            .append("/").append(state[1]);
                    if (Boolean.TRUE.equals(wasFull) && !firstPoll) {
                        notifyAlert("收藏服有空位了",
                                favorite[0] + " 现在 " + state[0] + "/" + state[1]
                                        + " 人，地图 " + serverMap.getOrDefault(favorite[1], ""));
                    }
                }
                serverWasFull.put(favorite[1], full);
            }

            String title;
            StringBuilder text = new StringBuilder();
            if (!friendAlerts) {
                title = vacancyCount > 0 ? "收藏服有空位" : "收藏服暂时没空位";
            } else if (friendWhere.isEmpty()) {
                title = "好友都不在线";
            } else {
                title = friendWhere.size() + " 位好友在线";
                for (Map.Entry<String, String> entry : friendWhere.entrySet()) {
                    if (text.length() > 0) text.append("；");
                    text.append(entry.getKey()).append(" @ ").append(entry.getValue());
                }
            }
            if (vacancyCount > 0) {
                if (text.length() > 0) text.append("\n");
                text.append("收藏服有空位：").append(vacancyText);
            }
            Notification notification = buildOngoing(title, text.toString());
            getSystemService(NotificationManager.class).notify(ONGOING_ID, notification);
            firstPoll = false;
        } catch (Exception ignored) {
            // 网络抖动这一轮跳过，下一轮再试，不刷错误通知
        }
    }

    /** 后台查新版：最多 6 小时一次，同一新版只推一次，清单拉不到静默。 */
    private void maybeCheckUpdate() {
        try {
            if (!WatchStore.updateAlerts(this)) return;
            List<String> urls = WatchStore.manifestUrls(this);
            int current = WatchStore.currentVersionCode(this);
            if (urls.isEmpty() || current <= 0) return;
            long now = System.currentTimeMillis();
            if (now - WatchStore.lastUpdateCheckAt(this) < 6 * 60 * 60_000L) return;
            WatchStore.setLastUpdateCheckAt(this, now);
            for (String url : urls) {
                try {
                    JSONObject manifest = new JSONObject(fetchText(url));
                    int versionCode = manifest.optInt("versionCode", 0);
                    String versionName = manifest.optString("versionName", "").trim();
                    String apkUrl = manifest.optString("apkUrl", "").trim();
                    if (versionCode <= 0 || versionName.isEmpty() || !apkUrl.startsWith("https://")) continue;
                    if (versionCode > current
                            && versionCode > WatchStore.notifiedUpdateVersion(this)) {
                        WatchStore.setNotifiedUpdateVersion(this, versionCode);
                        String notes = manifest.optString("notes", "").trim();
                        notifyUpdate("TeeVid 有新版 " + versionName,
                                notes.isEmpty() ? "点开看看更新内容" : notes);
                    }
                    return;
                } catch (Exception ignored) {
                    // 这条清单线路不通，试下一条
                }
            }
        } catch (Exception ignored) {
            // 更新检查失败静默，不影响好友提醒
        }
    }

    private void notifyUpdate(String title, String text) {
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra("openUpdate", true);
        PendingIntent pending = PendingIntent.getActivity(this, 7, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ALERTS)
                : new Notification.Builder(this);
        Notification notification = builder
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setContentIntent(pending)
                .build();
        getSystemService(NotificationManager.class).notify(3001, notification);
    }

    private String pickAddress(JSONArray addresses) {
        if (addresses == null) return "";
        String fallback = "";
        for (int i = 0; i < addresses.length(); i++) {
            String address = addresses.optString(i, "");
            if (address.startsWith("tw-0.6")) return stripScheme(address);
            if (fallback.isEmpty()) fallback = address;
        }
        return stripScheme(fallback);
    }

    private String stripScheme(String address) {
        return address.replaceFirst("^[a-z0-9.+-]+://", "");
    }

    private String fetchServersText() throws Exception {
        Exception last = null;
        for (String url : SERVERS_URLS) {
            try {
                String text = fetchText(url);
                if (text.contains("\"servers\"")) return text;
            } catch (Exception e) {
                last = e;
            }
        }
        throw last != null ? last : new Exception("所有线路都拉不到服务器列表");
    }

    private String fetchText(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(15000);
        conn.setRequestProperty("User-Agent", WatchStore.userAgent(this));
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            char[] buf = new char[16384];
            int n;
            while ((n = reader.read(buf)) > 0) sb.append(buf, 0, n);
        }
        return sb.toString();
    }
}
