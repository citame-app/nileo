import { fiscalPlatform, type FiscalPlatform } from "../../api/src/modules/fiscal/context";
import {
  deliveryConfig,
  localConfig,
  sendFiscalRecord,
} from "../../api/src/modules/fiscal/delivery";
import { journal } from "../../api/src/modules/fiscal/journal";
import { readCappedBytes } from "../../api/src/outbound";
import type { Bindings, Centre } from "./centres";
import type { SalonJobOptions } from "./jobs";

export function fiscalBindings(
  env: Bindings,
  centre: Centre,
  values: Record<string, string>,
): FiscalPlatform {
  const suffix = centre.id.toUpperCase();
  const aeat = env[`AEAT_${suffix}`];
  const spfe = env[`SPFE_${suffix}`];
  const signingPem = env[`FISCAL_SIGNING_${suffix}`];
  const pdf = values.NILEO_DECLARATION_PDF;
  if (pdf && pdf !== `/_nileo/fiscal/${centre.id}.pdf`) throw new Error("Invalid declaration path");
  return {
    variables: values,
    signingPem,
    aeat: aeat ? (url, init) => aeat.fetch(url, init) : undefined,
    spfe: spfe ? (url, init) => spfe.fetch(url, init) : undefined,
    declaration: pdf
      ? async () => {
          const res = await env.ASSETS.fetch(new URL(pdf, centre.origin));
          if (!res.ok) throw new Error("Missing declaration");
          const data = await readCappedBytes(res, 10 * 1024 * 1024);
          if (!data) throw new Error("Oversized declaration");
          return data;
        }
      : undefined,
  };
}

export function fiscalJobs(): NonNullable<SalonJobOptions["fiscal"]> {
  const platform = fiscalPlatform.getStore();
  if (!platform) throw new Error("Missing salon context");
  const e = platform.variables;
  for (const key of [
    "NILEO_AEAT_CERT",
    "NILEO_AEAT_KEY",
    "NILEO_SPFE_CERT",
    "NILEO_SPFE_KEY",
    "NILEO_CERTIFICATE_DIR",
    "NILEO_CERTIFICATE_KEY_DIR",
  ])
    if (e[key]) throw new Error("This deployment uses fiscal bindings");
  const config = deliveryConfig();
  const local = localConfig();
  if (config && !platform.aeat) throw new Error("Missing AEAT mTLS binding");
  if (local && !platform.signingPem) throw new Error("Missing signing credential");
  const { NILEO_B2B_URL: url, NILEO_B2B_INBOX: inbox, NILEO_B2B_TOKEN: token } = e;
  if ((url || inbox) && !token) throw new Error("Missing B2B token");
  for (const endpoint of [url, inbox]) {
    if (!endpoint) continue;
    const target = new URL(endpoint);
    if (target.protocol !== "https:" || target.username || target.password || target.hash)
      throw new Error("Invalid B2B endpoint");
  }
  if (
    e.NILEO_SPFE === "pre" &&
    (!platform.spfe || !e.NILEO_SPFE_NIF || url || inbox || config?.mode === "production")
  )
    throw new Error("SPFE PRE needs an isolated preproduction configuration");
  return {
    exchange: token && (url || inbox) ? { url, inbox, token } : undefined,
    aeat: config ? { config, post: sendFiscalRecord } : undefined,
    localSigning: !!local,
  };
}

// A cold start is not a new installation. Write one signed opening event per replica generation.
export async function activateFiscalJournal(
  { db, storage }: Pick<SalonJobOptions, "db" | "storage">,
  generation: string,
) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS _nileo_fiscal (generation TEXT PRIMARY KEY)");
  if (sql.exec("SELECT 1 FROM _nileo_fiscal WHERE generation=?", generation).toArray().length)
    return;
  await db.transaction(async (tx) => {
    const restored = sql.exec("SELECT 1 FROM fiscal_journal LIMIT 1").toArray().length > 0;
    await journal(tx, restored ? "restored" : "start", new Date());
    sql.exec("INSERT INTO _nileo_fiscal(generation) VALUES (?)", generation);
  });
}
