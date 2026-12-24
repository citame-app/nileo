import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the controller verifies a release and keeps its schedule across a process restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nileo-controller-"));
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const base = port.url.href + "updates";
  port.stop(true);
  const token = crypto.randomUUID();
  const env = {
    NILEO_UPDATE_TOKEN: token,
    NILEO_UPDATE_PROVIDER: "coolify",
    NILEO_UPDATE_ID: "service",
    NILEO_PROVIDER_TOKEN: "provider-only",
    NILEO_PROVIDER_URL: "https://coolify.invalid",
    NILEO_UPDATE_BACKUP_PROGRAM: "/bin/true",
    NILEO_UPDATE_PORT: new URL(base).port,
    NILEO_UPDATE_STATE: join(dir, "state.sqlite"),
    NILEO_UPDATE_READY_URL: "https://salon.invalid/api/ready",
  };
  const preload = join(dir, "fixture.js");
  writeFileSync(
    preload,
    `
 let current="1.0.0",next=null;
 globalThis.fetch=async (url,options)=>{
 if(url==="https://salon.invalid/api/ready")return Response.json({status:"ready"},{headers:{"x-nileo-version":current}});
 if(url==="https://api.github.com/repos/citame-app/nileo/releases/latest")return Response.json({tag_name:"v1.1.0",html_url:"https://github.com/citame-app/nileo/releases/tag/v1.1.0",prerelease:false,draft:false});
 if(options.headers.Authorization!=="Bearer provider-only")throw Error("wrong token");
 if(url==="https://coolify.invalid/api/v1/services/service/envs") {next=JSON.parse(options.body).value;return Response.json({key:"NILEO_TAG"})}
 if(url==="https://coolify.invalid/api/v1/services/service/restart?latest=true"){current=next;return Response.json({message:"ok"})}
 throw Error("Unexpected request")
 };`,
  );
  const send = async (body?: unknown) => {
    const r = await fetch(base, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw Error(String(r.status));
    return (await r.json()) as { phase: string; current: string; hour: number };
  };
  for (const start of [true, false]) {
    const p = Bun.spawn(
      [process.execPath, "--no-env-file", "--preload", preload, join(import.meta.dir, "main.ts")],
      { env, stderr: "inherit" },
    );
    try {
      let status;
      for (let i = 0; i < 100; i++) {
        status = await send().catch(() => null);
        if (status?.phase === "available") break;
        await Bun.sleep(25);
      }
      expect(status?.phase).toBe("available");
      if (start) {
        expect((await send({ action: "schedule", hour: 15, automatic: false })).hour).toBe(15);
        await send({ action: "install", version: "1.1.0", backup: true });
        for (let i = 0; i < 100; i++) {
          status = await send();
          if (status.phase === "complete") break;
          await Bun.sleep(25);
        }
        expect(status).toMatchObject({ phase: "complete", current: "1.1.0" });
      } else expect(status?.hour).toBe(15);
    } finally {
      p.kill();
      await p.exited;
    }
  }
  rmSync(dir, { recursive: true });
}, 15000);
