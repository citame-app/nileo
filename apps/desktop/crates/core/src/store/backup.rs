//! Local backups of the replica, so the front desk can recover without the cloud.
//!
//! A backup is a consistent snapshot (`VACUUM INTO`) next to the replica, in `backups/`. The sync
//! worker takes one when the newest is older than [`INTERVAL`], online or not. Pruning keeps all
//! snapshots of the last 24 hours and the newest of each earlier day, [`KEEP_DAYS`] days in all.
//!
//! Restoring never loses work. The current replica is snapshotted first. Its unsent changes and
//! its conflicts are then carried into the restored copy. Changes that the backup still lists as
//! unsent but the server already applied are harmless: the server replays a known `mutation_id`
//! with its stored result.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, Utc};
use rusqlite::{Connection, MAIN_DB, OpenFlags};

use super::{MIGRATIONS, Store};
use crate::error::{CoreError, Result};

/// How often the sync worker takes a snapshot while the app is open.
pub const INTERVAL: Duration = Duration::from_secs(4 * 3600);
/// Days (with at least one snapshot) that are kept.
pub const KEEP_DAYS: usize = 7;

const PREFIX: &str = "replica-";
const SUFFIX: &str = ".db";
const STAMP: &str = "%Y%m%dT%H%M%S%.3fZ";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupInfo {
    pub path: PathBuf,
    pub taken_at: DateTime<Utc>,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoreReport {
    /// Snapshot of the replica as it was just before the restore, if it was readable.
    pub safety_copy: Option<PathBuf>,
    /// Unsent changes carried over from the replica that was replaced.
    pub carried_changes: usize,
    /// Conflicts carried over from the replica that was replaced.
    pub carried_conflicts: usize,
}

/// `backups/` next to the replica file.
pub fn backup_dir(replica: &Path) -> PathBuf {
    replica
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("backups")
}

fn file_name(at: DateTime<Utc>) -> String {
    format!("{PREFIX}{}{SUFFIX}", at.format(STAMP))
}

fn parse_name(name: &str) -> Option<DateTime<Utc>> {
    let stamp = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    NaiveDateTime::parse_from_str(stamp, STAMP)
        .ok()
        .map(|at| at.and_utc())
}

/// Snapshots in `dir`, newest first. Temporary and unrelated files are ignored.
pub fn list(dir: &Path) -> Vec<BackupInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<BackupInfo> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let taken_at = parse_name(entry.file_name().to_str()?)?;
            let meta = entry.metadata().ok().filter(|m| m.is_file())?;
            Some(BackupInfo {
                path: entry.path(),
                taken_at,
                bytes: meta.len(),
            })
        })
        .collect();
    found.sort_by_key(|b| std::cmp::Reverse(b.taken_at));
    found
}

/// Keeps every snapshot of the last 24 hours, so a same-day mistake can be undone, and the newest
/// snapshot of each earlier day, up to `keep_days` days in all.
pub fn prune(dir: &Path, keep_days: usize) -> Result<()> {
    let backups = list(dir);
    let Some(newest) = backups.first().map(|b| b.taken_at) else {
        return Ok(());
    };
    let mut days = BTreeSet::new();
    for backup in backups {
        let day = backup.taken_at.date_naive();
        let recent = newest.signed_duration_since(backup.taken_at) < chrono::Duration::hours(24);
        let keep = if recent {
            true
        } else {
            !days.contains(&day) && days.len() < keep_days
        };
        if keep {
            days.insert(day);
        } else {
            std::fs::remove_file(&backup.path)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn private(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn private(_: &Path) -> Result<()> {
    Ok(())
}

fn create_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}

/// Writes a consistent copy of `conn` to `dir` and returns it. Readers and the other connection
/// keep working while it runs (WAL).
fn snapshot(conn: &Connection, dir: &Path, at: DateTime<Utc>) -> Result<BackupInfo> {
    create_dir(dir)?;
    let target = dir.join(file_name(at));
    let partial = dir.join(format!(".{}.partial", file_name(at)));
    let _ = std::fs::remove_file(&partial);
    let written = conn
        .execute(
            "VACUUM INTO ?1",
            [partial.to_str().ok_or_else(|| {
                CoreError::Invalid("The backup folder path is not valid UTF-8".into())
            })?],
        )
        .map_err(CoreError::from)
        .and_then(|_| private(&partial))
        .and_then(|_| std::fs::rename(&partial, &target).map_err(CoreError::from));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    Ok(BackupInfo {
        bytes: std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0),
        path: target,
        taken_at: at,
    })
}

/// Checks that `path` is a complete replica this version of the app can open.
pub fn verify(path: &Path) -> Result<()> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let check: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if check != "ok" {
        return Err(CoreError::Invalid(format!(
            "The backup is damaged: {check}"
        )));
    }
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < 1 || version > MIGRATIONS.len() as i64 {
        return Err(CoreError::Invalid(
            "The backup was made by a different version of Nileo".into(),
        ));
    }
    conn.query_row("SELECT count(*) FROM outbox", [], |r| r.get::<_, i64>(0))?;
    Ok(())
}

/// Unsent changes saved in a snapshot (shown next to each backup).
pub fn pending_changes(path: &Path) -> Option<usize> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    conn.query_row("SELECT count(*) FROM outbox", [], |r| r.get::<_, i64>(0))
        .ok()
        .map(|n| n as usize)
}

