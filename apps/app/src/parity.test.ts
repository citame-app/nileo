import type { CashDrawers, CashSession, ReviewSummary } from "@sob/contracts";
import { describe, expect, test } from "nsh/test";
import { guestReady, guestServiceIds, toggledGuestService } from "./screens/booking/NewBooking";
import { csv, csvAmount, csvCell, csvRate } from "./screens/business/finance-csv";
import { shiftMonth } from "./screens/business/MessageUsage";
import { distributionRows, nextPage, reviewShareText } from "./screens/business/review-insights";
import {
  canOpenAnother,
  drawerTitle,
  freeStaff,
  singleRegister,
  validReopenReason,
  withSession,
} from "./screens/money/drawers";
import { internalUseItems } from "./screens/money/InternalUse";
import { manualProviderName, payoutStatusTone } from "./screens/money/Payouts";
import {
  editorRates,
  exemptionToSend,
  isZeroRate,
  rateForRegime,
  taxChanges,
  taxFormWithRegime,
} from "./tax";

function session(id: string, patch: Partial<CashSession> = {}): CashSession {
  return {
    id,
    name: null,
    staffId: null,
    staffName: null,
    reopenedAt: null,
    reopenCount: 0,
    openingCents: 0,
    openedAt: "2026-12-10T09:00:00.000Z",
    closedAt: null,
    expectedCents: 0,
    countedCents: null,
    differenceCents: null,
    movements: [],
    ...patch,
  } as CashSession;
}

function drawers(patch: Partial<CashDrawers> = {}): CashDrawers {
  return { sessions: [], closed: [], maxOpen: 1, perStaff: false, canReopen: false, ...patch };
}

