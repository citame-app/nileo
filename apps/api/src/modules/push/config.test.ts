import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../config";
import { parsePushConfig } from "./config";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const account = JSON.stringify({
  type: "service_account",
  project_id: "citame-test",
  private_key_id: "kid-1",
  private_key: rsa,
  client_email: "push@citame-test.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
});
const apns = { APNS_KEY: p8, APNS_KEY_ID: "ABCDE12345", APNS_TEAM_ID: "TEAM123456" };

describe("parsePushConfig", () => {
  test("push is off when nothing is set", () => {
    expect(parsePushConfig({})).toEqual({ fcm: undefined, apns: undefined });
    expect(loadConfig({ BETTER_AUTH_SECRET: "x".repeat(32) }).notifications.push).toEqual({
      fcm: undefined,
      apns: undefined,
    });
  });

  test("reads the Firebase service account inline or from a file", () => {
    const inline = parsePushConfig({ FCM_SERVICE_ACCOUNT: account });
    expect(inline.fcm).toMatchObject({
      projectId: "citame-test",
      clientEmail: "push@citame-test.iam.gserviceaccount.com",
      privateKeyId: "kid-1",
      tokenUri: "https://oauth2.googleapis.com/token",
    });
    const dir = mkdtempSync(join(tmpdir(), "sob-push-"));
    try {
      const path = join(dir, "firebase.json");
      writeFileSync(path, account);
      expect(parsePushConfig({ FCM_SERVICE_ACCOUNT: path }).fcm?.projectId).toBe("citame-test");
      expect(
        loadConfig({ BETTER_AUTH_SECRET: "x".repeat(32), FCM_SERVICE_ACCOUNT_FILE: path })
          .notifications.push?.fcm?.projectId,
      ).toBe("citame-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a broken service account at start-up", () => {
    expect(() => parsePushConfig({ FCM_SERVICE_ACCOUNT: "{not json" })).toThrow(/valid JSON/);
    expect(() =>
      parsePushConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify({ type: "service_account" }) }),
    ).toThrow(/project_id/);
    expect(() =>
      parsePushConfig({
        FCM_SERVICE_ACCOUNT: JSON.stringify({ ...JSON.parse(account), private_key: p8 }),
      }),
    ).toThrow(/RSA/);
    expect(() => parsePushConfig({ FCM_SERVICE_ACCOUNT: "/nonexistent/firebase.json" })).toThrow(
      /cannot read/,
    );
  });

  test("reads the APNs key with defaults for the bundle and the environment", () => {
    expect(parsePushConfig(apns).apns).toEqual({
      key: p8.trim(),
      keyId: "ABCDE12345",
      teamId: "TEAM123456",
      bundleId: "app.citame",
      environment: "production",
    });
    expect(
      parsePushConfig({ ...apns, APNS_ENVIRONMENT: "sandbox", APNS_BUNDLE_ID: "es.salon.app" })
        .apns,
    ).toMatchObject({ environment: "sandbox", bundleId: "es.salon.app" });
  });

  test("rejects a partial or invalid APNs setup", () => {
    expect(() => parsePushConfig({ APNS_KEY: p8 })).toThrow(/together/);
    expect(() => parsePushConfig({ ...apns, APNS_KEY: rsa })).toThrow(/p8/);
    expect(() => parsePushConfig({ ...apns, APNS_KEY_ID: "short" })).toThrow(/APNS_KEY_ID/);
    expect(() => parsePushConfig({ ...apns, APNS_ENVIRONMENT: "development" })).toThrow(
      /APNS_ENVIRONMENT/,
    );
  });
});
