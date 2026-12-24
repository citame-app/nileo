//! Server-side smart client segments (`/admin/clients/segments`, `/ids`, `/:id/lifetime`).
use super::{HttpTransport, TransportError, parse_id, read_response};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Segment {
    New,
    Loyal,
    Birthday,
    Lapsed,
    NeverBooked,
    Today,
    GiftCard,
    Pass,
    Blocked,
}

impl Segment {
    pub const ALL: [Self; 9] = [
        Self::New,
        Self::Loyal,
        Self::Birthday,
        Self::Lapsed,
        Self::NeverBooked,
        Self::Today,
        Self::GiftCard,
        Self::Pass,
        Self::Blocked,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Loyal => "loyal",
            Self::Birthday => "birthday",
            Self::Lapsed => "lapsed",
            Self::NeverBooked => "never_booked",
            Self::Today => "today",
            Self::GiftCard => "gift_card",
            Self::Pass => "pass",
            Self::Blocked => "blocked",
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct SegmentCount {
    pub segment: Segment,
    pub count: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentCounts {
    pub lapsed_days: u32,
    pub segments: Vec<SegmentCount>,
}

impl SegmentCounts {
    pub fn count(&self, segment: Segment) -> Option<u32> {
        self.segments
            .iter()
            .find(|entry| entry.segment == segment)
            .map(|entry| entry.count)
    }
}

/// Explicit client lists and "select all results" are capped like a campaign audience.
pub const CLIENT_SELECTION_MAX: usize = 10_000;

/// "Buscar por reservas": clients with an appointment in the date range (salon days, inclusive),
/// optionally of one service, with one professional and in one status.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BookingFilter {
    pub from: Option<chrono::NaiveDate>,
    pub to: Option<chrono::NaiveDate>,
    pub service_id: Option<uuid::Uuid>,
    pub staff_id: Option<uuid::Uuid>,
    pub status: Option<crate::model::AppointmentStatus>,
}

impl BookingFilter {
    /// At least one field narrows the search and the range is not reversed.
    pub fn valid(&self) -> bool {
        let narrows = self.from.is_some()
            || self.to.is_some()
            || self.service_id.is_some()
            || self.staff_id.is_some()
            || self.status.is_some();
        narrows && !matches!((self.from, self.to), (Some(from), Some(to)) if from > to)
    }

    /// The `/admin/clients/ids` query string.
    pub fn query(&self) -> String {
        let mut parts = Vec::new();
        if let Some(from) = self.from {
            parts.push(format!("bookedFrom={}", from.format("%Y-%m-%d")));
        }
        if let Some(to) = self.to {
            parts.push(format!("bookedTo={}", to.format("%Y-%m-%d")));
        }
        if let Some(id) = self.service_id {
            parts.push(format!("serviceId={id}"));
        }
        if let Some(id) = self.staff_id {
            parts.push(format!("staffId={id}"));
        }
        if let Some(status) = self.status {
            parts.push(format!("appointmentStatus={}", status.as_str()));
        }
        parts.join("&")
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ClientIds {
    pub ids: Vec<String>,
    pub total: u32,
}

/// Completed visits and, with financial access, net collected over the client's lifetime.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lifetime {
    pub visits: u32,
    pub net_cents: Option<i64>,
}

impl HttpTransport {
    pub fn client_segment_counts(&self) -> Result<SegmentCounts, TransportError> {
        read_response(
            self.get(&self.agent, "/admin/clients/segments", None)?,
            false,
        )
    }

    pub fn client_segment_ids(&self, segment: Segment) -> Result<ClientIds, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("/admin/clients/ids?segment={}", segment.as_str()),
                None,
            )?,
            false,
        )
    }

    /// Clients matching "Buscar por reservas", at most 10,000 of them.
    pub fn client_booking_ids(&self, filter: &BookingFilter) -> Result<ClientIds, TransportError> {
        if !filter.valid() {
            return Err(TransportError::BadRequest("Choose a booking filter".into()));
        }
        read_response(
            self.get(
                &self.agent,
                &format!("/admin/clients/ids?{}", filter.query()),
                None,
            )?,
            false,
        )
    }

    pub fn client_lifetime(&self, id: &str) -> Result<Lifetime, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("/admin/clients/{}/lifetime", parse_id(id)?),
                None,
            )?,
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn booking_filters_build_the_ids_query() {
        assert!(!BookingFilter::default().valid());
        let day = |d| chrono::NaiveDate::from_ymd_opt(2026, 12, d).unwrap();
        let staff = uuid::Uuid::now_v7();
        let filter = BookingFilter {
            from: Some(day(1)),
            to: Some(day(31)),
            staff_id: Some(staff),
            status: Some(crate::model::AppointmentStatus::NoShow),
            ..BookingFilter::default()
        };
        assert!(filter.valid());
        assert_eq!(
            filter.query(),
            format!(
                "bookedFrom=2026-12-01&bookedTo=2026-12-31&staffId={staff}&appointmentStatus=no_show"
            )
        );
        let reversed = BookingFilter {
            from: Some(day(31)),
            to: Some(day(1)),
            ..BookingFilter::default()
        };
        assert!(!reversed.valid());
    }

    #[test]
    fn segment_payloads_parse() {
        let counts: SegmentCounts = serde_json::from_str(
            r#"{"lapsedDays":60,"segments":[{"segment":"never_booked","count":4},{"segment":"gift_card","count":1}]}"#,
        )
        .unwrap();
        assert_eq!(counts.count(Segment::NeverBooked), Some(4));
        assert_eq!(counts.count(Segment::Loyal), None);
        let lifetime: Lifetime = serde_json::from_str(r#"{"visits":3,"netCents":null}"#).unwrap();
        assert_eq!((lifetime.visits, lifetime.net_cents), (3, None));
        assert!(Segment::ALL.iter().all(|segment| {
            serde_json::to_string(segment).unwrap() == format!("\"{}\"", segment.as_str())
        }));
    }
}
