import { archiveKey, readArchive, saveArchive, verifiedArchive } from "./archive";
import {
  check,
  checkDestination,
  checkWorkerSender,
  columns,
  decodeUtf8,
  object,
  TransferError,
  validateIdentity,
  type Identity,
  type Frame,
} from "./format";
import { exportFile, importFile } from "./local";
import { exportPostgres, importPostgres } from "./postgres";
import { consume, exportSqlite, importSqlite, type Snapshot, type Transport } from "./stream";

function required(key: string) {
  const value = process.env[`NILEO_TRANSFER_${key}`];
  check(value, `missing_${key.toLowerCase()}`);
  return value;
}

function local(url: URL) {
  return ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
}

function postgresUrl() {
  const raw = required("POSTGRES_URL");
  const url = new URL(raw);
  check(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      !!url.username &&
      url.pathname.length > 1 &&
      !url.hash &&
      [...url.searchParams.keys()].every((k) => k === "sslmode"),
    "invalid_postgres_url",
  );
  check(
    local(url) ||
      (url.searchParams.getAll("sslmode").length === 1 &&
        url.searchParams.get("sslmode") === "verify-full"),
    "postgres_tls_required",
  );
  return raw;
}

export function workerTransport(endpoint: string, token: string, identity: Identity): Transport {
  const url = new URL(endpoint);
  check(
    (url.protocol === "https:" || (local(url) && url.protocol === "http:")) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/_nileo/transfer",
    "invalid_worker_url",
  );
  check(token.trim().length > 0 && !/\s/.test(token), "invalid_token");
  return async (request) => {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...request,
        salonId: identity.salonId,
        generation: identity.generation,
      }),
    });
    if (response.status === 409) {
      const body = await response.json().catch(() => null);
      const code = body && typeof body === "object" && "error" in body ? body.error : undefined;
      if (
        code === "cloud_delivery_unresolved" ||
        code === "account_delivery_unresolved" ||
        code === "delivery_in_progress" ||
        code === "unsupported_email_provider" ||
        code === "invalid_email_settings" ||
        code === "invalid_text" ||
        code === "invalid_decimal" ||
        code === "invalid_float" ||
        code === "unsafe_integer"
      )
        throw new TransferError(code);
    }
    check(response.status === 200, `worker_http_${response.status}`);
    check(
      response.headers.get("content-type")?.startsWith("application/json"),
      "invalid_worker_response",
    );
    return JSON.parse(decodeUtf8(await response.arrayBuffer())) as unknown;
  };
}

function report({ manifest: m, seal }: Snapshot) {
  return {
    id: m.id,
    source: m.source,
    sourceGeneration: m.generation,
    cursor: m.cursor,
    tables: Object.keys(m.counts).length,
    rows: Object.values(m.counts).reduce((a, b) => a + b, 0),
    pages: seal.pages,
    digest: seal.digest,
  };
}

async function workerPreflight(frame: Frame) {
  if (frame.kind === "page" && frame.table === "email_delivery") {
    const index = columns[frame.table]!.indexOf("settings");
    for (const row of frame.rows) checkWorkerSender(row[index]);
  }
}

async function main(args: string[]) {
  const [command, arg, digest] = args;
  const key = () => archiveKey(required("KEY"));
  if ((command === "verify" || command === "verify-worker") && arg && args.length === 2) {
    const snapshot = await consume(
      readArchive(arg, key()),
      command === "verify-worker" ? workerPreflight : undefined,
    );
    const { salonId, createdAt, schemaVersion, schemaHash, ledgerHash, counts, sequences } =
      snapshot.manifest;
    return {
      ...report(snapshot),
      salonId,
      createdAt,
      schemaVersion,
      schemaHash,
      ledgerHash,
      counts,
      sequences,
    };
  }
  const identity = { salonId: required("SALON_ID"), generation: required("GENERATION") };
  validateIdentity(identity);
  const remote = () => workerTransport(required("URL"), required("TOKEN"), identity);
  if (command === "status-worker" || command === "release-worker" || command === "abort-worker") {
    const op = command.split("-")[0]!;
    if (op === "status") check(args.length === 1, "invalid_arguments");
    else
      check(
        arg &&
          (args.length === 2 ||
            (op === "release" && args.length === 3 && digest && /^[a-f0-9]{64}$/.test(digest))),
        "invalid_arguments",
      );
    const result = object(await remote()({ op, id: arg, digest }));
    return {
      phase: result.phase,
      id: result.id,
      cursor: result.cursor,
      generation: result.generation,
      index: result.index,
      digest: result.digest,
    };
  }
  check(arg && args.length === 2, "invalid_arguments");
  if (command === "export-postgres") {
    return report(
      await saveArchive(arg, key(), (emit) => exportPostgres(postgresUrl(), identity, emit)),
    );
  }
  if (command === "export-sqlite") {
    return report(
      await saveArchive(arg, key(), (emit) => exportFile(required("SQLITE"), identity, emit)),
    );
  }
  if (command === "export-worker") {
    return {
      ...report(await saveArchive(arg, key(), (emit) => exportSqlite(remote(), identity, emit))),
      phase: "export",
    };
  }
  check(
    command === "import-postgres" || command === "import-worker" || command === "import-sqlite",
    "invalid_arguments",
  );
  const secret = key();
  const expected = await consume(
    readArchive(arg, secret),
    command === "import-postgres" ? undefined : workerPreflight,
  );
  checkDestination(expected.manifest, identity);
  const input = verifiedArchive(arg, secret, expected);
  const result =
    command === "import-postgres"
      ? await importPostgres(postgresUrl(), identity, input)
      : command === "import-sqlite"
        ? await importFile(required("SQLITE"), identity, input)
        : await importSqlite(remote(), input);
  return {
    ...report(result),
    targetGeneration: identity.generation,
    ...(command === "import-worker" && { phase: "ready" }),
  };
}

function errorCode(error: unknown) {
  if (error instanceof TransferError) return error.code;
  if (!error || typeof error !== "object") return "transfer_failed";
  if ("code" in error && error.code === "EEXIST") return "destination_exists";
  if ("code" in error && error.code === "ENOENT") return "path_missing";
  if ("errno" in error && error.errno === "55P03") return "database_busy";
  if ("errno" in error && error.errno === "42501") return "database_permission_denied";
  if ("errno" in error && error.errno === "23503") return "foreign_key_failure";
  return "transfer_failed";
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(Bun.argv.slice(2))));
  } catch (error) {
    // Database exceptions and remote responses may include passwords or private row values.
    console.error(errorCode(error));
    process.exitCode = 1;
  }
}
