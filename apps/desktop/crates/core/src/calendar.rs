//! Local calendar read model: server mirror plus the user's pending edits (the outbox).

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Duration, NaiveDate, TimeZone, Utc};
use chrono_tz::{GapInfo, Tz};
use serde_json::Value;

use crate::error::{CoreError, Result};
use crate::model::*;
use crate::store::Store;

pub(crate) fn service_work_windows(services: &[AppointmentService]) -> Vec<WorkWindow> {
    let mut offset = 0;
    let mut intervals = Vec::new();
    for service in services {
        let duration = service.duration_minutes;
        let next = offset + duration + service.buffer_minutes;
        if let Some(gap) = &service.processing
            && gap.starts_after_minutes > 0
            && gap.minutes > 0
            && gap.starts_after_minutes + gap.minutes < duration
        {
            let gap_start = offset + gap.starts_after_minutes;
            intervals.push(WorkWindow {
                offset_minutes: offset,
                end_offset_minutes: gap_start,
            });
            offset = gap_start + gap.minutes;
        }
        if offset < next {
            intervals.push(WorkWindow {
                offset_minutes: offset,
                end_offset_minutes: next,
            });
        }
        offset = next;
    }
    intervals
}

#[derive(Debug, Clone, PartialEq)]
pub struct CalendarItem {
    pub appointment: Appointment,
    pub client_name: String,
    /// True while a local edit for this appointment has not been acknowledged by the server.
    pub pending: bool,
    /// True when a rejected edit of this appointment awaits the user's decision.
    pub conflict: bool,
}

#[derive(Default)]
pub struct OverviewFilter {
    search: String,
    status: Option<AppointmentStatus>,
    show_cancelled: bool,
    agenda: crate::calendar_filters::AgendaFilter,
}

impl OverviewFilter {
    pub fn new(search: &str, status: Option<AppointmentStatus>, show_cancelled: bool) -> Self {
        Self {
            search: search.trim().to_lowercase(),
            status,
            show_cancelled,
            agenda: Default::default(),
        }
    }

    /// Adds the agenda filters. Choosing statuses there overrides the single status and shows
    /// cancelled appointments when they are among them.
    pub fn with_agenda(mut self, agenda: crate::calendar_filters::AgendaFilter) -> Self {
        self.agenda = agenda;
        self
    }

    pub fn matches(&self, item: &CalendarItem) -> bool {
        let appointment = &item.appointment;
        let status = if self.agenda.statuses().is_empty() {
            (self.show_cancelled || appointment.status != AppointmentStatus::Cancelled)
                && self
                    .status
                    .is_none_or(|status| appointment.status == status)
        } else {
            self.agenda.has_status(appointment.status)
        };
        status
            && self.agenda.matches_billing(appointment)
            && (self.search.is_empty()
                || item.client_name.to_lowercase().contains(&self.search)
                || appointment
                    .services
                    .iter()
                    .any(|service| service.name.to_lowercase().contains(&self.search)))
    }
}

pub fn scheduled_value<'a>(
    items: impl IntoIterator<Item = &'a CalendarItem>,
) -> BTreeMap<&'a str, i64> {
    let mut totals = BTreeMap::new();
    for item in items {
        if item.appointment.status != AppointmentStatus::Cancelled {
            for service in &item.appointment.services {
                *totals.entry(service.currency.as_str()).or_default() += service.price_cents;
            }
        }
    }
    totals
}

