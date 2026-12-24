//! Client care record: skin and hair profile, notes pinned on the body and IPL sessions, plus the
//! treatment history and the next-visit recommendations built from them.
//!
//! The records sync as one `client_care` document per stored client (see `store::care`). Linked
//! (merged) profiles are read together. The recommendation rules mirror the web app
//! (`apps/web/src/features/admin/clients/care/care-insights.ts`); keep both in step.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};

use crate::body::{BodyType, Region};
use crate::error::{CoreError, Result};
use crate::model::{Appointment, AppointmentStatus};

pub const MARKS_PER_CLIENT: usize = 300;
pub const SESSIONS_PER_CLIENT: usize = 1000;
pub const LABEL_MAX: usize = 80;
pub const NOTE_MAX: usize = 2000;
pub const ALERTS_MAX: usize = 2000;
/// A repeated treatment is due "soon" this many days before the suggested date.
pub const SOON_DAYS: i64 = 14;
pub const IPL_SOON_DAYS: i64 = 7;

pub const PROFILE_KIND: &str = "care.profile";
pub const MARK_SAVE_KIND: &str = "care.mark_save";
pub const MARK_DELETE_KIND: &str = "care.mark_delete";
pub const IPL_SAVE_KIND: &str = "care.ipl_save";
pub const IPL_DELETE_KIND: &str = "care.ipl_delete";

mod region_code {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    use crate::body::Region;

    pub fn serialize<S: Serializer>(region: &Region, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(region.code())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Region, D::Error> {
        let code = String::deserialize(d)?;
        Region::parse(&code).ok_or_else(|| D::Error::custom(format!("unknown body region {code}")))
    }
}

mod body_type {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    use crate::body::BodyType;

    pub fn serialize<S: Serializer>(body: &BodyType, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(body.as_str())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BodyType, D::Error> {
        let code = String::deserialize(d)?;
        BodyType::parse(&code).ok_or_else(|| D::Error::custom(format!("unknown body type {code}")))
    }
}

macro_rules! code_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $code:literal,)* }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $code)] $variant,)*
        }

        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant,)*];

            pub fn code(self) -> &'static str {
                match self { $($name::$variant => $code,)* }
            }
        }
    };
}

code_enum!(
    /// Natural hair colour; light hair responds poorly to IPL.
    HairColor {
        Black = "black",
        DarkBrown = "dark_brown",
        LightBrown = "light_brown",
        Blond = "blond",
        Red = "red",
        GreyWhite = "grey_white",
    }
);

code_enum!(
    MarkKind {
        Tattoo = "tattoo",
        Mole = "mole",
        Scar = "scar",
        Pigmentation = "pigmentation",
        Precaution = "precaution",
        Other = "other",
    }
);

code_enum!(
    IplReaction {
        None = "none",
        Erythema = "erythema",
        PerifollicularEdema = "perifollicular_edema",
        Intense = "intense",
        Burn = "burn",
    }
);

impl MarkKind {
    /// Kinds that light-based treatments avoid unless the team says otherwise.
    pub fn avoid_ipl_by_default(self) -> bool {
        matches!(self, Self::Tattoo | Self::Mole | Self::Precaution)
    }

    /// Pin colour, the same on web and desktop.
    pub fn color(self) -> [u8; 3] {
        match self {
            Self::Tattoo => [0x6d, 0x4b, 0xc2],
            Self::Mole => [0x6b, 0x42, 0x26],
            Self::Scar => [0xc2, 0x7a, 0x1a],
            Self::Pigmentation => [0xd0, 0x61, 0x2f],
            Self::Precaution => [0xd1, 0x2f, 0x45],
            Self::Other => [0x2f, 0x6f, 0xd1],
        }
    }
}

