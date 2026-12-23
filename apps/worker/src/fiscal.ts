import { fiscalPlatform, type FiscalPlatform } from "../../api/src/modules/fiscal/context";
import {
  deliveryConfig,
  localConfig,
  sendFiscalRecord,
} from "../../api/src/modules/fiscal/delivery";
import { journal } from "../../api/src/modules/fiscal/journal";
import { loadSigningCredential } from "../../api/src/modules/fiscal/signature";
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
  const config = deliveryConfig();
  const local = localConfig();
  if (config && !platform.aeat) throw new Error("Missing AEAT mTLS binding");
  if (local && !platform.signingPem) throw new Error("Missing signing credential");
  if (local && e.OWNER_EMAIL && !e.NILEO_FISCAL_ISSUER_NAME?.trim())
    throw new Error("A new signing installation requires an issuer name");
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

export async function checkSigningCredential() {
  const config = localConfig();
  if (!config) throw new Error("Missing local signing configuration");
  await loadSigningCredential(config);
}

export async function activateFiscalJournal(
  { db, storage }: Pick<SalonJobOptions, "db" | "storage">,
  generation: string,
) {
  const { sql } = storage;
  await checkSigningCredential();
  sql.exec("CREATE TABLE IF NOT EXISTS _nileo_fiscal (generation TEXT PRIMARY KEY)");
  if (sql.exec("SELECT 1 FROM _nileo_fiscal WHERE generation=?", generation).toArray().length)
    return;
  await db.transaction(async (tx) => {
    const restored = sql.exec("SELECT 1 FROM fiscal_journal LIMIT 1").toArray().length > 0;
    await journal(tx, restored ? "restored" : "start", new Date());
    sql.exec("INSERT INTO _nileo_fiscal(generation) VALUES (?)", generation);
  });
}
