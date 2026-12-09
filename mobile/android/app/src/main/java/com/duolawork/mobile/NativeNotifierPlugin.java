package com.duolawork.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "NativeNotifier",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public final class NativeNotifierPlugin extends Plugin {
    private static final String CHANNEL_APPROVAL = "duolawork_approval";
    private static final String CHANNEL_COMPLETION = "duolawork_completion";
    private static final String EXTRA_THREAD_ID = "duolawork_thread_id";
    private static final String EXTRA_CARD_ID = "duolawork_card_id";

    private static volatile NativeNotifierPlugin activeInstance;
    private static volatile JSObject pendingTap;

    public static void handleLaunchIntent(Intent intent) {
        if (intent == null) return;
        String threadId = intent.getStringExtra(EXTRA_THREAD_ID);
        if (threadId == null || threadId.trim().isEmpty()) return;
        String cardId = intent.getStringExtra(EXTRA_CARD_ID);
        intent.removeExtra(EXTRA_THREAD_ID);
        intent.removeExtra(EXTRA_CARD_ID);

        JSObject tap = new JSObject();
        tap.put("threadId", threadId.trim());
        if (cardId != null && !cardId.trim().isEmpty()) {
            tap.put("cardId", cardId.trim());
        }

        NativeNotifierPlugin instance = activeInstance;
        if (instance != null && instance.hasListeners("notificationTapped")) {
            instance.notifyListeners("notificationTapped", tap);
        } else {
            pendingTap = tap;
        }
    }

    @Override
    public void load() {
        activeInstance = this;
        ensureChannel("approval", "soft");
        ensureChannel("completion", "soft");
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    private String normalizeSound(String raw) {
        if ("drop".equals(raw) || "breeze".equals(raw) || "system".equals(raw) || "silent".equals(raw)) {
            return raw;
        }
        return "soft";
    }

    private String ensureChannel(String kind, String rawSound) {
        boolean isApproval = "approval".equals(kind);
        String sound = normalizeSound(rawSound);
        String baseId = isApproval ? CHANNEL_APPROVAL : CHANNEL_COMPLETION;
        String channelId = "system".equals(sound) ? baseId : baseId + "_" + sound;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return channelId;

        Context context = getContext();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return channelId;
        if (manager.getNotificationChannel(channelId) != null) return channelId;

        int importance = isApproval ? NotificationManager.IMPORTANCE_HIGH : NotificationManager.IMPORTANCE_DEFAULT;
        String baseName = isApproval ? "待审批与确认提醒" : "对话与任务完成提醒";
        String suffix = "soft".equals(sound) ? "（轻柔木琴）"
            : "drop".equals(sound) ? "（静谧水滴）"
            : "breeze".equals(sound) ? "（微风轻铃）"
            : "silent".equals(sound) ? "（静音）" : "";
        NotificationChannel channel = new NotificationChannel(channelId, baseName + suffix, importance);
        channel.setDescription(isApproval
            ? "智能体请求执行命令、审批或方案确认时即时提醒"
            : "后台对话、Mate 或定时任务完成后提醒");
        channel.enableVibration(isApproval);

        if ("silent".equals(sound)) {
            channel.setSound(null, null);
        } else if (!"system".equals(sound)) {
            String resName = isApproval ? ("dw_" + sound + "_approval") : ("dw_" + sound);
            int resId = context.getResources().getIdentifier(resName, "raw", context.getPackageName());
            if (resId != 0) {
                Uri soundUri = Uri.parse(ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + context.getPackageName() + "/" + resId);
                AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
                channel.setSound(soundUri, attrs);
            }
        }
        manager.createNotificationChannel(channel);
        return channelId;
    }

    private boolean hasNotifyPermission() {
        Context context = getContext();
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return getPermissionState("notifications") == PermissionState.GRANTED;
        }
        return true;
    }

    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", hasNotifyPermission());
        call.resolve(res);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
            return;
        }
        JSObject res = new JSObject();
        res.put("granted", hasNotifyPermission());
        call.resolve(res);
    }

    @PermissionCallback
    private void notificationsPermissionCallback(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", hasNotifyPermission());
        call.resolve(res);
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void notify(PluginCall call) {
        if (!hasNotifyPermission()) {
            JSObject skipped = new JSObject();
            skipped.put("shown", false);
            skipped.put("reason", "permission_denied");
            call.resolve(skipped);
            return;
        }
        Context context = getContext();
        String id = call.getString("id", String.valueOf(System.currentTimeMillis()));
        String kind = call.getString("kind", "completion");
        String sound = normalizeSound(call.getString("sound", "soft"));
        String title = call.getString("title", "DuolaWork");
        String body = call.getString("body", "");
        String threadId = call.getString("threadId", "");
        String cardId = call.getString("cardId", "");

        String channelId = ensureChannel(kind, sound);
        int priority = "approval".equals(kind) ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT;

        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (threadId != null && !threadId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_THREAD_ID, threadId.trim());
        }
        if (cardId != null && !cardId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_CARD_ID, cardId.trim());
        }
        int notifId = id.hashCode();
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent pendingIntent = PendingIntent.getActivity(context, notifId, launchIntent, flags);

        int iconRes = context.getApplicationInfo().icon;
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(iconRes != 0 ? iconRes : android.R.drawable.ic_dialog_info)
            .setContentTitle(title != null && !title.isEmpty() ? title : "DuolaWork")
            .setContentText(body != null ? body : "")
            .setPriority(priority)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent);
        if ("silent".equals(sound)) {
            builder.setSilent(true);
        }
        if (body != null && body.length() > 36) {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(body));
        }

        NotificationManagerCompat.from(context).notify(notifId, builder.build());
        JSObject res = new JSObject();
        res.put("shown", true);
        call.resolve(res);
    }

    @PluginMethod
    public void takePendingTap(PluginCall call) {
        JSObject tap = pendingTap;
        pendingTap = null;
        JSObject res = new JSObject();
        if (tap != null) {
            res.put("tap", tap);
        }
        call.resolve(res);
    }
}
