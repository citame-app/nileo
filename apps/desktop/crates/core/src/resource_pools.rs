use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};
use crate::http::WeeklyRange;

/// A resource's own weekly hours: `None` when this desk has not read them (an older cache) so an
/// edit leaves them as they are, `Some(None)` when the resource follows the professionals' hours
/// only, and `Some(Some(ranges))` for its own opening hours.
pub type ResourceHours = Option<Option<Vec<WeeklyRange>>>;

mod hours_field {
    use super::*;
    use serde::{Deserializer, Serializer};

    pub fn serialize<S: Serializer>(
        value: &ResourceHours,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        match value {
            Some(hours) => hours.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<ResourceHours, D::Error> {
        Option::<Vec<WeeklyRange>>::deserialize(deserializer).map(Some)
    }
}

/// Weekday labels in display order (Monday first) with the API weekday (0 = Sunday).
pub const DISPLAY_WEEK: [u8; 7] = [1, 2, 3, 4, 5, 6, 0];

/// One day as typed: `09:00-14:00, 16:00-20:00`; empty means closed.
pub fn format_day(hours: &[WeeklyRange], weekday: u8) -> String {
    hours
        .iter()
        .filter(|range| range.weekday == weekday)
        .map(|range| format!("{}-{}", range.start_time, range.end_time))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Reads the typed days, indexed by API weekday (0 = Sunday). Each range is `HH:MM-HH:MM`; ranges
/// are separated by commas and must not overlap.
pub fn parse_week(days: [&str; 7]) -> Option<Vec<WeeklyRange>> {
    let mut parsed: [Vec<(&str, &str)>; 7] = Default::default();
    for (index, text) in days.iter().enumerate() {
        for part in text
            .split(',')
            .map(str::trim)
            .filter(|part| !part.is_empty())
        {
            let (start, end) = part.split_once('-')?;
            parsed[index].push((start.trim(), end.trim()));
        }
    }
    crate::http::parse_weekly_hours(parsed)
}

pub const CREATE: &str = "resource.create";
pub const UPDATE: &str = "resource.update";
pub(crate) const CACHE: &str = "resource_pool_catalogue";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    Room,
    Equipment,
    Station,
    Other,
}

impl ResourceKind {
    pub const ALL: [Self; 4] = [Self::Room, Self::Equipment, Self::Station, Self::Other];
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PoolDraft {
    pub name: String,
    pub kind: ResourceKind,
    pub capacity: u8,
    pub active: bool,
    #[serde(
        rename = "weeklyHours",
        default,
        with = "hours_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub weekly_hours: ResourceHours,
}

impl Default for PoolDraft {
    fn default() -> Self {
        Self {
            name: String::new(),
            kind: ResourceKind::Room,
            capacity: 1,
            active: true,
            weekly_hours: Some(None),
        }
    }
}

impl PoolDraft {
    pub fn normalized_name(name: &str) -> &str {
        crate::trim_like_javascript(name)
    }

    pub fn validated(mut self) -> Result<Self> {
        self.name = Self::normalized_name(&self.name).to_owned();
        if (1..=80).contains(&self.name.encode_utf16().count()) && (1..=20).contains(&self.capacity)
        {
            Ok(self)
        } else {
            Err(CoreError::Invalid(
                "Review the resource name and capacity".into(),
            ))
        }
    }

    pub fn rebase(&self, before: &Self, current: &Self, keep_overlaps: bool) -> Self {
        fn choose<T: Copy + Eq>(local: T, before: T, current: T, keep: bool) -> T {
            if local != before && (keep || current == before) {
                local
            } else {
                current
            }
        }
        Self {
            name: choose(
                self.name.as_str(),
                before.name.as_str(),
                current.name.as_str(),
                keep_overlaps,
            )
            .into(),
            kind: choose(self.kind, before.kind, current.kind, keep_overlaps),
            capacity: choose(
                self.capacity,
                before.capacity,
                current.capacity,
                keep_overlaps,
            ),
            active: choose(self.active, before.active, current.active, keep_overlaps),
            weekly_hours: if self.weekly_hours != before.weekly_hours
                && (keep_overlaps || current.weekly_hours == before.weekly_hours)
            {
                self.weekly_hours.clone()
            } else {
                current.weekly_hours.clone()
            },
        }
    }

    pub fn overlaps(&self, before: &Self, current: &Self) -> bool {
        self.rebase(before, current, true) != self.rebase(before, current, false)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ManagedPool {
    pub id: String,
    pub version: u64,
    #[serde(flatten)]
    pub settings: PoolDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PoolCatalogue {
    pub generation: String,
    pub pools: Vec<ManagedPool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PendingPool {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    #[serde(flatten)]
    pub proposed: PoolDraft,
    #[serde(rename = "_reviewed", default, skip_serializing_if = "Option::is_none")]
    pub reviewed: Option<PoolDraft>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedPool {
    pub mutation_id: String,
    pub edit: PendingPool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_hours_are_typed_per_day_and_kept_when_unknown() {
        let mut days = [""; 7];
        days[1] = "09:00-14:00, 16:00-20:00";
        days[6] = "10:00-13:00";
        let hours = parse_week(days).unwrap();
        assert_eq!(hours.len(), 3);
        assert_eq!(format_day(&hours, 1), "09:00-14:00, 16:00-20:00");
        assert_eq!(format_day(&hours, 0), "");
        days[2] = "14:00-09:00";
        assert!(parse_week(days).is_none());
        days[2] = "nueve";
        assert!(parse_week(days).is_none());

        let unknown: PoolDraft = serde_json::from_value(
            serde_json::json!({"name": "Sala", "kind": "room", "capacity": 1, "active": true}),
        )
        .unwrap();
        assert_eq!(unknown.weekly_hours, None);
        assert!(
            serde_json::to_value(&unknown)
                .unwrap()
                .get("weeklyHours")
                .is_none()
        );
        let cleared = PoolDraft {
            weekly_hours: Some(None),
            ..unknown.clone()
        };
        assert_eq!(
            serde_json::to_value(&cleared).unwrap()["weeklyHours"],
            serde_json::Value::Null
        );
        let own = PoolDraft {
            weekly_hours: Some(Some(hours)),
            ..unknown
        };
        let json = serde_json::to_value(&own).unwrap();
        assert_eq!(json["weeklyHours"][0]["startTime"], "09:00");
        assert_eq!(serde_json::from_value::<PoolDraft>(json).unwrap(), own);
    }

    #[test]
    fn resource_name_matches_cloud_white_space_rules() {
        assert_eq!(PoolDraft::normalized_name(" \u{0085}\u{feff}"), "\u{0085}");
        assert!(
            PoolDraft {
                name: "\u{0085}".into(),
                ..PoolDraft::default()
            }
            .validated()
            .is_ok()
        );
    }

    #[test]
    fn review_keeps_an_unrelated_cloud_capacity_and_resolves_overlapping_names() {
        let before = PoolDraft {
            name: "Original".into(),
            ..PoolDraft::default()
        };
        let local = PoolDraft {
            name: "Local".into(),
            ..before.clone()
        };
        let cloud = PoolDraft {
            name: "Cloud".into(),
            capacity: 4,
            ..before.clone()
        };
        assert!(local.overlaps(&before, &cloud));
        let review = local.rebase(&before, &cloud, true);
        assert_eq!(review.name, "Local");
        assert_eq!(review.capacity, 4);
        assert_eq!(local.rebase(&before, &cloud, false), cloud);
    }
}
