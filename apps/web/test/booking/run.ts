import { $ } from "bun";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const pkg = join(root, "packages/booking");
const consumer = await mkdtemp(join(tmpdir(), "nileo-consumer-"));
try {
  await $`bun run build`.cwd(pkg);
  const [{ filename }] = await $`npm pack --ignore-scripts --json --pack-destination ${consumer}`
    .cwd(pkg)
    .json();
  await Bun.write(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await $`npm install --ignore-scripts --no-fund --no-audit ${join(consumer, filename)}`.cwd(
    consumer,
  );
  await $`node --input-type=module -e 'import { BookingClient } from "@nileo/booking/client"; new BookingClient("https://example.org").clear()'`.cwd(
    consumer,
  );
  const installed = join(consumer, "node_modules/@nileo/booking/dist");
  await copyFile(join(installed, "booking.js"), join(consumer, "booking.js"));
  await Bun.write(
    join(consumer, "consumer.ts"),
    `
 import "@nileo/booking";
 import { BookingClient } from "@nileo/booking/client";
 const widget=document.createElement("nileo-booking");
 widget.locale="en";
 new BookingClient("https://example.org").clear();
 `,
  );
  await $`bun --bun ${join(root, "node_modules/typescript/bin/tsc")} --strict --noEmit --target es2022 --module nodenext consumer.ts`.cwd(
    consumer,
  );
  await $`bun build consumer.ts --target browser --outfile consumer.js`.cwd(consumer);
  await $`bun --bun playwright test -c test/booking/playwright.config.ts ${process.argv.slice(2)}`
    .cwd(join(root, "apps/web"))
    .env({ ...process.env, BOOKING_CONSUMER: consumer, BOOKING_FIXTURE_KEY: crypto.randomUUID() });
} finally {
  await rm(consumer, { recursive: true, force: true });
}
