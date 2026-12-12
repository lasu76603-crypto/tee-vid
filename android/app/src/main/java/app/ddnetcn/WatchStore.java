package app.ddnetcn;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** 提醒名单与状态存 SharedPreferences，前端通过原生桥同步进来。 */
final class WatchStore {
    private static final String PREFS = "watch";

    private WatchStore() {}

    /** UA 带真实版本号（读包信息），发版不用再改三处写死字符串。 */
    static String userAgent(Context context) {
        try {
            String name = context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0).versionName;
            if (name != null && !name.isEmpty()) return "TeeVid/" + name;
        } catch (Exception ignored) {
        }
        return "TeeVid";
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void saveWatchList(Context context, String json) {
        prefs(context).edit().putString("watchList", json).apply();
    }

    static boolean remindersEnabled(Context context) {
        return prefs(context).getBoolean("enabled", true);
    }

    static void setRemindersEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean("enabled", enabled).apply();
    }

    static List<String> friends(Context context) {
        List<String> result = new ArrayList<>();
        try {
            JSONArray array = new JSONObject(
                    prefs(context).getString("watchList", "{}")).optJSONArray("friends");
            if (array != null) {
                for (int i = 0; i < array.length(); i++) {
                    String name = array.optString(i, "");
                    if (!name.isEmpty()) result.add(name);
                }
            }
        } catch (Exception ignored) {
        }
        return result;
    }

    static List<String[]> favoriteServers(Context context) {
        // 每项 [名字, 地址]
        List<String[]> result = new ArrayList<>();
        try {
            JSONArray array = new JSONObject(
                    prefs(context).getString("watchList", "{}")).optJSONArray("favoriteServers");
            if (array != null) {
                for (int i = 0; i < array.length(); i++) {
                    JSONObject item = array.optJSONObject(i);
                    if (item == null) continue;
                    String address = item.optString("address", "");
                    if (!address.isEmpty()) {
                        result.add(new String[]{item.optString("name", address), address});
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return result;
    }

    private static JSONObject settings(Context context) {
        try {
            JSONObject settings = new JSONObject(
                    prefs(context).getString("watchList", "{}")).optJSONObject("settings");
            return settings != null ? settings : new JSONObject();
        } catch (Exception ignored) {
            return new JSONObject();
        }
    }

    static boolean friendAlerts(Context context) {
        return settings(context).optBoolean("friendAlerts", true);
    }

    static boolean vacancyAlerts(Context context) {
        return settings(context).optBoolean("vacancyAlerts", true);
    }

    static long pollMs(Context context) {
        int minutes = settings(context).optInt("refreshMinutes", 3);
        if (minutes != 1 && minutes != 3 && minutes != 5 && minutes != 10) minutes = 3;
        return minutes * 60_000L;
    }

    // ---------- 更新推送 ----------
    static void saveUpdateConfig(Context context, String json) {
        prefs(context).edit().putString("updateConfig", json).apply();
    }

    private static JSONObject updateConfig(Context context) {
        try {
            return new JSONObject(prefs(context).getString("updateConfig", "{}"));
        } catch (Exception ignored) {
            return new JSONObject();
        }
    }

    static boolean updateAlerts(Context context) {
        return updateConfig(context).optBoolean("updateAlerts", true)
                && settings(context).optBoolean("updateAlerts", true);
    }

    static int currentVersionCode(Context context) {
        return updateConfig(context).optInt("currentVersionCode", 0);
    }

    static List<String> manifestUrls(Context context) {
        List<String> result = new ArrayList<>();
        JSONArray array = updateConfig(context).optJSONArray("manifestUrls");
        if (array != null) {
            for (int i = 0; i < array.length(); i++) {
                String url = array.optString(i, "");
                if (url.startsWith("https://")) result.add(url);
            }
        }
        return result;
    }

    static long lastUpdateCheckAt(Context context) {
        return prefs(context).getLong("lastUpdateCheckAt", 0);
    }

    static void setLastUpdateCheckAt(Context context, long at) {
        prefs(context).edit().putLong("lastUpdateCheckAt", at).apply();
    }

    static int notifiedUpdateVersion(Context context) {
        return prefs(context).getInt("notifiedUpdateVersion", 0);
    }

    static void setNotifiedUpdateVersion(Context context, int versionCode) {
        prefs(context).edit().putInt("notifiedUpdateVersion", versionCode).apply();
    }

    static boolean hasWatchTargets(Context context) {
        return (friendAlerts(context) && !friends(context).isEmpty())
                || (vacancyAlerts(context) && !favoriteServers(context).isEmpty());
    }
}