#[derive(Debug, Clone, PartialEq)]
pub struct StaffColumn {
    pub staff: Staff,
    pub items: Vec<CalendarItem>,
    pub blocks: Vec<CalendarBlock>,
    pub working: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalendarBlock {
    pub time_off: TimeOff,
    pub pending: bool,
}

impl CalendarBlock {
    pub fn interval_within(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
        let start = self.time_off.starts_at.max(from);
        let end = self.time_off.ends_at.min(to);
        (start < end).then_some((start, end))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DayView {
    pub date: NaiveDate,
    pub timezone: String,
    pub columns: Vec<StaffColumn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncSummary {
    pub pending: usize,
    pub conflicts: usize,
    pub cursor: i64,
}

/// The salon's timezone (UTC until the first pull brings the settings).
pub fn salon_tz(store: &Store) -> Result<Tz> {
    Ok(store
        .salon_settings()?
        .and_then(|s| s.timezone.parse::<Tz>().ok())
        .unwrap_or(Tz::UTC))
}

fn local_midnight(tz: Tz, date: NaiveDate) -> DateTime<Utc> {
    let midnight = date.and_hms_opt(0, 0, 0).expect("valid time");
    tz.from_local_datetime(&midnight)
        .earliest()
        .or_else(|| GapInfo::new(&midnight, &tz).and_then(|gap| gap.end))
        .map_or_else(|| midnight.and_utc(), |instant| instant.with_timezone(&Utc))
}

/// `[start, end)` of a local calendar day in UTC.
pub fn local_day_range(tz: Tz, date: NaiveDate) -> (DateTime<Utc>, DateTime<Utc>) {
    let next = date.succ_opt().unwrap_or(date);
    (local_midnight(tz, date), local_midnight(tz, next))
}

fn parse_instant(v: &Value) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key)?.as_str().map(str::to_owned)
}

#[derive(Default)]
struct AppointmentProjection {
    pending: HashSet<String>,
    stale: HashSet<String>,
}

/// Applies the outbox, in order, only to the appointment versions the edits target.
fn overlay(
    store: &Store,
    map: &mut HashMap<String, Appointment>,
    client_names: &mut HashMap<String, String>,
) -> Result<AppointmentProjection> {
    overlay_calendar_outbox(store, map, client_names, store.calendar_outbox()?)
}

fn overlay_calendar_outbox(
    store: &Store,
    map: &mut HashMap<String, Appointment>,
    client_names: &mut HashMap<String, String>,
    outbox: Vec<OutboxEntry>,
) -> Result<AppointmentProjection> {
    let mut projection = AppointmentProjection::default();
    if outbox.is_empty() {
        return Ok(projection);
    }
    let services: HashMap<String, Service> = if outbox
        .iter()
        .any(|entry| entry.kind == "appointment.create")
    {
        store
            .services()?
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect()
    } else {
        HashMap::new()
    };
    for e in &outbox {
        if e.kind.starts_with("appointment.")
            && !map.contains_key(&e.entity_id)
            && let Some(a) = store.appointment(&e.entity_id)?
        {
            map.insert(a.id.clone(), a);
        }
    }
    for e in outbox {
        let p = &e.payload;
        if e.kind.starts_with("appointment.") {
            if projection.stale.contains(&e.entity_id) {
                continue;
            }
            let current = map.get(&e.entity_id);
            let matches_reviewed_version = if e.kind == "appointment.create" {
                current.is_none()
            } else {
                current
                    .is_some_and(|appointment| p["version"].as_i64() == Some(appointment.version))
            };
            if !matches_reviewed_version {
                // A successor's predicted version can equal an unrelated Cloud revision.
                projection.stale.insert(e.entity_id);
                continue;
            }
        }
        let stamp = DateTime::parse_from_rfc3339(&e.created_at)
            .map(|d| d.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        match e.kind.as_str() {
            "appointment.create" => {
                let (Some(staff_id), Some(starts_at)) = (
                    str_of(p, "staffId"),
                    p.get("startsAt").and_then(parse_instant),
                ) else {
                    continue;
                };
                let catalog_picked: Vec<AppointmentService> = p
                    .get("serviceIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|id| services.get(id.as_str()?))
                    .map(|s| AppointmentService {
                        service_id: Some(s.id.clone()),
                        name: s.name.clone(),
                        duration_minutes: s.duration_minutes,
                        buffer_minutes: s.buffer_minutes,
                        price_cents: s.price_cents,
                        source_unpriced: false,
                        currency: s.currency.clone(),
                        processing: s.processing.clone(),
                    })
                    .collect();
                let picked: Vec<AppointmentService> = p
                    .get("_reviewedServices")
                    .and_then(|value| serde_json::from_value(value.clone()).ok())
                    .unwrap_or(catalog_picked);
                let block: i64 = picked
                    .iter()
                    .map(|s| s.duration_minutes + s.buffer_minutes)
                    .sum();
                let client_id = str_of(p, "clientId").unwrap_or_default();
                let client_name = match str_of(p, "_clientName") {
                    Some(name) => Some(name),
                    None => store.queued_client_display_name(&client_id)?,
                };
                map.insert(
                    e.entity_id.clone(),
                    Appointment {
                        id: e.entity_id.clone(),
                        visit_group_id: None,
                        itinerary_id: None,
                        combination_id: p.get("combination").and_then(|value| str_of(value, "id")),
                        combination_staff_ids: p
                            .get("_combinationStaffIds")
                            .and_then(|value| serde_json::from_value(value.clone()).ok()),
                        staff_id,
                        client_id,
                        client_name,
                        attendee: None,
                        home_visit: None,
                        deposit_status: None,
                        starts_at,
                        ends_at: starts_at + Duration::minutes(block),
                        status: AppointmentStatus::Booked,
                        work_windows: Some(service_work_windows(&picked)),
                        notes: str_of(p, "notes"),
                        version: 1,
                        services: picked,
                        resources: Vec::new(),
                        service_badges: Vec::new(),
                        billing_review_reasons: Vec::new(),
                        externally_settled: false,
                        external_balance: None,
                        imported_from_booksy: false,
                        booksy_unpaid_confirmed: false,
                        cancellation: None,
                        client_message: str_of(p, "clientMessage"),
                        group_booking_id: None,
                        approval_state: None,
                        approval_expires_at: None,
                        overbooked: p.get("overbook").and_then(Value::as_bool).unwrap_or(false),
                        created_at: stamp,
                        updated_at: stamp,
                    },
                );
                projection.pending.insert(e.entity_id);
            }
            crate::ops::APPOINTMENT_NOTES_KIND => {
                if let Some(a) = map.get_mut(&e.entity_id) {
                    if let Some(notes) = str_of(p, "notes") {
                        a.notes = Some(notes);
                        a.version += 1;
                        a.updated_at = stamp;
                        projection.pending.insert(e.entity_id);
                    } else {
                        projection.stale.insert(e.entity_id);
                    }
                }
            }
            "appointment.reschedule" => {
                if let Some(a) = map.get_mut(&e.entity_id) {
                    if let Some(start) = p.get("startsAt").and_then(parse_instant) {
                        let len = a.ends_at - a.starts_at;
                        a.starts_at = start;
                        a.ends_at = start + len;
                    }
                    if let Some(staff) = str_of(p, "staffId") {
                        a.staff_id = staff;
                    }
                    if let Some(n) = str_of(p, "notes") {
                        a.notes = Some(n);
                    }
                    a.version += 1;
                    a.updated_at = stamp;
                    projection.pending.insert(e.entity_id);
                }
            }
            "appointment.cancel" | "appointment.set_status" => {
                if let Some(a) = map.get_mut(&e.entity_id) {
                    a.status = match (e.kind.as_str(), str_of(p, "status").as_deref()) {
                        ("appointment.set_status", Some(s)) => {
                            if let Some(note) = str_of(p, "notes") {
                                a.notes = Some(note);
                            }
                            AppointmentStatus::parse(s).unwrap_or(a.status)
                        }
                        _ => {
                            let details = crate::ops::CancelDetails::from_payload(p);
                            if !details.is_empty() {
                                a.cancellation = Some(details.into_cancellation());
                            }
                            AppointmentStatus::Cancelled
                        }
                    };
                    a.version += 1;
                    a.updated_at = stamp;
                    projection.pending.insert(e.entity_id);
                }
            }
            "client.create" => {
                if let Some(name) = str_of(p, "name") {
                    client_names.insert(e.entity_id.clone(), name);
                }
            }
            "client.update" => {
                if let (Some(name), Some(slot)) =
                    (str_of(p, "name"), client_names.get_mut(&e.entity_id))
                {
                    *slot = name;
                }
            }
            _ => {}
        }
    }
    if let Some(scope) = store.get_meta("calendar_scope")?.filter(|s| s != "all") {
        map.retain(|_, appointment| appointment.staff_id == scope);
    }
    Ok(projection)
}

fn client_names(store: &Store) -> Result<HashMap<String, String>> {
    Ok(store
        .clients()?
        .into_iter()
        .map(|c| (c.id, c.name))
        .collect())
}

/// A queued profile that only stands for a visit booked without a client.
fn is_anonymous(payload: &serde_json::Value) -> bool {
    payload["anonymous"] == true
}

/// The name of a profile an appointment can be booked for right now (mirror plus queued), also when
/// it only stands for a visit without a client.
pub(crate) fn bookable_client_name(store: &Store, id: &str) -> Result<Option<String>> {
    let mut names = client_names(store)?;
    overlay(store, &mut HashMap::new(), &mut names)?;
    let merged = store
        .clients()?
        .iter()
        .any(|client| client.id == id && client.merged_into_id.is_some());
    Ok(names.remove(id).filter(|_| !merged))
}

/// Ids and display names of every client to choose from right now (mirror plus queued).
pub fn known_clients(store: &Store) -> Result<Vec<(String, String)>> {
    let mut names = client_names(store)?;
    overlay(store, &mut HashMap::new(), &mut names)?;
    for hidden in store
        .clients()?
        .into_iter()
        .filter(|c| c.merged_into_id.is_some() || c.anonymous)
    {
        names.remove(&hidden.id);
    }
    for entry in store.calendar_outbox()? {
        if entry.kind == "client.create" && is_anonymous(&entry.payload) {
            names.remove(&entry.entity_id);
        }
    }
    let mut v: Vec<_> = names.into_iter().collect();
    v.sort_by(|a, b| {
        a.1.to_lowercase()
            .cmp(&b.1.to_lowercase())
            .then(a.0.cmp(&b.0))
    });
    Ok(v)
}

// Keep in sync with CLIENT_IDENTITY_MAX_PROFILES in the shared client-merge contract.
const CLIENT_IDENTITY_MAX_PROFILES: usize = 20;

#[derive(Default)]
pub struct ClientDirectory {
    pub clients: Vec<Client>,
    aliases: HashMap<String, Vec<Client>>,
}

impl ClientDirectory {
    pub fn find(&self, id: &str) -> Option<&Client> {
        self.clients.iter().find(|client| client.id == id)
    }
}

/// The directory uses the same replica as booking and displays unsynced contact edits.
pub fn directory_clients(store: &Store) -> Result<ClientDirectory> {
    if !store.client_directory_enabled()? {
        return Ok(ClientDirectory::default());
    }
    let (active, historical): (Vec<_>, Vec<_>) = store
        .clients()?
        .into_iter()
        .filter(|client| !client.anonymous)
        .partition(|client| client.merged_into_id.is_none());
    let mut clients: HashMap<_, _> = active
        .into_iter()
        .map(|client| (client.id.clone(), client))
        .collect();
    let parents: HashMap<_, _> = historical
        .iter()
        .filter_map(|client| Some((client.id.as_str(), client.merged_into_id.as_deref()?)))
        .collect();
    let roots: Vec<_> = historical
        .iter()
        .map(|alias| {
            let mut id = alias.id.as_str();
            for _ in 0..CLIENT_IDENTITY_MAX_PROFILES {
                match parents.get(id) {
                    Some(parent) => id = parent,
                    None => return clients.contains_key(id).then(|| id.to_owned()),
                }
            }
            None
        })
        .collect();
    let mut aliases: HashMap<String, Vec<Client>> = HashMap::new();
    for (alias, root) in historical.into_iter().zip(roots) {
        if let Some(root) = root {
            aliases.entry(root).or_default().push(alias);
        }
    }
    for entry in store.calendar_outbox()? {
        let payload = &entry.payload;
        match entry.kind.as_str() {
            "client.create" if !is_anonymous(payload) => {
                if let (Some(name), Some(at)) = (
                    str_of(payload, "name"),
                    DateTime::parse_from_rfc3339(&entry.created_at).ok(),
                ) {
                    clients.entry(entry.entity_id.clone()).or_insert(Client {
                        id: entry.entity_id,
                        merged_into_id: None,
                        name,
                        phone: str_of(payload, "phone"),
                        email: str_of(payload, "email"),
                        email_editable: false,
                        notes: str_of(payload, "notes"),
                        controls_version: None,
                        group_names: Some(Vec::new()),
                        anonymous: false,
                        created_at: at.with_timezone(&Utc),
                        updated_at: at.with_timezone(&Utc),
                    });
                }
            }
            "client.update" => {
                if let Some(client) = clients.get_mut(&entry.entity_id) {
                    if let Some(name) = str_of(payload, "name") {
                        client.name = name;
                    }
                    if payload.get("phone").is_some() {
                        client.phone = str_of(payload, "phone");
                    }
                    if let Some(email) = payload.pointer("/emailChange/email") {
                        client.email = email.as_str().map(str::to_owned);
                    }
                    if payload.get("notes").is_some() {
                        client.notes = str_of(payload, "notes");
                    }
                }
            }
            _ => {}
        }
    }
    let mut clients: Vec<_> = clients.into_values().collect();
    clients.sort_by_cached_key(|client| (client.name.to_lowercase(), client.id.clone()));
    Ok(ClientDirectory { clients, aliases })
}

/// Group counts are usable once the server has supplied groups for every visible profile.
pub fn directory_groups(clients: &[Client]) -> Option<BTreeMap<&str, usize>> {
    let mut groups = BTreeMap::new();
    for client in clients {
        for name in client.group_names.as_deref()? {
            *groups.entry(name.as_str()).or_default() += 1;
        }
    }
    Some(groups)
}

/// Lowercase and drop Spanish and other Latin accents, so typing `maria` finds `María` and
/// `nunez` finds `Núñez`, as reception staff type quickly and often without accents.
pub fn fold_search(value: &str) -> String {
    value
        .chars()
        .flat_map(char::to_lowercase)
        .map(|ch| match ch {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            other => other,
        })
        .collect()
}

pub fn matches_booking_service(name: &str, category: Option<&str>, query: &str) -> bool {
    let text = fold_search(&format!("{} {name}", category.unwrap_or_default()));
    fold_search(query)
        .split_whitespace()
        .all(|word| text.contains(word))
}

/// Elapsed minutes to client checkout and calendar release, in booking order.
pub fn visit_end_minutes(services: impl IntoIterator<Item = (i64, i64)>) -> Option<(i64, i64)> {
    let mut result = None;
    let mut elapsed = 0;
    for (duration, cleanup) in services {
        let checkout = elapsed + duration;
        elapsed = checkout + cleanup;
        result = Some((checkout, elapsed));
    }
    result
}

/// The text a booking search looks through for one client: name, email and phone digits.
pub fn client_search_key(name: &str, phone: Option<&str>, email: Option<&str>) -> String {
    let digits: String = phone
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    format!(
        "{}\u{1f}{}\u{1f}{digits}",
        fold_search(name),
        fold_search(email.unwrap_or_default())
    )
}

/// Matches a typed query against [`client_search_key`]. A query made of phone characters
/// (`+34 600-12`) is compared by its digits, so spacing and prefixes do not matter.
pub fn client_search_matches(key: &str, query: &str) -> bool {
    let query = fold_search(query.trim());
    if query.is_empty() {
        return true;
    }
    let digits: String = query.chars().filter(char::is_ascii_digit).collect();
    let phone_like = digits.len() >= 3
        && query
            .strip_prefix('+')
            .unwrap_or(&query)
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch.is_whitespace() || "-().".contains(ch));
    let phone = key.rsplit('\u{1f}').next().unwrap_or_default();
    key.contains(&query) || (phone_like && phone.contains(&digits))
}

pub fn search_directory<'a>(
    directory: &'a ClientDirectory,
    query: &str,
    group: Option<&str>,
) -> Vec<&'a Client> {
    let query = fold_search(query.trim());
    let digits: String = query.chars().filter(char::is_ascii_digit).collect();
    let phone_query = !digits.is_empty()
        && query
            .strip_prefix('+')
            .unwrap_or(&query)
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch.is_whitespace() || "-().".contains(ch));
    let matches_contact = |client: &Client, match_by_digits| {
        fold_search(&client.name).contains(&query)
            || client
                .email
                .as_ref()
                .is_some_and(|email| fold_search(email).contains(&query))
            || client.phone.as_ref().is_some_and(|phone| {
                phone.contains(&query)
                    || (match_by_digits
                        && phone
                            .chars()
                            .filter(char::is_ascii_digit)
                            .collect::<String>()
                            .contains(&digits))
            })
    };
    directory
        .clients
        .iter()
        .filter(|client| {
            let groups = client.group_names.as_deref().unwrap_or_default();
            if group.is_some_and(|group| !groups.iter().any(|name| name == group)) {
                return false;
            }
            query.is_empty()
                || matches_contact(client, phone_query)
                || groups.iter().any(|name| fold_search(name).contains(&query))
                || directory.aliases.get(&client.id).is_some_and(|aliases| {
                    aliases
                        .iter()
                        .any(|alias| matches_contact(alias, phone_query && digits.len() >= 3))
                })
        })
        .collect()
}

