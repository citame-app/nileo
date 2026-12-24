import {
  changed,
  changedJson,
  check,
  type Installer,
  mark,
  rejectIf,
  type Sql,
  trigger,
} from "./sql";

const jsonFields = new Set(["answers", "breakdown", "dates", "definition", "lines", "recipient"]);

function changedExcept(sql: Sql, table: string, ...exceptions: string[]) {
  return [...sql.exec(`PRAGMA table_info("${table}")`)]
    .map(({ name }) => String(name))
    .filter((name) => !exceptions.includes(name))
    .map((name) => (jsonFields.has(name) ? changedJson(name) : changed(name)))
    .join(" OR ");
}

const authorChanged = "(NEW.created_by IS NOT OLD.created_by AND NEW.created_by IS NOT NULL)";

function installReceipts(sql: Installer) {
  // Foreign keys may clear the actor on erasure. Freeze every other column,
  // including columns added to these receipts by later migrations.
  for (const [table, message] of Object.entries({
    date_shift_batch: "Applied shift batches are immutable",
    client_merge: "Client merge receipts are immutable",
    intake_appointment: "Intake associations are immutable",
    intake_revision: "Published intake revisions are immutable",
    intake_submission: "Intake answers are append-only",
  })) {
    const submission = table === "intake_submission";
    const immutable = changedExcept(
      sql,
      table,
      "created_by",
      ...(submission ? ["appointment_id"] : []),
    );
    let invalid = `${immutable} OR ${authorChanged}`;
    if (submission) {
      invalid +=
        " OR (OLD.appointment_id IS NOT NULL AND NEW.appointment_id IS NOT OLD.appointment_id)";
    }
    trigger(sql, `${table}_immutable`, table, "BEFORE UPDATE", rejectIf(invalid, message));
    trigger(sql, `${table}_delete`, table, "BEFORE DELETE", rejectIf("1", message));
  }

  for (const event of ["INSERT", "UPDATE"]) {
    trigger(
      sql,
      `form_revision_${event}`,
      "intake_form",
      `BEFORE ${event}`,
      rejectIf(
        `NEW.current_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM intake_revision WHERE id = NEW.current_revision_id AND form_id = NEW.id
      )`,
        "Current intake revision belongs to another form",
      ),
    );
    trigger(
      sql,
      `submission_owner_${event}`,
      "intake_submission",
      `BEFORE ${event}`,
      rejectIf(
        `NEW.appointment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM appointment WHERE id = NEW.appointment_id AND client_id = NEW.client_id
      )`,
        "Intake appointment ownership must match",
      ),
    );
    trigger(
      sql,
      `association_owner_${event}`,
      "intake_appointment",
      `BEFORE ${event}`,
      rejectIf(
        `NOT EXISTS (
        SELECT 1 FROM appointment a JOIN intake_submission s ON s.client_id = a.client_id
        WHERE a.id = NEW.appointment_id AND s.id = NEW.submission_id
      )`,
        "Intake appointment ownership must match",
      ),
    );
  }

  trigger(
    sql,
    "review_identity",
    "review",
    "BEFORE UPDATE",
    rejectIf(
      `${changed("appointment_id", "client_id", "idempotency_key", "request_fingerprint", "created_at")}
      OR ${changedJson("services")} OR ${authorChanged}`,
      "Review identity and original receipt are immutable",
    ),
  );
  trigger(
    sql,
    "portfolio_upload",
    "portfolio_photo",
    "BEFORE UPDATE",
    rejectIf(
      `${changed("idempotency_key", "request_fingerprint", "created_at", "width", "height", "bytes")}
      OR ${authorChanged}
      OR (NEW.image IS NOT OLD.image AND NOT (NEW.deleted_at IS NOT NULL AND NEW.image IS NULL))
      OR (OLD.deleted_at IS NOT NULL AND (${changedExcept(sql, "portfolio_photo", "created_by")}))`,
      "Portfolio upload receipts and erased images are immutable",
    ),
  );

  for (const table of ["fiscal_action", "fiscal_journal", "fiscal_b2b"]) {
    for (const event of ["UPDATE", "DELETE"]) {
      trigger(
        sql,
        `${table}_${event}`,
        table,
        `BEFORE ${event}`,
        rejectIf("1", "immutable fiscal action"),
      );
    }
  }
  trigger(
    sql,
    "fiscal_invoice_delete",
    "fiscal_invoice",
    "BEFORE DELETE",
    rejectIf("1", "fiscal invoices cannot be deleted"),
  );
  trigger(
    sql,
    "fiscal_invoice_update",
    "fiscal_invoice",
    "BEFORE UPDATE",
    rejectIf(
      changedExcept(sql, "fiscal_invoice", "aeat_status", "aeat_response"),
      "fiscal invoices are immutable",
    ),
  );
}

export function installRecords(sql: Installer) {
  installReceipts(sql);
  trigger(
    sql,
    "user_revision",
    "user",
    "AFTER UPDATE",
    'UPDATE "user" SET _nileo_xmin = OLD._nileo_xmin + 1 WHERE id = NEW.id',
    "NEW._nileo_xmin = OLD._nileo_xmin",
  );

  trigger(
    sql,
    "client_initial_identity",
    "client_profile",
    "BEFORE INSERT",
    rejectIf(
      "NEW.merged_into_id IS NOT NULL",
      "Create a profile before reviewing its identity link",
    ),
  );
  trigger(
    sql,
    "client_identity",
    "client_profile",
    "BEFORE UPDATE OF merged_into_id",
    `${rejectIf(
      "OLD.merged_into_id IS NOT NULL AND NEW.merged_into_id IS NOT OLD.merged_into_id",
      "Original client identity links are immutable",
    )};
     ${rejectIf(
       `OLD.merged_into_id IS NULL AND NEW.merged_into_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM client_merge WHERE source_id = NEW.id AND target_id = NEW.merged_into_id
     )`,
       "Client identity links require a reviewed receipt first",
     )}`,
  );
  trigger(
    sql,
    "client_merge_prepare",
    "client_merge",
    "BEFORE INSERT",
    `${rejectIf(
      `NEW.created_by IS NULL OR NOT EXISTS (
      SELECT 1 FROM client_profile s, client_profile t
      WHERE s.id = NEW.source_id AND t.id = NEW.target_id AND s.id <> t.id
        AND s.user_id IS NULL AND s.deleted_at IS NULL AND t.deleted_at IS NULL
        AND s.merged_into_id IS NULL AND t.merged_into_id IS NULL
    )`,
      "Review two current roots and preserve the account",
    )};
    ${rejectIf(
      `(WITH RECURSIVE members(id) AS (
      SELECT NEW.source_id UNION SELECT NEW.target_id
      UNION SELECT c.id FROM client_profile c JOIN members m ON c.merged_into_id = m.id
    ) SELECT count(*) FROM members) > 20`,
      "Client identity group exceeds twenty profiles",
    )}`,
  );
  trigger(sql, "client_merge_complete", "client_merge", "AFTER INSERT", mark("merge", "NEW.id"));
}

export function checkMerges(sql: Sql) {
  check(
    sql,
    `SELECT 1 FROM _nileo_checks q JOIN client_merge m ON m.id = q.id
    WHERE q.kind = 'merge' AND NOT EXISTS (
      SELECT 1 FROM client_profile p
      WHERE p.id = m.source_id AND p.merged_into_id = m.target_id AND p.user_id IS NULL
    )`,
    "A merge receipt must commit with its exact identity link",
  );
}
