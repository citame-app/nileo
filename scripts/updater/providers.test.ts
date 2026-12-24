import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { deployProvider } from "./providers";

const env = {
  NILEO_PROVIDER_URL: "https://panel.example/",
  NILEO_PROVIDER_TOKEN: "private",
  NILEO_UPDATE_ID: "23",
  NILEO_UPDATE_SECRET: "secret",
};
const file = "image: app:${NILEO_TAG:-main}";
const version = "1.2.3";
const before = "X='a=b'\r\nNILEO_TAG=main\r\n# keep";
const after = "X='a=b'\r\nNILEO_TAG=1.2.3\r\n# keep";
const calls: { path: string; method: string; headers: Headers; body: unknown }[] = [];
const replies: unknown[] = [];
const target: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } =
  globalThis;
const http = spyOn(target, "fetch").mockImplementation(async (input, init) => {
  const request = new Request(input, init);
  expect(request.redirect).toBe("error");
  const url = new URL(request.url);
  calls.push({
    path: url.pathname + url.search,
    method: request.method,
    headers: request.headers,
    body: request.body ? await request.json() : null,
  });
  const reply = replies.shift();
  return reply instanceof Response ? reply : Response.json(reply);
});
afterEach(() => {
  calls.length = replies.length = 0;
});
afterAll(() => http.mockRestore());

function deploy(provider: string, ...responses: unknown[]) {
  replies.push(...responses);
  return deployProvider({ ...env, NILEO_UPDATE_PROVIDER: provider }, version);
}

test("Coolify patches the service before requesting restart", async () => {
  await deploy("coolify", { key: "NILEO_TAG" }, { message: "Queued" });
  expect(calls[0]).toMatchObject({
    method: "PATCH",
    path: "/api/v1/services/23/envs",
    body: { key: "NILEO_TAG", value: version },
  });
  expect(calls[1]).toMatchObject({
    method: "POST",
    path: "/api/v1/services/23/restart?latest=true",
  });
  expect(calls[0]!.headers.get("authorization")).toBe("Bearer private");
});
test("Dokploy preserves other variables and the env file setting", async () => {
  await deploy(
    "dokploy",
    {
      composeId: "23",
      sourceType: "raw",
      composeType: "docker-compose",
      composeFile: file,
      env: before,
      createEnvFile: true,
    },
    true,
    { success: true },
  );
  expect(calls[0]).toMatchObject({ method: "GET", path: "/api/compose.one?composeId=23" });
  expect(calls[0]!.headers.get("x-api-key")).toBe("private");
  expect(calls[1]).toMatchObject({
    path: "/api/compose.saveEnvironment",
    body: { composeId: "23", env: after, createEnvFile: true },
  });
  expect(calls[2]).toMatchObject({ path: "/api/compose.deploy", body: { composeId: "23" } });
});
test("Portainer updates the standalone stack in place", async () => {
  const StackFileContent = file;
  const keep = { name: "X", value: "secret" };
  const stack = {
    Id: 23,
    EndpointId: 7,
    Type: 2,
    Env: [keep, { name: "NILEO_TAG", value: "main" }],
  };
  const Env = [keep, { name: "NILEO_TAG", value: version }];
  await deploy("portainer", stack, { StackFileContent }, { ...stack, Env });
  expect(calls[0]!.headers.get("x-api-key")).toBe("private");
  expect(calls[1]!.path).toBe("/api/stacks/23/file");
  expect(calls[2]).toMatchObject({
    method: "PUT",
    path: "/api/stacks/23?endpointId=7",
    body: { StackFileContent, Env, PullImage: true, Prune: false },
  });
});
test("Komodo writes only the environment then deploys", async () => {
  await deploy(
    "komodo",
    { config: { file_contents: file, environment: before } },
    { config: { environment: after } },
    { status: "InProgress", success: false },
  );
  expect(calls[0]!.headers.get("x-api-secret")).toBe("secret");
  expect(calls[0]!.headers.get("x-api-key")).toBe("private");
  expect(calls[1]).toMatchObject({
    path: "/write",
    body: { type: "UpdateStack", params: { id: "23", config: { environment: after } } },
  });
  expect(calls[2]).toMatchObject({
    path: "/execute",
    body: { type: "DeployStack", params: { stack: "23", auto_pull: true } },
  });
});
test("Cloudflare dispatches a stable version on the protected workflow", async () => {
  replies.push(new Response(null, { status: 204 }));
  await deployProvider(
    { ...env, NILEO_UPDATE_PROVIDER: "cloudflare", NILEO_UPDATE_ID: "owner/fork" },
    version,
  );
  expect(calls[0]).toMatchObject({
    path: "/repos/owner/fork/actions/workflows/deploy-cloudflare.yml/dispatches",
    body: { ref: "main", inputs: { version, publish: "true" } },
  });
});
test("invalid inputs never reach the network", async () => {
  for (const tag of ["main", "v1.2.3", "1.2.3-rc", "01.2.3", "1.2.3\n"])
    await expect(
      deployProvider({ ...env, NILEO_UPDATE_PROVIDER: "coolify" }, tag),
    ).rejects.toThrow();
  for (const url of ["http://panel", "https://secret@panel", "https://panel?token=x"])
    await expect(
      deployProvider(
        { ...env, NILEO_UPDATE_PROVIDER: "coolify", NILEO_PROVIDER_URL: url },
        version,
      ),
    ).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
test("failed writes stop before deployment and redact responses", async () => {
  await expect(deploy("coolify", new Response("private", { status: 403 }))).rejects.toThrow(
    /^Provider HTTP 403$/,
  );
  expect(calls).toHaveLength(1);
});
test("ambiguous or missing tags never overwrite configuration", async () => {
  for (const environment of [undefined, "X=1", before + "\nNILEO_TAG=other"])
    await expect(
      deploy("komodo", { config: { file_contents: file, environment } }),
    ).rejects.toThrow();
  expect(calls.every((call) => call.path === "/read")).toBe(true);
});
test("Dokploy cannot deploy without its interpolation file", async () => {
  await expect(
    deploy("dokploy", {
      composeId: "23",
      sourceType: "raw",
      composeType: "docker-compose",
      composeFile: file,
      env: before,
      createEnvFile: false,
    }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
test("Komodo refuses a repository stack tracking main", async () => {
  await expect(
    deploy("komodo", { config: { repo: "owner/repo", branch: "main", environment: before } }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
