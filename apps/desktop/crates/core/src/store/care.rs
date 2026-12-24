//! Replica of client care records (`client_care`, one document per stored client id) and the
//! offline edits layered on top of it.
//!
//! Care data is private health information. It is pulled only with `care=1` and only while the
//! account may read the client directory. When that access ends, the copy is deleted.
//!
//! Edits go to the outbox as `care.*` mutations. The server keeps the newest write of each item
//! (last writer wins): an older edit is dropped, not reported as a conflict. Reads apply pending
//! edits with the same rule, so the desk sees its own changes at once and never resurrects an
//! item someone else changed later.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::Value;

use super::{OUTBOX_COLS, Store, outbox_from_row};
use crate::care::{
    self, BodyMark, CareDocument, CareProfile, CareRecord, IplInput, IplSession, MarkInput,
    ProfileInput,
};
use crate::error::{CoreError, Result};
use crate::model::{Appointment, OutboxEntry};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS client_care (
    id TEXT PRIMARY KEY,
    json TEXT NOT NULL
);
";

const ACCESS: &str = "care_access";
const BACKFILL: &str = "care_cursor";
/// Most visits read for the treatment history of one client.
const HISTORY_LIMIT: i64 = 2000;

/// What a pull says about care records.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CareAccess {
    None,
    Read,
    Edit,
}

impl CareAccess {
    pub(crate) fn from_page(care: Option<bool>, editable: Option<bool>) -> Self {
        match (care, editable) {
            (Some(true), Some(true)) => Self::Edit,
            (Some(true), _) => Self::Read,
            _ => Self::None,
        }
    }
}

impl Store {
    /// Records the access a complete pull reported. Losing access deletes the local copy;
    /// gaining it on a replica that is already synced replays the log for care records only.
    pub(crate) fn apply_care_access_at(tx: &Transaction, access: CareAccess) -> Result<()> {
        let value = match access {
            CareAccess::None => {
                tx.execute("DELETE FROM client_care", [])?;
                tx.execute("DELETE FROM meta WHERE key IN (?1, ?2)", [ACCESS, BACKFILL])?;
                return Ok(());
            }
            CareAccess::Read => "read",
            CareAccess::Edit => "edit",
        };
        let previous = Self::meta_at(tx, ACCESS)?;
        if previous.is_none() {
            let synced = Self::meta_at(tx, "cursor")?.is_some_and(|cursor| cursor != "0");
            if synced {
                Self::set_meta_at(tx, BACKFILL, "0")?;
            }
        }
        if previous.as_deref() != Some(value) {
            Self::set_meta_at(tx, ACCESS, value)?;
        }
        Ok(())
    }

    pub(crate) fn upsert_care_at(tx: &Transaction, id: &str, data: &Option<Value>) -> Result<()> {
        let document: CareDocument = super::parse(data, "client_care", id)?;
        tx.execute(
            "INSERT INTO client_care (id, json) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET json = excluded.json",
            params![id, serde_json::to_string(&document)?],
        )?;
        Ok(())
    }

    pub(crate) fn care_backfill_cursor(&self) -> Result<Option<i64>> {
        Ok(self
            .get_meta(BACKFILL)?
            .map(|value| value.parse().unwrap_or(0)))
    }

