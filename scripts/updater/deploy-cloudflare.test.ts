import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../../.github/workflows/deploy-cloudflare.yml", import.meta.url), "utf8"),
) as {
  jobs: {
    deploy: {
      if: string;
      steps: {
        id?: string;
        env?: Record<string, string>;
        run?: string;
        uses?: string;
        with?: Record<string, unknown>;
      }[];
    };
  };
};
const job = workflow.jobs.deploy;
const sha = "a".repeat(40);
const release = { tag_name: "v1.2.3", draft: false, prerelease: false };
function resolve(version: string, metadata = release, refs = sha + "\trefs/tags/v1.2.3") {
  const script = job.steps.find((step) => step.id === "source")?.run;
  if (!script) throw new Error("Missing source resolver");
  return Bun.spawnSync(
    [
      "bash",
      "-eo",
      "pipefail",
      "-c",
      `
    GITHUB_OUTPUT=$(mktemp)
    trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT"' EXIT
    curl() { [[ "$*" == *https://api.github.com/repos/citame-app/nileo/releases/tags/v1.2.3 ]] && echo "$METADATA"; }
    git() { [[ "$*" == *https://github.com/citame-app/nileo.git* ]] && echo "$REFS"; }
    ${script}
  `,
    ],
    {
      env: {
        PATH: process.env.PATH,
        VERSION: version,
        METADATA: JSON.stringify(metadata),
        REFS: refs,
        GITHUB_REPOSITORY: "owner/fork",
        GITHUB_SHA: "b".repeat(40),
      },
    },
  );
}
test("Cloudflare checks out the upstream release commit, peeling annotated tags", () => {
  expect(job.steps.find((step) => step.id === "source")?.env).toEqual({
    VERSION: "${{ inputs.version }}",
  });
  expect(job.if).toBe("github.ref == 'refs/heads/main'");
  expect(job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with).toEqual({
    repository: "${{ steps.source.outputs.repository }}",
    ref: "${{ steps.source.outputs.revision }}",
    "persist-credentials": false,
  });
  for (const refs of [
    undefined,
    "c".repeat(40) + "\trefs/tags/v1.2.3\n" + sha + "\trefs/tags/v1.2.3^{}",
  ]) {
    const result = resolve("1.2.3", release, refs);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toBe("repository=citame-app/nileo\nrevision=" + sha + "\n");
  }
});
test("manual runs without a version use the dispatch commit", () => {
  const result = resolve("");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toBe("repository=owner/fork\nrevision=" + "b".repeat(40) + "\n");
});
test("Cloudflare rejects unpublished or mismatched releases and unsafe input", () => {
  for (const result of [
    resolve("main"),
    resolve("1.2.3\n"),
    resolve("1.2.3", { ...release, draft: true }),
    resolve("1.2.3", { ...release, prerelease: true }),
    resolve("1.2.3", { ...release, tag_name: "v2.0.0" }),
    resolve("1.2.3", release, ""),
  ]) {
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
  }
});
