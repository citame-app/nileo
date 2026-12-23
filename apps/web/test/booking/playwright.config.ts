import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";
const cwd = fileURLToPath(new URL("../../", import.meta.url));
export default defineConfig({
  testDir: ".",
  testMatch: "**/booking.spec.ts",
  workers: 1,
  timeout: 35000,
  outputDir: "../../test-results/booking",
  use: { locale: "en", timezoneId: "Europe/Madrid", serviceWorkers: "block" },
  projects: [
    {
      name: "mobile",
      use: {
        ...devices["Pixel 7"],
        browserName: "chromium",
        viewport: { width: 360, height: 800 },
      },
    },
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: [
    {
      cwd,
      command: "NODE_ENV=test bun ../api/test/booking-browser.ts",
      url: "http://127.0.0.1:4390/health",
      gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    },
    {
      cwd,
      command:
        "NILEO_ADMIN_ONLY=true API_INTERNAL_URL=http://127.0.0.1:4390 HOST=127.0.0.1 PORT=4392 PUBLIC_URL=http://127.0.0.1:4392 bun server.ts",
      url: "http://127.0.0.1:4392/healthz",
    },
  ],
});
