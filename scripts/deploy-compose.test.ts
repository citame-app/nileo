import { expect, test } from "bun:test";
import { deploymentRequest } from "./deploy-compose";

const env = { DEPLOY_URL: "https://panel.example.test/", DEPLOY_TOKEN: "synthetic" };

test("Coolify authenticates its POST, Portainer POST uses only the secret URL", () => {
  const coolify = deploymentRequest({ ...env, PROVIDER: "coolify" });
  expect(coolify.method).toBe("POST");
  expect(coolify.headers.get("authorization")).toBe("Bearer synthetic");
  const portainer = deploymentRequest({ PROVIDER: "portainer", DEPLOY_URL: env.DEPLOY_URL });
  expect(portainer.method).toBe("POST");
  expect(portainer.headers.has("authorization")).toBe(false);
  expect(portainer.redirect).toBe("error");
});

test("Dokploy deploys the configured compose ID and Komodo receives the main push", async () => {
  const dokploy = deploymentRequest({ ...env, PROVIDER: "dokploy", COMPOSE_ID: "a" });
  expect(dokploy.url).toBe(env.DEPLOY_URL + "api/compose.deploy");
  expect(dokploy.headers.get("x-api-key")).toBe(env.DEPLOY_TOKEN);
  expect(await dokploy.json()).toEqual({ composeId: "a" });
  const komodo = deploymentRequest({ ...env, PROVIDER: "komodo" });
  expect(komodo.headers.get("x-gitlab-token")).toBe(env.DEPLOY_TOKEN);
  expect(await komodo.json()).toMatchObject({ ref: "refs/heads/main" });
});

test("missing credentials, unknown providers and insecure endpoints fail closed", () => {
  for (const settings of [
    { ...env, PROVIDER: "dokploy" },
    { ...env, PROVIDER: "unknown" },
    { ...env, PROVIDER: "coolify", DEPLOY_TOKEN: "" },
    { ...env, PROVIDER: "portainer", DEPLOY_URL: "http://example.test" },
    { ...env, PROVIDER: "komodo", DEPLOY_URL: "https://user:pass@example.test" },
  ])
    expect(() => deploymentRequest(settings)).toThrow();
});
