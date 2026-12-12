package app.ddnetcn;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 开机后恢复提醒服务（名单和开关都在 SharedPreferences 里）。 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        WatchService.startIfNeeded(context);
    }
}
