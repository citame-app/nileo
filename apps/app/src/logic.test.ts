import { describe, expect, test } from "nsh/test";
import { challengeFor } from "./auth/pkce";
import {
  authorizeUrl,
  codeExchangeBody,
  isLoopbackRedirect,
  proofMessage,
  readCallback,
} from "./auth/protocol";
import { normalizeServer, usesLoopbackSignIn } from "./config";
import {
  addDays,
  dateIn,
  dayRange,
  formatWeek,
  formatWeekdayInitial,
  startOfDay,
  startOfWeek,
  weekDays,
  weekRange,
} from "./format";
import { processingOf, processingRanges } from "./processing";
import { formatCentsString, formatMargin, movementNote } from "./screens/business/product-costs";
import { countSummary, draftChanged, lineState, nextDraft } from "./screens/business/stock-take";

describe("normalizeServer", () => {
  test("takes a bare host as HTTPS", () => {
    expect(normalizeServer(" salon.example.com/ ")).toBe("https://salon.example.com");
  });
  test("refuses plain HTTP off this machine, paths and credentials", () => {
    expect(normalizeServer("http://salon.example.com")).toBe(null);
    expect(normalizeServer("https://salon.example.com/app")).toBe(null);
    expect(normalizeServer("https://user:pw@salon.example.com")).toBe(null);
    expect(normalizeServer("")).toBe(null);
  });
  test("allows HTTP to a local server and the Android emulator's host", () => {
    expect(normalizeServer("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeServer("http://10.0.2.2:3000")).toBe("http://10.0.2.2:3000");
  });
});

describe("sign-in protocol", () => {
  const server = "https://salon.example.com";

  test("the S256 challenge is base64url(SHA-256(verifier)), as OpenSSL computes it", async () => {
    expect(await challengeFor("dBjftJeZ4CVP-mJ92aXcBdwMOkEgnBgclMIVF8fLzIc")).toBe(
      "KFKprOiFS2mFlMHkPYtIszm2s7UkTghWpJ4S-7p4w9U",
    );
  });

  test("asks for the app's scope and audience", () => {
    const url = new URL(authorizeUrl({ server, state: "s", challenge: "c" }));
    expect(url.pathname).toBe("/api/auth/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("sob-app");
    expect(url.searchParams.get("scope")).toBe("app:sign-in");
    expect(url.searchParams.get("resource")).toBe(`${server}/api/auth/app`);
    expect(url.searchParams.get("redirect_uri")).toBe("citame://oauth/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  test("only the redirect with the request's state counts", () => {
    expect(readCallback("citame://oauth/callback?code=abc&state=s", "s")).toEqual({
      kind: "code",
      code: "abc",
    });
    expect(readCallback("citame://oauth/callback?code=abc&state=other", "s").kind).toBe("invalid");
    expect(readCallback("citame://evil/callback?code=abc&state=s", "s").kind).toBe("invalid");
    expect(readCallback("citame://oauth/callback?error=access_denied&state=s", "s").kind).toBe(
      "denied",
    );
  });

  test("the code exchange names the verifier and the audience", () => {
    const body = new URLSearchParams(codeExchangeBody({ server, code: "abc", verifier: "v" }));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code_verifier")).toBe("v");
    expect(body.get("resource")).toBe(`${server}/api/auth/app`);
  });

  test("desktops name their loopback port, and only that redirect counts", () => {
    const loopback = "http://127.0.0.1:49152/callback";
    const url = new URL(
      authorizeUrl({ server, state: "s", challenge: "c", redirectUri: loopback }),
    );
    expect(url.searchParams.get("redirect_uri")).toBe(loopback);
    expect(readCallback(`${loopback}?code=abc&state=s`, "s", loopback)).toEqual({
      kind: "code",
      code: "abc",
    });
    // Another port, host or path is not this sign-in's listener.
    expect(
      readCallback("http://127.0.0.1:5000/callback?code=abc&state=s", "s", loopback).kind,
    ).toBe("invalid");
    expect(
      readCallback("http://localhost:49152/callback?code=abc&state=s", "s", loopback).kind,
    ).toBe("invalid");
    expect(readCallback(`${loopback}?code=abc&state=s`, "s").kind).toBe("invalid");
    const body = new URLSearchParams(
      codeExchangeBody({ server, code: "abc", verifier: "v", redirectUri: loopback }),
    );
    expect(body.get("redirect_uri")).toBe(loopback);
  });

  test("the desktops sign in through the loopback, the phones through the scheme", () => {
    expect(["macos", "windows", "linux"].every(usesLoopbackSignIn)).toBe(true);
    expect(["ios", "android", "web"].some(usesLoopbackSignIn)).toBe(false);
  });

  test("a loopback redirect is 127.0.0.1, a port and /callback only", () => {
    expect(isLoopbackRedirect("http://127.0.0.1:49152/callback")).toBe(true);
    expect(isLoopbackRedirect("http://127.0.0.1/callback")).toBe(false);
    expect(isLoopbackRedirect("http://localhost:49152/callback")).toBe(false);
    expect(isLoopbackRedirect("https://127.0.0.1:49152/callback")).toBe(false);
    expect(isLoopbackRedirect("http://127.0.0.1:49152/other")).toBe(false);
    expect(isLoopbackRedirect("http://127.0.0.1:49152/callback?x=1")).toBe(false);
    expect(isLoopbackRedirect("http://user@127.0.0.1:49152/callback")).toBe(false);
    expect(isLoopbackRedirect("not a url")).toBe(false);
  });

  test("a proof signs six lines, as the API verifies them", () => {
    expect(
      proofMessage({ server, deviceId: "d", action: "token", issuedAt: 1700000000, nonce: "n" }),
    ).toBe(`citame-app-v1\n${server}/api/auth/app\nd\ntoken\n1700000000\nn`);
  });
});

describe("salon days", () => {
  test("a Madrid day starts at its own midnight, across DST", () => {
    expect(startOfDay("2026-07-01", "Europe/Madrid").toISOString()).toBe(
      "2026-06-30T22:00:00.000Z",
    );
    expect(startOfDay("2026-12-01", "Europe/Madrid").toISOString()).toBe(
      "2026-11-30T23:00:00.000Z",
    );
    // The spring change: that day is 23 hours long.
    const range = dayRange("2026-03-29", "Europe/Madrid");
    expect((new Date(range.to).getTime() - new Date(range.from).getTime()) / 3_600_000).toBe(23);
  });
  test("dates in the salon's zone, and moving by days", () => {
    expect(dateIn(new Date("2026-06-30T22:30:00Z"), "Europe/Madrid")).toBe("2026-07-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("salon weeks", () => {
  test("a week runs Monday to Sunday", () => {
    expect(startOfWeek("2026-12-09")).toBe("2026-12-07"); // a Wednesday
    expect(startOfWeek("2026-12-07")).toBe("2026-12-07"); // a Monday
    expect(startOfWeek("2026-12-13")).toBe("2026-12-07"); // a Sunday
    expect(startOfWeek("2027-01-01")).toBe("2026-12-28"); // across the year
    expect(weekDays("2026-12-09")).toEqual([
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
      "2026-12-13",
    ]);
  });
  test("a week's range is from the Monday's midnight to the next Monday's, across DST", () => {
    expect(weekRange("2026-12-09", "Europe/Madrid")).toEqual({
      from: "2026-12-06T23:00:00.000Z",
      to: "2026-12-13T23:00:00.000Z",
    });
    // The autumn change: that week is an hour longer.
    const range = weekRange("2026-10-25", "Europe/Madrid");
    expect(range.from).toBe("2026-10-18T22:00:00.000Z");
    expect(range.to).toBe("2026-10-25T23:00:00.000Z");
  });
  test("weekday initials and the week's title, in Spanish", () => {
    expect(weekDays("2026-12-09").map((d) => formatWeekdayInitial(d, "es-ES"))).toEqual([
      "L",
      "M",
      "X",
      "J",
      "V",
      "S",
      "D",
    ]);
    expect(formatWeek("2026-12-09", "es-ES")).toBe("7 dic – 13 dic");
  });
});

describe("stock counts", () => {
  const draft = {
    id: "0198f5a0-7b1c-7000-8000-000000000500",
    number: 3,
    status: "draft" as const,
    version: 2,
    warehouseId: null,
    warehouseName: null,
    countedOn: "2026-03-09",
    includeEmpty: false,
    note: "Shelf B",
    lineCount: 1,
    updatedByName: null,
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    finishedAt: null,
    differenceUnits: null,
    productsMissingCost: null,
    generation: "reviewed",
    lines: [
      {
        productId: "0198f5a0-7b1c-7000-8000-000000000100",
        name: "Serum",
        sku: "S",
        unitLabel: "unit",
        counted: 3,
        expected: 5,
        recordedQuantity: null,
        quantityDelta: null,
      },
    ],
  };
  const line = (productId: string, counted: string, expected: number, reserved = 0) => ({
    productId,
    name: "Product",
    sku: "P",
    counted,
    expected,
    reserved,
  });

  test("a counted value is compared with the units expected when it was counted", () => {
    expect(lineState(line("a", " ", 5))).toEqual({ kind: "empty" });
    expect(lineState(line("a", "5", 5))).toEqual({ kind: "matches" });
    expect(lineState(line("a", "3", 5))).toEqual({ kind: "difference", delta: -2 });
    expect(lineState(line("a", "1", 5, 2))).toEqual({ kind: "belowReserved", reserved: 2 });
    expect(lineState(line("a", "2,5", 5))).toEqual({ kind: "invalid" });
  });

  test("the next draft keeps every counted line and refuses invalid ones", () => {
    const lines = [
      line(draft.lines[0]?.productId ?? "", "3", 5),
      line("b", "4", 4),
      line("c", "", 1),
    ];
    expect(countSummary(lines)).toEqual({ counted: 2, differences: 1, invalid: 0 });
    const next = nextDraft(draft, lines);
    expect(next?.version).toBe(2);
    expect(next?.warehouseId).toBe("main");
    expect(next?.lines).toEqual([
      { productId: draft.lines[0]?.productId, counted: 3, expected: 5 },
      { productId: "b", counted: 4, expected: 4 },
    ]);
    expect(nextDraft(draft, [line("b", "x", 4)])).toBe(null);
  });

  test("a draft is changed only when what was counted differs", () => {
    const same = new Map([
      [draft.lines[0]?.productId ?? "", line(draft.lines[0]?.productId ?? "", "3", 5)],
    ]);
    expect(draftChanged(draft, same)).toBe(false);
    same.set("b", line("b", "1", 0));
    expect(draftChanged(draft, same)).toBe(true);
  });
});

describe("product costs", () => {
  test("stock value stays exact beyond the safe integer range", () => {
    expect(formatCentsString("900719925474099199", "en")).toBe("€9,007,199,254,740,991.99");
    expect(formatCentsString("4000", "en")).toBe("€40.00");
  });
  test("a negative margin keeps its sign", () => {
    const money = (cents: number) => `€${cents / 100}`;
    expect(formatMargin(-250, money)).toBe("−€2.5");
    expect(formatMargin(1200, money)).toBe("€12");
  });
  test("a movement note is hidden when it repeats the typed reason", () => {
    expect(movementNote({ reason: "breakage", reasonCode: "breakage" })).toBe(null);
    expect(movementNote({ reason: "Dropped", reasonCode: "breakage" })).toBe("Dropped");
    expect(movementNote({ reason: "Legacy reason" })).toBe("Legacy reason");
  });
});

describe("processing time", () => {
  test("leaves at least a minute of work before and after", () => {
    const draft = { enabled: true, before: "30", minutes: "30" };
    expect(processingOf(draft, 90)).toEqual({ startsAfterMinutes: 30, minutes: 30 });
    expect(processingOf(draft, 60)).toBe(undefined);
    expect(processingOf({ ...draft, before: "0" }, 90)).toBe(undefined);
    expect(processingOf({ ...draft, enabled: false }, 90)).toBe(null);
  });
  test("a booked visit shows its gap from the frozen work plan", () => {
    const ranges = processingRanges({
      startsAt: "2026-03-09T09:00:00.000Z",
      endsAt: "2026-03-09T10:30:00.000Z",
      workWindows: [
        { offsetMinutes: 0, endOffsetMinutes: 30 },
        { offsetMinutes: 60, endOffsetMinutes: 90 },
      ],
      services: [],
    });
    expect(ranges.map((range) => [range.startsAt, range.endsAt])).toEqual([
      ["2026-03-09T09:30:00.000Z", "2026-03-09T10:00:00.000Z"],
    ]);
  });
});