describe("Cajones de caja", () => {
  test("an open drawer replaces itself in place", () => {
    const before = drawers({ sessions: [session("a"), session("b")], maxOpen: 3 });
    const next = withSession(before, session("a", { expectedCents: 500 }));
    expect(next.sessions.map((s) => s.id)).toEqual(["a", "b"]);
    expect(next.sessions[0]?.expectedCents).toBe(500);
  });

  test("a closed drawer moves to the closed list, newest first", () => {
    const before = drawers({ sessions: [session("a")], closed: [session("z", { closedAt: "x" })] });
    const next = withSession(before, session("a", { closedAt: "2026-12-10T20:00:00.000Z" }));
    expect(next.sessions).toEqual([]);
    expect(next.closed.map((s) => s.id)).toEqual(["a", "z"]);
  });

  test("a reopened drawer leaves the closed list", () => {
    const before = drawers({ closed: [session("a", { closedAt: "x" })] });
    const next = withSession(before, session("a", { reopenCount: 1 }));
    expect(next.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(next.closed).toEqual([]);
  });

  test("the maximum decides whether another drawer opens", () => {
    expect(canOpenAnother(drawers({ sessions: [session("a")], maxOpen: 1 }))).toBe(false);
    expect(canOpenAnother(drawers({ sessions: [session("a")], maxOpen: 2 }))).toBe(true);
    expect(singleRegister(drawers({ maxOpen: 1 }))).toBe(true);
    expect(singleRegister(drawers({ maxOpen: 4 }))).toBe(false);
  });

  test("professionals with an open drawer are not offered again", () => {
    const open = drawers({ sessions: [session("a", { staffId: "s1" })], perStaff: true });
    expect(freeStaff([{ id: "s1" }, { id: "s2" }], open)).toEqual([{ id: "s2" }]);
  });

  test("a drawer is named by its name, then its professional", () => {
    expect(drawerTitle(session("a", { name: "Recepción", staffName: "Ana" }), "Caja")).toBe(
      "Recepción",
    );
    expect(drawerTitle(session("a", { staffName: "Ana" }), "Caja")).toBe("Ana");
    expect(drawerTitle(session("a"), "Caja")).toBe("Caja");
  });

  test("reopening needs a reason of 3 to 300 characters", () => {
    expect(validReopenReason("  ok ")).toBe(false);
    expect(validReopenReason("Recuento mal")).toBe(true);
    expect(validReopenReason("x".repeat(301))).toBe(false);
  });
});

describe("Consumo interno", () => {
  test("only the basket's products, one line each", () => {
    expect(
      internalUseItems([
        { kind: "product", id: "p1", name: "Champú", quantity: 2 },
        { kind: "service", id: "s1", name: "Corte", quantity: 1 },
        { kind: "custom", name: "Otro", quantity: 1 },
        { kind: "product", id: "p1", name: "Champú", quantity: 1 },
      ]),
    ).toEqual([{ productId: "p1", name: "Champú", quantity: 3 }]);
  });
});

describe("Reseñas", () => {
  const summary: ReviewSummary = {
    total: 4,
    average: 4.5,
    distribution: [
      { rating: 5, count: 3 },
      { rating: 4, count: 1 },
    ],
  };

  test("five rows, 5 stars first, with their share", () => {
    const rows = distributionRows(summary);
    expect(rows.map((row) => row.rating)).toEqual([5, 4, 3, 2, 1]);
    expect(rows[0]?.share).toBe(0.75);
    expect(rows[4]?.count).toBe(0);
  });

  test("recent pages by id, rating sorts by position", () => {
    expect(nextPage("recent", { nextBefore: "r1", nextOffset: null })).toEqual({ before: "r1" });
    expect(nextPage("best", { nextBefore: null, nextOffset: 20 })).toEqual({ offset: 20 });
    expect(nextPage("worst", { nextBefore: "r1", nextOffset: null })).toBeNull();
  });

  test("the shared text carries stars, words, who and where", () => {
    expect(
      reviewShareText({
        publicName: "Lucía",
        rating: 4,
        body: " Muy bien ",
        services: [{ name: "Corte" }],
        salonName: "Nileo",
      }),
    ).toBe("★★★★☆\n“Muy bien”\n— Lucía · Corte\nNileo");
  });
});

describe("CSV", () => {
  test("cells are quoted when needed and formulas are neutralised", () => {
    expect(csvCell('Dice "hola", ya')).toBe('"Dice ""hola"", ya"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell(null)).toBe("");
    expect(
      csv([
        ["a", 1],
        ["b", 2],
      ]),
    ).toBe("a,1\nb,2");
  });

  test("amounts in euros and rates in percent", () => {
    expect(csvAmount(1250)).toBe("12.50");
    expect(csvAmount(-5)).toBe("-0.05");
    expect(csvAmount(null)).toBe("");
    expect(csvRate(950)).toBe("9.5");
  });
});

describe("Mensajes del mes", () => {
  test("months move across years", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-06", 0)).toBe("2026-06");
  });
});

describe("Liquidaciones", () => {
  test("statuses have a tone and manual providers a name", () => {
    expect(payoutStatusTone("paid")).toBe("success");
    expect(payoutStatusTone("failed")).toBe("danger");
    expect(payoutStatusTone("something")).toBe("neutral");
    expect(manualProviderName("addon")).toBe("Addon Payments");
    expect(manualProviderName("redsys")).toBe("Redsys");
  });
});

describe("Régimen fiscal", () => {
  test("editors offer the regime's rates plus a saved one", () => {
    expect(editorRates("igic")[0]).toBe(700);
    expect(editorRates("iva", 1234)).toContain(1234);
    expect(editorRates(null)).toEqual([2100, 1000, 400, 0]);
  });

  test("changing the regime moves defaults to its general rate unless it has them", () => {
    expect(rateForRegime("igic", 2100)).toBe(700);
    expect(rateForRegime("igic", 0)).toBe(0);
    expect(taxFormWithRegime({ regime: "iva", serviceRate: 2100, productRate: 0 }, "igic")).toEqual(
      { regime: "igic", serviceRate: 700, productRate: 0 },
    );
  });

  test("only what changed is saved", () => {
    const before = { regime: "iva" as const, serviceRate: 2100, productRate: 2100 };
    expect(taxChanges(before, before)).toEqual({});
    expect(taxChanges(before, { ...before, regime: "igic", serviceRate: 700 })).toEqual({
      taxRegime: "igic",
      defaultServiceTaxBasisPoints: 700,
    });
  });

  test("an exemption cause only goes with a 0 % rate", () => {
    expect(isZeroRate(0, 2100)).toBe(true);
    expect(isZeroRate(null, 0)).toBe(true);
    expect(isZeroRate(null, 2100)).toBe(false);
    expect(exemptionToSend(0, 2100, "E1")).toBe("E1");
    expect(exemptionToSend(2100, 2100, "E1")).toBeNull();
  });
});

describe("Reserva de grupo", () => {
  const guest = { key: "g", name: "Ana", phone: "", staffId: "s1", serviceIds: null };

  test("a guest without own services takes the first person's", () => {
    expect(guestServiceIds(guest, ["a", "b"])).toEqual(["a", "b"]);
    expect(guestServiceIds({ serviceIds: ["c"] }, ["a"])).toEqual(["c"]);
  });

  test("the first tap starts from the first person's services", () => {
    expect(toggledGuestService(null, ["a", "b"], "b")).toEqual(["a"]);
    expect(toggledGuestService(["a"], ["a", "b"], "c")).toEqual(["a", "c"]);
  });

  test("a guest needs a name, a professional and a service", () => {
    expect(guestReady(guest)).toBe(true);
    expect(guestReady({ ...guest, serviceIds: [] })).toBe(false);
    expect(guestReady({ ...guest, staffId: null })).toBe(false);
  });
});
