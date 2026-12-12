import { expect, test } from "bun:test";
import { desktopSalonSettingsSchema } from "@sob/contracts";
import { service } from "@sob/db";
import { actor, json, NOW, seedFixtures, setupApiTest } from "../../../test/helpers";
import { cloudListing } from "./cloud";

test("the owner publishes and removes a map pin, keeping drafts out of Cloud", async () => {
  const t = await setupApiTest({ dbSuffix: "cloud_map" });
  try {
    await t.reset();
    await seedFixtures(t.db);
    await t.db.update(service).set({ currency: "EUR" });
    const owner = await actor(t, "owner", "geo@example.org");
    async function edit(changes: object) {
      const { revision, generation } = desktopSalonSettingsSchema.parse(
        await (await json(t.app, "/admin/settings/desktop", "GET", undefined, owner.cookie)).json(),
      );
      return (
        await json(
          t.app,
          "/admin/settings/profile",
          "PUT",
          { generation, expectedRevision: revision, changes },
          owner.cookie,
        )
      ).status;
    }
    expect(await edit({ mapPin: "45,189" })).toBe(400);
    expect(
      await edit({ mapPin: "40.4168, -3.7038", address: "Madrid", category: "Peluquería" }),
    ).toBe(200);
    expect(await cloudListing(t.db, NOW)).toBeNull();
    expect(await edit({ published: true })).toBe(200);
    expect((await cloudListing(t.db, NOW))?.coordinates).toEqual({ lat: 40.4168, lng: -3.7038 });
    expect(await edit({ mapPin: null })).toBe(200);
    expect((await cloudListing(t.db, NOW))?.coordinates).toBeUndefined();
  } finally {
    await t.close();
  }
});