impl Store {
    /// The replica file, or `None` for an in-memory store.
    pub fn file_path(&self) -> Option<PathBuf> {
        self.conn
            .path()
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    }

    /// Takes a snapshot now and prunes old ones.
    pub fn create_backup(&self, at: DateTime<Utc>) -> Result<BackupInfo> {
        let path = self
            .file_path()
            .ok_or_else(|| CoreError::Invalid("This replica is not saved on disk".into()))?;
        let dir = backup_dir(&path);
        let info = snapshot(&self.conn, &dir, at)?;
        prune(&dir, KEEP_DAYS)?;
        Ok(info)
    }

    /// Takes a snapshot when the newest one is older than [`INTERVAL`].
    pub fn create_backup_if_due(&self, at: DateTime<Utc>) -> Result<Option<BackupInfo>> {
        let Some(path) = self.file_path() else {
            return Ok(None);
        };
        let due = list(&backup_dir(&path)).first().is_none_or(|newest| {
            at.signed_duration_since(newest.taken_at)
                .to_std()
                .is_ok_and(|age| age >= INTERVAL)
                // A clock moved backwards must not stop backups for good.
                || newest.taken_at > at
        });
        if due {
            self.create_backup(at).map(Some)
        } else {
            Ok(None)
        }
    }
}

fn table_columns(conn: &Connection, schema: &str, table: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(&format!("PRAGMA {schema}.table_info({table})"))?;
    let columns = statement
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(columns)
}

/// Copies unsent changes and conflicts from `previous` into the replica at `replica`. Changes
/// already settled as conflicts are not sent again.
fn carry_work(replica: &Path, previous: &Path) -> Result<(usize, usize)> {
    let mut conn = Connection::open(replica)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute(
        "ATTACH DATABASE ?1 AS previous",
        [previous
            .to_str()
            .ok_or_else(|| CoreError::Invalid("The backup path is not valid UTF-8".into()))?],
    )?;
    let common = |table: &str| -> Result<String> {
        let theirs = table_columns(&conn, "previous", table)?;
        Ok(table_columns(&conn, "main", table)?
            .into_iter()
            .filter(|c| c != "seq" && theirs.contains(c))
            .collect::<Vec<_>>()
            .join(", "))
    };
    let conflict_columns = common("conflict")?;
    let outbox_columns = common("outbox")?;
    let tx = conn.transaction()?;
    let conflicts = tx.execute(
        &format!(
            "INSERT INTO main.conflict ({conflict_columns})
             SELECT {conflict_columns} FROM previous.conflict
             WHERE mutation_id NOT IN (SELECT mutation_id FROM main.conflict)
             ORDER BY seq"
        ),
        [],
    )?;
    tx.execute(
        "DELETE FROM main.outbox WHERE mutation_id IN (SELECT mutation_id FROM main.conflict)",
        [],
    )?;
    let changes = tx.execute(
        &format!(
            "INSERT INTO main.outbox ({outbox_columns})
             SELECT {outbox_columns} FROM previous.outbox
             WHERE mutation_id NOT IN (SELECT mutation_id FROM main.outbox)
             ORDER BY seq"
        ),
        [],
    )?;
    tx.commit()?;
    conn.execute("DETACH DATABASE previous", [])?;
    Ok((changes, conflicts))
}

