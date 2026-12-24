import { type ClientHttp2Session, connect, constants } from "node:http2";
import type { PushPlatform } from "@sob/contracts";
import { importPKCS8, SignJWT } from "jose";
import {
  PermanentProviderError,
  type SendResult,
  TransientProviderError,
} from "../../notifications/providers/types";
import type { ApnsConfig, FcmConfig, PushConfig } from "./config";
import type { RenderedPush } from "./render";

export interface PushMessage extends RenderedPush {
  token: string;
  platform: PushPlatform;
}

/** The provider says the token will never work again: the device is disabled. */
export class InvalidPushTokenError extends PermanentProviderError {
  override name = "InvalidPushTokenError";
}

export interface PushSender {
  send(message: PushMessage): Promise<SendResult>;
  close?(): Promise<void>;
}

export interface Http2Request {
  /** `https://api.push.apple.com` or the sandbox origin. */
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
export interface Http2Response {
  status: number;
  headers: Record<string, string>;
  body: string;
}
/** One HTTP/2 POST. Injected in tests; production uses `createHttp2Transport`. */
export type ApnsTransport = ((request: Http2Request) => Promise<Http2Response>) & {
  close?(): Promise<void>;
};

/** Network calls of the push providers; tests pass fakes, so nothing leaves the machine. */
export interface PushTransports {
  /** FCM sends and the Google OAuth token exchange. */
  fetch?: typeof fetch;
  apns?: ApnsTransport;
}

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const REQUEST_TIMEOUT_MS = 30_000;

/** A short, safe error code: provider bodies are never stored or logged verbatim. */
const code = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z_]{1,64}$/.test(value) ? value : "unknown";

/**
 * Firebase Cloud Messaging HTTP v1. The OAuth access token is minted from the service account
 * (RS256 JWT bearer grant) and cached until a minute before it expires.
 */
