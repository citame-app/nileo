import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dir, "../..");
test("only the independent updater has Docker privileges and no ports are published", () => {
  const file = readFileSync(join(root, "compose.updater.yaml"), "utf8");
  const service = Bun.YAML.parse(file) as {
    services: Record<string, { volumes: string[]; ports?: unknown }>;
  };
  expect(Object.keys(service.services)).toEqual(["updater"]);
  expect(service.services.updater!.ports).toBeUndefined();
  expect(service.services.updater!.volumes).toContain("/var/run/docker.sock:/var/run/docker.sock");
  for (const name of ["prod", "hosted"]) {
    const app = readFileSync(join(root, "compose." + name + ".yaml"), "utf8");
    expect(app).not.toContain("docker.sock");
    expect(app).toContain("NILEO_UPDATE_URL");
  }
});
