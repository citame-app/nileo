import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { ownerFromEnv } from "../../api/src/auth/accounts";
import { fiscalPlatform } from "../../api/src/modules/fiscal/context";
import { fiscalDeclaration } from "../../api/src/modules/fiscal/declaration";
import { parseWidgetOrigins } from "../../web/src/server/widget-policy";
import { appConfig, centres, settings } from "../src/centres";
import { checkSigningCredential, fiscalJobs } from "../src/fiscal";

const deployment = z.object({
  main: z.literal("dist/entry/worker.mjs"),
  no_bundle: z.literal(true),
  compatibility_date: z.iso.date().refine((date) => date >= "2026-12-01"),
  compatibility_flags: z
    .array(z.string())
    .refine((flags) =>
      ["nodejs_compat", "nodejs_compat_do_not_populate_process_env", "fetch_redirect_error"].every(
        (flag) => flags.includes(flag),
      ),
    ),
  images: z.object({ binding: z.literal("IMAGES") }),
  assets: z.object({
    directory: z.string(),
    binding: z.literal("ASSETS"),
    run_worker_first: z.literal(true),
    html_handling: z.literal("none"),
  }),
  durable_objects: z.object({
    bindings: z
      .array(z.strictObject({ name: z.literal("SALONS"), class_name: z.literal("Salon") }))
      .length(1),
  }),
  migrations: z
    .array(z.object({ tag: z.string(), new_sqlite_classes: z.array(z.string()).optional() }))
    .refine((steps) => steps.some((step) => step.new_sqlite_classes?.includes("Salon"))),
  mtls_certificates: z
    .array(z.object({ binding: z.string(), certificate_id: z.string().min(1) }))
    .default([]),
  preview_urls: z.literal(false),
});

const secretFile = z.object({ NILEO_CENTRES: z.string() }).catchall(z.string());
const offline = async (): Promise<Response> => {
  throw new Error("Preflight cannot make requests");
};

// Never include the contents of an invalid field, a Zod issue or a file path in CLI output.
export async function validateDeployment(raw: unknown, config: unknown, directory: string) {
  const env = secretFile.parse(raw);
  const definitions = centres(env.NILEO_CENTRES);
  const worker = deployment.parse(config);
  const tls = new Set(worker.mtls_certificates.map((item) => item.binding));
  const known = new Set(["NILEO_CENTRES"]);
  for (const centre of definitions) {
    const suffix = centre.id.toUpperCase();
    known.add("CENTRE_" + suffix);
    known.add("FISCAL_SIGNING_" + suffix);
    const values = settings(env, centre);
    if (values.TRANSFER_TOKEN !== undefined && !/^\S{32,}$/.test(values.TRANSFER_TOKEN))
      throw new Error("Invalid transfer credential");
    if (centre.mode === "maintenance") {
      if (!values.TRANSFER_TOKEN) throw new Error("Missing transfer credential");
      continue;
    }
    appConfig(centre, values);
    parseWidgetOrigins(values.BOOKING_WIDGET_ORIGINS);
    if (values.OWNER_PASSWORD !== undefined || values.OWNER_EMAIL !== undefined) {
      const owner = ownerFromEnv(values);
      if (owner.password.length < 8 || owner.password.length > 128)
        throw new Error("Invalid password");
    }
    const pdf = values.NILEO_DECLARATION_PDF;
    if (pdf !== undefined && pdf !== "/_nileo/fiscal/" + centre.id + ".pdf")
      throw new Error("Invalid declaration path");
    await fiscalPlatform.run(
      {
        variables: values,
        signingPem: env["FISCAL_SIGNING_" + suffix],
        aeat: tls.has("AEAT_" + suffix) ? offline : undefined,
        spfe: tls.has("SPFE_" + suffix) ? offline : undefined,
        declaration: pdf
          ? async () => {
              const path = resolve(directory, worker.assets.directory, "." + pdf);
              if ((await stat(path)).size > 10 * 1024 * 1024)
                throw new Error("Oversized declaration");
              return readFile(path);
            }
          : undefined,
      },
      async () => {
        const jobs = fiscalJobs();
        if (jobs.localSigning) await checkSigningCredential();
        if ((pdf || values.NILEO_DECLARATION_SHA256) && !(await fiscalDeclaration()))
          throw new Error("Invalid declaration");
      },
    );
  }
  for (const [key, value] of Object.entries(env))
    if (!known.has(key) || Buffer.byteLength(value) > 5 * 1024)
      throw new Error("Unknown or oversized binding");
  return definitions.length;
}

function flatten(source: unknown) {
  const entries = Object.entries(z.record(z.string(), z.unknown()).parse(source));
  return Object.fromEntries(
    entries.map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const pack = args[0] === "--pack";
  if (pack) args.shift();
  const file = args.shift();
  const target = pack ? args.shift() : undefined;
  const config = args.shift() ?? "wrangler.jsonc";
  if (!file || (pack && !target) || args.length) {
    console.error("Usage: check-config.ts [--pack <centres.json>] <secrets.json> [wrangler.jsonc]");
    process.exitCode = 2;
  } else {
    try {
      const info = await stat(file);
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Private file required");
      const input = await Bun.file(file).json();
      const env = pack ? flatten(input) : input;
      const count = await validateDeployment(
        env,
        await Bun.file(config).json(),
        dirname(resolve(config)),
      );
      if (target) await writeFile(target, JSON.stringify(env) + "\n", { flag: "wx", mode: 0o600 });
      console.log("Validated salon configurations:", count);
    } catch {
      console.error(
        "Check private input permissions, JSON, unique secrets, fiscal bindings and unused output path.",
      );
      process.exitCode = 1;
    }
  }
}
