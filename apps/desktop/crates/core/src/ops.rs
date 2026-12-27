//! User actions. Each one writes to the outbox first; the calendar shows it as pending at once.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{Map, Value, json};

use crate::calendar::{
    bookable_client_name, effective_appointment, effective_appointments_between,
    effective_time_off, service_work_windows,
};
use crate::combinations::{FixedCombinationReview, booking_calendar_allows};
use crate::error::{CoreError, Result};
use crate::model::{
    Appointment, AppointmentCancellation, AppointmentService, AppointmentStatus,
    CancellationReason, Client, Service, ServiceOption, TimeOff, WorkWindow,
};
use crate::store::Store;

/// Longest free text the API accepts (`LIMITS` in `packages/contracts`). Counted in UTF-16 code
/// units, the way the server's validation counts, so an emoji costs two.
const MAX_NAME: usize = 200;
const MAX_PHONE: usize = 32;
const MAX_NOTES: usize = 2000;
const MAX_REASON: usize = 500;
/// A message to the client in a confirmation or cancellation notice.
pub const CLIENT_MESSAGE_LIMIT: usize = 500;

/// Trims a message to the client; a blank one is not sent. Rejects one the API would refuse.
pub fn client_message(text: &str) -> Result<Option<String>> {
    let text = crate::trim_like_javascript(text);
    if text.is_empty() {
        return Ok(None);
    }
    check_len("Message to the client", text, CLIENT_MESSAGE_LIMIT)?;
    Ok(Some(text.to_owned()))
}

/// Why staff cancelled and what the client is told, both optional.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CancelDetails {
    pub reason: Option<CancellationReason>,
    pub note: Option<String>,
}

impl CancelDetails {
    pub fn new(reason: Option<CancellationReason>, note: &str) -> Result<Self> {
        Ok(Self {
            reason,
            note: client_message(note)?,
        })
    }

