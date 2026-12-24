import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auditLog, instagramConnection, portfolioPhoto, staffProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { openToken } from "./instagram";

const TOKEN = "IGAAFixtureLongLivedToken0123456789";
let mediaHost = "https://scontent-mad1-1.cdninstagram.com/v/t51/photo.jpg";
let calls: string[] = [];
let image: Buffer;
let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let manager: Actor;
let professional: Actor;

async function instagramFetch(url: string) {
  calls.push(url);
  const parsed = new URL(url);
  if (parsed.hostname !== "graph.instagram.com") {
    return new Response(new Uint8Array(image), { headers: { "content-type": "image/jpeg" } });
  }
  if (parsed.searchParams.get("access_token") !== TOKEN)
    return Response.json({ error: { code: 190 } }, { status: 400 });
  if (parsed.pathname === "/v23.0/me")
    return Response.json({ user_id: "17841400000000001", username: "salon.fixture" });
  if (parsed.pathname === "/v23.0/me/media")
    return Response.json({
      data: [
        {
          id: "18000000000000001",
          caption: "Balayage cobrizo ✨",
          media_type: "IMAGE",
          media_url: "https://scontent-mad1-1.cdninstagram.com/v/t51/thumb.jpg",
          permalink: "https://www.instagram.com/p/fixture/",
          timestamp: "2026-02-20T10:00:00+0000",
        },
        { id: "18000000000000002", media_type: "VIDEO" },
      ],
      paging: { cursors: { after: "QVFI" } },
    });
  if (parsed.pathname === "/v23.0/18000000000000001")
    return Response.json({ id: "18000000000000001", media_type: "IMAGE", media_url: mediaHost });
  return new Response(null, { status: 404 });
}

beforeAll(async () => {
  image = await sharp({
    create: { width: 1440, height: 1440, channels: 3, background: "#b4532a" },
  })
    .jpeg({ quality: 95 })
    .toBuffer();
  t = await setupApiTest({ dbSuffix: "instagram", deps: { instagramFetch } });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  calls = [];
  mediaHost = "https://scontent-mad1-1.cdninstagram.com/v/t51/photo.jpg";
  await t.reset();
  f = await seedFixtures(t.db);
  await t.db
    .update(staffProfile)
    .set({ accessPreset: "manager" })
    .where(eq(staffProfile.id, f.beaId));
  [owner, manager, professional] = await Promise.all([
    actor(t, "owner", "ig-owner@test.local"),
    actor(t, "staff", "ig-manager@test.local", { staffProfileId: f.beaId }),
    actor(t, "staff", "ig-pro@test.local", { staffProfileId: f.anaId }),
  ]);
});
const call = (who: Actor, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who.cookie);
const importBody = {
  mediaId: "18000000000000001",
  caption: "Balayage cobrizo",
  alt: "Melena larga con mechas cobrizas",
  serviceId: null,
};

test("the owner links the account; the token is stored sealed", async () => {
  expect(
    (await call(manager, "/admin/portfolio/instagram", "PUT", { accessToken: TOKEN })).status,
  ).toBe(403);
  const bad = await call(owner, "/admin/portfolio/instagram", "PUT", {
    accessToken: "IGAAWrongToken000000000000000",
  });
  expect(bad.status).toBe(409);
  const linked = await call(owner, "/admin/portfolio/instagram", "PUT", { accessToken: TOKEN });
  expect(linked.status, await linked.clone().text()).toBe(200);
  expect(await linked.json()).toMatchObject({
    connected: true,
    username: "salon.fixture",
    canManage: true,
  });
  const [row] = await t.db.select().from(instagramConnection);
  expect(row?.sealedToken).not.toContain(TOKEN);
  expect(openToken(t.config.auth.secret, row?.sealedToken ?? "")).toBe(TOKEN);
  expect(await (await call(manager, "/admin/portfolio/instagram")).json()).toMatchObject({
    connected: true,
    canManage: false,
  });
  expect((await call(professional, "/admin/portfolio/instagram")).status).toBe(403);
  const unlinked = await call(owner, "/admin/portfolio/instagram", "DELETE");
  expect(await unlinked.json()).toMatchObject({ connected: false });
  const actions = (
    await t.db.select().from(auditLog).where(eq(auditLog.entity, "instagram_connection"))
  ).map((r) => r.action);
  expect(actions.sort()).toEqual(["instagram.connected", "instagram.disconnected"]);
});

test("photos import as private drafts; videos are not listed and foreign hosts are refused", async () => {
  expect((await call(manager, "/admin/portfolio/instagram/media")).status).toBe(409);
  await call(owner, "/admin/portfolio/instagram", "PUT", { accessToken: TOKEN });
  const page = (await (await call(manager, "/admin/portfolio/instagram/media")).json()) as {
    media: { id: string; kind: string; caption: string | null }[];
    next: string | null;
  };
  expect(page.media).toEqual([
    expect.objectContaining({
      id: "18000000000000001",
      kind: "image",
      caption: "Balayage cobrizo ✨",
    }),
  ]);
  expect(page.next).toBeNull();

  const imported = await call(manager, "/admin/portfolio/instagram/import", "POST", {
    ...importBody,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(imported.status, await imported.clone().text()).toBe(201);
  const draft = (await imported.json()) as { id: string; status: string; width: number };
  expect(draft.status).toBe("draft");
  expect(draft.width).toBeLessThanOrEqual(1024);
  const [stored] = await t.db.select().from(portfolioPhoto).where(eq(portfolioPhoto.id, draft.id));
  expect(stored?.status).toBe("draft");
  const [audit] = await t.db.select().from(auditLog).where(eq(auditLog.action, "portfolio.upload"));
  expect(audit?.metadata).toMatchObject({ source: "instagram" });

  mediaHost = "https://evil.example/photo.jpg";
  const before = calls.length;
  const refused = await call(manager, "/admin/portfolio/instagram/import", "POST", {
    ...importBody,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status).toBe(409);
  expect(calls.slice(before).some((url) => url.includes("evil.example"))).toBe(false);
  expect(
    (
      await call(professional, "/admin/portfolio/instagram/import", "POST", {
        ...importBody,
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBe(403);
});

test("a day-old token close to expiry is refreshed before use", async () => {
  await call(owner, "/admin/portfolio/instagram", "PUT", { accessToken: TOKEN });
  await t.db.update(instagramConnection).set({
    refreshedAt: new Date(NOW.getTime() - 50 * 86_400_000),
    expiresAt: new Date(NOW.getTime() + 5 * 86_400_000),
  });
  await call(owner, "/admin/portfolio/instagram/media");
  expect(calls.some((url) => url.includes("/refresh_access_token"))).toBe(true);
});
