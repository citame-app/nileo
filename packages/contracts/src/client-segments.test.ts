import { describe, expect, test } from "bun:test";
import {
  annualRuleDate,
  CAMPAIGN_TEMPLATES,
  campaignAudienceSchema,
  campaignDraftSchema,
  campaignTemplateDraft,
  clientFilterSchema,
  clientListQuerySchema,
} from "./index";

const draft = {
  name: "Yearly",
  channel: "email",
  subject: "Hi",
  emailBody: "Hi",
  smsBody: "",
  audience: {},
  trigger: "annual",
  delayMinutes: 0,
  birthdayLeadDays: 0,
};

describe("client segments and filters", () => {
  test("the list query accepts segments and booking filters", () => {
    const query = clientListQuerySchema.parse({
      segment: "lapsed",
      lapsedDays: "90",
      bookedFrom: "2026-12-01",
      bookedTo: "2026-12-31",
      appointmentStatus: "completed",
    });
    expect(query).toMatchObject({ segment: "lapsed", lapsedDays: 90 });
    expect(clientListQuerySchema.safeParse({ segment: "vip" }).success).toBe(false);
    // Saved filters reject a reversed range; the list query stays extensible and matches nobody.
    expect(
      clientFilterSchema.safeParse({ bookedFrom: "2026-12-31", bookedTo: "2026-12-01" }).success,
    ).toBe(false);
  });

  test("a campaign audience can keep a filter or an explicit selection beyond 100 clients", () => {
    const ids = Array.from(
      { length: 150 },
      (_, i) => `0198f5a0-7b1c-7000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(campaignAudienceSchema.parse({ clientIds: ids }).clientIds).toHaveLength(150);
    expect(campaignAudienceSchema.parse({ filter: { segment: "loyal" } }).filter).toEqual({
      segment: "loyal",
    });
    expect(clientFilterSchema.safeParse({ segment: "loyal", unknown: 1 }).success).toBe(false);
    expect(
      campaignAudienceSchema.safeParse({ selectedClientIds: [ids[0]], clientIds: [ids[1]] })
        .success,
    ).toBe(false);
  });

  test("yearly campaigns require a rule", () => {
    expect(campaignDraftSchema.safeParse(draft).success).toBe(false);
    expect(
      campaignDraftSchema.safeParse({
        ...draft,
        annualRule: { kind: "date", month: 12, day: 24 },
        sendWindow: "morning",
      }).success,
    ).toBe(true);
    expect(
      campaignDraftSchema.safeParse({
        ...draft,
        trigger: "manual",
        annualRule: { kind: "date", month: 12, day: 24 },
      }).success,
    ).toBe(false);
  });

  test("nth weekday rules resolve per year", () => {
    // Mother's Day in Spain: first Sunday of May.
    expect(annualRuleDate({ kind: "weekday", month: 5, weekday: 7, nth: 1 }, 2026)).toEqual({
      month: 5,
      day: 3,
    });
    // Black Friday 2026: last Friday of November.
    expect(annualRuleDate({ kind: "weekday", month: 11, weekday: 5, nth: -1 }, 2026)).toEqual({
      month: 11,
      day: 27,
    });
    expect(annualRuleDate({ kind: "weekday", month: 2, weekday: 1, nth: 5 }, 2026)).toBeNull();
    expect(annualRuleDate({ kind: "date", month: 2, day: 29 }, 2027)).toBeNull();
    expect(annualRuleDate({ kind: "date", month: 2, day: 29 }, 2028)).toEqual({
      month: 2,
      day: 29,
    });
  });
});

describe("campaign templates", () => {
  test("about fifteen templates prefill a valid draft in both languages", () => {
    expect(CAMPAIGN_TEMPLATES.length).toBeGreaterThanOrEqual(15);
    expect(new Set(CAMPAIGN_TEMPLATES.map((t) => t.id)).size).toBe(CAMPAIGN_TEMPLATES.length);
    for (const template of CAMPAIGN_TEMPLATES)
      for (const locale of ["es", "en"] as const) {
        const draft = { ...campaignTemplateDraft(template, locale), channel: "optimized" };
        const parsed = campaignDraftSchema.safeParse(draft);
        expect(parsed.success, `${template.id}/${locale}: ${parsed.error?.message}`).toBe(true);
        expect(draft.emailBody).toContain("{{booking_url}}");
        expect(draft.smsBody).toContain("{{booking_url}}");
      }
  });
  test("the Spanish copy avoids gendered greetings", () => {
    for (const template of CAMPAIGN_TEMPLATES)
      expect(JSON.stringify(template.copy.es)).not.toMatch(
        /(?<!la )\bbienvenid[oa]s? (a|al)\b|\bquerid[oa]s?\b|\w\/a\b/i,
      );
  });
});
