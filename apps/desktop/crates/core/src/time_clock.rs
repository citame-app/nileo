//! Working-time record (registro de jornada): clock in and out from Desktop and read the
//! team's hours. Corrections stay on the web, where managers give the audited reason.

use chrono::{DateTime, NaiveDate, Utc};
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TimeEntry {
    pub id: String,
    pub staff_id: String,
    pub staff_name: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub minutes: Option<u32>,
    pub source: String,
    pub note: Option<String>,
    pub correction: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeClockStatus {
    pub staff_id: Option<String>,
    pub open: Option<TimeEntry>,
    pub today_minutes: u32,
    pub timezone: String,
    pub can_manage: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeTotal {
    pub staff_id: String,
    pub staff_name: String,
    pub minutes: u32,
    pub days: u32,
    pub open: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeClockPage {
    pub entries: Vec<TimeEntry>,
    pub totals: Vec<TimeTotal>,
    pub total: u64,
    pub page: u32,
    pub page_size: u32,
    pub timezone: String,
}

pub const STATUS_PATH: &str = "/admin/time-clock";

pub fn entries_path(from: NaiveDate, to: NaiveDate, page: u32) -> String {
    format!(
        "/admin/time-clock/entries?from={from}&to={to}&page={}",
        page.max(1)
    )
}

pub fn export_path(from: NaiveDate, to: NaiveDate) -> String {
    format!("/admin/time-clock/entries/export?from={from}&to={to}")
}

/// Hours and minutes, as `7 h 05 min`.
pub fn duration_label(minutes: u32) -> String {
    format!("{} h {:02} min", minutes / 60, minutes % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_and_durations() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        assert_eq!(
            entries_path(day, day, 0),
            "/admin/time-clock/entries?from=2026-12-01&to=2026-12-01&page=1"
        );
        assert_eq!(duration_label(425), "7 h 05 min");
        let page: TimeClockPage = serde_json::from_value(serde_json::json!({
            "from": "2026-12-01", "to": "2026-12-07", "timezone": "Europe/Madrid",
            "entries": [{
                "id": "e", "staffId": "s", "staffName": "Ana",
                "startedAt": "2026-12-01T08:00:00.000Z", "endedAt": null, "minutes": null,
                "source": "desktop", "note": null, "correction": null, "version": 1
            }],
            "totals": [{"staffId": "s", "staffName": "Ana", "minutes": 0, "days": 1, "open": 1}],
            "total": 1, "page": 1, "pageSize": 25
        }))
        .unwrap();
        assert!(page.entries[0].ended_at.is_none());
    }
}