/// Replaces the replica at `replica` with `backup`, keeping the current unsent work.
///
/// Other connections to the replica may stay open: the copy goes through SQLite's backup API,
/// which they observe as an ordinary change. The sync worker should be stopped by the caller so
/// that it does not push while the copy is in progress.
pub fn restore(replica: &Path, backup: &Path, at: DateTime<Utc>) -> Result<RestoreReport> {
    verify(backup)?;
    let mut report = RestoreReport::default();
    let readable = replica.is_file()
        && Connection::open(replica)
            .and_then(|conn| conn.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0)))
            .is_ok_and(|check| check == "ok");
    if readable {
        let conn = Connection::open(replica)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let mut safety = snapshot(&conn, &backup_dir(replica), at)?;
        // Keep the safety copy distinct from a backup taken in the same millisecond.
        if safety.path.as_path() == backup {
            let renamed =
                backup_dir(replica).join(file_name(at + chrono::Duration::milliseconds(1)));
            std::fs::rename(&safety.path, &renamed)?;
            safety.path = renamed;
        }
        report.safety_copy = Some(safety.path);
    } else {
        set_aside(replica, at)?;
    }
    {
        let mut conn = Connection::open(replica)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.restore(MAIN_DB, backup, None::<fn(rusqlite::backup::Progress)>)?;
    }
    // Bring an older snapshot up to the current schema before merging into it.
    drop(Store::open(replica)?);
    if let Some(previous) = &report.safety_copy {
        let (changes, conflicts) = carry_work(replica, previous)?;
        report.carried_changes = changes;
        report.carried_conflicts = conflicts;
    }
    prune(&backup_dir(replica), KEEP_DAYS)?;
    Ok(report)
}

/// Moves a damaged replica (and its WAL files) aside so that a new one can be created.
fn set_aside(replica: &Path, at: DateTime<Utc>) -> Result<()> {
    let stamp = at.format(STAMP);
    for suffix in ["", "-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{suffix}", replica.display()));
        if from.exists() {
            let to = PathBuf::from(format!("{}.damaged-{stamp}{suffix}", replica.display()));
            std::fs::rename(from, to)?;
        }
    }
    Ok(())
}

/// What happened when a replica could not be opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Recovery {
    /// The newest readable backup replaced the damaged replica.
    Restored(BackupInfo),
    /// No usable backup: a new replica will be filled from Cloud.
    StartedFresh,
}

/// Opens the replica. When it is damaged, it is set aside and the newest usable backup takes
/// its place; without one, an empty replica is created and filled from Cloud on the next sync.
pub fn open_or_recover(replica: &Path, at: DateTime<Utc>) -> Result<(Store, Option<Recovery>)> {
    let damaged = match Store::open(replica) {
        Ok(store) => match store
            .conn
            .query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
        {
            Ok(check) if check == "ok" => return Ok((store, None)),
            Ok(_) => true,
            Err(error) => is_damage(&error),
        },
        Err(CoreError::Db(error)) => is_damage(&error),
        Err(error) => return Err(error),
    };
    if !damaged {
        return Store::open(replica).map(|store| (store, None));
    }
    set_aside(replica, at)?;
    for backup in list(&backup_dir(replica)) {
        if verify(&backup.path).is_ok() {
            restore(replica, &backup.path, at)?;
            return Ok((Store::open(replica)?, Some(Recovery::Restored(backup))));
        }
    }
    Ok((Store::open(replica)?, Some(Recovery::StartedFresh)))
}

