import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { ownerFromEnv } from "../../api/src/auth/accounts";
import { fiscalPlatform } from "../../api/src/modules/fiscal/context";
import { fiscalDeclaration } from "../../api/src/modules/fiscal/declaration";
import { credentials, managedPath } from "../../api/src/modules/fiscal/vault";
import { parseWidgetOrigins } from "../../web/src/server/widget-policy";
import { appConfig, centres, settings } from "../src/centres";
import { fiscalJobs } from "../src/fiscal";

const deployment = z.object({
  assets: z.object({
    directory: z.string(),
    binding: z.literal("ASSETS"),
    run_worker_first: z.literal(true),
  }),
  durable_objects: z.object({
    bindings: z
      .array(z.object({ name: z.literal("SALONS"), class_name: z.literal("Salon") }))
      .length(1),
  }),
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
    if (values.SALON_TIMEZONE) new Intl.DateTimeFormat("en", { timeZone: values.SALON_TIMEZONE });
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
        if (jobs.localSigning) {
          const cert = managedPath();
          const material = await credentials({ cert, key: cert });
          material.key.fill(0);
        }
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

if (import.meta.main) {
  const [file, config = "wrangler.jsonc"] = process.argv.slice(2);
  if (!file) {
    console.error("Usage: check-config.ts <secrets.json> [wrangler.jsonc]");
    process.exitCode = 2;
  } else {
    try {
      const info = await stat(file);
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Private file required");
      const count = await validateDeployment(
        await Bun.file(file).json(),
        await Bun.file(config).json(),
        dirname(resolve(config)),
      );
      console.log("Validated salon configurations:", count);
    } catch {
      console.error(
        "Invalid Worker configuration. Check private file permissions, JSON, unique secrets and fiscal bindings.",
      );
      process.exitCode = 1;
    }
  }
}