    /// Reads the details back from a queued or rejected cancel.
    pub fn from_payload(payload: &Value) -> Self {
        Self {
            reason: payload
                .get("reason")
                .and_then(Value::as_str)
                .and_then(CancellationReason::parse),
            note: payload
                .get("note")
                .and_then(Value::as_str)
                .filter(|note| !note.trim().is_empty())
                .map(str::to_owned),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.reason.is_none() && self.note.is_none()
    }

    pub fn into_cancellation(self) -> AppointmentCancellation {
        AppointmentCancellation {
            reason: self.reason,
            note: self.note,
        }
    }
}

fn check_len(what: &str, value: &str, max: usize) -> Result<()> {
    if value.encode_utf16().count() > max {
        return Err(CoreError::Invalid(format!(
            "{what} is longer than {max} characters"
        )));
    }
    Ok(())
}

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn validate_block(
    store: &Store,
    staff_id: &str,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    reason: &str,
) -> Result<()> {
    verify_time_off_scope(store, staff_id)?;
    if start >= end {
        return Err(CoreError::Invalid("The end must be after the start".into()));
    }
    if !store
        .staff()?
        .iter()
        .any(|member| member.id == staff_id && member.active)
    {
        return Err(CoreError::Invalid(
            "The professional is inactive or missing".into(),
        ));
    }
    check_len("reason", reason.trim(), MAX_REASON)
}

fn verify_time_off_scope(store: &Store, staff_id: &str) -> Result<()> {
    if store
        .get_meta("time_off_scope")?
        .is_some_and(|scope| scope != "all" && scope != staff_id)
    {
        return Err(CoreError::Invalid(
            "This calendar cannot be changed from this account".into(),
        ));
    }
    Ok(())
}

pub fn create_time_off(
    store: &mut Store,
    staff_id: &str,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    reason: &str,
) -> Result<String> {
    validate_block(store, staff_id, start, end, reason)?;
    let id = uuid::Uuid::now_v7().to_string();
    let mut payload =
        json!({"id": id, "staffId": staff_id, "startsAt": iso(start), "endsAt": iso(end)});
    if !reason.trim().is_empty() {
        payload["reason"] = json!(reason.trim());
    }
    store.enqueue("time_off.create", &id, payload)?;
    Ok(id)
}

fn verify_block(store: &Store, expected: &TimeOff) -> Result<()> {
    if expected.external {
        return Err(CoreError::Invalid(
            "This busy time comes from an imported calendar; change it in that calendar.".into(),
        ));
    }
    verify_time_off_scope(store, &expected.staff_id)?;
    let Some(block) = effective_time_off(store, expected.starts_at, expected.ends_at)?
        .into_iter()
        .find(|block| &block.time_off == expected)
    else {
        return Err(CoreError::Invalid(
            "The block changed. Close it and open the latest version.".into(),
        ));
    };
    if block.pending && store.has_acknowledged_time_off(&expected.id)? {
        return Err(CoreError::Invalid(
            "Synchronize to load the confirmed time block before editing it.".into(),
        ));
    }
    Ok(())
}

pub fn update_time_off(
    store: &mut Store,
    expected: &TimeOff,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    reason: &str,
) -> Result<()> {
    store.write_transaction(|store| {
        queue_time_off_update(store, expected, start, end, reason).map(|_| ())
    })
}

fn queue_time_off_update(
    store: &mut Store,
    expected: &TimeOff,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    reason: &str,
) -> Result<bool> {
    verify_block(store, expected)?;
    validate_block(store, &expected.staff_id, start, end, reason)?;
    let reason = (!reason.trim().is_empty()).then_some(reason.trim());
    if expected.starts_at == start
        && expected.ends_at == end
        && expected.reason.as_deref() == reason
    {
        return Ok(false);
    }
    let mut changes = json!({
        "id": expected.id, "staffId": expected.staff_id, "expectedUpdatedAt": iso(expected.updated_at)
    });
    if start != expected.starts_at {
        changes["startsAt"] = json!(iso(start));
    }
    if end != expected.ends_at {
        changes["endsAt"] = json!(iso(end));
    }
    if reason != expected.reason.as_deref() {
        changes["reason"] = json!(reason);
    }
    store.enqueue_after(
        "time_off.update",
        &expected.id,
        changes,
        expected.updated_at,
    )?;
    Ok(true)
}

pub fn delete_time_off(store: &mut Store, expected: &TimeOff) -> Result<()> {
    store.write_transaction(|store| queue_time_off_removal(store, expected))
}

fn queue_time_off_removal(store: &mut Store, expected: &TimeOff) -> Result<()> {
    verify_block(store, expected)?;
    store.enqueue_after(
        "time_off.delete",
        &expected.id,
        json!({
            "id": expected.id, "staffId": expected.staff_id,
            "expectedUpdatedAt": iso(expected.updated_at)
        }),
        expected.updated_at,
    )?;
    Ok(())
}

pub struct TimeOffReview {
    pub saved: TimeOff,
    pub proposal: Option<TimeOff>,
    /// Older clients sent all fields even if only one was changed.
    pub requires_field_selection: bool,
}

pub fn review_time_off_conflict(store: &Store, mutation_id: &str) -> Result<TimeOffReview> {
    store.read_snapshot(|store| current_time_off_review(store, mutation_id))
}

fn current_time_off_review(store: &Store, mutation_id: &str) -> Result<TimeOffReview> {
    let conflict = store
        .conflict(mutation_id)?
        .filter(crate::model::Conflict::is_time_off_revision_conflict)
        .ok_or_else(|| CoreError::NotFound(format!("open time off conflict {mutation_id}")))?;
    let saved = store
        .time_off(&conflict.entity_id)?
        .ok_or_else(|| CoreError::NotFound("This time block is no longer available".into()))?;
    verify_time_off_scope(store, &saved.staff_id)?;
    let payload = &conflict.payload;
    let rejected_version: DateTime<Utc> =
        serde_json::from_value(payload["expectedUpdatedAt"].clone())?;
    let fresh = store
        .time_off_review_ready(mutation_id)?
        .unwrap_or(saved.updated_at > rejected_version);
    if payload["staffId"].as_str() != Some(saved.staff_id.as_str())
        || !fresh
        || store
            .calendar_outbox()?
            .iter()
            .any(|entry| entry.entity_id == saved.id && entry.kind.starts_with("time_off."))
    {
        return Err(CoreError::Invalid(
            "Synchronize the current time block before review".into(),
        ));
    }
    let proposal = if conflict.kind == "time_off.update" {
        let mut proposed = saved.clone();
        if let Some(start) = payload.get("startsAt") {
            proposed.starts_at = serde_json::from_value(start.clone())?;
        }
        if let Some(end) = payload.get("endsAt") {
            proposed.ends_at = serde_json::from_value(end.clone())?;
        }
        if let Some(reason) = payload.get("reason") {
            proposed.reason = serde_json::from_value(reason.clone())?;
        }
        Some(proposed)
    } else {
        None
    };
    let requires_field_selection = proposal.is_some()
        && ["startsAt", "endsAt", "reason"]
            .into_iter()
            .all(|field| payload.get(field).is_some());
    Ok(TimeOffReview {
        saved,
        proposal,
        requires_field_selection,
    })
}

pub fn retry_reviewed_time_off(
    store: &mut Store,
    mutation_id: &str,
    expected: &TimeOff,
    changes: Option<(DateTime<Utc>, DateTime<Utc>, &str)>,
) -> Result<()> {
    store.write_transaction(|store| {
        let reviewed = current_time_off_review(store, mutation_id)?;
        if &reviewed.saved != expected || reviewed.proposal.is_some() != changes.is_some() {
            return Err(CoreError::Invalid(
                "The time block changed during review".into(),
            ));
        }
        if let Some((start, end, reason)) = changes {
            let queued = queue_time_off_update(store, expected, start, end, reason)?;
            if !queued && reviewed.requires_field_selection {
                return Err(CoreError::TimeOffReviewNeedsChanges);
            }
        } else {
            queue_time_off_removal(store, expected)?;
        }
        store.resolve_conflict(mutation_id, "reviewed")
    })
}

type Slot = (DateTime<Utc>, DateTime<Utc>);

fn working_intervals((start, end): Slot, schedule: &[WorkWindow]) -> Vec<Slot> {
    let bounds = schedule
        .iter()
        .map(|window| {
            let from = start.checked_add_signed(Duration::try_minutes(window.offset_minutes)?)?;
            let to = start.checked_add_signed(Duration::try_minutes(window.end_offset_minutes)?)?;
            (from >= start && to <= end && from < to).then_some((from, to))
        })
        .collect::<Option<Vec<_>>>();
    bounds
        .filter(|items| !items.is_empty())
        .unwrap_or_else(|| vec![(start, end)])
}

/// Longest trip to a home visit; neighbours this far away can still reach into a slot.
const MAX_TRAVEL_MINUTES: i64 = 180;

fn travel_of(appointment: &crate::model::Appointment) -> Duration {
    Duration::minutes(
        appointment
            .home_visit
            .as_ref()
            .map_or(0, |visit| visit.travel_minutes.clamp(0, MAX_TRAVEL_MINUTES)),
    )
}

/// The trip out joins the first work interval and the trip back the last one.
fn with_travel(mut intervals: Vec<Slot>, travel: Duration) -> Vec<Slot> {
    if let Some(first) = intervals.first_mut() {
        first.0 -= travel;
    }
    if let Some(last) = intervals.last_mut() {
        last.1 += travel;
    }
    intervals
}

fn ensure_local_slot(
    store: &Store,
    staff_id: &str,
    slot: Slot,
    windows: &[WorkWindow],
    travel: Duration,
    exclude: Option<&str>,
) -> Result<()> {
    ensure_local_slot_with(store, staff_id, slot, windows, travel, exclude, true)
}

/// `ensure_local_slot`, but an overbooking (`capacity` false) only checks time off: staff with
/// the overbook permission may stack an appointment on a professional who is already busy.
fn ensure_local_slot_with(
    store: &Store,
    staff_id: &str,
    slot: Slot,
    windows: &[WorkWindow],
    travel: Duration,
    exclude: Option<&str>,
    capacity: bool,
) -> Result<()> {
    let (start, end) = slot;
    let reach = Duration::minutes(MAX_TRAVEL_MINUTES);
    if effective_time_off(store, start - travel, end + travel)?
        .iter()
        .any(|block| block.time_off.staff_id == staff_id)
    {
        return Err(CoreError::TimeOffOverlap);
    }
    let staff = store
        .staff()?
        .into_iter()
        .find(|staff| staff.id == staff_id)
        .ok_or_else(|| CoreError::NotFound(format!("staff member {staff_id}")))?;
    if !capacity {
        return Ok(());
    }
    let existing: Vec<_> =
        effective_appointments_between(store, start - travel - reach, end + travel + reach)?
            .into_iter()
            .filter(|appointment| {
                appointment.staff_id == staff_id && Some(appointment.id.as_str()) != exclude
            })
            .flat_map(|appointment| {
                with_travel(
                    working_intervals(
                        (appointment.starts_at, appointment.ends_at),
                        appointment.work_windows.as_deref().unwrap_or_default(),
                    ),
                    travel_of(&appointment),
                )
            })
            .collect();
    for (work_start, work_end) in with_travel(working_intervals(slot, windows), travel) {
        let mut changes = BTreeMap::new();
        for &(occupied_start, occupied_end) in &existing {
            let overlaps_from = occupied_start.max(work_start);
            let overlaps_until = occupied_end.min(work_end);
            if overlaps_from < overlaps_until {
                *changes.entry(overlaps_from).or_insert(0) += 1;
                *changes.entry(overlaps_until).or_insert(0) -= 1;
            }
        }
        let mut active = 0;
        for change in changes.into_values() {
            active += change;
            if active >= staff.max_concurrent.clamp(1, 6) {
                return Err(CoreError::StaffCapacityExceeded);
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct NewAppointment {
    pub last_service_minutes: Option<i64>,
    pub staff_id: String,
    pub service_ids: Vec<String>,
    pub starts_at: DateTime<Utc>,
    pub client_id: String,
    pub notes: Option<String>,
    /// Staff and owners may book inside the minimum-notice window.
    pub override_notice: bool,
    /// Sent to the client with the confirmation. Blank is not sent.
    pub client_message: Option<String>,
    /// Book even though the professional is busy then ("Reservar igualmente"). The API
    /// checks the `overbook` permission and records it in the audit log.
    pub overbook: bool,
}

#[derive(Debug, Clone)]
pub enum Resolution {
    /// Pick another time (and optionally another staff member) and try again.
    Reschedule {
        starts_at: DateTime<Utc>,
        staff_id: Option<String>,
    },
    /// Give up: drops a pending booking, or cancels an existing appointment.
    Cancel,
    /// Acknowledge a rejection that needs no action (non-appointment edits).
    Dismiss,
    /// Send a booking whose time was taken again at the same time, over the occupied slot
    /// ("Reservar igualmente"). The server checks the `overbook` permission and audits it.
    BookAnyway,
}

/// Apply queued assignments before a later booking enters the same ordered outbox.
pub fn performed_services(store: &Store, staff_id: &str) -> Result<Vec<String>> {
    let links = store.service_staff()?;
    let mut performed: BTreeSet<String> =
        if links.is_empty() && store.get_meta("calendar_snapshot_complete")?.is_none() {
            store.services()?.into_iter().map(|s| s.id).collect()
        } else {
            links
                .into_iter()
                .filter(|l| l.staff_id == staff_id)
                .map(|l| l.service_id)
                .collect()
        };
    for change in store.pending_service_assignments()? {
        match (
            change.reviewed_staff_ids.contains(staff_id),
            change.staff_ids.contains(staff_id),
        ) {
            (false, true) => {
                performed.insert(change.id);
            }
            (true, false) => {
                performed.remove(&change.id);
            }
            _ => {}
        }
    }
    Ok(performed.into_iter().collect())
}

/// Returns the new appointment id.
pub fn create_appointment(store: &mut Store, new: NewAppointment) -> Result<String> {
    create_appointment_reviewed(store, new, None)
}

pub fn create_appointment_reviewed(
    store: &mut Store,
    new: NewAppointment,
    review: Option<&str>,
) -> Result<String> {
    store.write_transaction(|store| queue_appointment(store, new, review, None))
}

pub fn create_combination_appointment(
    store: &mut Store,
    mut new: NewAppointment,
    inline: Option<InlineClient>,
    combination: &FixedCombinationReview,
) -> Result<String> {
    store.write_transaction(|store| {
        if let Some(client) = inline {
            new.client_id = create_inline_client(store, client)?;
        }
        queue_appointment(store, new, None, Some(combination))
    })
}

/// Peak prices start from what that professional charges, as the API quotes them.
pub fn offline_peak_quote(
    store: &Store,
    starts_at: DateTime<Utc>,
    service_ids: &[String],
    staff_id: Option<&str>,
) -> Result<Option<crate::booking::PeakPriceQuote>> {
    let Some(snapshot) = store.peak_price_snapshot()? else {
        return Ok(None);
    };
    let services = store.services()?;
    let selected = service_ids
        .iter()
        .map(|id| {
            services
                .iter()
                .find(|service| &service.id == id && service.active)
                .map(|service| crate::model::Service {
                    price_cents: service.price_with(staff_id),
                    ..service.clone()
                })
                .ok_or(CoreError::IncompatibleServices)
        })
        .collect::<Result<Vec<_>>>()?;
    snapshot.quote(starts_at, &selected).map(Some)
}

fn queue_appointment(
    store: &mut Store,
    new: NewAppointment,
    review: Option<&str>,
    combination: Option<&FixedCombinationReview>,
) -> Result<String> {
    let Some(client_name) = bookable_client_name(store, &new.client_id)? else {
        return Err(CoreError::Invalid(format!(
            "unknown client {}",
            new.client_id
        )));
    };
    let ReviewedBookingServices {
        quotes,
        mut services,
        fixed_staff,
    } = reviewed_service_terms(store, &new, combination)?;
    let prices = if combination.is_none() {
        offline_peak_quote(store, new.starts_at, &new.service_ids, Some(&new.staff_id))?
    } else {
        None
    };
    if prices.as_ref().and_then(|quote| quote.review.as_deref()) != review {
        return Err(CoreError::PeakPriceReviewChanged);
    }
    if let Some(prices) = prices.as_ref().filter(|quote| quote.review.is_some()) {
        for (snapshot, line) in services.iter_mut().zip(&prices.services) {
            snapshot.price_cents = line.price_cents;
        }
    }
    let id = uuid::Uuid::now_v7().to_string();
    let mut p = Map::new();
    p.insert("id".into(), json!(id));
    p.insert("staffId".into(), json!(new.staff_id));
    p.insert("serviceIds".into(), json!(new.service_ids));
    p.insert("serviceQuotes".into(), json!(quotes));
    if let Some(combination) = combination {
        p.insert("combination".into(), json!(combination));
    }
    if let Some(fixed_staff) = fixed_staff {
        p.insert("_combinationStaffIds".into(), json!(fixed_staff));
    }
    if let Some(review) = review {
        p.insert("peakPriceReview".into(), json!(review));
    }
    p.insert("_reviewedServices".into(), json!(services));
    if let Some(minutes) = new.last_service_minutes {
        p.insert("lastServiceMinutes".into(), json!(minutes));
    }
    p.insert("startsAt".into(), json!(iso(new.starts_at)));
    p.insert("clientId".into(), json!(new.client_id));
    p.insert("_clientName".into(), json!(client_name));
    if let Some(n) = new.notes.filter(|n| !n.trim().is_empty()) {
        p.insert("notes".into(), json!(n));
    }
    if new.override_notice {
        p.insert("override".into(), json!(true));
    }
    if new.overbook {
        p.insert("overbook".into(), json!(true));
    }
    if let Some(message) = client_message(new.client_message.as_deref().unwrap_or_default())? {
        p.insert("clientMessage".into(), json!(message));
    }
    store.enqueue("appointment.create", &id, Value::Object(p))?;
    Ok(id)
}

/// Match the server's ordered option rules before showing or queuing a combination.
pub fn validate_catalogue_selection<'a>(
    catalogue: &[Service],
    ids: impl IntoIterator<Item = &'a str>,
) -> Result<()> {
    let mut picked = std::collections::BTreeSet::new();
    let mut families = std::collections::BTreeSet::new();
    let mut base: Option<(&Service, &str)> = None;
    let mut currency = None;
    for id in ids {
        let row = catalogue
            .iter()
            .find(|row| row.id == id && row.active)
            .ok_or(CoreError::IncompatibleServices)?;
        if !picked.insert(id) || currency.is_some_and(|code| code != row.currency.as_str()) {
            return Err(CoreError::IncompatibleServices);
        }
        currency = Some(row.currency.as_str());
        let family = match &row.catalog {
            Some(ServiceOption::Addon {
                allowed_service_ids,
            }) => {
                if !base.is_some_and(|(previous, family)| {
                    allowed_service_ids.contains(&previous.id)
                        || allowed_service_ids.contains(family)
                }) {
                    return Err(CoreError::IncompatibleServices);
                }
                continue;
            }
            Some(ServiceOption::Variant {
                parent_service_id, ..
            }) => {
                if !catalogue.iter().any(|parent| {
                    parent.id == *parent_service_id && parent.active && parent.catalog.is_none()
                }) {
                    return Err(CoreError::IncompatibleServices);
                }
                parent_service_id.as_str()
            }
            None => id,
        };
        if !families.insert(family) {
            return Err(CoreError::IncompatibleServices);
        }
        base = Some((row, family));
    }
    Ok(())
}

pub(crate) struct ReviewedBookingServices {
    pub quotes: BTreeMap<String, String>,
    pub services: Vec<AppointmentService>,
    fixed_staff: Option<Vec<String>>,
}

pub fn calendar_scope_permits_edit(scope: Option<&str>, staff_id: Option<&str>) -> bool {
    scope != Some("none")
        && staff_id.is_none_or(|id| scope.is_none() || booking_calendar_allows(scope, id))
}

pub(crate) fn require_calendar_write(store: &Store, staff_id: &str) -> Result<()> {
    let access = store.calendar_access_snapshot()?;
    if !access.may_edit || !calendar_scope_permits_edit(access.scope.as_deref(), Some(staff_id)) {
        return Err(CoreError::AppointmentScopeDenied);
    }
    Ok(())
}

pub(crate) fn reviewed_service_terms(
    store: &Store,
    new: &NewAppointment,
    combination: Option<&FixedCombinationReview>,
) -> Result<ReviewedBookingServices> {
    require_calendar_write(store, &new.staff_id)?;
    if new.service_ids.is_empty() {
        return Err(CoreError::Invalid("pick at least one service".into()));
    }
    let catalog = store.services()?;
    validate_catalogue_selection(&catalog, new.service_ids.iter().map(String::as_str))?;
    if store
        .pending_service_edits()?
        .iter()
        .any(|edit| edit.affects_booking() && new.service_ids.contains(&edit.id))
    {
        return Err(CoreError::CatalogueEditPending);
    }
    for id in &new.service_ids {
        if store.pending_service_resources(id)?.is_some() {
            return Err(CoreError::CatalogueEditPending);
        }
    }
    let staff = store.staff()?;
    if !staff.iter().any(|s| s.id == new.staff_id) {
        return Err(CoreError::Invalid(format!(
            "unknown staff member {}",
            new.staff_id
        )));
    }
    let fixed = if let Some(review) = combination {
        if store
            .pending_combinations()?
            .iter()
            .any(|pending| pending.edit.id == review.id)
        {
            return Err(CoreError::CatalogueEditPending);
        }
        // The cached combination also requires a confirmed replica scope.
        if store.get_meta("calendar_scope")?.is_none() {
            return Err(CoreError::IncompatibleServices);
        }
        let row = store
            .booking_combinations()?
            .and_then(|view| {
                view.combinations
                    .into_iter()
                    .find(|row| row.id == review.id)
            })
            .ok_or(CoreError::CombinationBookingChanged)?;
        if row.draft.service_ids != new.service_ids
            || row.booking_review(&catalog)? != *review
            || !row.permits_staff(&new.staff_id)
            || !staff
                .iter()
                .any(|person| person.id == new.staff_id && person.active)
        {
            return Err(CoreError::CombinationBookingChanged);
        }
        Some(
            row.draft
                .fixed_terms
                .ok_or(CoreError::CombinationBookingChanged)?,
        )
    } else {
        let performed = performed_services(store, &new.staff_id)?;
        if let Some(bad) = new.service_ids.iter().find(|id| !performed.contains(id)) {
            return Err(CoreError::Invalid(format!(
                "this staff member does not perform service {bad}"
            )));
        }
        None
    };
    if let Some(notes) = &new.notes {
        check_len("notes", notes, MAX_NOTES)?;
    }
    let picked: Vec<_> = new
        .service_ids
        .iter()
        .filter_map(|id| catalog.iter().find(|row| &row.id == id))
        .collect();
    let mut quotes = BTreeMap::new();
    let mut reviewed = Vec::new();
    for (position, source) in picked.into_iter().enumerate() {
        let Some(hash) = &source.quote_hash else {
            return Err(CoreError::Invalid(
                "Refresh the service catalogue before creating a booking".into(),
            ));
        };
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(CoreError::Invalid(
                "Refresh the service catalogue before creating a booking".into(),
            ));
        }
        quotes.insert(source.id.clone(), hash.clone());
        reviewed.push(AppointmentService {
            service_id: Some(source.id.clone()),
            name: source.name.clone(),
            duration_minutes: source.duration_minutes,
            buffer_minutes: source.buffer_minutes,
            price_cents: fixed
                .as_ref()
                .map_or(source.price_with(Some(&new.staff_id)), |terms| {
                    i64::from(terms.prices_cents[position])
                }),
            source_unpriced: false,
            currency: source.currency.clone(),
            processing: source.processing.clone(),
        });
    }
    if let Some(minutes) = new.last_service_minutes {
        let last = reviewed
            .last_mut()
            .ok_or_else(|| CoreError::Invalid("Missing service".into()))?;
        if combination.is_some()
            || !(1..=1440).contains(&minutes)
            || last
                .processing
                .as_ref()
                .is_some_and(|p| p.starts_after_minutes + p.minutes >= minutes)
        {
            return Err(CoreError::Invalid("Invalid checkout".into()));
        }
        last.duration_minutes = minutes;
    }
    let duration: i64 = reviewed
        .iter()
        .map(|s| s.duration_minutes + s.buffer_minutes)
        .sum();
    ensure_local_slot_with(
        store,
        &new.staff_id,
        (new.starts_at, new.starts_at + Duration::minutes(duration)),
        &service_work_windows(&reviewed),
        Duration::zero(),
        None,
        !new.overbook,
    )?;
    Ok(ReviewedBookingServices {
        quotes,
        services: reviewed,
        fixed_staff: fixed.map(|terms| terms.staff_ids),
    })
}

/// Who a visit is for when they are not in the directory: a new client, or nobody in particular.
#[derive(Clone, Copy, Debug)]
pub struct InlineClient<'a> {
    pub name: &'a str,
    pub phone: Option<&'a str>,
    /// Booked without a client: `name` is only what the calendar shows.
    pub anonymous: bool,
}

impl<'a> InlineClient<'a> {
    pub fn new(name: &'a str, phone: Option<&'a str>) -> Self {
        Self {
            name,
            phone,
            anonymous: false,
        }
    }

    pub fn anonymous(name: &'a str) -> Self {
        Self {
            name,
            phone: None,
            anonymous: true,
        }
    }
}

fn create_inline_client(store: &mut Store, client: InlineClient) -> Result<String> {
    enqueue_client(
        store,
        client.name,
        client.phone,
        None,
        None,
        client.anonymous,
    )
}

pub fn create_appointment_for_new_client(
    store: &mut Store,
    new: NewAppointment,
    name: &str,
    phone: Option<&str>,
) -> Result<String> {
    create_appointment_for_new_client_reviewed(store, new, InlineClient::new(name, phone), None)
}

pub fn create_appointment_for_new_client_reviewed(
    store: &mut Store,
    mut new: NewAppointment,
    client: InlineClient,
    review: Option<&str>,
) -> Result<String> {
    store.write_transaction(|store| {
        new.client_id = create_inline_client(store, client)?;
        queue_appointment(store, new, review, None)
    })
}

fn writable_appointment(store: &Store, id: &str) -> Result<crate::model::Appointment> {
    let view = crate::calendar::appointment_view(store, id)?;
    if view.stale_edits {
        return Err(CoreError::AppointmentEditsAwaitingSync);
    }
    let a = view
        .appointment
        .ok_or_else(|| CoreError::NotFound(format!("appointment {id}")))?;
    require_calendar_write(store, &a.staff_id)?;
    Ok(a)
}

fn editable(store: &Store, id: &str) -> Result<crate::model::Appointment> {
    let a = writable_appointment(store, id)?;
    if a.status != AppointmentStatus::Booked {
        return Err(CoreError::Invalid(format!(
            "appointment is {}",
            a.status.as_str()
        )));
    }
    Ok(a)
}

pub enum AppointmentEdit<'a> {
    Move {
        starts_at: Option<DateTime<Utc>>,
        staff_id: Option<&'a str>,
    },
    Cancel(CancelDetails),
    Outcome {
        status: AppointmentStatus,
        now: DateTime<Utc>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppointmentConflictAction {
    Move,
    Cancel,
    Outcome(AppointmentStatus),
}

impl AppointmentConflictAction {
    pub fn requested(conflict: &crate::model::Conflict) -> Option<Self> {
        match conflict.kind.as_str() {
            "appointment.reschedule" => Some(Self::Move),
            "appointment.cancel" => Some(Self::Cancel),
            "appointment.set_status" => match conflict.payload["status"].as_str() {
                Some("completed") => Some(Self::Outcome(AppointmentStatus::Completed)),
                Some("no_show") => Some(Self::Outcome(AppointmentStatus::NoShow)),
                _ => None,
            },
            _ => None,
        }
    }

    fn of_edit(edit: &AppointmentEdit<'_>) -> Self {
        match edit {
            AppointmentEdit::Move { .. } => Self::Move,
            AppointmentEdit::Cancel(_) => Self::Cancel,
            AppointmentEdit::Outcome { status, .. } => Self::Outcome(*status),
        }
    }
}

pub struct AppointmentConflictReview {
    pub appointment: Appointment,
    pub action: AppointmentConflictAction,
    pub starts_at: Option<DateTime<Utc>>,
    pub staff_id: Option<String>,
    pub note: Option<String>,
    /// The reason and client message of a rejected cancel, to offer them again.
    pub cancellation: CancelDetails,
}

pub fn review_appointment_conflict(
    store: &Store,
    mutation_id: &str,
) -> Result<AppointmentConflictReview> {
    store.read_snapshot(|store| {
        let conflict = store
            .conflict(mutation_id)?
            .filter(|conflict| !conflict.requires_restored_review())
            .ok_or_else(|| CoreError::NotFound(format!("open conflict {mutation_id}")))?;
        let action = AppointmentConflictAction::requested(&conflict)
            .ok_or(CoreError::AppointmentConflictActionMismatch)?;
        require_appointment_review_checkpoint(store, &conflict)?;
        let appointment = writable_appointment(store, &conflict.entity_id)?;
        let starts_at = conflict.payload["startsAt"]
            .as_str()
            .and_then(|value| value.parse().ok());
        let staff_id = conflict.payload["staffId"].as_str().map(str::to_owned);
        let note = conflict.payload["notes"].as_str().map(str::to_owned);
        let cancellation = if action == AppointmentConflictAction::Cancel {
            CancelDetails::from_payload(&conflict.payload)
        } else {
            CancelDetails::default()
        };
        Ok(AppointmentConflictReview {
            appointment,
            action,
            starts_at,
            staff_id,
            note,
            cancellation,
        })
    })
}

fn require_appointment_review_checkpoint(
    store: &Store,
    conflict: &crate::model::Conflict,
) -> Result<()> {
    if !store.appointment_conflict_review_ready(&conflict.mutation_id, &conflict.entity_id)? {
        return Err(CoreError::AppointmentConflictRefreshRequired);
    }
    Ok(())
}

pub struct ReviewedAppointment {
    version: i64,
    pub starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    pub staff_id: String,
    status: AppointmentStatus,
}

impl From<&Appointment> for ReviewedAppointment {
    fn from(appointment: &Appointment) -> Self {
        Self {
            version: appointment.version,
            starts_at: appointment.starts_at,
            ends_at: appointment.ends_at,
            staff_id: appointment.staff_id.clone(),
            status: appointment.status,
        }
    }
}

impl ReviewedAppointment {
    pub fn matches(&self, appointment: &Appointment) -> bool {
        self.version == appointment.version
            && self.starts_at == appointment.starts_at
            && self.ends_at == appointment.ends_at
            && self.staff_id == appointment.staff_id
            && self.status == appointment.status
    }
}

/// Uses the version shown to the operator, including earlier pending local edits.
pub fn queue_reviewed_appointment_edit(
    store: &mut Store,
    id: &str,
    reviewed: &ReviewedAppointment,
    edit: AppointmentEdit<'_>,
    conflict_to_resolve: Option<&str>,
) -> Result<()> {
    store.write_transaction(|store| {
        let conflict = conflict_to_resolve
            .map(|mutation_id| {
                store
                    .conflict(mutation_id)?
                    .filter(|conflict| conflict.entity_id == id)
                    .ok_or_else(|| CoreError::NotFound(format!("open conflict {mutation_id}")))
            })
            .transpose()?;
        if let Some(conflict) = &conflict {
            if conflict.requires_restored_review()
                || AppointmentConflictAction::requested(conflict)
                    != Some(AppointmentConflictAction::of_edit(&edit))
            {
                return Err(CoreError::AppointmentConflictActionMismatch);
            }
            require_appointment_review_checkpoint(store, conflict)?;
        }
        if effective_appointment(store, id)?.is_none_or(|a| !reviewed.matches(&a)) {
            return Err(CoreError::AppointmentChanged);
        }
        let notes = conflict.as_ref().and_then(|c| c.payload["notes"].as_str());
        match edit {
            AppointmentEdit::Move {
                starts_at,
                staff_id,
            } => queue_reschedule(store, id, starts_at, staff_id, notes),
            AppointmentEdit::Cancel(details) => cancel_appointment_with(store, id, &details),
            AppointmentEdit::Outcome { status, now } => {
                queue_appointment_status(store, id, status, now, notes)
            }
        }?;
        if let Some(mutation_id) = conflict_to_resolve {
            store.resolve_conflict(mutation_id, "reviewed")?;
        }
        Ok(())
    })
}

pub fn reschedule_appointment(
    store: &mut Store,
    id: &str,
    starts_at: Option<DateTime<Utc>>,
    staff_id: Option<&str>,
) -> Result<()> {
    store.write_transaction(|store| queue_reschedule(store, id, starts_at, staff_id, None))
}

fn queue_reschedule(
    store: &mut Store,
    id: &str,
    starts_at: Option<DateTime<Utc>>,
    staff_id: Option<&str>,
    notes: Option<&str>,
) -> Result<()> {
    if starts_at.is_none() && staff_id.is_none() {
        return Err(CoreError::Invalid(
            "provide a new time and/or staff member".into(),
        ));
    }
    let current = editable(store, id)?;
    let start = starts_at.unwrap_or(current.starts_at);
    let target = staff_id.unwrap_or(&current.staff_id);
    if target != current.staff_id {
        require_calendar_write(store, target)?;
    }
    if target != current.staff_id || start != current.starts_at {
        if current.combination_id.is_some() {
            let permitted = current
                .combination_staff_ids
                .as_ref()
                .map_or(target == current.staff_id, |ids| {
                    ids.iter().any(|id| id == target)
                });
            if !permitted
                || store.get_meta("calendar_scope")?.is_none()
                || !store
                    .staff()?
                    .iter()
                    .any(|member| member.id == target && member.active)
            {
                return Err(CoreError::IncompatibleServices);
            }
        } else {
            let assigned = performed_services(store, target)?;
            if current
                .services
                .iter()
                .filter_map(|service| service.service_id.as_ref())
                .any(|id| !assigned.contains(id))
            {
                return Err(CoreError::IncompatibleServices);
            }
        }
    }
    ensure_local_slot(
        store,
        target,
        (start, start + (current.ends_at - current.starts_at)),
        current.work_windows.as_deref().unwrap_or_default(),
        travel_of(&current),
        Some(id),
    )?;
    let mut p = Map::new();
    p.insert("id".into(), json!(id));
    p.insert("version".into(), json!(current.version));
    if let Some(t) = starts_at {
        p.insert("startsAt".into(), json!(iso(t)));
    }
    if let Some(s) = staff_id {
        p.insert("staffId".into(), json!(s));
    }
    if let Some(notes) = notes {
        p.insert("notes".into(), json!(notes));
    }
    store.enqueue("appointment.reschedule", id, Value::Object(p))?;
    Ok(())
}

pub const APPOINTMENT_NOTES_KIND: &str = "appointment.set_notes";
pub const APPOINTMENT_NOTES_LIMIT: usize = 2000;

/// Saves the reviewed note without changing the appointment's slot or status.
pub fn queue_appointment_notes(
    store: &mut Store,
    id: &str,
    reviewed_notes: &str,
    notes: &str,
    conflict_to_resolve: Option<&str>,
) -> Result<()> {
    if notes.encode_utf16().count() > APPOINTMENT_NOTES_LIMIT {
        return Err(CoreError::Invalid(
            "Appointment notes must fit in 2000 characters".into(),
        ));
    }
    store.write_transaction(|store| {
        let current = writable_appointment(store, id)?;
        if current.notes.as_deref().unwrap_or_default() != reviewed_notes {
            return Err(CoreError::AppointmentChanged);
        }
        if let Some(mutation_id) = conflict_to_resolve
            && store.conflict(mutation_id)?.is_none_or(|conflict| {
                conflict.entity_id != id
                    || conflict.kind != APPOINTMENT_NOTES_KIND
                    || conflict.requires_restored_review()
            })
        {
            return Err(CoreError::NotFound(format!(
                "open appointment note conflict {mutation_id}"
            )));
        }
        if let Some(mutation_id) = conflict_to_resolve
            && !store.appointment_note_review_ready(mutation_id, id)?
        {
            return Err(CoreError::AppointmentNoteRefreshRequired);
        }
        if notes != reviewed_notes {
            store.enqueue(
                APPOINTMENT_NOTES_KIND,
                id,
                json!({"id": id, "version": current.version, "notes": notes}),
            )?;
        }
        if let Some(mutation_id) = conflict_to_resolve {
            store.resolve_conflict(mutation_id, "reviewed")?;
        }
        Ok(())
    })
}

pub fn cancel_appointment(store: &mut Store, id: &str) -> Result<()> {
    cancel_appointment_with(store, id, &CancelDetails::default())
}

/// Queues a cancel with the reason and the message for the client, leaving out what is not given.
pub fn cancel_appointment_with(store: &mut Store, id: &str, details: &CancelDetails) -> Result<()> {
    let note = client_message(details.note.as_deref().unwrap_or_default())?;
    let current = editable(store, id)?;
    let mut p = Map::new();
    p.insert("id".into(), json!(id));
    p.insert("version".into(), json!(current.version));
    if let Some(reason) = details.reason {
        p.insert("reason".into(), json!(reason.as_str()));
    }
    if let Some(note) = note {
        p.insert("note".into(), json!(note));
    }
    store.enqueue("appointment.cancel", id, Value::Object(p))?;
    Ok(())
}

/// Attendance transitions available after the appointment's calendar has been authorized.
pub fn appointment_outcome_options(
    appointment: &crate::model::Appointment,
    now: DateTime<Utc>,
    can_correct: bool,
) -> &'static [AppointmentStatus] {
    if appointment
        .deposit_status
        .is_some_and(|deposit| deposit.attendance_block.is_some())
    {
        return &[];
    }
    match appointment.status {
        AppointmentStatus::Booked if appointment.starts_at <= now => {
            &[AppointmentStatus::Completed, AppointmentStatus::NoShow]
        }
        AppointmentStatus::Completed if can_correct => &[AppointmentStatus::NoShow],
        AppointmentStatus::NoShow if can_correct => &[AppointmentStatus::Completed],
        _ => &[],
    }
}

/// Records an outcome offline; the API rechecks the time, role and version at synchronization.
pub fn set_appointment_status(
    store: &mut Store,
    id: &str,
    status: AppointmentStatus,
    now: DateTime<Utc>,
) -> Result<()> {
    queue_appointment_status(store, id, status, now, None)
}

fn queue_appointment_status(
    store: &mut Store,
    id: &str,
    status: AppointmentStatus,
    now: DateTime<Utc>,
    notes: Option<&str>,
) -> Result<()> {
    if !matches!(
        status,
        AppointmentStatus::Completed | AppointmentStatus::NoShow
    ) {
        return Err(CoreError::Invalid("choose completed or no_show".into()));
    }
    let current = writable_appointment(store, id)?;
    if let Some(block) = current
        .deposit_status
        .and_then(|deposit| deposit.attendance_block)
    {
        return Err(CoreError::AttendanceProtected(block));
    }
    let scope = store.get_meta("calendar_scope")?;
    if !appointment_outcome_options(&current, now, scope.as_deref() == Some("all"))
        .contains(&status)
    {
        return Err(match current.status {
            AppointmentStatus::Booked => CoreError::Invalid(
                "an outcome can only be recorded once the appointment starts".into(),
            ),
            AppointmentStatus::Completed | AppointmentStatus::NoShow
                if current.status != status =>
            {
                CoreError::AppointmentScopeDenied
            }
            _ => CoreError::Invalid(format!("appointment is {}", current.status.as_str())),
        });
    }
    let mut payload = json!({ "id": id, "version": current.version, "status": status.as_str() });
    if let Some(notes) = notes {
        payload["notes"] = json!(notes);
    }
    store.enqueue("appointment.set_status", id, payload)?;
    Ok(())
}

/// Returns the new client id.
pub fn create_client(store: &mut Store, name: &str, phone: Option<&str>) -> Result<String> {
    enqueue_client(store, name, phone, None, None, false)
}

pub fn create_directory_client(
    store: &mut Store,
    name: &str,
    phone: &str,
    email: &str,
    notes: &str,
) -> Result<String> {
    require_directory(store)?;
    let email = validate_directory_email(email)?;
    check_len("notes", notes, MAX_NOTES)?;
    enqueue_client(store, name, Some(phone), email, Some(notes), false)
}

fn validate_directory_email(email: &str) -> Result<Option<&str>> {
    let email = email.trim();
    check_len("email", email, 254)?;
    if !email.is_empty() && !matches_contact_email(email) {
        return Err(CoreError::Invalid("Enter a valid email address".into()));
    }
    Ok((!email.is_empty()).then_some(email))
}

/// Mirrors the shared Zod email contract so invalid edits never enter the offline queue.
fn matches_contact_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let Some((labels, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    !local.ends_with('\'')
        && local.split('.').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_'+-".contains(&byte))
        })
        && labels.split('.').all(|label| {
            label
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        && suffix.len() >= 2
        && suffix.bytes().all(|byte| byte.is_ascii_alphabetic())
}

#[test]
fn contact_email_validation_matches_the_sync_contract() {
    for valid in [
        "x@example.test",
        "a.b+notes@sub.example.test",
        "o'brien@example.test",
    ] {
        assert!(matches_contact_email(valid), "{valid}");
    }
    for invalid in [
        "x@example.",
        ".x@example.test",
        "x..y@example.test",
        "x'@example.test",
        "x@localhost",
        "x@-example.test",
    ] {
        assert!(!matches_contact_email(invalid), "{invalid}");
    }
}

fn require_directory(store: &Store) -> Result<()> {
    if !store.client_directory_enabled()? {
        return Err(CoreError::Invalid(
            "The client directory is unavailable".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_contact(name: &str, phone: Option<&str>) -> Result<()> {
    if name.is_empty() {
        return Err(CoreError::Invalid("a client needs a name".into()));
    }
    check_len("name", name, MAX_NAME)?;
    if let Some(ph) = phone {
        check_len("phone", ph, MAX_PHONE)?;
        if ph.encode_utf16().count() < 3 {
            return Err(CoreError::Invalid(
                "A phone number needs at least 3 characters".into(),
            ));
        }
    }
    Ok(())
}

fn enqueue_client(
    store: &mut Store,
    name: &str,
    phone: Option<&str>,
    email: Option<&str>,
    notes: Option<&str>,
    anonymous: bool,
) -> Result<String> {
    let name = name.trim();
    let phone = phone.map(str::trim).filter(|value| !value.is_empty());
    validate_contact(name, phone)?;
    let id = uuid::Uuid::now_v7().to_string();
    let mut p = Map::new();
    p.insert("id".into(), json!(id));
    p.insert("name".into(), json!(name));
    if let Some(ph) = phone {
        p.insert("phone".into(), json!(ph));
    }
    if let Some(email) = email.filter(|value| !value.is_empty()) {
        p.insert("email".into(), json!(email));
    }
    if let Some(notes) = notes.filter(|value| !value.trim().is_empty()) {
        p.insert("notes".into(), json!(notes));
    }
    if anonymous {
        p.insert("anonymous".into(), json!(true));
    }
    store.enqueue("client.create", &id, Value::Object(p))?;
    Ok(id)
}

pub fn update_directory_client(
    store: &mut Store,
    expected: &Client,
    name: &str,
    phone: &str,
    email: Option<&str>,
    notes: &str,
) -> Result<()> {
    require_directory(store)?;
    let name = name.trim();
    let phone = (!phone.trim().is_empty()).then(|| phone.trim());
    let notes = (!notes.trim().is_empty()).then_some(notes);
    validate_contact(name, phone)?;
    if let Some(notes) = notes {
        check_len("notes", notes, MAX_NOTES)?;
    }
    let id = &expected.id;
    if store
        .outbox(usize::MAX)?
        .iter()
        .any(|entry| entry.entity_id == *id)
    {
        return Err(CoreError::Invalid(
            "Wait for this contact to sync before editing it again".into(),
        ));
    }
    let latest = store.clients()?.into_iter().find(|client| client.id == *id);
    if latest.is_none_or(|client| !client.same_contact(expected))
        || expected.merged_into_id.is_some()
    {
        return Err(CoreError::Invalid(
            "The contact changed. Reopen its latest version.".into(),
        ));
    }
    let mut body = json!({"id":id,"expectedUpdatedAt":iso(expected.updated_at)});
    if name != expected.name {
        body["name"] = json!(name);
    }
    if phone != expected.phone.as_deref() {
        body["phone"] = json!(phone);
    }
    if let Some(raw) = email
        && raw != expected.email.as_deref().unwrap_or_default()
        && (!raw.trim().is_empty()).then_some(raw.trim()) != expected.email.as_deref()
    {
        if !expected.email_editable {
            return Err(CoreError::Invalid("This contact email is read-only".into()));
        }
        body["emailChange"] = json!({
            "email": validate_directory_email(raw)?,
            "expectedUpdatedAt": iso(expected.updated_at),
        });
    }
    if notes != expected.notes.as_deref() {
        body["notes"] = json!(notes);
    }
    if body.as_object().is_some_and(|fields| fields.len() > 2) {
        store.enqueue_after("client.update", id, body, expected.updated_at)?;
    }
    Ok(())
}

pub fn resolve_conflict(
    store: &mut Store,
    mutation_id: &str,
    resolution: Resolution,
) -> Result<()> {
    store.write_transaction(|store| resolve_conflict_in_transaction(store, mutation_id, resolution))
}

fn resolve_conflict_in_transaction(
    store: &mut Store,
    mutation_id: &str,
    resolution: Resolution,
) -> Result<()> {
    let c = store
        .conflict(mutation_id)?
        .ok_or_else(|| CoreError::NotFound(format!("open conflict {mutation_id}")))?;
    if c.requires_restored_review() && !matches!(resolution, Resolution::Dismiss) {
        return Err(CoreError::Invalid(
            "Review the restored calendar before making a new change".into(),
        ));
    }
    match resolution {
        Resolution::Dismiss => store.resolve_conflict(mutation_id, "dismissed"),
        Resolution::Cancel => {
            if c.kind != "appointment.create" {
                return Err(CoreError::AppointmentConflictActionMismatch);
            }
            store.resolve_conflict(mutation_id, "cancelled")
        }
        Resolution::BookAnyway => {
            if c.kind != "appointment.create"
                || c.reason != "slot_taken"
                || c.payload.get("peakPriceReview").is_some()
                || c.payload.get("combination").is_some()
            {
                return Err(CoreError::AppointmentConflictActionMismatch);
            }
            let mut p = c.payload.clone();
            p["overbook"] = json!(true);
            let staff_id = p["staffId"]
                .as_str()
                .ok_or_else(|| CoreError::Protocol("Missing appointment calendar".into()))?
                .to_owned();
            require_calendar_write(store, &staff_id)?;
            let starts_at = p["startsAt"]
                .as_str()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&Utc))
                .ok_or_else(|| CoreError::Protocol("Missing appointment start".into()))?;
            if let Some(services) = p.get("_reviewedServices") {
                let reviewed: Vec<AppointmentService> = serde_json::from_value(services.clone())?;
                let duration: i64 = reviewed
                    .iter()
                    .map(|s| s.duration_minutes + s.buffer_minutes)
                    .sum();
                // Time off still applies; only the professional's capacity is waived.
                ensure_local_slot_with(
                    store,
                    &staff_id,
                    (starts_at, starts_at + Duration::minutes(duration)),
                    &service_work_windows(&reviewed),
                    Duration::zero(),
                    Some(&c.entity_id),
                    false,
                )?;
            }
            store.enqueue("appointment.create", &c.entity_id, p)?;
            store.resolve_conflict(mutation_id, "overbooked")
        }
        Resolution::Reschedule {
            starts_at,
            staff_id,
        } => {
            match c.kind.as_str() {
                "appointment.create" => {
                    if c.reason == "conflict" || c.payload.get("peakPriceReview").is_some() {
                        return Err(CoreError::Invalid("The reviewed booking terms changed; drop this proposal and review a new booking".into()));
                    }
                    // A rejection is final: same appointment id, new mutation id.
                    let mut p = c.payload.clone();
                    p["startsAt"] = json!(iso(starts_at));
                    if let Some(s) = staff_id {
                        p["staffId"] = json!(s);
                    }
                    let target = p["staffId"].as_str().ok_or_else(|| {
                        CoreError::Protocol("Missing appointment calendar".into())
                    })?;
                    require_calendar_write(store, target)?;
                    if let Some(review) = p.get("combination") {
                        let review =
                            serde_json::from_value::<FixedCombinationReview>(review.clone())?;
                        let fields = |key| {
                            p.get(key)
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .ok_or_else(|| {
                                    CoreError::Protocol("Missing reviewed booking field".into())
                                })
                        };
                        let new = NewAppointment {
                            last_service_minutes: p
                                .get("lastServiceMinutes")
                                .and_then(Value::as_i64),
                            overbook: p.get("overbook").and_then(Value::as_bool).unwrap_or(false),
                            staff_id: fields("staffId")?,
                            service_ids: serde_json::from_value(p["serviceIds"].clone())?,
                            starts_at,
                            client_id: fields("clientId")?,
                            notes: p.get("notes").and_then(Value::as_str).map(str::to_owned),
                            override_notice: p
                                .get("override")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                            client_message: p
                                .get("clientMessage")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        };
                        reviewed_service_terms(store, &new, Some(&review))?;
                    } else if let Some((staff_id, services)) = p
                        .get("staffId")
                        .and_then(Value::as_str)
                        .zip(p.get("_reviewedServices"))
                    {
                        let reviewed: Vec<AppointmentService> =
                            serde_json::from_value(services.clone())?;
                        let duration: i64 = reviewed
                            .iter()
                            .map(|s| s.duration_minutes + s.buffer_minutes)
                            .sum();
                        ensure_local_slot_with(
                            store,
                            staff_id,
                            (starts_at, starts_at + Duration::minutes(duration)),
                            &service_work_windows(&reviewed),
                            Duration::zero(),
                            Some(&c.entity_id),
                            !p.get("overbook").and_then(Value::as_bool).unwrap_or(false),
                        )?;
                    }
                    store.enqueue("appointment.create", &c.entity_id, p)?;
                }
                "appointment.reschedule" => {
                    return Err(CoreError::AppointmentConflictActionMismatch);
                }
                other => {
                    return Err(CoreError::Invalid(format!("{other} cannot be rescheduled")));
                }
            }
            store.resolve_conflict(mutation_id, "rescheduled")
        }
    }
}

/// Appointment edits that keep the server copy they were made against, for automatic merging.
pub const MERGEABLE_APPOINTMENT_KINDS: [&str; 4] = [
    "appointment.reschedule",
    "appointment.cancel",
    "appointment.set_status",
    APPOINTMENT_NOTES_KIND,
];

/// What automatic merging decided for one rejected edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Merge {
    /// The server already has the result the edit asked for.
    AlreadyApplied,
    /// The other change touched different fields: send the edit again on the current version.
    Resend,
    /// Both changes touched the same thing: the front desk decides.
    Ask,
}

fn merge_decision(kind: &str, payload: &Value, base: &Appointment, current: &Appointment) -> Merge {
    let notes = payload.get("notes").and_then(Value::as_str);
    // A note in the edit can only be resent if nobody else changed the note meanwhile.
    let notes_free = notes.is_none_or(|notes| {
        current.notes.as_deref().unwrap_or_default() == notes || current.notes == base.notes
    });
    let slot_untouched = current.starts_at == base.starts_at
        && current.staff_id == base.staff_id
        && current.status == base.status;
    match kind {
        APPOINTMENT_NOTES_KIND => {
            let notes = notes.unwrap_or_default();
            if current.notes.as_deref().unwrap_or_default() == notes {
                Merge::AlreadyApplied
            } else if current.notes == base.notes {
                Merge::Resend
            } else {
                Merge::Ask
            }
        }
        "appointment.cancel" => {
            if current.status == AppointmentStatus::Cancelled {
                Merge::AlreadyApplied
            } else if slot_untouched {
                Merge::Resend
            } else {
                Merge::Ask
            }
        }
        "appointment.set_status" => {
            let wanted = payload.get("status").and_then(Value::as_str);
            if wanted == Some(current.status.as_str())
                && notes.is_none_or(|n| current.notes.as_deref() == Some(n))
            {
                Merge::AlreadyApplied
            } else if slot_untouched && notes_free {
                Merge::Resend
            } else {
                Merge::Ask
            }
        }
        "appointment.reschedule" => {
            let starts_at = payload
                .get("startsAt")
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<DateTime<Utc>>().ok());
            let staff_id = payload.get("staffId").and_then(Value::as_str);
            let arrived = starts_at.is_none_or(|t| t == current.starts_at)
                && staff_id.is_none_or(|s| s == current.staff_id)
                && notes.is_none_or(|n| current.notes.as_deref() == Some(n));
            if arrived && current.status == AppointmentStatus::Booked {
                Merge::AlreadyApplied
            } else if slot_untouched && notes_free {
                Merge::Resend
            } else {
                Merge::Ask
            }
        }
        _ => Merge::Ask,
    }
}

fn resend(
    store: &mut Store,
    kind: &str,
    id: &str,
    payload: &Value,
    now: DateTime<Utc>,
) -> Result<()> {
    let notes = payload.get("notes").and_then(Value::as_str);
    match kind {
        APPOINTMENT_NOTES_KIND => {
            let current = writable_appointment(store, id)?;
            store.enqueue(
                APPOINTMENT_NOTES_KIND,
                id,
                json!({"id": id, "version": current.version, "notes": notes.unwrap_or_default()}),
            )?;
            Ok(())
        }
        "appointment.cancel" => {
            cancel_appointment_with(store, id, &CancelDetails::from_payload(payload))
        }
        "appointment.set_status" => {
            let status = match payload.get("status").and_then(Value::as_str) {
                Some("completed") => AppointmentStatus::Completed,
                Some("no_show") => AppointmentStatus::NoShow,
                _ => return Err(CoreError::Invalid("unknown appointment outcome".into())),
            };
            queue_appointment_status(store, id, status, now, notes)
        }
        "appointment.reschedule" => {
            let starts_at = payload
                .get("startsAt")
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<DateTime<Utc>>().ok());
            let staff_id = payload.get("staffId").and_then(Value::as_str);
            queue_reschedule(store, id, starts_at, staff_id, notes)
        }
        other => Err(CoreError::Invalid(format!(
            "{other} is not merged automatically"
        ))),
    }
}

/// Settles appointment edits that the server rejected only because the appointment had changed
/// elsewhere, when the two changes do not overlap. An edit whose result the server already has is
/// closed; one that touched different fields is sent again on the current version. Edits that
/// overlap (the same note, a moved or cancelled appointment, a slot taken) stay for the front desk.
/// Edits to one appointment are settled in order; the first that needs review stops the rest.
///
/// Returns how many conflicts were settled.
pub fn auto_merge_appointment_conflicts(store: &mut Store, now: DateTime<Utc>) -> Result<usize> {
    let mut settled = 0;
    let mut blocked = BTreeSet::new();
    for conflict in store.conflicts()? {
        let mergeable = conflict.reason == "conflict"
            && MERGEABLE_APPOINTMENT_KINDS.contains(&conflict.kind.as_str());
        if blocked.contains(&conflict.entity_id) {
            continue;
        }
        if !mergeable || conflict.requires_restored_review() {
            if conflict.kind.starts_with("appointment.") {
                blocked.insert(conflict.entity_id.clone());
            }
            continue;
        }
        let id = conflict.entity_id.clone();
        // Wait until the pull has brought the server copy that rejected the edit.
        let ready = if conflict.kind == APPOINTMENT_NOTES_KIND {
            store.appointment_note_review_ready(&conflict.mutation_id, &id)?
        } else {
            store.appointment_conflict_review_ready(&conflict.mutation_id, &id)?
        };
        let (Some(base), true) = (store.conflict_base(&conflict.mutation_id)?, ready) else {
            blocked.insert(id);
            continue;
        };
        let outcome = store.write_transaction(|store| {
            let Some(current) = effective_appointment(store, &id)? else {
                return Ok(false);
            };
            match merge_decision(&conflict.kind, &conflict.payload, &base, &current) {
                Merge::AlreadyApplied => {
                    store.resolve_conflict(&conflict.mutation_id, "auto_already_applied")?;
                    Ok(true)
                }
                Merge::Resend => {
                    resend(store, &conflict.kind, &id, &conflict.payload, now)?;
                    store.resolve_conflict(&conflict.mutation_id, "auto_merged")?;
                    Ok(true)
                }
                Merge::Ask => Ok(false),
            }
        });
        match outcome {
            Ok(true) => settled += 1,
            // A local check failed (for example the slot is now taken): keep it for review.
            Ok(false) | Err(_) => {
                blocked.insert(id);
            }
        }
    }
    Ok(settled)
}
