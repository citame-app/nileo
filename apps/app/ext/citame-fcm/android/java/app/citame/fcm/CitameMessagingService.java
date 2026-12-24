package app.citame.fcm;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Locale;
import java.util.Map;

/**
 * Firebase's messaging service for the Nileo app ({@code citame-fcm}'s Rust hears what it reports).
 *
 * <p>While the app is behind, Firebase itself shows the notifications the API sends ({@code
 * android.notification}), and a press opens the app's launch activity with the message's data as extras, which NSH
 * hands to {@code Push.on("press")}. While the app is in front Firebase shows nothing and calls {@link
 * #onMessageReceived}: the message goes to {@code Push.on("notification")}, and the notification shows as {@code
 * Push}'s foreground presentation says, with the same press.
 */
public class CitameMessagingService extends FirebaseMessagingService {
    /** The channel of the appointment notices, also Firebase's default (the crate's manifest meta-data). */
    public static final String CHANNEL = "citame_notices";

    private static final int SHOW = 1;

    @Override
    public void onNewToken(String token) {
        try {
            nativeToken(token);
        } catch (UnsatisfiedLinkError notLoaded) {
            // The app is not running: it asks for the token again when it starts.
        }
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> data = message.getData();
        RemoteMessage.Notification notification = message.getNotification();
        int presentation;
        try {
            presentation = nativeMessage(
                    message.getMessageId() == null ? "" : message.getMessageId(), Json.of(data));
        } catch (UnsatisfiedLinkError notLoaded) {
            presentation = SHOW;
        }
        if (notification != null && (presentation & SHOW) != 0) show(this, notification, data);
    }

    /** Posts `notification` as Firebase would, its press opening the app with `data`. */
    static void show(Context context, RemoteMessage.Notification notification, Map<String, String> data) {
        ensureChannel(context);
        Intent open = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (open == null) return;
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        for (Map.Entry<String, String> entry : data.entrySet()) open.putExtra(entry.getKey(), entry.getValue());
        String tag = notification.getTag();
        int request = tag == null ? (int) System.currentTimeMillis() : tag.hashCode();
        PendingIntent press = PendingIntent.getActivity(
                context, request, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification shown = new Notification.Builder(context, CHANNEL)
                .setSmallIcon(context.getApplicationInfo().icon)
                .setContentTitle(notification.getTitle())
                .setContentText(notification.getBody())
                .setStyle(new Notification.BigTextStyle().bigText(notification.getBody()))
                .setAutoCancel(true)
                .setContentIntent(press)
                .build();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(tag, 0, shown);
    }

    /** Makes the notices' channel, named in the device's language (Spanish or English). */
    public static void ensureChannel(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL) != null) return;
        boolean spanish = "es".equals(Locale.getDefault().getLanguage());
        manager.createNotificationChannel(new NotificationChannel(
                CHANNEL, spanish ? "Avisos de citas" : "Appointment notices", NotificationManager.IMPORTANCE_HIGH));
    }

    /** A new token for this device (`citame-fcm`'s Rust). */
    static native void nativeToken(String token);

    /** A message that arrived in front, its data as JSON: how it shows (bit 0: show it). */
    static native int nativeMessage(String id, String data);

    /** A string map as a JSON object. */
    static final class Json {
        private Json() {}

        static String of(Map<String, String> map) {
            StringBuilder out = new StringBuilder("{");
            boolean first = true;
            for (Map.Entry<String, String> entry : map.entrySet()) {
                if (!first) out.append(',');
                first = false;
                string(out, entry.getKey());
                out.append(':');
                string(out, entry.getValue());
            }
            return out.append('}').toString();
        }

        private static void string(StringBuilder out, String value) {
            if (value == null) {
                out.append("null");
                return;
            }
            out.append('"');
            for (int i = 0; i < value.length(); i++) {
                char c = value.charAt(i);
                switch (c) {
                    case '"': out.append("\\\""); break;
                    case '\\': out.append("\\\\"); break;
                    case '\n': out.append("\\n"); break;
                    case '\r': out.append("\\r"); break;
                    case '\t': out.append("\\t"); break;
                    default:
                        if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
                        else out.append(c);
                }
            }
            out.append('"');
        }
    }
}
