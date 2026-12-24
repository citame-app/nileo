import { expect, test } from "bun:test";
import {
  notificationLocaleSchema,
  updateNotificationPreferencesRequestSchema,
} from "./notifications";

test("the former es-AR code is read as Spain Spanish", () => {
  expect(notificationLocaleSchema.parse("es-ES")).toBe("es-ES");
  expect(notificationLocaleSchema.parse("es-AR")).toBe("es-ES");
  expect(notificationLocaleSchema.parse("en")).toBe("en");
  expect(notificationLocaleSchema.safeParse("es-MX").success).toBe(false);
  expect(updateNotificationPreferencesRequestSchema.parse({ locale: "es-AR" }).locale).toBe(
    "es-ES",
  );
});
