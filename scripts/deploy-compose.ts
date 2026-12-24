type Settings = Record<string, string | undefined>;

export function deploymentRequest(env: Settings) {
  function required(key: string) {
    const value = env[key];
    if (!value || /[\r\n]/.test(value)) throw new Error(`Invalid ${key}`);
    return value;
  }
  const url = new URL(required("DEPLOY_URL"));
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Expected an HTTPS endpoint without embedded credentials");
  const headers = new Headers();
  let method = "POST";
  let body: string | undefined;
  switch (env.PROVIDER) {
    case "coolify":
      method = "GET";
      headers.set("Authorization", `Bearer ${required("DEPLOY_TOKEN")}`);
      break;
    case "dokploy":
      url.pathname = url.pathname.replace(/\/$/, "") + "/api/compose.deploy";
      headers.set("x-api-key", required("DEPLOY_TOKEN"));
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({ composeId: required("COMPOSE_ID") });
      break;
    case "portainer":
      break;
    case "komodo":
      headers.set("X-Gitlab-Token", required("DEPLOY_TOKEN"));
      headers.set("X-Gitlab-Event", "Push Hook");
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({ ref: "refs/heads/main", object_kind: "push" });
      break;
    default:
      throw new Error("Unknown Compose provider");
  }
  return new Request(url, {
    method,
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
}

if (import.meta.main) {
  try {
    const response = await fetch(deploymentRequest(process.env));
    if (!response.ok) throw new Error();
    console.log("Deployment requested. Check the provider for completion.");
  } catch {
    // Network errors can include the private webhook URL.
    console.error("Deployment request failed. Check the configured endpoint and provider logs.");
    process.exitCode = 1;
  }
}
