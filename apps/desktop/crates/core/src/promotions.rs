use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const LIVE_TOPIC: &str = "promotions";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Discount {
    Percent,
    Fixed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Eligible {
    Service,
    Product,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub weekdays: Vec<u8>,
    pub start_minute: u16,
    pub end_minute: u16,
    pub last_minute_hours: Option<u16>,
    /// Weekly happy hours: each window has its own days, hours and discount. The top-level
    /// fields mirror the first window for older readers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<TimingWindow>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingWindow {
    pub weekdays: Vec<u8>,
    pub start_minute: u16,
    pub end_minute: u16,
    pub value: u32,
}

/// Matches PROMOTION_WINDOWS_MAX in the shared contract.
pub const MAX_TIMING_WINDOWS: usize = 21;

impl TimingWindow {
    fn valid(&self, kind: Discount) -> bool {
        !self.weekdays.is_empty()
            && self.weekdays.iter().all(|day| (1..=7).contains(day))
            && self.start_minute < self.end_minute
            && self.end_minute <= 1440
            && self.value > 0
            && self.value
                <= if kind == Discount::Percent {
                    10000
                } else {
                    999999999
                }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Terms {
    pub code: String,
    pub name: String,
    pub kind: Discount,
    pub value: u32,
    pub minimum_spend_cents: u32,
    pub maximum_discount_cents: Option<u32>,
    pub usage_limit: Option<u32>,
    pub per_client_limit: Option<u32>,
    pub starts_at: Option<DateTime<Utc>>,
    pub ends_at: Option<DateTime<Utc>>,
    pub eligible_kinds: Vec<Eligible>,
    pub service_ids: Vec<Uuid>,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_online: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<Timing>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Promotion {
    pub id: Uuid,
    pub version: u32,
    pub used_count: u32,
    #[serde(flatten)]
    pub terms: Terms,
}

#[derive(Deserialize)]
pub struct PromotionsPage {
    pub promotions: Vec<Promotion>,
    pub pagination: crate::http::marketing::Pagination,
}

#[derive(Clone)]
pub struct SavePromotion {
    pub revision: Option<(Uuid, u32)>,
    pub generation: String,
    pub terms: Terms,
}

#[derive(Debug, thiserror::Error)]
pub enum PromotionWriteError {
    #[error("promotion changed")]
    Conflict,
    #[error(transparent)]
    Transport(#[from] crate::sync::TransportError),
}

pub(crate) fn valid_code(code: &str) -> bool {
    let code = code.as_bytes();
    (3..=40).contains(&code.len())
        && code[0].is_ascii_alphanumeric()
        && code.iter().all(|byte| {
            byte.is_ascii_uppercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

impl Terms {
    pub fn valid(&self) -> bool {
        if !valid_code(&self.code)
            || self.name.is_empty()
            || self.name.encode_utf16().count() > 100
            || self.value == 0
            || self.value > 999999999
            || (self.kind == Discount::Percent && self.value > 10000)
            || self.minimum_spend_cents > 999999999
            || self
                .maximum_discount_cents
                .is_some_and(|cap| !(1..=999999999).contains(&cap))
            || [self.usage_limit, self.per_client_limit]
                .into_iter()
                .flatten()
                .any(|limit| !(1..=1000000).contains(&limit))
            || self
                .starts_at
                .zip(self.ends_at)
                .is_some_and(|(start, end)| start >= end)
            || (self.show_online == Some(true)
                && (self.eligible_kinds != [Eligible::Service]
                    || self.timing.is_some()
                    || self.starts_at.is_none()
                    || self.ends_at.is_none()))
            || self.eligible_kinds.is_empty()
            || self.service_ids.len() > 100
        {
            return false;
        }
        self.timing.as_ref().is_none_or(|timing| {
            self.eligible_kinds == [Eligible::Service]
                && !timing.weekdays.is_empty()
                && timing.weekdays.iter().all(|day| (1..=7).contains(day))
                && timing.start_minute < timing.end_minute
                && timing.end_minute <= 1440
                && timing
                    .last_minute_hours
                    .is_none_or(|hours| (1..=168).contains(&hours))
                && timing.windows.as_ref().is_none_or(|windows| {
                    (1..=MAX_TIMING_WINDOWS).contains(&windows.len())
                        && windows.iter().all(|window| window.valid(self.kind))
                })
        })
    }
}

pub fn local_input(
    locale: crate::i18n::Locale,
    zone: chrono_tz::Tz,
    instant: Option<DateTime<Utc>>,
) -> String {
    instant
        .map(|value| crate::dates::moment(locale, zone, value))
        .unwrap_or_default()
}

pub fn parse_instant(
    zone: chrono_tz::Tz,
    text: &str,
    original: Option<DateTime<Utc>>,
) -> Option<Option<DateTime<Utc>>> {
    let text = text.trim();
    if text.is_empty() {
        return Some(None);
    }
    let naive = crate::dates::parse_moment(text)?;
    // The unchanged minute keeps its exact instant, also when the clock shows it twice.
    if let Some(value) = original
        && crate::dates::parse_moment(&crate::dates::moment(crate::i18n::Locale::En, zone, value))
            == Some(naive)
    {
        return Some(original);
    }
    zone.from_local_datetime(&naive)
        .single()
        .map(|date| Some(date.with_timezone(&Utc)))
}

pub fn parse_minute(text: &str, allow_end_of_day: bool) -> Option<u16> {
    let (hour, minute) = text.trim().split_once(':')?;
    if hour.len() != 2 || minute.len() != 2 {
        return None;
    }
    let hour: u16 = hour.parse().ok()?;
    let minute: u16 = minute.parse().ok()?;
    if (hour < 24 && minute < 60) || (allow_end_of_day && hour == 24 && minute == 0) {
        Some(hour * 60 + minute)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flash_publication_requires_dated_services_and_preserves_legacy_payloads() {
        let mut draft: Terms = serde_json::from_value(serde_json::json!({
            "code": "FLASH10", "name": "Flash fixture", "kind": "percent", "value": 1000,
            "minimumSpendCents": 0, "eligibleKinds": ["service"], "serviceIds": [], "active": true
        }))
        .unwrap();
        assert!(draft.valid());
        assert!(
            serde_json::to_value(&draft)
                .unwrap()
                .get("showOnline")
                .is_none()
        );

        draft.show_online = Some(true);
        assert!(!draft.valid());
        draft.starts_at = Some("2026-11-20T12:00:00Z".parse().unwrap());
        draft.ends_at = Some("2026-11-22T12:00:00Z".parse().unwrap());
        assert!(draft.valid());
        draft.eligible_kinds.push(Eligible::Product);
        assert!(!draft.valid());

        draft.show_online = Some(false);
        assert!(draft.valid());
        assert_eq!(serde_json::to_value(draft).unwrap()["showOnline"], false);
    }

    #[test]
    fn happy_hour_windows_round_trip_and_validate_each_discount() {
        let mut terms: Terms = serde_json::from_value(serde_json::json!({
            "code": "HAPPY", "name": "Happy hours", "kind": "percent", "value": 1000,
            "minimumSpendCents": 0, "eligibleKinds": ["service"], "serviceIds": [], "active": true,
            "timing": {
                "weekdays": [1], "startMinute": 600, "endMinute": 720, "lastMinuteHours": null,
                "windows": [
                    {"weekdays": [1], "startMinute": 600, "endMinute": 720, "value": 1000},
                    {"weekdays": [5, 6], "startMinute": 1080, "endMinute": 1440, "value": 2500}
                ]
            }
        }))
        .unwrap();
        assert!(terms.valid());
        let body = serde_json::to_value(&terms).unwrap();
        assert_eq!(body["timing"]["windows"][1]["value"], 2500);
        let windows = terms.timing.as_mut().unwrap().windows.as_mut().unwrap();
        windows[1].value = 10001;
        assert!(!terms.valid());
        terms.timing.as_mut().unwrap().windows = Some(Vec::new());
        assert!(!terms.valid());
        terms.timing.as_mut().unwrap().windows = None;
        assert!(terms.valid());
        assert!(
            serde_json::to_value(&terms).unwrap()["timing"]
                .get("windows")
                .is_none()
        );
    }

    #[test]
    fn promotion_intervals_keep_existing_instants_and_reject_invalid_wall_times() {
        let madrid = chrono_tz::Europe::Madrid;
        assert_eq!(parse_instant(madrid, "2026-03-29 02:30", None), None);
        assert_eq!(parse_instant(madrid, "2026-10-25 02:30", None), None);
        let existing = "2026-10-25T01:30:25Z".parse().unwrap();
        assert_eq!(
            parse_instant(madrid, "2026-10-25 02:30", Some(existing)),
            Some(Some(existing))
        );
        assert_eq!(parse_minute("24:00", false), None);
        assert_eq!(parse_minute("24:00", true), Some(1440));
        assert_eq!(parse_minute("24:01", true), None);
    }
}