/// An appointment as the user should see it now: mirror state with pending edits applied.
pub fn effective_appointment(store: &Store, id: &str) -> Result<Option<Appointment>> {
    Ok(appointment_view(store, id)?.appointment)
}

#[derive(Default)]
pub struct AppointmentView {
    pub appointment: Option<Appointment>,
    pub stale_edits: bool,
}

pub fn appointment_view(store: &Store, id: &str) -> Result<AppointmentView> {
    let mut map = HashMap::new();
    if let Some(a) = store.appointment(id)? {
        map.insert(a.id.clone(), a);
    }
    let projection = overlay(store, &mut map, &mut HashMap::new())?;
    Ok(AppointmentView {
        appointment: map.remove(id),
        stale_edits: projection.stale.contains(id),
    })
}

/// Other parts of the same visit from the current account's mirror, including local moves.
pub fn related_visit_appointments(
    store: &Store,
    current: &Appointment,
) -> Result<Vec<Appointment>> {
    let native = current.itinerary_id.is_some();
    let Some(group_id) = current
        .itinerary_id
        .as_ref()
        .or(current.visit_group_id.as_ref())
    else {
        return Ok(Vec::new());
    };
    store.read_snapshot(|store| {
        let scope = store.get_meta("calendar_scope")?;
        let in_scope = |appointment: &Appointment| {
            scope
                .as_deref()
                .is_none_or(|staff| staff == "all" || staff == appointment.staff_id)
        };
        let mut group: HashMap<_, _> = store
            .appointments_in_visit_group(group_id, &current.client_id, native)?
            .into_iter()
            .filter(|a| a.id != current.id && in_scope(a))
            .map(|a| (a.id.clone(), a))
            .collect();
        if group.is_empty() {
            return Ok(Vec::new());
        }
        let pending = store
            .calendar_outbox()?
            .into_iter()
            .filter(|entry| group.contains_key(&entry.entity_id))
            .collect();
        overlay_calendar_outbox(store, &mut group, &mut HashMap::new(), pending)?;
        let mut related: Vec<_> = group
            .into_values()
            .filter(|a| {
                a.client_id == current.client_id
                    && (if native {
                        a.itinerary_id.as_ref()
                    } else {
                        a.visit_group_id.as_ref()
                    }) == Some(group_id)
                    && in_scope(a)
            })
            .collect();
        related.sort_by(|a, b| (a.starts_at, &a.id).cmp(&(b.starts_at, &b.id)));
        Ok(related)
    })
}

