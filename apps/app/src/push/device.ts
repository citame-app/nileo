/**
 * This install's push registration (ADR 0033): the token the system's push service gives the
 * app, registered with the salon's Nileo under an id the app keeps, so a new token replaces the
 * old one instead of adding a device.
 *
 * iOS and macOS register with APNs through the system; Android with Firebase Cloud Messaging
 * through `ext/citame-fcm` (`provider: "fcm"`). An Android package built without a Firebase
 * configuration has no binding: `Push.available()` is false there and the app says notifications
 * are not available on the device (docs/native-app.md#release).
 */
import type { PushPlatform, PushProvider, PushStatus } from "@sob/contracts";
import { Notifications, platform, Storage, signal } from "nsh";
import { Push } from "nsh-extra";
import { account } from "../auth/session";
import { api } from "../data/api";
import { displayLocale } from "../data/preferences";

const ENABLED_KEY = "citame.push.enabled";
const DEVICE_ID_KEY = "citame.push.deviceId";

export const pushEnabled = signal(false);
/** An appointment a pressed notification asked to show; the shell opens it and clears it. */
export const openFromNotification = signal<string | null>(null);

let listening = false;

async function deviceId(): Promise<string> {
  const stored = await Storage.getItem(DEVICE_ID_KEY);
  if (stored) return stored;
  const created = crypto.randomUUID();
  await Storage.setItem(DEVICE_ID_KEY, created);
  return created;
}

const pushPlatform = (): PushPlatform | null =>
  (["ios", "android", "macos", "windows", "linux"] as const).find((os) => os === platform.os) ??
  null;

/** The provider that reaches this device through `Push`: the system's APNs on Apple, FCM on Android. */
export function providerFor(status: PushStatus): PushProvider | null {
  const os = pushPlatform();
  if (os === "ios" || os === "macos") return status.apns ? "apns" : null;
  if (os === "android") return status.fcm ? "fcm" : null;
  return null;
}

async function sendToken(token: string): Promise<void> {
  const client = api();
  const os = pushPlatform();
  if (!client || !os) return;
  const provider = providerFor(await client.push.status());
  if (!provider) return;
  await client.push.register(await deviceId(), {
    platform: os,
    provider,
    token,
    // Unlinking this device (here or from the web) stops its notifications too.
    appDeviceId: account()?.deviceId,
    locale: displayLocale().toLowerCase().startsWith("es") ? "es-ES" : "en",
  });
}

function listen() {
  if (listening) return;
  listening = true;
  Push.on("token", ({ token }) => {
    if (pushEnabled()) void sendToken(token).catch((error) => console.warn("push token", error));
  });
  Push.on("press", ({ payload }) => {
    const appointmentId = (payload as Record<string, unknown> | null)?.appointmentId;
    // The payload is untrusted: only an id shaped like one opens anything.
    if (typeof appointmentId === "string" && /^[0-9a-f-]{36}$/i.test(appointmentId))
      openFromNotification.set(appointmentId);
  });
}

export const pushAvailable = () => Push.available();

/** At launch, signed in: renews the registration when the user turned notifications on. */
export async function resumePush(): Promise<void> {
  pushEnabled.set((await Storage.getItem(ENABLED_KEY)) === "1");
  listen();
  if (!pushEnabled() || !(await Push.available())) return;
  Push.register()
    .then(({ token }) => sendToken(token))
    .catch((error) => console.warn("push register", error));
}

export type EnableResult = "enabled" | "denied" | "unavailable" | "server_off";

export async function enablePush(): Promise<EnableResult> {
  const client = api();
  if (!client || !(await Push.available())) return "unavailable";
  if (!providerFor(await client.push.status())) return "server_off";
  const permission = await Notifications.requestPermission();
  if (permission === "denied") return "denied";
  if (permission === "unavailable") return "unavailable";
  listen();
  const { token } = await Push.register();
  await sendToken(token);
  await Storage.setItem(ENABLED_KEY, "1");
  pushEnabled.set(true);
  return "enabled";
}

/** Stops notifications on this device; the server forgets its token. */
export async function disablePush(): Promise<void> {
  await Storage.setItem(ENABLED_KEY, "0");
  pushEnabled.set(false);
  const id = await Storage.getItem(DEVICE_ID_KEY);
  if (id)
    await api()
      ?.push.unregister(id)
      .catch(() => undefined);
}
