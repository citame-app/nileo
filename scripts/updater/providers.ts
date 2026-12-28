import { revision } from "./controller";
type Settings = Record<string, string | undefined>;

function checkStack(file: unknown) {
  if (typeof file !== "string" || !/\$\{NILEO_TAG(?::-[^}]*)?\}/.test(file))
    throw new Error("Stack file requires NILEO_TAG");
}

function pin(environment: unknown, version: string) {
  if (typeof environment !== "string") throw new Error("Missing stack environment");
  const lines = environment.split("\n");
  let found = false;
  const result = lines.map((line) => {
    if (/^\s*(#|$)/.test(line)) return line;
    const match = /^\s*([\w.-]+)\s*=\s*(?:'[^']*'|"[^"]*"|[^'"`\r\n]*)\r?$/.exec(line);
    if (!match) throw new Error("Expected one environment assignment per line");
    if (match[1] !== "NILEO_TAG") return line;
    if (found) throw new Error("Duplicate NILEO_TAG");
    found = true;
    return "NILEO_TAG=" + version + (line.endsWith("\r") ? "\r" : "");
  });
  if (!found) throw new Error("Missing NILEO_TAG");
  return result.join("\n");
}

export async function deployProvider(env: Settings, version: string): Promise<void> {
  if (
    !(env.NILEO_UPDATE_PROVIDER !== "cloudflare" && revision(version)) &&
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
  )
    throw new Error("Expected a stable release version");
  function setting(key: string) {
    const value = env[key];
    if (!value?.trim() || /[\r\n]/.test(value)) throw new Error("Invalid " + key);
    return value;
  }
  const provider = setting("NILEO_UPDATE_PROVIDER");
  const id = setting("NILEO_UPDATE_ID");
  const token = setting("NILEO_PROVIDER_TOKEN");
  const base =
    provider === "cloudflare"
      ? "https://api.github.com"
      : setting("NILEO_PROVIDER_URL").replace(/\/$/, "");
  if (!URL.canParse(base)) throw new Error("Invalid provider URL");
  const url = new URL(base);
  if (url.protocol !== "https:" || url.origin !== base)
    throw new Error("Expected an HTTPS provider origin");

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider === "coolify" || provider === "cloudflare")
    headers.Authorization = "Bearer " + token;
  else headers["X-API-Key"] = token;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(base + path, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    }).catch(() => {
      throw new Error("Provider request failed");
    });
    if (!response.ok) throw new Error("Provider HTTP " + response.status);
    if (response.status === 204) return null;
    return response.json().catch(() => {
      throw new Error("Invalid provider response");
    });
  }

  if (provider === "cloudflare") {
    if (!/^[\w-]+\/[\w-][\w.-]*$/.test(id)) throw new Error("Expected owner/repository");
    const result = await request(
      "POST",
      "/repos/" + id + "/actions/workflows/deploy-cloudflare.yml/dispatches",
      {
        ref: "main",
        inputs: { version, publish: "true" },
      },
    );
    if (result !== null && !result?.workflow_run_id) throw new Error("Dispatch failed");
    return;
  }
  if (!/^[\w-]+$/.test(id)) throw new Error("Invalid resource ID");
  switch (provider) {
    case "coolify": {
      const service = "/api/v1/services/" + id;
      const updated = await request("PATCH", service + "/envs", {
        key: "NILEO_TAG",
        value: version,
      });
      if (updated?.key !== "NILEO_TAG") throw new Error("Service update failed");
      const restart = await request("POST", service + "/restart?latest=true");
      if (!restart?.message) throw new Error("Service restart failed");
      return;
    }
    case "dokploy": {
      const compose = await request("GET", "/api/compose.one?composeId=" + id);
      if (
        compose?.composeId !== id ||
        compose.sourceType !== "raw" ||
        compose.composeType !== "docker-compose" ||
        compose.createEnvFile !== true
      )
        throw new Error("Expected raw Docker Compose with env file creation enabled");
      checkStack(compose.composeFile);
      const saved = await request("POST", "/api/compose.saveEnvironment", {
        composeId: id,
        env: pin(compose.env, version),
        createEnvFile: compose.createEnvFile,
      });
      if (saved !== true) throw new Error("Environment update failed");
      const result = await request("POST", "/api/compose.deploy", { composeId: id });
      if (result !== true && result?.success !== true) throw new Error("Compose deployment failed");
      return;
    }
    case "portainer": {
      const path = "/api/stacks/" + id;
      const stack = await request("GET", path);
      if (
        stack?.Type !== 2 ||
        stack.GitConfig ||
        String(stack.Id) !== id ||
        !Number.isSafeInteger(stack.EndpointId) ||
        stack.EndpointId < 1 ||
        !Array.isArray(stack.Env)
      )
        throw new Error("Expected a standalone editor stack");
      const entries = stack.Env.filter((entry: { name: string; value: string }) => {
        if (typeof entry?.name !== "string" || typeof entry.value !== "string")
          throw new Error("Invalid stack environment");
        return entry.name === "NILEO_TAG";
      });
      if (entries.length !== 1) throw new Error("Expected one NILEO_TAG");
      entries[0].value = version;
      const file = await request("GET", path + "/file");
      checkStack(file?.StackFileContent);
      const result = await request("PUT", path + "?endpointId=" + stack.EndpointId, {
        StackFileContent: file.StackFileContent,
        Env: stack.Env,
        PullImage: true,
        Prune: false,
      });
      if (result?.Id !== stack.Id) throw new Error("Stack update failed");
      return;
    }
    case "komodo": {
      headers["X-API-Secret"] = setting("NILEO_UPDATE_SECRET");
      const stack = await request("POST", "/read", { type: "GetStack", params: { stack: id } });
      checkStack(stack?.config?.file_contents);
      if (stack.config.repo || stack.config.linked_repo || stack.config.files_on_host)
        throw new Error("Expected an inline Komodo stack");
      const environment = pin(stack.config.environment, version);
      const updated = await request("POST", "/write", {
        type: "UpdateStack",
        params: { id, config: { environment } },
      });
      if (updated?.config?.environment !== environment) throw new Error("Stack update failed");
      const result = await request("POST", "/execute", {
        type: "DeployStack",
        params: { stack: id, auto_pull: true },
      });
      if (
        result?.status !== "Queued" &&
        result?.status !== "InProgress" &&
        !(result?.status === "Complete" && result.success === true)
      )
        throw new Error("Stack deployment failed");
      return;
    }
    default:
      throw new Error("Unknown update provider");
  }
}