export function createFcmSender(
  config: FcmConfig,
  options: { fetch?: typeof fetch; now?: () => Date } = {},
): PushSender {
  const request = options.fetch ?? fetch;
  const clock = options.now ?? (() => new Date());
  let cached: { token: string; expiresAt: number } | undefined;
  let minting: Promise<string> | undefined;

  async function mint(): Promise<string> {
    const now = Math.floor(clock().getTime() / 1000);
    const key = await importPKCS8(config.privateKey, "RS256");
    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({
        alg: "RS256",
        typ: "JWT",
        ...(config.privateKeyId ? { kid: config.privateKeyId } : {}),
      })
      .setIssuer(config.clientEmail)
      .setSubject(config.clientEmail)
      .setAudience(config.tokenUri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);
    let res: Response;
    try {
      res = await request(config.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new TransientProviderError("fcm_auth_network");
    }
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!res.ok || !body.access_token) {
      if (res.status >= 500 || res.status === 429)
        throw new TransientProviderError(`fcm_auth_${res.status}`);
      throw new PermanentProviderError(`fcm_auth_${code(body.error)}`);
    }
    cached = {
      token: body.access_token,
      expiresAt: clock().getTime() + ((body.expires_in ?? 3600) - 60) * 1000,
    };
    return body.access_token;
  }

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > clock().getTime()) return cached.token;
    minting ??= mint().finally(() => {
      minting = undefined;
    });
    return minting;
  }

  return {
    async send(message) {
      const token = await accessToken();
      const android = message.platform === "android";
      const payload = {
        message: {
          token: message.token,
          data: message.data,
          ...(android
            ? {
                android: {
                  priority: "HIGH",
                  notification: {
                    title: message.title,
                    body: message.body,
                    tag: message.collapseId,
                    sound: "default",
                  },
                },
              }
            : {
                apns: {
                  headers: {
                    "apns-push-type": "alert",
                    "apns-priority": "10",
                    "apns-collapse-id": message.collapseId,
                  },
                  payload: {
                    aps: {
                      alert: { title: message.title, body: message.body },
                      sound: "default",
                      "thread-id": message.threadId,
                    },
                  },
                },
              }),
        },
      };
      let res: Response;
      try {
        res = await request(
          `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
      } catch {
        throw new TransientProviderError("fcm_network");
      }
      const body = (await res.json().catch(() => ({}))) as {
        name?: string;
        error?: { status?: string; details?: { errorCode?: string }[] };
      };
      if (res.ok) return { messageId: body.name ?? "" };
      const reason =
        body.error?.details?.find((detail) => detail.errorCode)?.errorCode ?? body.error?.status;
      if (
        reason === "UNREGISTERED" ||
        reason === "INVALID_ARGUMENT" ||
        reason === "SENDER_ID_MISMATCH"
      )
        throw new InvalidPushTokenError(`fcm_${reason.toLowerCase()}`);
      if (res.status === 401) {
        cached = undefined;
        throw new TransientProviderError("fcm_401");
      }
      if (res.status === 429 || res.status >= 500)
        throw new TransientProviderError(`fcm_${res.status}`);
      throw new PermanentProviderError(`fcm_${code(reason ?? String(res.status))}`);
    },
  };
}

/** APNs token-based auth: an ES256 JWT, renewed every 40 minutes (Apple allows up to 60). */
export function createApnsSender(
  config: ApnsConfig,
  options: { transport?: ApnsTransport; now?: () => Date } = {},
): PushSender {
  const transport = options.transport ?? createHttp2Transport();
  const clock = options.now ?? (() => new Date());
  const origin =
    config.environment === "sandbox"
      ? "https://api.sandbox.push.apple.com"
      : "https://api.push.apple.com";
  let cached: { jwt: string; issuedAt: number } | undefined;

  async function providerToken(): Promise<string> {
    const now = clock().getTime();
    if (cached && now - cached.issuedAt < 40 * 60_000) return cached.jwt;
    const key = await importPKCS8(config.key, "ES256");
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: config.keyId })
      .setIssuer(config.teamId)
      .setIssuedAt(Math.floor(now / 1000))
      .sign(key);
    cached = { jwt, issuedAt: now };
    return jwt;
  }

  return {
    async send(message) {
      const jwt = await providerToken();
      const expiration = Math.floor(clock().getTime() / 1000) + 24 * 3600;
      let res: Http2Response;
      try {
        res = await transport({
          origin,
          path: `/3/device/${message.token}`,
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": config.bundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-expiration": String(expiration),
            "apns-collapse-id": message.collapseId,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            aps: {
              alert: { title: message.title, body: message.body },
              sound: "default",
              "thread-id": message.threadId,
            },
            ...message.data,
          }),
        });
      } catch {
        throw new TransientProviderError("apns_network");
      }
      if (res.status === 200) return { messageId: res.headers["apns-id"] ?? "" };
      let reason = "";
      try {
        reason = (JSON.parse(res.body) as { reason?: string }).reason ?? "";
      } catch {
        /* An empty or non-JSON body keeps only the status. */
      }
      if (
        res.status === 410 ||
        (res.status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))
      )
        throw new InvalidPushTokenError(`apns_${code(reason || "Unregistered")}`);
      if (res.status === 403 && reason === "ExpiredProviderToken") {
        cached = undefined;
        throw new TransientProviderError("apns_ExpiredProviderToken");
      }
      if (res.status === 429 || res.status >= 500)
        throw new TransientProviderError(`apns_${res.status}`);
      throw new PermanentProviderError(`apns_${code(reason || String(res.status))}`);
    },
    close: () => transport.close?.() ?? Promise.resolve(),
  };
}

/**
 * HTTP/2 client for APNs (`node:http2`; APNs speaks nothing else). One session per origin is
 * kept open, as Apple asks, and replaced when it closes or fails.
 */
export function createHttp2Transport(): ApnsTransport {
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (origin: string) => {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const created = connect(origin);
    const forget = () => {
      if (sessions.get(origin) === created) sessions.delete(origin);
    };
    created.on("error", forget);
    created.on("goaway", forget);
    created.on("close", forget);
    created.unref();
    sessions.set(origin, created);
    return created;
  };
  const send = (request: Http2Request) =>
    new Promise<Http2Response>((resolve, reject) => {
      const stream = session(request.origin).request({
        [constants.HTTP2_HEADER_METHOD]: "POST",
        [constants.HTTP2_HEADER_PATH]: request.path,
        ...request.headers,
      });
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => stream.close(constants.NGHTTP2_CANCEL));
      let status = 0;
      const headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      stream.on("response", (incoming) => {
        status = Number(incoming[constants.HTTP2_HEADER_STATUS]);
        for (const [name, value] of Object.entries(incoming))
          if (typeof value === "string") headers[name] = value;
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () =>
        status
          ? resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") })
          : reject(new Error("apns_no_response")),
      );
      stream.on("error", reject);
      // After `end` this is a no-op; a stream cancelled by the timeout ends here instead.
      stream.on("close", () => reject(new Error("apns_stream_closed")));
      stream.end(request.body);
    });
  return Object.assign(send, {
    async close() {
      for (const open of sessions.values()) open.close();
      sessions.clear();
    },
  });
}

/** Senders for the configured providers; a provider left unconfigured has none. */
export function createPushSenders(
  config: PushConfig | undefined,
  transports: PushTransports = {},
  now?: () => Date,
): Partial<Record<"fcm" | "apns", PushSender>> {
  return {
    ...(config?.fcm ? { fcm: createFcmSender(config.fcm, { fetch: transports.fetch, now }) } : {}),
    ...(config?.apns
      ? { apns: createApnsSender(config.apns, { transport: transports.apns, now }) }
      : {}),
  };
}
