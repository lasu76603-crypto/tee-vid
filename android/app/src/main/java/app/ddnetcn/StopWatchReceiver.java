package app.ddnetcn;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 常驻通知上的「关闭提醒」按钮。 */
public class StopWatchReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        WatchStore.setRemindersEnabled(context, false);
        context.stopService(new Intent(context, WatchService.class));
    }
}