    /// Applies the care records of one backfill page, leaving every other entity alone.
    pub(crate) fn apply_care_backfill_page(
        &mut self,
        changes: &[crate::model::RawChange],
        next_cursor: i64,
        has_more: bool,
        generation: &str,
    ) -> Result<usize> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::ensure_generation(&tx, Some(generation))?;
        if Self::meta_at(&tx, ACCESS)?.is_none() {
            tx.execute("DELETE FROM meta WHERE key = ?1", [BACKFILL])?;
            tx.commit()?;
            return Ok(0);
        }
        let mut applied = 0;
        for change in changes.iter().filter(|c| c.entity == "client_care") {
            match change.op.as_str() {
                "upsert" => Self::upsert_care_at(&tx, &change.id, &change.data)?,
                "delete" => {
                    tx.execute("DELETE FROM client_care WHERE id = ?1", [&change.id])?;
                }
                _ => continue,
            }
            applied += 1;
        }
        if has_more {
            Self::set_meta_at(&tx, BACKFILL, &next_cursor.to_string())?;
        } else {
            tx.execute("DELETE FROM meta WHERE key = ?1", [BACKFILL])?;
        }
        tx.commit()?;
        Ok(applied)
    }

    /// Whether this account can read care records here, and change them.
    pub fn care_access(&self) -> Result<Option<bool>> {
        Ok(match self.get_meta(ACCESS)?.as_deref() {
            Some("edit") => Some(true),
            Some("read") => Some(false),
            _ => None,
        })
    }

    /// The profile a client's data belongs to: follows merges to the surviving profile.
    fn care_root(&self, client_id: &str) -> Result<String> {
        let mut id = client_id.to_owned();
        for _ in 0..16 {
            let parent: Option<String> = self
                .conn
                .query_row(
                    "SELECT json_extract(json, '$.mergedIntoId') FROM client WHERE id = ?1",
                    [&id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            match parent {
                Some(parent) if parent != id => id = parent,
                _ => break,
            }
        }
        Ok(id)
    }

    /// The surviving profile and every profile merged into it.
    fn care_group(&self, root: &str) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "WITH RECURSIVE g(id) AS (
               SELECT ?1
               UNION
               SELECT c.id FROM client c JOIN g ON json_extract(c.json, '$.mergedIntoId') = g.id
             )
             SELECT id FROM g",
        )?;
        let ids = stmt
            .query_map([root], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(ids)
    }

    fn care_outbox(&self, group: &HashSet<String>) -> Result<Vec<(OutboxEntry, bool)>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {OUTBOX_COLS},
                    EXISTS (SELECT 1 FROM meta WHERE key = 'assignment_ack:' || outbox.mutation_id)
             FROM outbox WHERE kind GLOB 'care.*' ORDER BY seq"
        ))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((outbox_from_row(row)?, row.get::<_, bool>(8)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .filter(|(entry, _)| {
                entry
                    .payload
                    .get("clientId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| group.contains(id))
            })
            .collect())
    }

    /// A client's care record as the desk shows it, or None without access.
    pub fn client_care(&self, client_id: &str) -> Result<Option<CareRecord>> {
        let Some(editable) = self.care_access()? else {
            return Ok(None);
        };
        let root = self.care_root(client_id)?;
        let group = self.care_group(&root)?;
        let mut documents = Vec::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT json FROM client_care WHERE id = ?1")?;
            for id in &group {
                if let Some(json) = stmt
                    .query_row([id], |row| row.get::<_, String>(0))
                    .optional()?
                {
                    documents.push(serde_json::from_str::<CareDocument>(&json)?);
                }
            }
        }
        // The surviving profile's own record wins; otherwise the most recently saved alias.
        let profile = documents
            .iter()
            .find(|doc| doc.client_id == root && doc.profile.updated_at.is_some())
            .or_else(|| {
                documents
                    .iter()
                    .filter(|doc| doc.profile.updated_at.is_some())
                    .max_by_key(|doc| doc.profile.updated_at)
            })
            .map(|doc| doc.profile.clone())
            .unwrap_or_default();
        let mut record = CareRecord {
            client_id: root,
            profile,
            marks: documents.iter().flat_map(|d| d.marks.clone()).collect(),
            sessions: documents.iter().flat_map(|d| d.sessions.clone()).collect(),
            editable,
            pending: 0,
        };
        let group: HashSet<String> = group.into_iter().collect();
        for (entry, confirmed) in self.care_outbox(&group)? {
            if !confirmed {
                record.pending += 1;
            }
            overlay(&mut record, &entry);
        }
        record.marks.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        record.sessions.sort_by(|a, b| {
            b.performed_on
                .cmp(&a.performed_on)
                .then(b.created_at.cmp(&a.created_at))
        });
        Ok(Some(record))
    }

    /// Every visit of a client and its merged profiles, for the treatment history.
    pub fn client_visits(&self, client_id: &str) -> Result<Vec<Appointment>> {
        if !self.client_directory_enabled()? {
            return Ok(vec![]);
        }
        let root = self.care_root(client_id)?;
        let group = self.care_group(&root)?;
        let mut stmt = self.conn.prepare(
            "SELECT json FROM appointment
             WHERE json_extract(json, '$.clientId') IN (SELECT value FROM json_each(?1))
             ORDER BY starts_at_ms DESC, id LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(
                params![serde_json::to_string(&group)?, HISTORY_LIMIT],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        // An unreadable row is left to the calendar repair; the history skips it.
        Ok(rows
            .iter()
            .filter_map(|json| serde_json::from_str(json).ok())
            .collect())
    }

    fn editable_care(&self, client_id: &str) -> Result<CareRecord> {
        match self.client_care(client_id)? {
            Some(record) if record.editable => Ok(record),
            _ => Err(CoreError::Invalid(
                "This account cannot change care records".into(),
            )),
        }
    }

    pub fn save_care_profile(&mut self, client_id: &str, input: &ProfileInput) -> Result<()> {
        input.validate()?;
        let record = self.editable_care(client_id)?;
        let payload = input.payload(&record.client_id);
        self.enqueue_care(
            care::PROFILE_KIND,
            &record.client_id,
            payload,
            record.profile.updated_at,
        )
    }

    /// Creates (`id` None) or changes a body note; returns its id.
    pub fn save_body_mark(
        &mut self,
        client_id: &str,
        id: Option<&str>,
        input: &MarkInput,
    ) -> Result<String> {
        input.validate()?;
        let record = self.editable_care(client_id)?;
        let previous = id
            .and_then(|id| record.mark(id))
            .map(|mark| mark.updated_at);
        if previous.is_none() && record.marks.len() >= care::MARKS_PER_CLIENT {
            return Err(CoreError::Invalid(
                "This client has too many body notes".into(),
            ));
        }
        let id = id.map_or_else(|| uuid::Uuid::now_v7().to_string(), str::to_owned);
        self.enqueue_care(
            care::MARK_SAVE_KIND,
            &id,
            input.payload(&record.client_id, &id),
            previous,
        )?;
        Ok(id)
    }

    pub fn remove_body_mark(&mut self, client_id: &str, id: &str) -> Result<()> {
        let record = self.editable_care(client_id)?;
        let mark = record
            .mark(id)
            .ok_or_else(|| CoreError::NotFound(format!("body note {id}")))?;
        let payload = serde_json::json!({"clientId": record.client_id, "id": id});
        self.enqueue_care(care::MARK_DELETE_KIND, id, payload, Some(mark.updated_at))
    }

    /// Records (`id` None) or corrects an IPL session; returns its id.
    pub fn save_ipl_session(
        &mut self,
        client_id: &str,
        id: Option<&str>,
        input: &IplInput,
    ) -> Result<String> {
        input.validate()?;
        let record = self.editable_care(client_id)?;
        let previous = id
            .and_then(|id| record.session(id))
            .map(|session| session.updated_at);
        if previous.is_none() && record.sessions.len() >= care::SESSIONS_PER_CLIENT {
            return Err(CoreError::Invalid(
                "This client has too many IPL sessions".into(),
            ));
        }
        let id = id.map_or_else(|| uuid::Uuid::now_v7().to_string(), str::to_owned);
        self.enqueue_care(
            care::IPL_SAVE_KIND,
            &id,
            input.payload(&record.client_id, &id),
            previous,
        )?;
        Ok(id)
    }

    pub fn remove_ipl_session(&mut self, client_id: &str, id: &str) -> Result<()> {
        let record = self.editable_care(client_id)?;
        let session = record
            .session(id)
            .ok_or_else(|| CoreError::NotFound(format!("IPL session {id}")))?;
        let payload = serde_json::json!({"clientId": record.client_id, "id": id});
        self.enqueue_care(care::IPL_DELETE_KIND, id, payload, Some(session.updated_at))
    }

    /// Stamps the edit after the version it replaces, so it wins on the server.
    fn enqueue_care(
        &mut self,
        kind: &str,
        entity_id: &str,
        payload: Value,
        previous: Option<DateTime<Utc>>,
    ) -> Result<()> {
        match previous {
            Some(previous) => self.enqueue_after(kind, entity_id, payload, previous)?,
            None => self.enqueue(kind, entity_id, payload)?,
        };
        Ok(())
    }
}

fn str_field(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// Applies one pending edit the way the server will: only over an older version.
fn overlay(record: &mut CareRecord, entry: &OutboxEntry) {
    let Ok(at) = entry.created_at.parse::<DateTime<Utc>>() else {
        return;
    };
    let payload = &entry.payload;
    let Some(id) = str_field(payload, "id").or_else(|| Some(entry.entity_id.clone())) else {
        return;
    };
    match entry.kind.as_str() {
        care::PROFILE_KIND => {
            if record
                .profile
                .updated_at
                .is_some_and(|current| current > at)
            {
                return;
            }
            let mut value = payload.clone();
            if let Some(object) = value.as_object_mut() {
                object.remove("clientId");
                object.insert("updatedAt".into(), Value::String(entry.created_at.clone()));
            }
            if let Ok(profile) = serde_json::from_value::<CareProfile>(value) {
                record.profile = profile;
            }
        }
        care::MARK_SAVE_KIND => {
            let current = record.marks.iter().position(|mark| mark.id == id);
            if current.is_some_and(|i| record.marks[i].updated_at > at) {
                return;
            }
            let created = current.map_or(at, |i| record.marks[i].created_at);
            let mut value = payload.clone();
            if let Some(object) = value.as_object_mut() {
                object.remove("clientId");
                object.insert("createdAt".into(), Value::String(created.to_rfc3339()));
                object.insert("updatedAt".into(), Value::String(entry.created_at.clone()));
            }
            if let Ok(mark) = serde_json::from_value::<BodyMark>(value) {
                match current {
                    Some(i) => record.marks[i] = mark,
                    None => record.marks.push(mark),
                }
            }
        }
        care::IPL_SAVE_KIND => {
            let current = record.sessions.iter().position(|session| session.id == id);
            if current.is_some_and(|i| record.sessions[i].updated_at > at) {
                return;
            }
            let created = current.map_or(at, |i| record.sessions[i].created_at);
            let mut value = payload.clone();
            if let Some(object) = value.as_object_mut() {
                object.remove("clientId");
                object.insert("createdAt".into(), Value::String(created.to_rfc3339()));
                object.insert("updatedAt".into(), Value::String(entry.created_at.clone()));
            }
            if let Ok(session) = serde_json::from_value::<IplSession>(value) {
                match current {
                    Some(i) => record.sessions[i] = session,
                    None => record.sessions.push(session),
                }
            }
        }
        care::MARK_DELETE_KIND => record
            .marks
            .retain(|mark| mark.id != id || mark.updated_at > at),
        care::IPL_DELETE_KIND => record
            .sessions
            .retain(|session| session.id != id || session.updated_at > at),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use chrono::NaiveDate;
    use serde_json::json;

    use super::*;
    use crate::body::{BodyType, Region};
    use crate::care::{HairColor, IplReaction, MarkKind};
    use crate::model::RawChange;

    fn change(seq: i64, entity: &str, id: &str, data: Value) -> RawChange {
        serde_json::from_value(json!({
            "seq": seq, "entity": entity, "id": id, "op": "upsert", "data": data,
        }))
        .unwrap()
    }

    fn client(id: &str, merged_into: Option<&str>) -> Value {
        json!({
            "id": id, "mergedIntoId": merged_into, "name": id, "phone": null, "email": null,
            "notes": null, "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
        })
    }

    fn document(id: &str, profile_at: Option<&str>, alerts: &str, marks: Value) -> Value {
        json!({
            "clientId": id,
            "profile": {
                "bodyType": "male", "fitzpatrick": 4, "hairColor": "black", "alerts": alerts,
                "updatedAt": profile_at,
            },
            "marks": marks,
            "sessions": [],
        })
    }

    fn mark(id: &str, at: &str) -> Value {
        json!({
            "id": id, "region": "upper_back", "x": 0.05, "y": 1.25, "z": -0.1, "kind": "mole",
            "label": "Lunar", "note": "", "avoidIpl": true, "createdAt": at, "updatedAt": at,
        })
    }

    fn replica(access: CareAccess) -> Store {
        let mut store = Store::open_in_memory().unwrap();
        store
            .apply_sync_page(
                &[
                    change(1, "client", "root", client("root", None)),
                    change(2, "client", "alias", client("alias", Some("root"))),
                    change(
                        3,
                        "client_care",
                        "root",
                        document(
                            "root",
                            None,
                            "",
                            json!([mark("m1", "2026-02-01T10:00:00Z")]),
                        ),
                    ),
                    change(
                        4,
                        "client_care",
                        "alias",
                        document(
                            "alias",
                            Some("2026-01-15T10:00:00Z"),
                            "Anticoagulantes",
                            json!([mark("m2", "2026-01-10T10:00:00Z")]),
                        ),
                    ),
                ],
                4,
                false,
                true,
                &[],
                None,
            )
            .unwrap();
        store.conn.execute("INSERT INTO meta (key, value) VALUES ('client_directory', 'allowed') ON CONFLICT(key) DO UPDATE SET value = excluded.value", []).unwrap();
        let tx = store.conn.unchecked_transaction().unwrap();
        Store::apply_care_access_at(&tx, access).unwrap();
        tx.commit().unwrap();
        store
    }

    #[test]
    fn merged_profiles_are_read_together_and_written_to_the_survivor() {
        let mut store = replica(CareAccess::Edit);
        let record = store.client_care("alias").unwrap().unwrap();
        assert_eq!(record.client_id, "root");
        // The survivor never saved a profile, so the alias's saved one is shown.
        assert_eq!(record.profile.alerts, "Anticoagulantes");
        assert_eq!(record.profile.body_type, BodyType::Male);
        let ids: Vec<_> = record.marks.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m2", "m1"]);

        let input = MarkInput {
            region: Region::ThighRight,
            point: [-0.1, 0.6, 0.08],
            kind: MarkKind::Tattoo,
            label: "  Rosa ".into(),
            note: String::new(),
            avoid_ipl: true,
        };
        let id = store.save_body_mark("alias", None, &input).unwrap();
        let outbox = store.outbox(10).unwrap();
        assert_eq!(outbox[0].kind, "care.mark_save");
        assert_eq!(outbox[0].payload["clientId"], "root");
        assert_eq!(outbox[0].payload["label"], "Rosa");
        assert_eq!(outbox[0].payload["x"], -0.1);
        let record = store.client_care("root").unwrap().unwrap();
        assert_eq!(record.pending, 1);
        assert_eq!(record.mark(&id).unwrap().region, Region::ThighRight);

        store.remove_body_mark("root", "m1").unwrap();
        let session = IplInput {
            appointment_id: None,
            performed_on: NaiveDate::from_ymd_opt(2026, 3, 20).unwrap(),
            region: Region::UnderarmLeft,
            fitzpatrick: Some(4),
            hair_color: Some(HairColor::Black),
            filter_nm: Some(640),
            fluence: Some(11.5),
            pulse_ms: Some(15.0),
            shots: Some(90),
            reaction: IplReaction::Erythema,
            next_weeks: None,
            notes: String::new(),
        };
        let session_id = store.save_ipl_session("root", None, &session).unwrap();
        store
            .save_care_profile(
                "root",
                &ProfileInput {
                    body_type: BodyType::Female,
                    fitzpatrick: Some(2),
                    hair_color: None,
                    alerts: "Embarazada".into(),
                },
            )
            .unwrap();
        let record = store.client_care("root").unwrap().unwrap();
        assert_eq!(record.pending, 4);
        assert!(record.mark("m1").is_none());
        assert_eq!(record.session(&session_id).unwrap().fluence, Some(11.5));
        assert_eq!(record.profile.alerts, "Embarazada");
        assert_eq!(record.profile.body_type, BodyType::Female);
    }

    #[test]
    fn a_pending_edit_never_hides_a_newer_change_from_someone_else() {
        let mut store = replica(CareAccess::Edit);
        let input = MarkInput {
            region: Region::UpperBack,
            point: [0.05, 1.25, -0.1],
            kind: MarkKind::Mole,
            label: "Lunar revisado".into(),
            note: String::new(),
            avoid_ipl: true,
        };
        store.save_body_mark("root", Some("m1"), &input).unwrap();
        // Someone else changes the same note later in Cloud.
        let later = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        store
            .apply_sync_page(
                &[change(
                    5,
                    "client_care",
                    "root",
                    document("root", None, "", json!([mark("m1", &later)])),
                )],
                5,
                false,
                true,
                &[],
                None,
            )
            .unwrap();
        let record = store.client_care("root").unwrap().unwrap();
        assert_eq!(record.mark("m1").unwrap().label, "Lunar");
    }

    #[test]
    fn read_only_accounts_cannot_edit_and_losing_access_deletes_the_copy() {
        let mut store = replica(CareAccess::Read);
        let record = store.client_care("root").unwrap().unwrap();
        assert!(!record.editable);
        assert!(store.remove_body_mark("root", "m1").is_err());
        assert_eq!(store.outbox_len().unwrap(), 0);

        let tx = store.conn.unchecked_transaction().unwrap();
        Store::apply_care_access_at(&tx, CareAccess::None).unwrap();
        tx.commit().unwrap();
        assert!(store.client_care("root").unwrap().is_none());
        let rows: i64 = store
            .conn
            .query_row("SELECT count(*) FROM client_care", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn access_granted_later_replays_the_log_for_care_records_only() {
        let mut store = replica(CareAccess::None);
        let tx = store.conn.unchecked_transaction().unwrap();
        Store::apply_care_access_at(&tx, CareAccess::Edit).unwrap();
        tx.commit().unwrap();
        assert_eq!(store.care_backfill_cursor().unwrap(), Some(0));
        let generation = store.replica_generation().unwrap();
        let applied = store
            .apply_care_backfill_page(
                &[
                    change(
                        3,
                        "client_care",
                        "root",
                        document("root", None, "", json!([])),
                    ),
                    change(6, "client", "root", client("root-renamed", None)),
                ],
                6,
                false,
                &generation,
            )
            .unwrap();
        assert_eq!(applied, 1);
        assert_eq!(store.care_backfill_cursor().unwrap(), None);
        assert!(store.client_care("root").unwrap().unwrap().marks.is_empty());
    }
}
