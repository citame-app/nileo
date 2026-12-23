import { expect, test } from "bun:test";
import { at, database, digest } from "./testing";

test("client merges require two current roots, a receipt and its exact link at commit", () => {
  using db = database();
  db.seed();
  db.write(() => db.insert("client_profile", { id: "target", name: "Target", user_id: "actor" }));
  function receipt(source: string, target: string) {
    db.insert("client_merge", {
      id: "merge",
      source_id: source,
      target_id: target,
      created_by: "actor",
      idempotency_key: "merge",
      request_fingerprint: digest,
      review_hash: digest,
    });
  }
  const link = () => db.exec("UPDATE client_profile SET merged_into_id = 'target' WHERE id = 'c'");
  expect(() => db.write(link)).toThrow("23514");
  expect(() => db.write(() => receipt("target", "c"))).toThrow("23514");
  expect(() => db.write(() => receipt("c", "target"))).toThrow("23514");
  expect(db.exec("SELECT id FROM client_merge")).toEqual([]);
  db.write(() => {
    receipt("c", "target");
    link();
  });
  expect(() => db.write(() => db.exec("UPDATE client_profile SET merged_into_id = NULL"))).toThrow(
    "23514",
  );
  expect(() => db.write(() => db.exec("DELETE FROM client_merge"))).toThrow("23514");
  db.write(() => db.exec("DELETE FROM \"user\" WHERE id = 'actor'"));
  expect(db.exec("SELECT created_by FROM client_merge")).toEqual([{ created_by: null }]);
});

test("merged client groups cannot exceed twenty members", () => {
  using db = database();
  db.seed();
  function merge(id: string) {
    db.insert("client_profile", { id, name: id });
    db.insert("client_merge", {
      id,
      source_id: id,
      target_id: "c",
      created_by: "actor",
      idempotency_key: id,
      request_fingerprint: digest,
      review_hash: digest,
    });
    db.exec("UPDATE client_profile SET merged_into_id = 'c' WHERE id = ?", id);
  }
  db.write(() => {
    for (let i = 1; i < 20; i++) merge(String(i));
  });
  expect(() => db.write(() => merge("overflow"))).toThrow("23514");
  expect(db.exec("SELECT count(*) AS total FROM client_profile")).toEqual([{ total: 20 }]);
});

test("user edits invalidate account reviews and applied shift batches keep their receipt", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.exec('UPDATE "user" SET name = name');
    db.exec("UPDATE \"user\" SET role = 'staff'");
    db.insert("date_shift_batch", {
      id: "batch",
      staff_id: "s",
      created_by: "actor",
      idempotency_key: "batch",
      request_fingerprint: digest,
      dates: '["2026-03-09"]',
    });
  });
  expect(db.exec('SELECT _nileo_xmin FROM "user"')).toEqual([{ _nileo_xmin: 3 }]);
  db.write(() => db.exec("UPDATE date_shift_batch SET created_by = NULL"));
  expect(() => db.write(() => db.exec("UPDATE date_shift_batch SET created_by = 'actor'"))).toThrow(
    "23514",
  );
  expect(() => db.write(() => db.exec("DELETE FROM date_shift_batch"))).toThrow("23514");
});

test("intake revisions stay on their form and answers may attach once to a visit of the same client", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.insert("client_profile", { id: "other", name: "Other" });
    db.visit("a");
    db.visit("b", { staff_id: "t", client_id: "other" });
    for (const id of ["form", "wrong"]) {
      db.insert("intake_form", {
        id,
        draft: "{}",
        idempotency_key: id,
        request_fingerprint: digest,
      });
    }
    db.insert("intake_revision", {
      id: "rev",
      form_id: "form",
      number: 1,
      title: "Record",
      definition: "{}",
      content_hash: digest,
    });
    db.exec("UPDATE intake_form SET current_revision_id = 'rev' WHERE id = 'form'");
    db.insert("intake_submission", {
      id: "answer",
      client_id: "c",
      revision_id: "rev",
      answers: "{}",
      source: "team",
      confirmation_version: "v1",
      idempotency_key: "answer",
      request_fingerprint: digest,
    });
  });
  for (const statement of [
    "UPDATE intake_form SET current_revision_id = 'rev' WHERE id = 'wrong'",
    "UPDATE intake_revision SET title = 'Changed'",
    "UPDATE intake_submission SET appointment_id = 'b'",
    "INSERT INTO intake_appointment(appointment_id, submission_id) VALUES ('b', 'answer')",
  ]) {
    expect(() => db.write(() => db.exec(statement))).toThrow("23514");
  }
  db.write(() => {
    db.exec("UPDATE intake_submission SET appointment_id = 'a'");
    db.insert("intake_appointment", { appointment_id: "a", submission_id: "answer" });
  });
  for (const statement of [
    "UPDATE intake_submission SET appointment_id = NULL",
    "UPDATE intake_submission SET answers = '[]'",
    "DELETE FROM intake_appointment",
    "DELETE FROM intake_submission",
  ]) {
    expect(() => db.write(() => db.exec(statement))).toThrow("23514");
  }
});

test("review metadata stays editable but the original identity and erased portfolio images stay frozen", () => {
  using db = database();
  db.seed();
  db.write(() => {
    db.visit("a");
    db.insert("review", {
      id: "review",
      appointment_id: "a",
      client_id: "c",
      idempotency_key: "review",
      public_name: "Ana",
      rating: 5,
      body: "Great",
      services: "[]",
      publication_version: "1",
      request_fingerprint: digest,
    });
    db.insert("portfolio_photo", {
      id: "photo",
      width: 1,
      height: 1,
      bytes: 1,
      image: new Uint8Array([5]).buffer,
      caption: "Cut",
      alt: "Haircut",
      idempotency_key: "photo",
      request_fingerprint: digest,
    });
  });
  expect(() => db.write(() => db.exec("UPDATE review SET services = '[1]'"))).toThrow("23514");
  expect(() => db.write(() => db.exec("UPDATE portfolio_photo SET image = x'06'"))).toThrow(
    "23514",
  );
  db.write(() => {
    db.exec("UPDATE review SET reply = 'Thanks', version = version + 1");
    db.exec(
      "UPDATE portfolio_photo SET image = NULL, caption = NULL, alt = NULL, deleted_at = ?",
      at("13:00"),
    );
  });
  expect(() => db.write(() => db.exec("UPDATE portfolio_photo SET version = version + 1"))).toThrow(
    "23514",
  );
  expect(
    db
      .changes()
      .slice(-2)
      .map((row) => row.row_id),
  ).toEqual(["review_requests", "portfolio"]);
});