fn is_damage(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if matches!(code.code, rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn backups_are_taken_when_due_and_pruned_to_one_per_day() {
        let dir = tempfile::tempdir().unwrap();
        let replica = dir.path().join("replica.db");
        let store = Store::open(&replica).unwrap();
        assert!(
            store
                .create_backup_if_due(at("2026-12-01T09:00:00Z"))
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .create_backup_if_due(at("2026-12-01T10:00:00Z"))
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .create_backup_if_due(at("2026-12-01T13:00:00Z"))
                .unwrap()
                .is_some()
        );
        for day in 2..=9 {
            store
                .create_backup(at(&format!("2026-12-{day:02}T09:00:00Z")))
                .unwrap();
        }
        let kept = list(&backup_dir(&replica));
        assert_eq!(kept.len(), KEEP_DAYS);
        assert_eq!(kept[0].taken_at, at("2026-12-09T09:00:00Z"));
        assert_eq!(kept[KEEP_DAYS - 1].taken_at, at("2026-12-03T09:00:00Z"));
        assert!(kept.iter().all(|b| verify(&b.path).is_ok()));
    }

    #[test]
    fn a_clock_moved_backwards_still_takes_backups() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("replica.db")).unwrap();
        store.create_backup(at("2027-01-01T09:00:00Z")).unwrap();
        assert!(
            store
                .create_backup_if_due(at("2026-12-01T09:00:00Z"))
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn restoring_keeps_the_unsent_changes_and_conflicts_made_after_the_backup() {
        let dir = tempfile::tempdir().unwrap();
        let replica = dir.path().join("replica.db");
        let mut store = Store::open(&replica).unwrap();
        let before = store
            .enqueue("client.create", "c1", json!({"name": "Ana"}))
            .unwrap();
        let backup = store.create_backup(at("2026-12-01T09:00:00Z")).unwrap();
        let after = store
            .enqueue("client.create", "c2", json!({"name": "Bea"}))
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO conflict (mutation_id, kind, entity_id, payload, reason, message, created_at)
                 VALUES (?1, 'client.create', 'c1', '{}', 'invalid', 'rejected', '2026-12-01')",
                [&before.mutation_id],
            )
            .unwrap();
        store
            .conn
            .execute(
                "DELETE FROM outbox WHERE mutation_id = ?1",
                [&before.mutation_id],
            )
            .unwrap();

        let report = restore(&replica, &backup.path, at("2026-12-01T12:00:00Z")).unwrap();
        assert!(report.safety_copy.is_some());
        assert_eq!((report.carried_changes, report.carried_conflicts), (1, 1));
        let restored = Store::open(&replica).unwrap();
        let pending: Vec<String> = restored
            .conn
            .prepare("SELECT mutation_id FROM outbox ORDER BY seq")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        // The rejected change is not sent again; the later change is kept.
        assert_eq!(pending, vec![after.mutation_id]);
        // The open connection sees the restored data.
        assert_eq!(store.outbox_len().unwrap(), 1);
    }

    #[test]
    fn a_damaged_replica_is_set_aside_and_replaced_by_the_newest_backup() {
        let dir = tempfile::tempdir().unwrap();
        let replica = dir.path().join("replica.db");
        {
            let mut store = Store::open(&replica).unwrap();
            store
                .enqueue("client.create", "c1", json!({"name": "Ana"}))
                .unwrap();
            store.create_backup(at("2026-12-01T09:00:00Z")).unwrap();
            store
                .conn
                .pragma_update(None, "journal_mode", "DELETE")
                .unwrap();
        }
        std::fs::write(
            &replica,
            b"this is not a database at all, it was overwritten",
        )
        .unwrap();
        let (store, recovery) = open_or_recover(&replica, at("2026-12-02T09:00:00Z")).unwrap();
        assert!(matches!(recovery, Some(Recovery::Restored(_))));
        assert_eq!(store.outbox_len().unwrap(), 1);
        let aside = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".damaged-"));
        assert!(aside, "the damaged file is kept for inspection");
    }

    #[test]
    fn without_a_backup_a_damaged_replica_starts_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let replica = dir.path().join("replica.db");
        std::fs::write(
            &replica,
            b"garbage garbage garbage garbage garbage garbage garbage",
        )
        .unwrap();
        let (store, recovery) = open_or_recover(&replica, at("2026-12-02T09:00:00Z")).unwrap();
        assert_eq!(recovery, Some(Recovery::StartedFresh));
        assert_eq!(store.outbox_len().unwrap(), 0);
    }

    #[test]
    fn a_backup_from_a_newer_app_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("future.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE outbox (seq INTEGER);")
            .unwrap();
        conn.pragma_update(None, "user_version", 100_000).unwrap();
        drop(conn);
        assert!(verify(&path).is_err());
    }
}