pub(crate) fn effective_appointments_between(
    store: &Store,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> Result<Vec<Appointment>> {
    let mut map = store
        .appointments_between(from.timestamp_millis(), to.timestamp_millis())?
        .into_iter()
        .map(|a| (a.id.clone(), a))
        .collect();
    overlay(store, &mut map, &mut HashMap::new())?;
    Ok(map
        .into_values()
        .filter(|a| {
            a.status != AppointmentStatus::Cancelled && a.starts_at < to && a.ends_at > from
        })
        .collect())
}

/// Keep local edits visible while the mirror catches up to the server's receipt.
pub fn effective_time_off(
    store: &Store,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> Result<Vec<CalendarBlock>> {
    let mut blocks: HashMap<_, _> = store
        .time_off_between(from.timestamp_millis(), to.timestamp_millis())?
        .into_iter()
        .map(|row| {
            (
                row.id.clone(),
                CalendarBlock {
                    time_off: row,
                    pending: false,
                },
            )
        })
        .collect();
    let mut unavailable = HashSet::new();
    for entry in store.calendar_outbox()? {
        let p = &entry.payload;
        match entry.kind.as_str() {
            "time_off.create" => {
                if let (Some(staff_id), Some(starts_at), Some(ends_at), Ok(updated_at)) = (
                    str_of(p, "staffId"),
                    p.get("startsAt").and_then(parse_instant),
                    p.get("endsAt").and_then(parse_instant),
                    entry.created_at.parse::<DateTime<Utc>>(),
                ) {
                    blocks.insert(
                        entry.entity_id.clone(),
                        CalendarBlock {
                            time_off: TimeOff {
                                id: entry.entity_id,
                                staff_id,
                                starts_at,
                                ends_at,
                                reason: str_of(p, "reason"),
                                updated_at,
                                external: false,
                            },
                            pending: true,
                        },
                    );
                }
            }
            "time_off.update" | "time_off.delete" => {
                if unavailable.contains(&entry.entity_id) {
                    continue;
                }
                let mut row = match blocks.get(&entry.entity_id) {
                    Some(existing) => existing.time_off.clone(),
                    None => match store.time_off(&entry.entity_id)? {
                        Some(current) => current,
                        None => continue,
                    },
                };
                let expected = p.get("expectedUpdatedAt").and_then(parse_instant);
                if expected.is_some_and(|version| version != row.updated_at) {
                    continue;
                }
                if entry.kind == "time_off.delete" {
                    blocks.remove(&entry.entity_id);
                    unavailable.insert(entry.entity_id);
                    continue;
                }
                if let Ok(updated_at) = entry.created_at.parse() {
                    if let Some(start) = p.get("startsAt").and_then(parse_instant) {
                        row.starts_at = start;
                    }
                    if let Some(end) = p.get("endsAt").and_then(parse_instant) {
                        row.ends_at = end;
                    }
                    if p.get("reason").is_some() {
                        row.reason = str_of(p, "reason");
                    }
                    row.updated_at = updated_at;
                    blocks.insert(
                        entry.entity_id,
                        CalendarBlock {
                            time_off: row,
                            pending: true,
                        },
                    );
                }
            }
            _ => {}
        }
    }
    let scope = store.get_meta("calendar_scope")?;
    let mut rows: Vec<_> = blocks
        .into_values()
        .filter(|b| {
            b.time_off.starts_at < to
                && b.time_off.ends_at > from
                && scope
                    .as_deref()
                    .is_none_or(|staff| staff == "all" || staff == b.time_off.staff_id)
        })
        .collect();
    rows.sort_by(|a, b| {
        a.time_off
            .starts_at
            .cmp(&b.time_off.starts_at)
            .then(a.time_off.id.cmp(&b.time_off.id))
    });
    Ok(rows)
}

pub fn day_view(store: &Store, date: NaiveDate) -> Result<DayView> {
    let mut days = calendar_period(store, date, 1, false)?;
    Ok(days.remove(0))
}

/// Seven consecutive days starting at `first_day`.
pub fn week_view(store: &Store, first_day: NaiveDate) -> Result<Vec<DayView>> {
    calendar_period(store, first_day, 7, false)
}

/// Chronological days for the month and list views, including cancelled appointments.
pub fn overview_days(store: &Store, first_day: NaiveDate, days: u32) -> Result<Vec<DayView>> {
    calendar_period(store, first_day, days, true)
}

/// A full roster week with the same appointment, absence and schedule boundaries as the team desk.
pub fn team_calendar_week(store: &Store, first_day: NaiveDate) -> Result<Vec<DayView>> {
    store.read_snapshot(|store| {
        let end = first_day
            .checked_add_signed(Duration::days(7))
            .ok_or_else(|| CoreError::Invalid("Invalid calendar week".into()))?;
        let schedule = crate::team_shifts::ScheduleRanges::load(store, first_day, end)?;
        let scope = store.get_meta("calendar_scope")?;
        let mut week = overview_days(store, first_day, 7)?;
        for day in &mut week {
            day.columns.retain(|column| {
                scope
                    .as_deref()
                    .is_none_or(|scope| scope == "all" || column.staff.id == scope)
            });
            for column in &mut day.columns {
                let (_, ranges) = schedule.for_day(&column.staff.id, day.date);
                column.working = Some(!ranges.is_empty());
            }
        }
        Ok(week)
    })
}

fn calendar_period(
    store: &Store,
    first_day: NaiveDate,
    days: u32,
    include_cancelled: bool,
) -> Result<Vec<DayView>> {
    if days == 0 {
        return Ok(Vec::new());
    }
    let tz = salon_tz(store)?;
    if days > 42 {
        return Err(CoreError::Invalid("Calendar period exceeds 42 days".into()));
    }
    let dates: Vec<_> = (0..days)
        .map(|offset| first_day.checked_add_signed(Duration::days(i64::from(offset))))
        .collect::<Option<_>>()
        .ok_or_else(|| CoreError::Invalid("Invalid calendar period".into()))?;
    let bounds: Vec<_> = dates
        .iter()
        .map(|date| local_day_range(tz, *date))
        .collect();
    let from = bounds[0].0;
    let to = bounds[bounds.len() - 1].1;
    let mut appointments: HashMap<String, Appointment> = store
        .appointments_between(from.timestamp_millis(), to.timestamp_millis())?
        .into_iter()
        .map(|appointment| (appointment.id.clone(), appointment))
        .collect();
    let mut names = client_names(store)?;
    let projection = overlay(store, &mut appointments, &mut names)?;
    let conflicts = store.conflicted_appointment_ids()?;
    let mut appointments: Vec<_> = appointments
        .into_values()
        .filter(|appointment| {
            (include_cancelled || appointment.status != AppointmentStatus::Cancelled)
                && appointment.starts_at < to
                && appointment.ends_at > from
        })
        .collect();
    appointments.sort_by(|a, b| a.starts_at.cmp(&b.starts_at).then(a.id.cmp(&b.id)));

    let staff = store.staff()?;
    let column_index: HashMap<_, _> = staff
        .iter()
        .enumerate()
        .map(|(index, staff)| (staff.id.as_str(), index))
        .collect();
    let empty_columns: Vec<_> = staff
        .iter()
        .cloned()
        .map(|staff| StaffColumn {
            staff,
            items: Vec::new(),
            blocks: Vec::new(),
            working: None,
        })
        .collect();
    let mut views: Vec<_> = dates
        .into_iter()
        .map(|date| DayView {
            date,
            timezone: tz.name().to_owned(),
            columns: empty_columns.clone(),
        })
        .collect();

    for appointment in appointments {
        let Some(&column) = column_index.get(appointment.staff_id.as_str()) else {
            continue;
        };
        let start = appointment.starts_at;
        let end = appointment.ends_at;
        let item = CalendarItem {
            client_name: names
                .get(&appointment.client_id)
                .cloned()
                .or_else(|| appointment.client_name.clone())
                .unwrap_or_else(|| "Unknown client".into()),
            pending: projection.pending.contains(&appointment.id),
            conflict: conflicts.contains(&appointment.id),
            appointment,
        };
        let first = bounds.partition_point(|(_, day_end)| *day_end <= start);
        let last = bounds.partition_point(|(day_start, _)| *day_start < end);
        for view in &mut views[first..last.max(first)] {
            view.columns[column].items.push(item.clone());
        }
    }
    for block in effective_time_off(store, from, to)? {
        let Some(&column) = column_index.get(block.time_off.staff_id.as_str()) else {
            continue;
        };
        let first = bounds.partition_point(|(_, day_end)| *day_end <= block.time_off.starts_at);
        let last = bounds.partition_point(|(day_start, _)| *day_start < block.time_off.ends_at);
        for view in &mut views[first..last.max(first)] {
            view.columns[column].blocks.push(block.clone());
        }
    }
    Ok(views)
}

pub fn sync_summary(store: &Store) -> Result<SyncSummary> {
    Ok(SyncSummary {
        pending: store.outbox_len()?,
        conflicts: store.conflicts()?.len(),
        cursor: store.cursor()?,
    })
}

#[cfg(test)]
mod client_search_tests {
    use super::*;

    #[test]
    fn booking_search_ignores_accents_and_finds_phone_and_email() {
        let key = client_search_key(
            "María Núñez",
            Some("+34 600 12 34 56"),
            Some("Maria.Nunez@Example.com"),
        );
        assert!(client_search_matches(&key, "maria"));
        assert!(client_search_matches(&key, "NUNEZ"));
        assert!(client_search_matches(&key, "núñez"));
        assert!(client_search_matches(&key, "maria.nunez@"));
        assert!(client_search_matches(&key, "600 123"));
        assert!(client_search_matches(&key, "+34600"));
        assert!(client_search_matches(&key, "  "));
        assert!(!client_search_matches(&key, "lucia"));
        assert!(!client_search_matches(&key, "999"));
        assert!(!client_search_matches(
            &client_search_key("Ana", None, None),
            "12"
        ));
    }

    #[test]
    fn booking_preview_includes_intermediate_cleanup() {
        assert_eq!(visit_end_minutes([(45, 15), (90, 10)]), Some((150, 160)));
        assert_eq!(visit_end_minutes([(30, 0)]), Some((30, 30)));
        assert_eq!(visit_end_minutes([]), None);
    }
    #[test]
    fn booking_search_combines_category_and_name() {
        assert!(matches_booking_service(
            "Manicura",
            Some("Uñas"),
            "unas mani"
        ));
        assert!(!matches_booking_service("Manicura", None, "unas mani"));
    }
}
