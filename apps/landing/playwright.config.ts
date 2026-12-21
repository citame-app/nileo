import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4396";
export default defineConfig({
  testDir: "./e2e",
  use: { baseURL, reducedMotion: "reduce" },
  webServer: {
    command: "bun run preview --ignore-lock --host 127.0.0.1 --port 4396",
    url: baseURL,
  },
});
