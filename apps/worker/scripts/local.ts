import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { validateDeployment } from "./check-config";

const origin = "http://127.0.0.1:8787";
const values = {
  NILEO_CENTRES: JSON.stringify([{ id: "local", origin, mode: "active", generation: "initial" }]),
  CENTRE_LOCAL: JSON.stringify({
    SALON_NAME: "Nileo local",
    SALON_TIMEZONE: "Europe/Madrid",
    OWNER_EMAIL: "owner@example.test",
    OWNER_PASSWORD: randomBytes(24).toString("base64url"),
    BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
    AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
  }),
};
await validateDeployment(values, await Bun.file("wrangler.jsonc").json(), ".");
const lines = Object.entries(values).map(([key, value]) => key + "='" + value + "'\n");
await writeFile(".dev.vars", lines.join(""), { flag: "wx", mode: 0o600 });
console.log("Created .dev.vars with a new owner for " + origin);
