import { expect, test } from "bun:test";
import { settlementReconciliationSchema } from "@sob/contracts";
import { checkoutPayment } from "@sob/db";
import { actor, json, NOW, seedFixtures, setupApiTest } from "../../../test/helpers";

test("settlement checks orders beyond the first 500 and reports truncated results", async () => {
  const t = await setupApiTest({ dbSuffix: "payout_limit" });
  try {
    await t.reset();
    await seedFixtures(t.db);
    const owner = await actor(t, "owner", "settlement@example.com");
    const sale = await json(
      t.app,
      "/admin/commerce/checkouts",
      "POST",
      {
        lines: [{ kind: "custom", description: "Treatment", quantity: 1, unitAmountCents: 1000 }],
        idempotencyKey: crypto.randomUUID(),
      },
      owner.cookie,
    );
    expect(sale.status).toBe(201);
    const { id } = (await sale.json()) as { id: string };
    const rows = Array.from({ length: 502 }, (_, i) => ({
      checkoutId: id,
      method: "online_card" as const,
      provider: "stripe" as const,
      bankOrder: String(123400000000 + i),
      amountCents: 1,
      idempotencyKey: crypto.randomUUID(),
      requestHash: "test",
      status: "succeeded" as const,
      createdAt: NOW,
    }));
    await t.db.insert(checkoutPayment).values(rows);
    async function compare(n: number) {
      const csv = [
        "Fecha;Pedido;Importe",
        ...rows.slice(0, n).map((row) => `02/03/2026;${row.bankOrder};0,01`),
      ].join("\n");
      const res = await json(
        t.app,
        "/admin/commerce/payouts/reconciliation",
        "POST",
        { csv },
        owner.cookie,
      );
      expect(res.status).toBe(200);
      return settlementReconciliationSchema.parse(await res.json());
    }
    const regular = await compare(500);
    expect(regular.matched).toBe(500);
    expect(regular.missing).toHaveLength(2);
    const large = await compare(1);
    expect(large.missing).toHaveLength(500);
    expect(large).toMatchObject({ missingTruncated: true });
  } finally {
    await t.close();
  }
}, 60000);