/// Weeks between IPL sessions in a region when a session does not set its own interval: hair
/// grows back faster on the face and underarms than on the body.
pub fn ipl_default_interval_weeks(region: Region) -> i64 {
    match region {
        Region::Face | Region::Neck => 4,
        Region::Scalp
        | Region::Groin
        | Region::UnderarmLeft
        | Region::UnderarmRight
        | Region::HandLeft
        | Region::HandRight
        | Region::FootLeft
        | Region::FootRight => 6,
        _ => 8,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CareProfile {
    #[serde(with = "body_type")]
    pub body_type: BodyType,
    pub fitzpatrick: Option<u8>,
    pub hair_color: Option<HairColor>,
    pub alerts: String,
    /// None until someone saves the profile.
    pub updated_at: Option<DateTime<Utc>>,
}

impl Default for CareProfile {
    fn default() -> Self {
        Self {
            body_type: BodyType::Female,
            fitzpatrick: None,
            hair_color: None,
            alerts: String::new(),
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyMark {
    pub id: String,
    #[serde(with = "region_code")]
    pub region: Region,
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub kind: MarkKind,
    pub label: String,
    pub note: String,
    pub avoid_ipl: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IplSession {
    pub id: String,
    pub appointment_id: Option<String>,
    pub performed_on: NaiveDate,
    #[serde(with = "region_code")]
    pub region: Region,
    pub fitzpatrick: Option<u8>,
    pub hair_color: Option<HairColor>,
    pub filter_nm: Option<u32>,
    pub fluence: Option<f64>,
    pub pulse_ms: Option<f64>,
    pub shots: Option<u32>,
    pub reaction: IplReaction,
    pub next_weeks: Option<u32>,
    pub notes: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// One synced document: the care data stored on one client id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CareDocument {
    pub client_id: String,
    pub profile: CareProfile,
    pub marks: Vec<BodyMark>,
    pub sessions: Vec<IplSession>,
}

/// What the desk shows for a client: linked profiles read together, pending edits included.
#[derive(Debug, Clone, PartialEq)]
pub struct CareRecord {
    /// The profile that new data is written to.
    pub client_id: String,
    pub profile: CareProfile,
    pub marks: Vec<BodyMark>,
    pub sessions: Vec<IplSession>,
    pub editable: bool,
    /// Edits made here that Cloud has not confirmed yet.
    pub pending: usize,
}

impl CareRecord {
    pub fn mark(&self, id: &str) -> Option<&BodyMark> {
        self.marks.iter().find(|mark| mark.id == id)
    }

    pub fn session(&self, id: &str) -> Option<&IplSession> {
        self.sessions.iter().find(|session| session.id == id)
    }

    /// Notes that light treatments must avoid.
    pub fn avoid_marks(&self) -> impl Iterator<Item = &BodyMark> {
        self.marks.iter().filter(|mark| mark.avoid_ipl)
    }

    /// Allergies and precautions to show before treating or charging the client.
    pub fn warnings(&self) -> CareWarnings {
        let mut precautions: Vec<String> = Vec::new();
        for mark in self
            .marks
            .iter()
            .filter(|mark| mark.kind == MarkKind::Precaution)
        {
            let note = mark.note.trim();
            let text = if note.is_empty() {
                mark.label.trim().to_owned()
            } else {
                format!("{}: {note}", mark.label.trim())
            };
            if !text.is_empty() && !precautions.contains(&text) {
                precautions.push(text);
            }
        }
        CareWarnings {
            alerts: self.profile.alerts.trim().to_owned(),
            precautions,
        }
    }
}

/// The care warnings a desk shows prominently next to an appointment or a sale.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CareWarnings {
    pub alerts: String,
    pub precautions: Vec<String>,
}

impl CareWarnings {
    pub fn is_empty(&self) -> bool {
        self.alerts.is_empty() && self.precautions.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProfileInput {
    pub body_type: BodyType,
    pub fitzpatrick: Option<u8>,
    pub hair_color: Option<HairColor>,
    pub alerts: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MarkInput {
    pub region: Region,
    pub point: [f32; 3],
    pub kind: MarkKind,
    pub label: String,
    pub note: String,
    pub avoid_ipl: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IplInput {
    pub appointment_id: Option<String>,
    pub performed_on: NaiveDate,
    pub region: Region,
    pub fitzpatrick: Option<u8>,
    pub hair_color: Option<HairColor>,
    pub filter_nm: Option<u32>,
    pub fluence: Option<f64>,
    pub pulse_ms: Option<f64>,
    pub shots: Option<u32>,
    pub reaction: IplReaction,
    pub next_weeks: Option<u32>,
    pub notes: String,
}

fn invalid(message: &str) -> CoreError {
    CoreError::Invalid(message.to_owned())
}

fn tenths(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

impl ProfileInput {
    pub(crate) fn validate(&self) -> Result<()> {
        if self.fitzpatrick.is_some_and(|f| !(1..=6).contains(&f)) {
            return Err(invalid("The phototype must be between I and VI"));
        }
        if self.alerts.chars().count() > ALERTS_MAX {
            return Err(invalid("The precautions are too long"));
        }
        Ok(())
    }

    pub(crate) fn payload(&self, client_id: &str) -> serde_json::Value {
        serde_json::json!({
            "clientId": client_id,
            "bodyType": self.body_type.as_str(),
            "fitzpatrick": self.fitzpatrick,
            "hairColor": self.hair_color.map(HairColor::code),
            "alerts": self.alerts,
        })
    }
}

impl MarkInput {
    pub(crate) fn validate(&self) -> Result<()> {
        let [x, y, z] = self.point;
        if !(x.is_finite() && y.is_finite() && z.is_finite())
            || x.abs() > 2.0
            || z.abs() > 2.0
            || !(-1.0..=3.0).contains(&y)
        {
            return Err(invalid("The point is outside the body"));
        }
        let label = self.label.trim().chars().count();
        if label == 0 || label > LABEL_MAX {
            return Err(invalid("Write a short description"));
        }
        if self.note.chars().count() > NOTE_MAX {
            return Err(invalid("The details are too long"));
        }
        Ok(())
    }

    pub(crate) fn payload(&self, client_id: &str, id: &str) -> serde_json::Value {
        // Millimetre precision is plenty and keeps the payload stable.
        let mm = |v: f32| (f64::from(v) * 1000.0).round() / 1000.0;
        serde_json::json!({
            "clientId": client_id,
            "id": id,
            "region": self.region.code(),
            "x": mm(self.point[0]),
            "y": mm(self.point[1]),
            "z": mm(self.point[2]),
            "kind": self.kind.code(),
            "label": self.label.trim(),
            "note": self.note,
            "avoidIpl": self.avoid_ipl,
        })
    }
}

impl IplInput {
    pub(crate) fn validate(&self) -> Result<()> {
        if self.fitzpatrick.is_some_and(|f| !(1..=6).contains(&f)) {
            return Err(invalid("The phototype must be between I and VI"));
        }
        if self.filter_nm.is_some_and(|f| !(400..=1200).contains(&f)) {
            return Err(invalid("The filter must be between 400 and 1200 nm"));
        }
        if self
            .fluence
            .is_some_and(|f| !(0.1..=60.0).contains(&tenths(f)))
        {
            return Err(invalid("The fluence must be between 0.1 and 60 J/cm²"));
        }
        if self
            .pulse_ms
            .is_some_and(|p| !(0.1..=200.0).contains(&tenths(p)))
        {
            return Err(invalid("The pulse must be between 0.1 and 200 ms"));
        }
        if self.shots.is_some_and(|s| s > 20_000) {
            return Err(invalid("Too many shots"));
        }
        if self.next_weeks.is_some_and(|w| !(1..=52).contains(&w)) {
            return Err(invalid("The interval must be between 1 and 52 weeks"));
        }
        if self.notes.chars().count() > NOTE_MAX {
            return Err(invalid("The notes are too long"));
        }
        Ok(())
    }

    pub(crate) fn payload(&self, client_id: &str, id: &str) -> serde_json::Value {
        serde_json::json!({
            "clientId": client_id,
            "id": id,
            "appointmentId": self.appointment_id,
            "performedOn": self.performed_on.to_string(),
            "region": self.region.code(),
            "fitzpatrick": self.fitzpatrick,
            "hairColor": self.hair_color.map(HairColor::code),
            "filterNm": self.filter_nm,
            "fluence": self.fluence.map(tenths),
            "pulseMs": self.pulse_ms.map(tenths),
            "shots": self.shots,
            "reaction": self.reaction.code(),
            "nextWeeks": self.next_weeks,
            "notes": self.notes,
        })
    }
}

/// Reads a decimal typed at the desk: "11,5", "11.5" or "12".
pub fn parse_decimal(text: &str) -> Option<f64> {
    let text = text.trim().replace(',', ".");
    if text.is_empty() {
        return None;
    }
    text.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// Formats a decimal for the desk, with a comma in Spanish.
pub fn format_decimal(value: f64, comma: bool) -> String {
    let text = if (value - value.round()).abs() < 1e-9 {
        format!("{value:.0}")
    } else {
        format!("{value:.1}")
    };
    if comma { text.replace('.', ",") } else { text }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Due {
    Overdue,
    Soon,
    Later,
    Booked,
}

fn due_of(
    next: Option<NaiveDate>,
    booked: Option<NaiveDate>,
    today: NaiveDate,
    soon: i64,
) -> Option<Due> {
    if booked.is_some() {
        return Some(Due::Booked);
    }
    let days = (next? - today).num_days();
    Some(if days < 0 {
        Due::Overdue
    } else if days <= soon {
        Due::Soon
    } else {
        Due::Later
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct TreatmentSummary {
    pub name: String,
    pub visits: usize,
    pub first: NaiveDate,
    pub last: NaiveDate,
    /// Mean days between visits; None with fewer than two visits.
    pub every_days: Option<i64>,
    pub next_due: Option<NaiveDate>,
    /// The next booked visit including this treatment.
    pub booked: Option<NaiveDate>,
    pub due: Option<Due>,
}

/// Completed visits grouped by treatment, most recent first.
pub fn treatment_history(
    appointments: &[Appointment],
    local_date: impl Fn(DateTime<Utc>) -> NaiveDate,
    today: NaiveDate,
) -> Vec<TreatmentSummary> {
    struct Group {
        name: String,
        dates: std::collections::BTreeSet<NaiveDate>,
        booked: Option<NaiveDate>,
    }
    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    for visit in appointments {
        let date = local_date(visit.starts_at);
        for service in &visit.services {
            let key = service
                .service_id
                .clone()
                .unwrap_or_else(|| format!("name:{}", service.name.trim().to_lowercase()));
            let group = groups.entry(key).or_insert_with(|| Group {
                name: service.name.clone(),
                dates: Default::default(),
                booked: None,
            });
            match visit.status {
                AppointmentStatus::Completed => {
                    group.dates.insert(date);
                }
                AppointmentStatus::Booked
                    if date >= today && group.booked.is_none_or(|booked| date < booked) =>
                {
                    group.booked = Some(date);
                }
                _ => {}
            }
        }
    }
    let mut out: Vec<TreatmentSummary> = groups
        .into_values()
        .filter_map(|group| {
            let first = *group.dates.first()?;
            let last = *group.dates.last()?;
            let visits = group.dates.len();
            let every_days = (visits > 1)
                .then(|| ((last - first).num_days() as f64 / (visits - 1) as f64).round() as i64)
                .filter(|days| *days > 0);
            let next_due = every_days.map(|days| last + Duration::days(days));
            Some(TreatmentSummary {
                name: group.name,
                visits,
                first,
                last,
                every_days,
                next_due,
                booked: group.booked,
                due: due_of(next_due, group.booked, today, SOON_DAYS),
            })
        })
        .collect();
    out.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| a.name.cmp(&b.name)));
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct IplZone {
    pub region: Region,
    pub sessions: usize,
    pub first: NaiveDate,
    pub last: IplSession,
    /// Mean weeks between sessions (one decimal); None with fewer than two dates.
    pub every_weeks: Option<f64>,
    /// Weeks planned after the last session (its own value or the region default).
    pub interval_weeks: i64,
    pub next_due: NaiveDate,
    pub due: Due,
    /// Body notes in this region that light treatments must avoid.
    pub avoid: usize,
}

/// IPL sessions summarised per body region, most urgent first.
pub fn ipl_zones(sessions: &[IplSession], marks: &[BodyMark], today: NaiveDate) -> Vec<IplZone> {
    let mut by_region: BTreeMap<Region, Vec<&IplSession>> = BTreeMap::new();
    for session in sessions {
        by_region.entry(session.region).or_default().push(session);
    }
    let mut out: Vec<IplZone> = by_region
        .into_iter()
        .filter_map(|(region, mut list)| {
            list.sort_by(|a, b| {
                a.performed_on
                    .cmp(&b.performed_on)
                    .then(a.created_at.cmp(&b.created_at))
            });
            let first = list.first()?.performed_on;
            let last = (*list.last()?).clone();
            let mut dates: Vec<NaiveDate> = list.iter().map(|s| s.performed_on).collect();
            dates.dedup();
            let every_weeks = (dates.len() > 1).then(|| {
                let days = (last.performed_on - first).num_days() as f64;
                (days / (dates.len() - 1) as f64 / 7.0 * 10.0).round() / 10.0
            });
            let interval_weeks = last
                .next_weeks
                .map(i64::from)
                .unwrap_or_else(|| ipl_default_interval_weeks(region));
            let next_due = last.performed_on + Duration::days(interval_weeks * 7);
            Some(IplZone {
                region,
                sessions: list.len(),
                first,
                every_weeks,
                interval_weeks,
                next_due,
                due: due_of(Some(next_due), None, today, IPL_SOON_DAYS).unwrap_or(Due::Later),
                avoid: marks
                    .iter()
                    .filter(|mark| mark.region == region && mark.avoid_ipl)
                    .count(),
                last,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        a.next_due
            .cmp(&b.next_due)
            .then_with(|| a.region.code().cmp(b.region.code()))
    });
    out
}

#[derive(Debug, Clone, PartialEq)]
pub enum Recommendation {
    Ipl(IplZone),
    Treatment(TreatmentSummary),
}

impl Recommendation {
    pub fn due(&self) -> Due {
        match self {
            Self::Ipl(zone) => zone.due,
            Self::Treatment(treatment) => treatment.due.unwrap_or(Due::Later),
        }
    }

    pub fn date(&self) -> NaiveDate {
        match self {
            Self::Ipl(zone) => zone.next_due,
            Self::Treatment(t) => t.booked.or(t.next_due).unwrap_or(t.last),
        }
    }
}

/// What to offer next: IPL zones and repeated treatments, most urgent first.
pub fn recommendations(zones: &[IplZone], treatments: &[TreatmentSummary]) -> Vec<Recommendation> {
    let mut items: Vec<Recommendation> = zones.iter().cloned().map(Recommendation::Ipl).collect();
    items.extend(
        treatments
            .iter()
            .filter(|t| t.due.is_some() && t.next_due.is_some())
            .cloned()
            .map(Recommendation::Treatment),
    );
    items.sort_by(|a, b| a.due().cmp(&b.due()).then_with(|| a.date().cmp(&b.date())));
    items
}

/// The settings a new session in `region` starts from: the last session there.
pub fn ipl_defaults(sessions: &[IplSession], region: Region) -> Option<&IplSession> {
    sessions
        .iter()
        .filter(|session| session.region == region)
        .max_by(|a, b| {
            a.performed_on
                .cmp(&b.performed_on)
                .then(a.created_at.cmp(&b.created_at))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(region: Region, on: &str, next_weeks: Option<u32>) -> IplSession {
        let at: DateTime<Utc> = format!("{on}T10:00:00Z").parse().unwrap();
        IplSession {
            id: format!("{}-{on}", region.code()),
            appointment_id: None,
            performed_on: on.parse().unwrap(),
            region,
            fitzpatrick: Some(3),
            hair_color: Some(HairColor::DarkBrown),
            filter_nm: Some(640),
            fluence: Some(11.5),
            pulse_ms: Some(15.0),
            shots: Some(90),
            reaction: IplReaction::None,
            next_weeks,
            notes: String::new(),
            created_at: at,
            updated_at: at,
        }
    }

    fn day(text: &str) -> NaiveDate {
        text.parse().unwrap()
    }

    fn mark(kind: MarkKind, label: &str, note: &str) -> BodyMark {
        BodyMark {
            id: label.into(),
            region: Region::UnderarmLeft,
            x: 0.0,
            y: 0.0,
            z: 0.0,
            kind,
            label: label.into(),
            note: note.into(),
            avoid_ipl: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn warnings_join_the_alerts_and_precaution_notes_once() {
        let mut record = CareRecord {
            client_id: "c".into(),
            profile: CareProfile::default(),
            marks: vec![
                mark(MarkKind::Precaution, "Latex", " alergia "),
                mark(MarkKind::Mole, "Lunar", ""),
                mark(MarkKind::Precaution, "Latex", "alergia"),
                mark(MarkKind::Precaution, "Piel sensible", ""),
            ],
            sessions: vec![],
            editable: false,
            pending: 0,
        };
        assert!(
            CareRecord {
                marks: vec![],
                ..record.clone()
            }
            .warnings()
            .is_empty()
        );
        record.profile.alerts = "  Embarazo ".into();
        let warnings = record.warnings();
        assert_eq!(warnings.alerts, "Embarazo");
        assert_eq!(
            warnings.precautions,
            vec!["Latex: alergia", "Piel sensible"]
        );
    }

    #[test]
    fn ipl_zones_follow_the_region_default_or_the_session_interval() {
        let sessions = [
            session(Region::UnderarmLeft, "2026-01-04", None),
            session(Region::UnderarmLeft, "2026-02-01", None),
            session(Region::LowerLegLeft, "2026-02-10", Some(10)),
        ];
        let mark = BodyMark {
            id: "m".into(),
            region: Region::UnderarmLeft,
            x: 0.2,
            y: 1.25,
            z: 0.0,
            kind: MarkKind::Mole,
            label: "Lunar".into(),
            note: String::new(),
            avoid_ipl: true,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        let zones = ipl_zones(&sessions, &[mark], day("2026-03-20"));
        assert_eq!(zones.len(), 2);
        // 1 Feb + 6 weeks (underarm default) = 15 Mar, already past.
        assert_eq!(zones[0].region, Region::UnderarmLeft);
        assert_eq!(zones[0].next_due, day("2026-03-15"));
        assert_eq!(zones[0].due, Due::Overdue);
        assert_eq!(zones[0].every_weeks, Some(4.0));
        assert_eq!(zones[0].avoid, 1);
        // 10 Feb + 10 weeks = 21 Apr.
        assert_eq!(zones[1].next_due, day("2026-04-21"));
        assert_eq!(zones[1].due, Due::Later);
        assert_eq!(
            ipl_defaults(&sessions, Region::UnderarmLeft)
                .unwrap()
                .performed_on,
            day("2026-02-01")
        );
    }

    #[test]
    fn treatments_repeat_at_their_usual_interval_unless_booked() {
        use crate::model::AppointmentService;
        let visit = |on: &str, status, service: &str| {
            let mut a: Appointment = serde_json::from_value(serde_json::json!({
                "id": format!("{service}-{on}"),
                "staffId": "s",
                "clientId": "c",
                "status": "booked",
                "startsAt": format!("{on}T09:00:00Z"),
                "endsAt": format!("{on}T10:00:00Z"),
                "services": [],
                "version": 1,
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z",
            }))
            .unwrap();
            a.status = status;
            a.services = vec![AppointmentService {
                processing: None,
                source_unpriced: false,
                service_id: Some(service.into()),
                name: service.into(),
                duration_minutes: 45,
                buffer_minutes: 0,
                price_cents: 2500,
                currency: "EUR".into(),
            }];
            a
        };
        let visits = [
            visit("2026-01-01", AppointmentStatus::Completed, "Manicura"),
            visit("2026-01-31", AppointmentStatus::Completed, "Manicura"),
            visit("2026-03-02", AppointmentStatus::Completed, "Manicura"),
            visit("2026-02-01", AppointmentStatus::Completed, "Facial"),
            visit("2026-02-20", AppointmentStatus::Completed, "Pedicura"),
            visit("2026-03-10", AppointmentStatus::Completed, "Pedicura"),
            visit("2026-04-02", AppointmentStatus::Booked, "Pedicura"),
            visit("2026-02-25", AppointmentStatus::Cancelled, "Facial"),
        ];
        let today = day("2026-03-25");
        let history = treatment_history(&visits, |at| at.date_naive(), today);
        let names: Vec<_> = history.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["Pedicura", "Manicura", "Facial"]);
        let manicure = &history[1];
        assert_eq!((manicure.visits, manicure.every_days), (3, Some(30)));
        assert_eq!(manicure.next_due, Some(day("2026-04-01")));
        assert_eq!(manicure.due, Some(Due::Soon));
        assert_eq!(history[0].due, Some(Due::Booked));
        assert_eq!(
            (history[2].visits, history[2].every_days, history[2].due),
            (1, None, None)
        );
        let next = recommendations(&[], &history);
        assert_eq!(next.len(), 2);
        assert!(matches!(&next[0], Recommendation::Treatment(t) if t.name == "Manicura"));
    }

    #[test]
    fn desk_decimals_accept_a_comma_and_round_to_tenths() {
        assert_eq!(parse_decimal("11,5"), Some(11.5));
        assert_eq!(parse_decimal(" 12 "), Some(12.0));
        assert_eq!(parse_decimal("abc"), None);
        assert_eq!(format_decimal(11.5, true), "11,5");
        assert_eq!(format_decimal(12.0, true), "12");
        let input = IplInput {
            appointment_id: None,
            performed_on: day("2026-03-20"),
            region: Region::Face,
            fitzpatrick: Some(7),
            hair_color: None,
            filter_nm: None,
            fluence: Some(12.34),
            pulse_ms: None,
            shots: None,
            reaction: IplReaction::None,
            next_weeks: None,
            notes: String::new(),
        };
        assert!(input.validate().is_err());
        let input = IplInput {
            fitzpatrick: Some(2),
            ..input
        };
        input.validate().unwrap();
        assert_eq!(input.payload("c", "i")["fluence"], 12.3);
    }
}
