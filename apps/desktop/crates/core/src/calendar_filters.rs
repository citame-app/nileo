//! Agenda filters (payment, who chose the professional, status) and the calendar preferences
//! kept on this device. Pure functions, so the views only render what these decide.

use crate::model::{Appointment, AppointmentStatus};

/// Paid only when every service line carries a paid badge; no badge counts as unpaid.
pub fn appointment_paid(appointment: &Appointment) -> bool {
    let badges = &appointment.service_badges;
    if appointment.services.is_empty() {
        return !badges.is_empty() && badges.iter().all(|badge| badge.paid);
    }
    (0..appointment.services.len()).all(|position| {
        badges
            .iter()
            .any(|badge| badge.service_position == position && badge.paid)
    })
}

/// The client picked the professional for at least one service.
pub fn staff_requested(appointment: &Appointment) -> bool {
    appointment
        .service_badges
        .iter()
        .any(|badge| badge.requested)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PaymentFilter {
    #[default]
    All,
    Paid,
    Unpaid,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AssignmentFilter {
    #[default]
    All,
    /// The client asked for this professional.
    Requested,
    /// The salon assigned the professional.
    Assigned,
}

pub const FILTER_STATUSES: [AppointmentStatus; 4] = [
    AppointmentStatus::Booked,
    AppointmentStatus::Completed,
    AppointmentStatus::Cancelled,
    AppointmentStatus::NoShow,
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgendaFilter {
    pub payment: PaymentFilter,
    pub assignment: AssignmentFilter,
    /// Empty shows every status.
    statuses: Vec<AppointmentStatus>,
}

impl AgendaFilter {
    pub fn is_active(&self) -> bool {
        self.payment != PaymentFilter::All
            || self.assignment != AssignmentFilter::All
            || !self.statuses.is_empty()
    }

    pub fn statuses(&self) -> &[AppointmentStatus] {
        &self.statuses
    }

    pub fn has_status(&self, status: AppointmentStatus) -> bool {
        self.statuses.contains(&status)
    }

    pub fn toggle_status(&mut self, status: AppointmentStatus) {
        if let Some(index) = self.statuses.iter().position(|s| *s == status) {
            self.statuses.remove(index);
        } else {
            self.statuses.push(status);
        }
    }

    pub fn clear_statuses(&mut self) {
        self.statuses.clear();
    }

    /// Payment and assignment only.
    pub fn matches_billing(&self, appointment: &Appointment) -> bool {
        let payment = match self.payment {
            PaymentFilter::All => true,
            PaymentFilter::Paid => appointment_paid(appointment),
            PaymentFilter::Unpaid => !appointment_paid(appointment),
        };
        let assignment = match self.assignment {
            AssignmentFilter::All => true,
            AssignmentFilter::Requested => staff_requested(appointment),
            AssignmentFilter::Assigned => !staff_requested(appointment),
        };
        payment && assignment
    }

    pub fn matches(&self, appointment: &Appointment) -> bool {
        (self.statuses.is_empty() || self.statuses.contains(&appointment.status))
            && self.matches_billing(appointment)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CalendarView {
    #[default]
    Day,
    Week,
    Month,
    List,
}

impl CalendarView {
    pub const ALL: [Self; 4] = [Self::Day, Self::Week, Self::Month, Self::List];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::List => "list",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|view| view.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum RowDensity {
    #[default]
    Normal,
    Compact,
}

impl RowDensity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Compact => "compact",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        [Self::Normal, Self::Compact]
            .into_iter()
            .find(|density| density.as_str() == value)
    }
}

/// How this device opens and draws the calendar.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CalendarPreferences {
    pub view: CalendarView,
    pub density: RowDensity,
}

impl CalendarPreferences {
    /// Reads `key=value` lines; unknown keys and values keep the defaults.
    pub fn parse(text: &str) -> Self {
        let mut preferences = Self::default();
        for line in text.lines() {
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            match key.trim() {
                "view" => {
                    if let Some(view) = CalendarView::parse(value.trim()) {
                        preferences.view = view;
                    }
                }
                "density" => {
                    if let Some(density) = RowDensity::parse(value.trim()) {
                        preferences.density = density;
                    }
                }
                _ => {}
            }
        }
        preferences
    }

    pub fn to_text(self) -> String {
        format!(
            "view={}\ndensity={}\n",
            self.view.as_str(),
            self.density.as_str()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::CalendarServiceBadge;
    use serde_json::json;

    fn appointment(services: usize, badges: &[(usize, bool, bool)]) -> Appointment {
        let mut appointment: Appointment = serde_json::from_value(json!({
            "id": "a", "staffId": "s", "clientId": "c",
            "startsAt": "2026-03-09T15:00:00Z", "endsAt": "2026-03-09T16:00:00Z",
            "status": "booked", "notes": null, "version": 1, "services": [],
            "createdAt": "2026-03-01T00:00:00Z", "updatedAt": "2026-03-01T00:00:00Z"
        }))
        .unwrap();
        appointment.services = (0..services)
            .map(|index| crate::model::AppointmentService {
                processing: None,
                source_unpriced: false,
                service_id: Some(format!("service-{index}")),
                name: format!("Service {index}"),
                duration_minutes: 30,
                buffer_minutes: 0,
                price_cents: 1000,
                currency: "EUR".into(),
            })
            .collect();
        appointment.service_badges = badges
            .iter()
            .map(|&(position, requested, paid)| CalendarServiceBadge {
                service_position: position,
                requested,
                invoiced: paid,
                paid,
                billing_source: None,
                internal_note: false,
                customer_comment: false,
            })
            .collect();
        appointment
    }

    #[test]
    fn paid_needs_a_paid_badge_on_every_service() {
        assert!(!appointment_paid(&appointment(1, &[])));
        assert!(appointment_paid(&appointment(1, &[(0, false, true)])));
        assert!(!appointment_paid(&appointment(2, &[(0, false, true)])));
        assert!(!appointment_paid(&appointment(
            2,
            &[(0, false, true), (1, false, false)]
        )));
        assert!(appointment_paid(&appointment(
            2,
            &[(0, false, true), (1, false, true)]
        )));
        assert!(!appointment_paid(&appointment(0, &[])));
        assert!(appointment_paid(&appointment(0, &[(0, false, true)])));
    }

    #[test]
    fn requested_when_any_service_was_requested() {
        assert!(!staff_requested(&appointment(2, &[])));
        assert!(!staff_requested(&appointment(2, &[(0, false, true)])));
        assert!(staff_requested(&appointment(
            2,
            &[(0, false, false), (1, true, false)]
        )));
    }

    #[test]
    fn payment_and_assignment_filters_combine() {
        let paid_requested = appointment(1, &[(0, true, true)]);
        let unpaid_assigned = appointment(1, &[]);
        let mut filter = AgendaFilter::default();
        assert!(!filter.is_active());
        assert!(filter.matches(&paid_requested) && filter.matches(&unpaid_assigned));
        filter.payment = PaymentFilter::Paid;
        assert!(filter.is_active());
        assert!(filter.matches(&paid_requested));
        assert!(!filter.matches(&unpaid_assigned));
        filter.payment = PaymentFilter::Unpaid;
        assert!(!filter.matches(&paid_requested));
        assert!(filter.matches(&unpaid_assigned));
        filter.payment = PaymentFilter::All;
        filter.assignment = AssignmentFilter::Requested;
        assert!(filter.matches(&paid_requested));
        assert!(!filter.matches(&unpaid_assigned));
        filter.assignment = AssignmentFilter::Assigned;
        assert!(!filter.matches(&paid_requested));
        assert!(filter.matches(&unpaid_assigned));
    }

    #[test]
    fn statuses_are_a_multi_select_where_none_means_all() {
        let mut booked = appointment(1, &[]);
        let mut cancelled = booked.clone();
        cancelled.status = AppointmentStatus::Cancelled;
        let mut filter = AgendaFilter::default();
        assert!(filter.matches(&booked) && filter.matches(&cancelled));
        filter.toggle_status(AppointmentStatus::Cancelled);
        assert!(filter.has_status(AppointmentStatus::Cancelled));
        assert!(!filter.matches(&booked));
        assert!(filter.matches(&cancelled));
        filter.toggle_status(AppointmentStatus::Booked);
        assert!(filter.matches(&booked) && filter.matches(&cancelled));
        booked.status = AppointmentStatus::NoShow;
        assert!(!filter.matches(&booked));
        filter.toggle_status(AppointmentStatus::Cancelled);
        filter.toggle_status(AppointmentStatus::Booked);
        assert!(filter.statuses().is_empty());
        assert!(!filter.is_active());
    }

    #[test]
    fn preferences_round_trip_and_ignore_unknown_values() {
        assert_eq!(
            CalendarPreferences::parse(""),
            CalendarPreferences::default()
        );
        let saved = CalendarPreferences {
            view: CalendarView::Week,
            density: RowDensity::Compact,
        };
        assert_eq!(CalendarPreferences::parse(&saved.to_text()), saved);
        assert_eq!(
            CalendarPreferences::parse("view=resources\ndensity=tiny\nother=1\n"),
            CalendarPreferences::default()
        );
        assert_eq!(
            CalendarPreferences::parse(" view = list \n").view,
            CalendarView::List
        );
    }
}
