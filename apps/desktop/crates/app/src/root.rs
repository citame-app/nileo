//! The application view: login, the day calendar, the booking and detail dialogs and the
//! conflict review. All state transitions go through `sob_core` (store, ops, runner); this file
//! only renders and forwards user intent.

use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, Duration as Span, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use gpui::prelude::*;
use gpui::{
    App, ClickEvent, Context, ElementId, Entity, FontWeight, IntoElement, Render, SharedString,
    Stateful, Subscription, Window, div, px, relative,
};
use sob_core::auth::{AuthError, Session, TokenStore};
use sob_core::calendar::{self, CalendarItem, DayView, SyncSummary};
use sob_core::error::CoreError;
use sob_core::i18n::{self, Key, Locale};
use sob_core::model::*;
use sob_core::ops::{self, NewAppointment, Resolution};
use sob_core::runner::{Connectivity, SyncStatus, Wake};

use crate::config::Config;
use crate::field::{FieldEvent, TextField};
use crate::services::Services;
use crate::theme;
use crate::ui;

mod account_roles;
mod agenda_filters;
mod annotations;
mod app_logo;
mod appointment_badges;
mod appointment_notes;
mod backups;
mod benefit_plans;
mod billing;
mod blocks;
mod booking_intake;
mod booking_policy;
mod calendar_date;
mod calendar_overview;
mod calendar_shortcuts;
mod centres;
mod commissions;
mod offline_payments;
mod resource_calendar;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod updater;
mod visit_booking;
mod visit_group;
mod visit_payment;
use calendar_overview::CalendarMode;
mod cash;
mod checkout;
mod client_care;
mod combination_booking;
mod combinations;
mod command_palette;
mod connection;
mod deposit_context;
mod desk_lock;
mod directory;
mod email_delivery;
mod form_admin;
mod gift_cards;
mod group_booking;
mod inbox;
mod intake_editor;
mod intake_live;
mod intake_record;
mod inventory;
mod loyalty;
mod marketing;
mod notices;
mod operations;
mod reports;
mod resource_pools;
mod resource_requirements;
mod review_moderation;
mod reviews;
mod salon_configuration;
mod scrollbar;
mod service_assignments;
mod service_catalog;
mod settlement;
mod shell;
mod theme_picker;
use settlement::SettlementMode;
mod messages;
mod slots;
mod staff_access;
mod staff_portraits;
mod start_fields;
mod team_calendar;
mod team_shifts;
mod time_clock;
mod transactions;
mod unpaid;
mod waitlist;
mod walk_in;
mod whatsapp;
mod workspaces;

thread_local! {
    /// Set from the saved calendar preferences; the UI runs on one thread.
    static COMPACT_ROWS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Height of one hour in the time grid, per the chosen row density.
fn hour_px() -> f32 {
    if COMPACT_ROWS.with(std::cell::Cell::get) {
        40.0
    } else {
        60.0
    }
}

fn set_compact_rows(compact: bool) {
    COMPACT_ROWS.with(|cell| cell.set(compact));
}
const GUTTER_PX: f32 = 56.0;
/// Height of the calendar's column headings (professional or day).
const HEAD_PX: f32 = 52.0;

fn prompt_csv_export(
    filename: &str,
    still_allowed: impl FnOnce(&Root) -> bool + 'static,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()> + Send + 'static,
    finish: impl FnOnce(&mut Root, Option<Key>, &mut Context<Root>) + 'static,
    cx: &mut Context<Root>,
) {
    let directory = std::env::home_dir().unwrap_or_else(|| std::path::PathBuf::from("/"));
    let picker = cx.prompt_for_new_path(&directory, Some(filename));
    cx.spawn(async move |root, cx| {
        let notice = match picker.await {
            Ok(Ok(Some(_)))
                if !root
                    .update(cx, |root, _| still_allowed(root))
                    .unwrap_or(false) =>
            {
                Some(Key::ReportExportChanged)
            }
            Ok(Ok(Some(path))) => {
                let result = cx
                    .background_executor()
                    .spawn(async move { sob_core::csv_file::save(&path, write) })
                    .await;
                Some(if result.is_ok() {
                    Key::ReportExported
                } else {
                    Key::ReportExportFailed
                })
            }
            Ok(Ok(None)) => None,
            _ => Some(Key::ReportExportFailed),
        };
        let _ = root.update(cx, |root, cx| finish(root, notice, cx));
    })
    .detach();
}

fn salon_local_instant(tz: Tz, date: NaiveDate, minutes: i64) -> Option<DateTime<Utc>> {
    let day = date.checked_add_signed(Span::days(minutes.div_euclid(1440)))?;
    let minute = minutes.rem_euclid(1440) as u32;
    let wall = day.and_hms_opt(minute / 60, minute % 60, 0)?;
    tz.from_local_datetime(&wall)
        .single()
        .map(|time| time.to_utc())
}

fn step_appointment_time(tz: Tz, start: DateTime<Utc>, minutes: i64) -> Option<DateTime<Utc>> {
    let local = start.with_timezone(&tz);
    let day = chrono::Days::new(1);
    match minutes {
        -1440 => local.checked_sub_days(day).map(|time| time.to_utc()),
        1440 => local.checked_add_days(day).map(|time| time.to_utc()),
        _ => start.checked_add_signed(Span::minutes(minutes)),
    }
}

/// Today the form starts at the next quarter hour, so a same-day booking needs no stepping from
/// the morning; other days start at 10:00.
fn default_booking_minutes(now: DateTime<Tz>, date: NaiveDate) -> i64 {
    if now.date_naive() != date {
        return 10 * 60;
    }
    let minutes = now.hour() * 60 + now.minute();
    i64::from((minutes.div_ceil(15) * 15).min(23 * 60 + 45))
}

fn requested_attendance(conflict: &Conflict) -> Option<Key> {
    match ops::AppointmentConflictAction::requested(conflict) {
        Some(ops::AppointmentConflictAction::Outcome(AppointmentStatus::Completed)) => {
            Some(Key::MarkCompleted)
        }
        Some(ops::AppointmentConflictAction::Outcome(AppointmentStatus::NoShow)) => {
            Some(Key::MarkNoShow)
        }
        _ => None,
    }
}

fn conflict_requested_start(conflict: &Conflict) -> Option<DateTime<Utc>> {
    conflict.payload.get("startsAt")?.as_str()?.parse().ok()
}

fn appointment_bounds(item: &CalendarItem, day: NaiveDate, tz: Tz) -> (f32, f32) {
    let appointment = &item.appointment;
    let wall_minute = |instant: DateTime<Utc>| {
        let local = instant.with_timezone(&tz);
        match local.date_naive().cmp(&day) {
            std::cmp::Ordering::Less => 0,
            std::cmp::Ordering::Greater => 1440,
            std::cmp::Ordering::Equal => local.hour() * 60 + local.minute(),
        }
    };
    let from = wall_minute(appointment.starts_at);
    let to = wall_minute(appointment.ends_at);
    let start = from as f32 * hour_px() / 60.;
    let height = (to.saturating_sub(from) as f32 * hour_px() / 60. - 2.).max(22.);
    (start, start + height)
}

fn appointment_lanes(bounds: &[(f32, f32)]) -> Vec<(usize, usize)> {
    let mut placement = Vec::with_capacity(bounds.len());
    let mut lane_ends = Vec::new();
    let mut component_start = 0;
    let mut indices: Vec<_> = (0..bounds.len()).collect();
    indices.sort_by(|&left, &right| bounds[left].0.total_cmp(&bounds[right].0));
    for &index in &indices {
        let (start, end) = bounds[index];
        if lane_ends
            .iter()
            .all(|&occupied_until| occupied_until <= start)
        {
            for (_, count) in &mut placement[component_start..] {
                *count = lane_ends.len();
            }
            component_start = placement.len();
            lane_ends.clear();
        }
        let lane = lane_ends
            .iter()
            .position(|&occupied_until| occupied_until <= start)
            .unwrap_or(lane_ends.len());
        if lane == lane_ends.len() {
            lane_ends.push(end);
        } else {
            lane_ends[lane] = end;
        }
        placement.push((lane, 1));
    }
    for (_, count) in &mut placement[component_start..] {
        *count = lane_ends.len();
    }
    let mut lanes = vec![(0, 1); bounds.len()];
    for (index, lane) in indices.into_iter().zip(placement) {
        lanes[index] = lane;
    }
    lanes
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Primary,
    Ghost,
    Danger,
    /// No border or fill until hovered: secondary actions inside lists and grids.
    Quiet,
}

enum Screen {
    Login,
    Main,
}

struct LoginForm {
    browser_attempt: Option<Arc<AtomicBool>>,
    server: Entity<TextField>,
    server_editor: bool,
    server_error: Option<Key>,
    busy: bool,
    error: Option<Key>,
}

struct NewForm {
    date: NaiveDate,
    minutes: i64,
    start: start_fields::StartFields,
    checkout: Entity<TextField>,
    _checkout_sub: Subscription,
    checkout_basis: Option<(DateTime<Utc>, Vec<String>, String)>,
    selected_end: Option<i64>,
    staff_id: Option<String>,
    services: Vec<String>,
    selected_quotes: std::collections::BTreeMap<String, String>,
    combination: Option<combination_booking::BookingCombination>,
    client_id: Option<String>,
    /// Booked without a client: a walk-in who gives no details.
    no_client: bool,
    client_search: Entity<TextField>,
    _client_search_sub: Subscription,
    service_search: Entity<TextField>,
    _service_search_sub: Subscription,
    service_scroll: gpui::ScrollHandle,
    new_client: Entity<TextField>,
    new_client_phone: Entity<TextField>,
    notes: Entity<TextField>,
    client_message: Entity<TextField>,
    recurrence: Option<sob_core::booking::Recurrence>,
    series_override: bool,
    visit_parts: Vec<sob_core::booking::visit::VisitPartSelection>,
    visit_quotes: std::collections::BTreeMap<String, String>,
    visit_review: Option<Box<visit_booking::VisitDesk>>,
    intake: Option<booking_intake::BookingReview>,
    error: Option<Key>,
    /// Staff confirmed "Reservar igualmente" after the slot was found taken.
    overbook: bool,
    /// Extra people booked at the same start (`POST /appointments/group`).
    group: Option<group_booking::GroupDraft>,
}

impl NewForm {
    fn editable_checkout(&self) -> bool {
        self.combination.is_none() && self.recurrence.is_none() && self.visit_parts.is_empty()
    }

    fn adjusted_minutes(&self, services: &[Service], tz: Tz, cx: &App) -> Result<Option<i64>, Key> {
        if !self.editable_checkout() || self.services.is_empty() {
            return Ok(None);
        }
        let Some((expected, ids, automatic)) = &self.checkout_basis else {
            return Ok(None);
        };
        let text = self.checkout.read(cx).text();
        if ids != &self.services || text == automatic {
            return Ok(None);
        }
        let clock = sob_core::dates::parse_clock(text).ok_or(Key::CheckoutInvalid)?;
        let instant = salon_local_instant(tz, expected.with_timezone(&tz).date_naive(), clock)
            .ok_or(Key::CheckoutInvalid)?;
        let last = services
            .iter()
            .find(|s| Some(&s.id) == ids.last())
            .ok_or(Key::ErrRefreshCatalog)?;
        let minutes = last.duration_minutes + (instant - *expected).num_minutes();
        if !(1..=1440).contains(&minutes)
            || last
                .processing
                .as_ref()
                .is_some_and(|p| minutes <= p.starts_after_minutes + p.minutes)
        {
            return Err(Key::CheckoutInvalid);
        }
        Ok(Some(minutes))
    }

    fn set_start(&mut self, date: NaiveDate, minutes: i64) {
        if (self.date, self.minutes) == (date, minutes) {
            return;
        }
        if let Some(selection) = &mut self.combination {
            if self.date == date {
                selection.selected_start = None;
            } else {
                selection.forget_slots();
            }
        }
        (self.date, self.minutes) = (date, minutes);
        self.selected_end = None;
        self.error = None;
    }
}

enum AppointmentReturn {
    TeamShifts(Box<team_shifts::Desk>),
    Unpaid(Box<unpaid::Desk>),
    Conflict {
        mutation_id: String,
        schedule: Option<ScheduleConflict>,
    },
}

struct ScheduleConflict {
    action: ops::AppointmentConflictAction,
    note: Option<String>,
    cancellation: ops::CancelDetails,
    keep_start: bool,
    keep_staff: bool,
}

struct CancelForm {
    reason: Option<CancellationReason>,
    note: Entity<TextField>,
}

struct DetailsCheckoutAccess {
    scope: String,
    deposit: bool,
}

struct Details {
    return_to: Option<AppointmentReturn>,
    id: String,
    reviewed: ops::ReviewedAppointment,
    start: DateTime<Utc>,
    start_fields: start_fields::StartFields,
    staff_id: String,
    confirm_cancel: bool,
    /// The reason and the message for the client, shown once cancelling is armed.
    cancel_form: Option<CancelForm>,
    /// A no-show can carry a fee and only managers can correct it, so it takes a second click.
    confirm_no_show: bool,
    error: Option<String>,
    price_review: Option<billing::PriceReview>,
    settlement_review: Option<settlement::SettlementReview>,
    checkout: Option<checkout::CheckoutReview>,
    checkout_access: Option<DetailsCheckoutAccess>,
    visit_payment: Option<visit_payment::Panel>,
    annotations: Option<annotations::Annotations>,
    note_draft: Option<appointment_notes::Draft>,
    deposit_outcome_block: Option<AttendanceProtectionBlock>,
    annotations_requested_version: Option<i64>,
    annotations_commerce_revision: i64,
    /// A payment being taken while Cloud is unreachable.
    offline_charge: Option<offline_payments::Charge>,
    /// The cancellation or no-show fee of a cancelled or missed appointment.
    fees: unpaid::fees::FeeDesk,
}

impl Details {
    fn set_start(&mut self, start: DateTime<Utc>) {
        if self.start == start {
            return;
        }
        self.start = start;
        if let Some(review) = self.schedule_conflict_mut() {
            review.keep_start = true;
        }
        self.error = None;
    }

    fn conflict_to_resolve(&self) -> Option<&str> {
        if let Some(AppointmentReturn::Conflict { mutation_id, .. }) = &self.return_to {
            Some(mutation_id)
        } else {
            None
        }
    }

    fn schedule_conflict(&self) -> Option<&ScheduleConflict> {
        match &self.return_to {
            Some(AppointmentReturn::Conflict { schedule, .. }) => schedule.as_ref(),
            _ => None,
        }
    }

    fn schedule_conflict_mut(&mut self) -> Option<&mut ScheduleConflict> {
        match &mut self.return_to {
            Some(AppointmentReturn::Conflict { schedule, .. }) => schedule.as_mut(),
            _ => None,
        }
    }
}

struct ConflictDraft {
    mutation_id: String,
    start: DateTime<Utc>,
    staff_id: String,
}

enum Overlay {
    None,
    Cloud(workspaces::CloudDesk),
    SalonConfiguration(Box<salon_configuration::Desk>),
    EmailDelivery(Box<email_delivery::Desk>),
    Marketing(Box<marketing::Desk>),
    Loyalty(Box<loyalty::Desk>),
    Whatsapp(Box<whatsapp::Desk>),
    BookingPolicy(Box<booking_policy::Desk>),
    IntakeForms(Box<form_admin::Desk>),
    New(Box<NewForm>),
    Slot(slots::SelectedSlot),
    Details(Box<Details>),
    Block(Box<blocks::BlockForm>),
    Blocks,
    Inbox(Box<inbox::Inbox>),
    Cash(cash::RegisterDesk),
    WalkIn(Box<walk_in::SaleDesk>),
    WalkInReceipt(checkout::CheckoutReview),
    GiftCards(Box<gift_cards::Desk>),
    SalesHistory(Box<transactions::History>),
    Unpaid(Box<unpaid::Desk>),
    Inventory(Box<inventory::Desk>),
    Reports(Box<reports::Desk>),
    Commissions(Box<commissions::Desk>),
    Operations(Box<operations::Desk>),
    CalendarDate(calendar_date::DatePicker),
    CalendarShortcuts,
    Backups(Box<backups::Desk>),
    OfflinePayments,
    TeamShifts(Box<team_shifts::Desk>),
    TimeClock(Box<time_clock::Desk>),
    Messages(Box<messages::Desk>),
    StaffPortraits(Box<staff_portraits::Desk>),
    StaffAccess(Box<staff_access::Desk>),
    AccountRoles(Box<account_roles::Desk>),
    ServiceAssignments(Box<service_assignments::Desk>),
    ServiceCatalog(Box<service_catalog::Desk>),
    ResourceRequirements(Box<resource_requirements::Desk>),
    ResourcePools(Box<resource_pools::Desk>),
    Combinations(Box<combinations::Desk>),
    Reviews(Box<reviews::Desk>),
    ReviewModeration(Box<review_moderation::Desk>),
    Waitlist(Box<waitlist::Desk>),
    Directory(Box<directory::Directory>),
    CommandPalette(Box<command_palette::Palette>),
    Themes(Box<theme_picker::Picker>),
    Plans(Box<benefit_plans::Desk>),
    Conflicts {
        editing: Option<ConflictDraft>,
        error: Option<String>,
    },
}

struct CalendarLayout {
    first: u32,
    last: u32,
    columns_width: f32,
    columns: Vec<CalendarColumnLayout>,
}

struct CalendarColumnLayout {
    item_indices: Vec<usize>,
    bounds: Vec<(f32, f32)>,
    lanes: Vec<(usize, usize)>,
    width: f32,
}

pub struct Root {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    update: updater::Update,
    svc: Services,
    locale: Locale,
    screen: Screen,
    login: LoginForm,
    disconnecting: bool,
    disconnect_failed: bool,
    /// The first click on Sign out asks for confirmation; a stray click must not lock the desk.
    sign_out_armed: bool,
    centre_menu: Option<centres::CentreMenu>,
    /// The content area from the last frame, so fixed-size dialogs never outgrow a small window.
    modal_viewport: gpui::Size<gpui::Pixels>,
    /// While a rail workspace renders, its dialog frame becomes a full page of this size.
    page_frame: std::cell::Cell<Option<gpui::Size<gpui::Pixels>>>,
    /// A field to focus on the next frame, for handlers that run without the window.
    /// The open screen was reached from Ajustes, so leaving it goes back there.
    return_to_settings: bool,
    pending_focus: Option<Entity<TextField>>,
    date: NaiveDate,
    calendar_now: DateTime<Utc>,
    tz: Tz,
    view: Option<DayView>,
    calendar_mode: CalendarMode,
    period_views: Vec<DayView>,
    overview_staff: BTreeSet<String>,
    overview_search: Entity<TextField>,
    overview_show_cancelled: bool,
    agenda_filter: sob_core::calendar_filters::AgendaFilter,
    agenda_filters_open: bool,
    calendar_preferences: sob_core::calendar_filters::CalendarPreferences,
    calendar_preferences_open: bool,
    calendar_resource: Option<(String, String)>,
    resource_calendar: resource_calendar::Desk,
    resource_access_denied: bool,
    calendar_resources: OnceCell<Vec<calendar_overview::ResourceOption>>,

    calendar_layout: OnceCell<CalendarLayout>,
    slot_drag: Option<slots::SlotDrag>,
    horizontal_scroll: scrollbar::Scrollbar,
    vertical_scroll: scrollbar::Scrollbar,
    /// The minute of the day the calendar scrolls to on its next frame.
    reveal_minute: std::cell::Cell<Option<u32>>,
    week_staff_id: String,
    week_layout: team_calendar::WeekLayout,
    week_working_only: bool,
    team_calendar_scroll: gpui::ScrollHandle,
    time_off_scope: String,
    calendar_scope: Option<String>,
    calendar_edits_allowed: bool,
    calendar_read_failed: bool,
    calendar_access_unreadable: bool,
    replica_generation: Option<String>,
    theme_override: Option<bool>,
    pending_local_today: bool,
    status: SyncStatus,
    summary: SyncSummary,
    conflicts: Vec<Conflict>,
    clients: Vec<(String, String)>,
    /// Folded name, email and phone digits per entry of `clients`, for the booking search.
    client_search_names: Vec<String>,
    /// Phone shown next to a matching client so two people with one name can be told apart.
    client_phones: HashMap<String, String>,
    staff: Vec<Staff>,
    report_staff_options: Vec<Staff>,
    services: Vec<Service>,
    booking_combinations: Vec<sob_core::combinations::ManagedCombination>,
    service_colors: HashMap<String, String>,
    focus: gpui::FocusHandle,
    shortcuts_close_focus: gpui::FocusHandle,
    overlay: Overlay,
    pending_loyalty: Option<loyalty::Pending>,
    pending_stamp: Option<loyalty::PendingStamp>,
    data_version: Option<i64>,
    notice_cursor: i64,
    notices: Vec<(CalendarNoticeKind, Appointment, Instant)>,
    inbox_generation: u64,
    calendar_badge: inbox::CalendarBadge,
    reward_badge: inbox::RewardBadge,
    waitlist_generation: u64,
    waitlist_count: sob_core::waitlist::WaitlistCount,
    review_generation: u64,
    desk: desk_lock::DeskLock,
    app_logo: app_logo::AppLogo,
    /// Payment methods, tips switch and receipt footer, as last read from the server.
    counter_setup: Arc<sob_core::billing::counter::CounterSetup>,
    _subs: Vec<Subscription>,
}

impl Root {
    pub fn new(config: Config, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = config.locale;
        checkout::use_decimal_comma(locale);
        let theme_override = match std::env::var("SOB_THEME").ok().as_deref() {
            Some("dark") => Some(true),
            Some("light") => Some(false),
            Some("system") => None,
            _ => config.saved_theme(),
        };
        let start_date = config.start_date;
        let start_view = config.start_view.clone();
        let calendar_preferences = config.saved_calendar_preferences();
        set_compact_rows(
            calendar_preferences.density == sob_core::calendar_filters::RowDensity::Compact,
        );
        let svc = Services::open(config).expect("open the local database");
        apply_saved_theme(&svc.store);
        let tz = calendar::salon_tz(&svc.store).unwrap_or(Tz::UTC);
        let pending_local_today =
            start_date.is_none() && svc.store.salon_settings().ok().flatten().is_none();
        let server = cx.new(|cx| TextField::new("https://nileo.example", false, cx));
        let server_editor = svc.config.needs_server_setup();
        let mut subs = vec![];
        subs.push(
            cx.subscribe(&server, |this: &mut Root, _, ev: &FieldEvent, cx| {
                if matches!(ev, FieldEvent::Submit) {
                    this.save_server(cx);
                }
            }),
        );
        let overview_search =
            cx.new(|cx| TextField::new(i18n::t(locale, Key::CalendarOverviewSearch), false, cx));
        subs.push(cx.observe(&overview_search, |_, _, cx| cx.notify()));
        let mut root = Self {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            update: updater::Update::Hidden,
            svc,
            locale,
            screen: Screen::Login,
            login: LoginForm {
                browser_attempt: None,
                server: server.clone(),
                server_editor,
                server_error: None,
                busy: false,
                error: None,
            },
            disconnecting: false,
            disconnect_failed: false,
            sign_out_armed: false,
            centre_menu: None,
            modal_viewport: gpui::size(px(1280.), px(800.)),
            page_frame: std::cell::Cell::new(None),
            return_to_settings: false,
            pending_focus: None,
            date: start_date.unwrap_or_else(|| Utc::now().with_timezone(&tz).date_naive()),
            calendar_now: Utc::now(),
            tz,
            view: None,
            calendar_mode: CalendarMode::Day,
            period_views: vec![],
            overview_staff: BTreeSet::new(),
            calendar_resource: None,
            resource_calendar: Default::default(),
            resource_access_denied: false,
            calendar_resources: OnceCell::new(),
            overview_search,
            overview_show_cancelled: false,
            agenda_filter: Default::default(),
            agenda_filters_open: false,
            calendar_preferences,
            calendar_preferences_open: false,
            calendar_layout: OnceCell::new(),
            slot_drag: None,
            horizontal_scroll: scrollbar::Scrollbar::default(),
            vertical_scroll: scrollbar::Scrollbar::default(),
            reveal_minute: std::cell::Cell::new(None),
            week_staff_id: String::new(),
            week_layout: team_calendar::WeekLayout::Timeline,
            week_working_only: false,
            team_calendar_scroll: gpui::ScrollHandle::new(),
            time_off_scope: String::new(),
            calendar_scope: None,
            calendar_edits_allowed: false,
            calendar_read_failed: false,
            calendar_access_unreadable: false,
            replica_generation: None,
            theme_override,
            pending_local_today,
            status: SyncStatus::default(),
            summary: SyncSummary::default(),
            conflicts: vec![],
            clients: vec![],
            client_search_names: vec![],
            client_phones: HashMap::new(),
            staff: vec![],
            report_staff_options: vec![],
            services: vec![],
            booking_combinations: vec![],
            service_colors: HashMap::new(),
            focus: cx.focus_handle(),
            shortcuts_close_focus: cx.focus_handle(),
            overlay: Overlay::None,
            pending_loyalty: None,
            pending_stamp: None,
            data_version: None,
            notice_cursor: 0,
            notices: vec![],
            inbox_generation: 0,
            calendar_badge: inbox::CalendarBadge::default(),
            reward_badge: inbox::RewardBadge::default(),
            waitlist_generation: 0,
            waitlist_count: Default::default(),
            review_generation: 0,
            desk: Default::default(),
            app_logo: Default::default(),
            counter_setup: Default::default(),
            _subs: subs,
        };
        if let Some(saved) = root.svc.load_saved_session() {
            root.login.server_editor = false;
            // Offline-first: a saved session opens the app at once; validity is checked in the
            // background and only a definite "no" signs the user out.
            root.enter_main(cx);
            root.validate_saved(saved, cx);
            root.open_start_view(start_view.as_deref(), window, cx);
        } else if server_editor {
            server.read(cx).handle().focus(window, cx);
        }
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(400))
                    .await;
                if this.update(cx, |this, cx| this.tick(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Self::watch_updates(cx);
        root
    }

    fn open_start_view(&mut self, view: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        match view {
            Some("team-week") => {
                self.week_layout = team_calendar::WeekLayout::Team;
                self.set_calendar_mode(CalendarMode::Week, cx);
            }
            Some("month") => self.set_calendar_mode(CalendarMode::Month, cx),
            Some("list") => self.set_calendar_mode(CalendarMode::List, cx),
            Some("resources") => self.set_calendar_mode(CalendarMode::Resources, cx),
            Some("new") => self.open_new(window, cx),
            Some("block") => self.open_block(None, self.date, cx),
            Some("reports") => self.open_reports(cx),
            Some("inventory") => self.open_inventory(cx),
            Some("directory") => self.open_directory(cx),
            Some("cash") => self.load_register(cx),
            Some("team-shifts") => self.open_team_shifts(cx),
            Some("messages") => self.open_messages(cx),
            Some("time-clock") => self.open_time_clock(cx),
            Some("inbox") => self.open_inbox(false, 1, cx),
            Some("time-off") => {
                self.overlay = Overlay::Blocks;
                cx.notify();
            }
            Some("reviews") => self.open_review_requests(cx),
            Some("review-moderation") => self.open_review_moderation(cx),
            Some("reports-cancelled") => {
                self.open_outcome_report(sob_core::reports::Outcome::Cancelled, cx)
            }
            Some("reports-no-show") => {
                self.open_outcome_report(sob_core::reports::Outcome::NoShow, cx)
            }
            Some(view) if view.starts_with("care:") => {
                let id = view.trim_start_matches("care:").to_owned();
                self.open_directory(cx);
                let name = calendar::directory_clients(&self.svc.store)
                    .ok()
                    .and_then(|directory| {
                        directory
                            .clients
                            .into_iter()
                            .find(|client| client.id == id)
                            .map(|client| client.name)
                    })
                    .unwrap_or_default();
                self.open_client_care((id, name), cx);
                self.redraw_client_care_sharp(window, cx);
            }
            Some("conflicts") => {
                self.overlay = Overlay::Conflicts {
                    editing: None,
                    error: None,
                };
                cx.notify();
            }
            Some("details") => {
                let id = self.view.as_ref().and_then(|v| {
                    v.columns
                        .iter()
                        .flat_map(|c| c.items.first())
                        .next()
                        .map(|i| i.appointment.id.clone())
                });
                if let Some(id) = id {
                    self.open_details(&id, cx);
                }
            }
            _ => {}
        }
    }

    fn t(&self, key: Key) -> &'static str {
        i18n::t(self.locale, key)
    }

    /// A VAT rate in basis points as the reader writes it ("21 %" in Spanish).
    fn tax_rate(&self, basis_points: u32) -> String {
        sob_core::receipt_print::percent_label(self.locale, i64::from(basis_points))
    }

    // ---------------------------------------------------------------- session

    fn submit_login(&mut self, cx: &mut Context<Self>) {
        if self.login.busy || self.login.server_editor || !matches!(self.screen, Screen::Login) {
            return;
        }
        let auth = self.svc.auth.clone();
        let Ok(flow) = auth.begin_browser_sign_in(self.locale) else {
            self.login.error = Some(Key::ErrNetwork);
            cx.notify();
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        self.login.browser_attempt = Some(cancel.clone());
        self.login.busy = true;
        self.login.error = None;
        cx.open_url(&flow.url);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let attempt = cancel.clone();
            let res = cx
                .background_executor()
                .spawn(async move { auth.complete_browser_sign_in(flow, &attempt) })
                .await;
            let _ = this.update(cx, |this, cx| {
                if this
                    .login
                    .browser_attempt
                    .as_ref()
                    .is_some_and(|active| Arc::ptr_eq(active, &cancel))
                {
                    this.login.browser_attempt = None;
                    this.finish_login(res, cx);
                }
            });
        })
        .detach();
    }

    fn cancel_browser_login(&mut self, cx: &mut Context<Self>) {
        if let Some(attempt) = self.login.browser_attempt.take() {
            attempt.store(true, Ordering::Relaxed);
        }
        self.login.busy = false;
        cx.notify();
    }

    fn finish_login(&mut self, res: Result<Session, AuthError>, cx: &mut Context<Self>) {
        self.login.busy = false;
        match res {
            Ok(session) => {
                if self.svc.open_session(session.clone()).is_err() {
                    self.login.error = Some(Key::ErrGeneric);
                    cx.notify();
                    return;
                }
                if let Err(error) = self.svc.tokens.save(&session) {
                    eprintln!("could not save the session: {error}");
                }
                self.enter_main(cx);
            }
            Err(e) => {
                self.login.error = Some(match e {
                    AuthError::WrongRole(_) => Key::ErrWrongRole,
                    AuthError::Network(_) => Key::ErrNetwork,
                    AuthError::Unexpected(_) => Key::ErrServerResponse,
                    _ => Key::ErrGeneric,
                });
            }
        }
        cx.notify();
    }

    fn enter_main(&mut self, cx: &mut Context<Self>) {
        self.screen = Screen::Main;
        self.remember_current_centre();
        self.tz = calendar::salon_tz(&self.svc.store).unwrap_or(Tz::UTC);
        self.pending_local_today = self.svc.config.start_date.is_none()
            && self.svc.store.salon_settings().ok().flatten().is_none();
        self.date = self
            .svc
            .config
            .start_date
            .unwrap_or_else(|| Utc::now().with_timezone(&self.tz).date_naive());
        self.calendar_mode = CalendarMode::from_preference(self.calendar_preferences.view);
        self.resource_access_denied = false;
        self.reset_resource_calendar();
        self.week_staff_id.clear();
        self.week_layout = team_calendar::WeekLayout::Timeline;
        self.overview_staff.clear();
        self.calendar_resource = None;
        self.overview_search
            .update(cx, |field, cx| field.set_text("", cx));
        self.overview_show_cancelled = false;
        self.agenda_filter = Default::default();
        self.agenda_filters_open = false;
        self.calendar_preferences_open = false;
        self.notices.clear();
        self.notice_cursor = self.svc.store.booking_notice_head().unwrap_or_default();
        self.load_desk();
        self.load_app_logo();
        if let Err(e) = self.svc.start_sync() {
            eprintln!("could not start sync: {e}");
        }
        self.reload(cx);
        self.report_replica_recovery(cx);
    }

    fn validate_saved(&mut self, session: Session, cx: &mut Context<Self>) {
        let auth = self.svc.auth.clone();
        let handle = self.svc.session.clone();
        cx.spawn(async move |this, cx| {
            let validated = session.clone();
            let ok = cx
                .background_executor()
                .spawn(async move { sob_core::auth::AuthProvider::validate(&*auth, &validated) })
                .await;
            if let Ok(false) = ok {
                let _ = this.update(cx, |this, cx| {
                    if std::sync::Arc::ptr_eq(&handle, &this.svc.session)
                        && this.svc.current_session().as_ref() == Some(&session)
                    {
                        this.sign_out(cx);
                    }
                });
            }
        })
        .detach();
    }

    fn request_sign_out(&mut self, cx: &mut Context<Self>) {
        if self.disconnecting {
            return;
        }
        self.sign_out_armed = false;
        let Some(session) = self.svc.current_session().filter(Session::has_device_link) else {
            self.sign_out(cx);
            return;
        };
        self.disconnecting = true;
        self.disconnect_failed = false;
        let auth = self.svc.auth.clone();
        let handle = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { auth.disconnect_device(&session) })
                .await;
            let _ = this.update(cx, |this, cx| {
                if !Arc::ptr_eq(&handle, &this.svc.session) || !this.disconnecting {
                    return;
                }
                if result.is_ok() {
                    this.sign_out(cx);
                } else {
                    this.disconnecting = false;
                    this.disconnect_failed = true;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn sign_out(&mut self, cx: &mut Context<Self>) {
        self.waitlist_count = Default::default();
        self.calendar_badge = inbox::CalendarBadge::default();
        self.reward_badge = inbox::RewardBadge::default();
        self.pending_loyalty = None;
        self.pending_stamp = None;
        if let Some(session) = self.svc.sign_out() {
            let auth = self.svc.auth.clone();
            cx.background_executor()
                .spawn(async move {
                    sob_core::auth::AuthProvider::sign_out(&*auth, &session);
                })
                .detach();
        }
        self.screen = Screen::Login;
        self.reset_resource_calendar();
        self.disconnecting = false;
        self.disconnect_failed = false;
        self.sign_out_armed = false;
        self.centre_menu = None;
        self.overlay = Overlay::None;
        self.notices.clear();
        cx.notify();
    }

    // ---------------------------------------------------------------- data

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !matches!(self.screen, Screen::Main) {
            return;
        }
        let marker = self.svc.config.data_dir.join(".open-certificate");
        if crate::SHOW_CERTIFICATE.swap(false, std::sync::atomic::Ordering::Relaxed)
            || (marker.is_dir() && std::fs::remove_dir(marker).is_ok())
        {
            cx.activate(true);
            if matches!(self.overlay, Overlay::None) {
                self.open_salon_configuration(cx);
                self.open_fiscal(cx);
            }
        }
        let before = self.notices.len();
        let now = Instant::now();
        let wall_now = Utc::now();
        let minute_changed =
            wall_now.timestamp().div_euclid(60) != self.calendar_now.timestamp().div_euclid(60);
        if minute_changed {
            self.calendar_now = wall_now;
        }
        self.expire_notices(now);
        let status = self.svc.status();
        let reconnected = status.connectivity == Connectivity::Online
            && self.status.connectivity != Connectivity::Online;
        if status.connectivity == Connectivity::AuthRequired {
            let linked = self
                .svc
                .current_session()
                .is_some_and(|s| s.has_device_link());
            self.sign_out(cx);
            self.login.error = Some(if linked {
                Key::DeviceDisconnected
            } else {
                Key::SessionExpired
            });
            return;
        }
        self.tick_desk(cx);
        self.refresh_app_logo(reconnected, cx);
        let resource_reconnected = reconnected || (status.stream_live && !self.status.stream_live);
        self.update_inbox_connectivity(&status, cx);
        self.refresh_waitlist_count(&status, cx);
        self.refresh_open_report(&status, cx);
        self.refresh_commissions(&status, cx);
        if status.connectivity == Connectivity::Online {
            if reconnected || self.status.cursor != status.cursor {
                self.load_directory_financial_scope(cx);
            }
            self.refresh_register_if_changed(cx);
            self.refresh_inventory(reconnected, cx);
            self.refresh_checkout_if_changed(cx);
            self.refresh_checkout_reward_balance(cx);
            self.refresh_waitlist_if_changed(reconnected, cx);
            self.refresh_review_requests(reconnected, cx);
            self.refresh_messages(reconnected, cx);
            self.refresh_review_moderation(reconnected, cx);
            self.refresh_staff_portraits(reconnected, cx);
        }
        if self.svc.store.data_version().ok() != self.data_version {
            self.reload(cx);
        } else if minute_changed || self.status != status || self.notices.len() != before {
            self.status = status;
            cx.notify();
        }
        self.refresh_unpaid_if_changed(reconnected, cx);
        self.refresh_sales_history(reconnected, cx);
        self.refresh_gift_cards(reconnected, cx);
        self.refresh_salon_configuration(reconnected, cx);
        self.refresh_booking_policy(reconnected, cx);
        self.refresh_staff_access(reconnected, cx);
        self.refresh_open_service_catalog(reconnected, cx);
        self.refresh_service_resources(reconnected, cx);
        self.refresh_resource_pools(cx);
        self.refresh_resource_calendar(self.status.connectivity, resource_reconnected, cx);
        self.refresh_combinations(cx);
        self.refresh_email_delivery(reconnected, cx);
        self.refresh_marketing(reconnected, cx);
        self.refresh_loyalty(reconnected, cx);
        self.refresh_whatsapp_desk(reconnected, cx);
        if reconnected {
            self.refresh_weekly_conflicts_if_ready(cx);
            self.refresh_open_annotations(true, cx);
            self.refresh_private_record(cx);
        }
        if self.status.connectivity == Connectivity::Online {
            self.refresh_live_intake_forms(reconnected, cx);
            self.refresh_live_intake_history(cx);
        }
    }

    fn reload(&mut self, cx: &mut Context<Self>) {
        let previous_cursor = self.status.cursor;
        self.calendar_layout.take();
        self.calendar_resources.take();
        // Capture the version before reading the view. A sync commit during the reads must
        // still trigger a refresh on the next tick.
        self.data_version = self.svc.store.data_version().ok();
        apply_saved_theme(&self.svc.store);
        let Ok(access) = self.svc.store.refresh_reviewed_calendar_access() else {
            self.calendar_access_unreadable = true;
            self.calendar_read_failed = true;
            self.calendar_edits_allowed = false;
            self.view = None;
            self.period_views.clear();
            self.status = self.svc.status();
            self.clients.clear();
            self.client_search_names.clear();
            self.client_phones.clear();
            self.reload_directory();
            self.refresh_open_waitlist_scope();
            self.reload_marketing_invitation_contacts();
            // Retry on the next readable tick, even if the database version has not changed.
            self.data_version = None;
            cx.notify();
            return;
        };
        self.calendar_access_unreadable = false;
        let generation = Some(access.generation);
        let scope = access.scope;
        if self.calendar_scope.as_deref().unwrap_or("all") != scope.as_deref().unwrap_or("all")
            || self.replica_generation != generation
        {
            self.calendar_resource = None;
            self.resource_access_denied = false;
            self.reset_resource_calendar();
            if !self.preserve_open_salon_draft(cx)
                && !self.preserve_open_booking_policy_draft(cx)
                && !self.preserve_open_assignment_draft()
                && !self.preserve_open_staff_access(cx)
                && !self.preserve_open_staff_portrait_draft()
                && !self.preserve_open_catalogue()
                && !self.preserve_open_resource_requirements()
                && !self.preserve_open_resource_pools(generation.as_deref())
                && !self.preserve_open_combinations(generation.as_deref())
                && !self.preserve_open_product_form(generation.as_deref())
                && !self.preserve_open_product_photo()
                && !self.preserve_open_inventory_documents()
                && !self.preserve_warehouse_panel()
                && !self.preserve_stock_count()
                && !self.preserve_inventory_classifications()
                && !self.preserve_open_points_policy(cx)
                && !self.preserve_open_stamp_programme(cx)
            {
                self.overlay = Overlay::None;
            }
            self.notices.clear();
            self.calendar_badge = inbox::CalendarBadge::default();
            self.reward_badge = inbox::RewardBadge::default();
            self.notice_cursor = self.svc.store.booking_notice_head().unwrap_or_default();
        }
        self.calendar_scope = scope;
        self.replica_generation = generation;
        if self.calendar_mode == CalendarMode::Resources && !self.can_view_resource_calendar() {
            self.calendar_mode = CalendarMode::Day;
        }
        self.refresh_notices();
        let store = &self.svc.store;
        let previous_time_off_scope = std::mem::take(&mut self.time_off_scope);
        self.time_off_scope = access.time_off_scope.unwrap_or_else(|| {
            if self
                .svc
                .current_session()
                .is_some_and(|s| s.role == "owner")
            {
                "all".into()
            } else {
                "none".into()
            }
        });
        self.tz = calendar::salon_tz(store).unwrap_or(Tz::UTC);
        if self.pending_local_today && store.salon_settings().ok().flatten().is_some() {
            self.date = Utc::now().with_timezone(&self.tz).date_naive();
            self.pending_local_today = false;
        }
        let period = self
            .calendar_mode
            .period(store, self.date, self.week_layout);
        let view = if matches!(
            self.calendar_mode,
            CalendarMode::Day | CalendarMode::Resources
        ) {
            calendar::day_view(store, self.date).map(Some)
        } else {
            Ok(period
                .as_ref()
                .ok()
                .and_then(|days| days.iter().find(|day| day.date == self.date))
                .cloned())
        };
        self.calendar_read_failed = period.is_err() || view.is_err();
        self.period_views = period.unwrap_or_default();
        self.view = view.unwrap_or_default();
        self.calendar_edits_allowed = !self.calendar_read_failed
            && ops::calendar_scope_permits_edit(self.calendar_scope.as_deref(), None)
            && access.may_edit;

        if !self.view.as_ref().is_some_and(|view| {
            view.columns
                .iter()
                .any(|col| col.staff.id == self.week_staff_id)
        }) {
            self.week_staff_id = self
                .view
                .as_ref()
                .and_then(|view| view.columns.first())
                .map(|col| col.staff.id.clone())
                .unwrap_or_default();
        }
        self.status = self.svc.status();
        self.summary = calendar::sync_summary(store).unwrap_or_default();
        self.conflicts = store.conflicts().unwrap_or_default();
        self.clients = calendar::known_clients(store).unwrap_or_default();
        let contacts: HashMap<String, (Option<String>, Option<String>)> = store
            .clients()
            .unwrap_or_default()
            .into_iter()
            .map(|client| (client.id, (client.phone, client.email)))
            .collect();
        self.client_search_names = self
            .clients
            .iter()
            .map(|(id, name)| {
                let (phone, email) = contacts.get(id).cloned().unwrap_or_default();
                calendar::client_search_key(name, phone.as_deref(), email.as_deref())
            })
            .collect();
        self.client_phones = contacts
            .into_iter()
            .filter_map(|(id, (phone, _))| {
                Some((id, phone.filter(|phone| !phone.trim().is_empty())?))
            })
            .collect();
        self.report_staff_options = store.staff_including_inactive().unwrap_or_default();
        self.staff = self
            .report_staff_options
            .iter()
            .filter(|member| member.active)
            .cloned()
            .collect();
        let visible_staff = self.team_calendar_visible().then(|| {
            self.team_calendar_staff()
                .map(|staff| staff.id.clone())
                .collect::<BTreeSet<_>>()
        });
        self.overview_staff.retain(|id| {
            self.staff.iter().any(|member| &member.id == id)
                && visible_staff
                    .as_ref()
                    .is_none_or(|visible| visible.contains(id.as_str()))
        });
        let catalogue = store.services().unwrap_or_default();
        self.booking_combinations = store
            .booking_combinations()
            .ok()
            .flatten()
            .map_or_else(Vec::new, |view| view.combinations);
        self.service_colors = catalogue
            .iter()
            .filter_map(|service| {
                service
                    .color
                    .as_ref()
                    .map(|color| (service.id.clone(), color.clone()))
            })
            .collect();
        self.refresh_service_assignments(&catalogue);
        self.services = catalogue.into_iter().filter(|s| s.active).collect();
        self.refresh_open_waitlist_scope();
        self.reload_directory();
        self.refresh_client_care(false, cx);
        self.reload_marketing_invitation_contacts();
        self.refresh_client_controls(cx);
        self.reload_team_shifts();
        self.refresh_weekly_conflicts_if_ready(cx);
        if let Overlay::Details(details) = &mut self.overlay
            && details
                .checkout_access
                .as_ref()
                .is_some_and(|access| access.scope != self.time_off_scope)
        {
            details.checkout = None;
            details.checkout_access = None;
        }
        let visit_access_may_have_changed = previous_cursor != self.status.cursor
            && matches!(&self.overlay, Overlay::Details(details) if details.visit_payment.is_some());
        if previous_time_off_scope != self.time_off_scope {
            self.refresh_block_write_scope(cx);
        }
        self.refresh_open_annotations(
            previous_time_off_scope != self.time_off_scope || visit_access_may_have_changed,
            cx,
        );
        self.refresh_resource_calendar(self.status.connectivity, false, cx);
        cx.notify();
    }

    /// After a local edit: show it now, and tell the worker.
    fn edited(&mut self, cx: &mut Context<Self>) {
        self.svc.wake(Wake::Local);
        self.reload(cx);
    }

    fn shift_day(&mut self, days: i64, cx: &mut Context<Self>) {
        self.pending_local_today = false;
        self.date = self.calendar_mode.shift(self.date, days);
        self.reload(cx);
    }

    fn today(&mut self, cx: &mut Context<Self>) {
        self.date = Utc::now().with_timezone(&self.tz).date_naive();
        self.reload(cx);
    }

    fn set_calendar_mode(&mut self, mode: CalendarMode, cx: &mut Context<Self>) {
        if self.calendar_mode == mode
            || (mode == CalendarMode::Resources && !self.can_view_resource_calendar())
        {
            return;
        }
        if self.calendar_mode == CalendarMode::Resources {
            self.reset_resource_calendar();
        }
        self.calendar_mode = mode;
        self.reload(cx);
    }

    fn set_week_staff(&mut self, id: String, cx: &mut Context<Self>) {
        self.calendar_layout.take();
        self.calendar_resources.take();
        self.week_staff_id = id;
        if self.team_calendar_visible() {
            self.week_layout = team_calendar::WeekLayout::Timeline;
            self.reload(cx);
        } else {
            cx.notify();
        }
    }

    pub(super) fn set_theme(&mut self, dark: bool, cx: &mut Context<Self>) {
        self.theme_override = Some(dark);
        theme::set_dark(dark);
        if let Err(error) = self.svc.config.save_theme(dark) {
            eprintln!("could not save theme preference: {error}");
        }
        cx.notify();
    }

    fn calendar_columns(&self) -> Vec<(NaiveDate, &calendar::StaffColumn)> {
        if self.team_calendar_visible() {
            self.period_views
                .iter()
                .flat_map(|day| {
                    day.columns
                        .iter()
                        .filter(|column| self.includes_team_calendar_staff(&column.staff.id))
                        .map(|column| (day.date, column))
                })
                .collect()
        } else if self.calendar_mode == CalendarMode::Week {
            self.period_views
                .iter()
                .filter_map(|view| {
                    view.columns
                        .iter()
                        .find(|col| col.staff.id == self.week_staff_id)
                        .map(|col| (view.date, col))
                })
                .collect()
        } else {
            self.view
                .as_ref()
                .map(|view| {
                    view.columns
                        .iter()
                        .filter(|column| self.includes_calendar_staff(&column.staff.id))
                        .map(|col| (view.date, col))
                        .collect()
                })
                .unwrap_or_default()
        }
    }

    // ---------------------------------------------------------------- time helpers

    fn hhmm(&self, dt: DateTime<Utc>) -> String {
        let l = dt.with_timezone(&self.tz);
        format!("{:02}:{:02}", l.hour(), l.minute())
    }

    fn date_time_label(&self, dt: DateTime<Utc>) -> String {
        let l = dt.with_timezone(&self.tz);
        let mut label = format!(
            "{} {}",
            i18n::date_label(self.locale, l.date_naive()),
            self.hhmm(dt)
        );
        if matches!(
            self.tz.from_local_datetime(&l.naive_local()),
            chrono::LocalResult::Ambiguous(_, _)
        ) {
            label.push_str(&l.format(" (UTC%:z)").to_string());
        }
        label
    }

    fn staff_name(&self, id: &str) -> String {
        self.report_staff_options
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.display_name.clone())
            .unwrap_or_default()
    }

    fn appointment_client_name(&self, appointment: &Appointment) -> String {
        self.clients
            .iter()
            .find(|(cid, _)| cid == &appointment.client_id)
            .map(|(_, n)| n.clone())
            .or_else(|| appointment.client_name.clone())
            .unwrap_or_else(|| self.t(Key::UnknownClient).to_owned())
    }

    // ---------------------------------------------------------------- dialogs: new

    fn can_edit_staff_calendar(&self, id: &str) -> bool {
        self.calendar_edits_allowed
            && ops::calendar_scope_permits_edit(self.calendar_scope.as_deref(), Some(id))
    }

    fn open_new(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.calendar_edits_allowed {
            return;
        }
        let t = |k| i18n::t(self.locale, k);
        let new_client = cx.new(|cx| TextField::new(t(Key::ClientName), false, cx));
        let new_client_phone = cx.new(|cx| TextField::new(t(Key::ClientPhone), false, cx));
        let notes = cx.new(|cx| TextField::new(t(Key::Notes), false, cx));
        let client_message = cx.new(|cx| TextField::new(t(Key::ClientMessageField), false, cx));
        let client_search = cx.new(|cx| TextField::new(t(Key::SearchClients), false, cx));
        let client_search_sub = cx.subscribe(&client_search, |_, _, event, cx| {
            if matches!(event, FieldEvent::Changed) {
                cx.notify();
            }
        });
        let service_search = cx.new(|cx| TextField::new(t(Key::SearchServices), false, cx));
        let service_search_sub = cx.subscribe(&service_search, |this, _, event, cx| {
            if matches!(event, FieldEvent::Submit) {
                let Overlay::New(form) = &this.overlay else {
                    return;
                };
                let query = form.service_search.read(cx).text().trim();
                if query.is_empty() {
                    return;
                }
                let results = this.matching_services(form, query);
                let [service] = results.as_slice() else {
                    return;
                };
                if !form.services.contains(&service.id) {
                    let id = service.id.clone();
                    let quote = service.quote_hash.clone();
                    this.toggle_booking_service(&id, quote.as_deref(), cx);
                }
                return;
            }
            if matches!(event, FieldEvent::Changed) {
                if let Overlay::New(form) = &this.overlay {
                    form.service_scroll.set_offset(gpui::point(px(0.), px(0.)));
                }
                cx.notify();
            }
        });
        // Reception usually books by name or phone first, so the search is ready for typing.
        client_search.read(cx).handle().focus(window, cx);
        let checkout = cx.new(|cx| TextField::new("HH:MM", false, cx));
        let checkout_sub = cx.subscribe(&checkout, |_, _, _: &FieldEvent, cx| cx.notify());
        self.overlay = Overlay::New(Box::new(NewForm {
            checkout,
            _checkout_sub: checkout_sub,
            checkout_basis: None,
            start: start_fields::StartFields::new(
                self.t(Key::ShiftDatePlaceholder),
                Self::type_new_start,
                cx,
            ),
            date: self.date,
            minutes: default_booking_minutes(self.calendar_now.with_timezone(&self.tz), self.date),
            selected_end: None,
            staff_id: self
                .preferred_calendar_staff()
                .filter(|id| self.can_edit_staff_calendar(id))
                .or_else(|| {
                    if self.team_calendar_visible() {
                        None
                    } else {
                        self.staff
                            .iter()
                            .find(|member| self.can_edit_staff_calendar(&member.id))
                            .map(|member| member.id.as_str())
                    }
                })
                .map(str::to_owned),
            services: vec![],
            selected_quotes: Default::default(),
            combination: None,
            client_id: None,
            no_client: false,
            client_search,
            _client_search_sub: client_search_sub,
            service_search,
            _service_search_sub: service_search_sub,
            service_scroll: gpui::ScrollHandle::new(),
            new_client,
            new_client_phone,
            notes,
            client_message,
            recurrence: None,
            series_override: false,
            visit_parts: Vec::new(),
            visit_quotes: Default::default(),
            visit_review: None,
            intake: None,
            error: None,
            overbook: false,
            group: None,
        }));
        cx.notify();
    }

    /// A visit without a client, or back to choosing one.
    fn toggle_no_client(&mut self, cx: &mut Context<Self>) {
        if let Overlay::New(form) = &mut self.overlay {
            form.no_client = !form.no_client;
            form.client_id = None;
            form.error = None;
        }
        cx.notify();
    }

    /// Choosing a staff member drops selected services they do not perform.
    /// An unfinished date or time keeps the last valid start.
    fn type_new_start(&mut self, cx: &mut Context<Self>) {
        if let Overlay::New(form) = &mut self.overlay
            && let Some((date, minutes)) = form.start.read(cx)
        {
            form.set_start(date, minutes);
        }
        cx.notify();
    }

    fn type_moved_start(&mut self, cx: &mut Context<Self>) {
        let tz = self.tz;
        if let Overlay::Details(d) = &mut self.overlay
            && let Some((date, minutes)) = d.start_fields.read(cx)
        {
            match salon_local_instant(tz, date, minutes) {
                Some(start) => d.set_start(start),
                None => d.start_fields.invalid = true,
            }
        }
        cx.notify();
    }

    /// Writes the start in its fields when something other than typing changed it.
    fn show_typed_start(&mut self, cx: &mut Context<Self>) {
        let (locale, tz) = (self.locale, self.tz);
        match &mut self.overlay {
            Overlay::New(form) => {
                form.start.show(locale, (form.date, form.minutes), cx);
                if !form.editable_checkout() {
                    form.checkout_basis = None;
                    return;
                }
                let Some(start) = salon_local_instant(tz, form.date, form.minutes) else {
                    return;
                };
                let durations = form
                    .services
                    .iter()
                    .filter_map(|id| self.services.iter().find(|s| &s.id == id))
                    .map(|s| (s.duration_minutes, s.buffer_minutes));
                let minutes = calendar::visit_end_minutes(durations).map_or(15, |t| t.0);
                let expected = start + Span::minutes(minutes);
                let basis = (
                    expected,
                    form.services.clone(),
                    expected.with_timezone(&tz).format("%H:%M").to_string(),
                );
                if form.checkout_basis.as_ref() != Some(&basis) {
                    form.checkout
                        .update(cx, |field, cx| field.set_text(&basis.2, cx));
                    form.checkout_basis = Some(basis);
                }
            }
            Overlay::Details(d) => {
                let wall = d.start.with_timezone(&tz);
                let minutes = i64::from(wall.hour() * 60 + wall.minute());
                d.start_fields
                    .show(locale, (wall.date_naive(), minutes), cx);
            }
            _ => {}
        }
    }

    fn pick_new_staff(&mut self, id: String, cx: &mut Context<Self>) {
        if !self.can_edit_staff_calendar(&id) {
            return;
        }
        if let Overlay::New(f) = &mut self.overlay {
            if let Some(selection) = &mut f.combination {
                if !selection.offer.permits_staff(&id)
                    || !sob_core::combinations::booking_calendar_allows(
                        self.calendar_scope.as_deref(),
                        &id,
                    )
                {
                    return;
                }
                if f.staff_id.as_deref() != Some(id.as_str()) {
                    f.selected_end = None;
                    selection.forget_slots();
                }
            } else {
                let performed = ops::performed_services(&self.svc.store, &id).unwrap_or_default();
                f.services.retain(|s| performed.contains(s));
                f.selected_quotes.retain(|id, _| performed.contains(id));
            }
            f.staff_id = Some(id);
            f.service_scroll.set_offset(gpui::point(px(0.), px(0.)));
        }
        cx.notify();
    }

    #[cfg(test)]
    fn book(&mut self, cx: &mut Context<Self>) {
        self.book_reviewed(None, cx);
    }

    fn book_reviewed(&mut self, peak_review: Option<&str>, cx: &mut Context<Self>) {
        if !self.calendar_edits_allowed {
            if !self.calendar_read_failed {
                self.show_new_booking_error(CoreError::AppointmentScopeDenied, cx);
            }
            return;
        }
        if matches!(&self.overlay, Overlay::New(form) if form.group.is_some()) {
            self.book_group(cx);
            return;
        }
        if let Overlay::New(form) = &mut self.overlay
            && form.start.invalid
        {
            form.error = Some(Key::NewStartInvalid);
            cx.notify();
            return;
        }
        if matches!(&self.overlay, Overlay::New(form) if !form.visit_parts.is_empty()) {
            self.review_grouped_visit(cx);
            return;
        }
        let Overlay::New(form) = &mut self.overlay else {
            return;
        };
        if form.intake.is_some() {
            return;
        }
        if form.recurrence.is_some()
            && (self.status.connectivity != Connectivity::Online || self.svc.transport().is_none())
        {
            form.error = Some(Key::SeriesOffline);
            cx.notify();
            return;
        }
        let name = if form.no_client {
            i18n::t(self.locale, Key::NoClient).to_owned()
        } else {
            form.new_client.read(cx).text().trim().to_owned()
        };
        let phone = form.new_client_phone.read(cx).text().trim().to_owned();
        let notes = form.notes.read(cx).text().trim().to_owned();
        let Ok(client_message) = ops::client_message(form.client_message.read(cx).text()) else {
            form.error = Some(Key::ClientMessageTooLong);
            cx.notify();
            return;
        };
        let Some(staff_id) = form.staff_id.clone() else {
            form.error = Some(Key::ErrPickStaff);
            cx.notify();
            return;
        };
        if form.services.is_empty() {
            form.error = Some(Key::ErrPickService);
            cx.notify();
            return;
        }
        if form.services.iter().any(|id| {
            self.services
                .iter()
                .find(|row| &row.id == id)
                .and_then(|row| row.quote_hash.as_ref())
                .is_none()
        }) {
            form.error = Some(Key::ErrRefreshCatalog);
            cx.notify();
            return;
        }
        let Some(starts_at) = form
            .combination
            .as_ref()
            .and_then(|selection| selection.selected_start)
            .or_else(|| salon_local_instant(self.tz, form.date, form.minutes))
        else {
            form.error = Some(Key::ErrInvalidLocalStart);
            cx.notify();
            return;
        };
        let last_service_minutes = match form.adjusted_minutes(&self.services, self.tz, cx) {
            Ok(value) => value,
            Err(error) => {
                form.error = Some(error);
                cx.notify();
                return;
            }
        };
        if let Some(end) = form.selected_end {
            let Some(end) =
                salon_local_instant(self.tz, form.date, end).filter(|end| *end > starts_at)
            else {
                form.error = Some(Key::SelectedSlotInvalid);
                cx.notify();
                return;
            };
            let duration: i64 = self
                .services
                .iter()
                .filter(|service| form.services.contains(&service.id))
                .map(|service| {
                    if Some(&service.id) == form.services.last() {
                        last_service_minutes.unwrap_or(service.duration_minutes)
                            + service.buffer_minutes
                    } else {
                        service.duration_minutes + service.buffer_minutes
                    }
                })
                .sum();
            if end.signed_duration_since(starts_at).num_minutes() < duration {
                form.error = Some(Key::SelectedSlotTooShort);
                cx.notify();
                return;
            }
        }
        if form.client_id.is_none() && name.is_empty() {
            form.error = Some(Key::ErrPickClient);
            cx.notify();
            return;
        }
        let (services, chosen) = (form.services.clone(), form.client_id.clone());
        let has_client = chosen.is_some();
        let combination = form.combination.as_ref().map(|selection| &selection.review);
        let new_client = if form.no_client {
            ops::InlineClient::anonymous(&name)
        } else {
            ops::InlineClient::new(&name, (!phone.is_empty()).then_some(phone.as_str()))
        };
        let inline = (!has_client).then_some(new_client);
        let booking = NewAppointment {
            last_service_minutes,
            overbook: form.overbook,
            staff_id,
            service_ids: services,
            starts_at,
            client_id: chosen.unwrap_or_default(),
            notes: (!notes.is_empty()).then_some(notes),
            override_notice: form
                .combination
                .as_ref()
                .is_some_and(|selection| selection.override_notice)
                || (form.recurrence.is_some() && form.series_override),
            client_message,
        };
        if self.status.connectivity == Connectivity::Online && self.svc.transport().is_some() {
            match sob_core::booking::BookingTerms::prepare_reviewed(
                &self.svc.store,
                booking,
                inline,
                combination,
            ) {
                Ok(terms)
                    if terms.service_ids().iter().all(|id| {
                        form.selected_quotes
                            .get(id)
                            .is_some_and(|shown| terms.matches_service_quote(id, shown))
                    }) =>
                {
                    self.start_booking_intake(terms, cx)
                }
                Ok(_) => {
                    form.error = Some(Key::ErrRefreshCatalog);
                    self.svc.wake(Wake::Manual);
                    cx.notify();
                }
                Err(error) => self.show_new_booking_error(error, cx),
            }
            return;
        }
        let result = if let Some(combination) = combination {
            ops::create_combination_appointment(&mut self.svc.store, booking, inline, combination)
        } else if has_client {
            ops::create_appointment_reviewed(&mut self.svc.store, booking, peak_review)
        } else {
            ops::create_appointment_for_new_client_reviewed(
                &mut self.svc.store,
                booking,
                new_client,
                peak_review,
            )
        };
        match result {
            Ok(_) => self.finish_new_booking(starts_at, cx),
            Err(error) => self.show_new_booking_error(error, cx),
        }
    }

    fn finish_new_booking(&mut self, starts_at: DateTime<Utc>, cx: &mut Context<Self>) {
        self.overlay = Overlay::None;
        let wall = starts_at.with_timezone(&self.tz);
        self.date = wall.date_naive();
        self.reveal_minute
            .set(Some(wall.hour() * 60 + wall.minute()));
        self.edited(cx);
    }

    fn show_new_booking_error(&mut self, error: CoreError, cx: &mut Context<Self>) {
        if matches!(
            error,
            CoreError::PendingClient
                | CoreError::CalendarGenerationChanged
                | CoreError::CombinationBookingChanged
        ) {
            self.svc.wake(Wake::Manual);
        }
        if let Overlay::New(form) = &mut self.overlay {
            form.overbook = false;
            form.error = Some(match error {
                CoreError::TimeOffOverlap => Key::TimeOffOverlap,
                CoreError::AppointmentScopeDenied => Key::ConflictForbidden,
                CoreError::StaffCapacityExceeded => Key::ConflictSlotTaken,
                CoreError::PendingClient => Key::BookingIntakeClientSync,
                CoreError::CalendarGenerationChanged => Key::BookingIntakeRestore,
                CoreError::IncompatibleServices => Key::ErrIncompatibleServices,
                CoreError::PeakPriceReviewChanged => Key::PeakPriceChanged,
                CoreError::CombinationBookingChanged => Key::CombinationBookingChanged,
                CoreError::CatalogueEditPending => Key::ErrCatalogueEditPending,
                _ => Key::ErrGeneric,
            });
        }
        cx.notify();
    }

    // ---------------------------------------------------------------- dialogs: details

    fn open_details(&mut self, id: &str, cx: &mut Context<Self>) {
        let Ok(Some(a)) = calendar::effective_appointment(&self.svc.store, id) else {
            return;
        };
        self.show_appointment_details(a, None, cx);
    }

    fn show_appointment_details(
        &mut self,
        a: Appointment,
        return_to: Option<AppointmentReturn>,
        cx: &mut Context<Self>,
    ) {
        let synced = a.version > 0;
        let fee_due = synced
            && matches!(
                a.status,
                AppointmentStatus::Cancelled | AppointmentStatus::NoShow
            );
        let fees = uuid::Uuid::parse_str(&a.id)
            .map(unpaid::fees::FeeDesk::for_appointment)
            .unwrap_or_default();
        self.overlay = Overlay::Details(Box::new(Details {
            return_to,
            id: a.id.clone(),
            reviewed: (&a).into(),
            start: a.starts_at,
            start_fields: start_fields::StartFields::new(
                self.t(Key::ShiftDatePlaceholder),
                Self::type_moved_start,
                cx,
            ),
            staff_id: a.staff_id,
            confirm_cancel: false,
            cancel_form: None,
            confirm_no_show: false,
            error: None,
            price_review: None,
            settlement_review: None,
            checkout: None,
            checkout_access: None,
            visit_payment: None,
            annotations: None,
            note_draft: None,
            deposit_outcome_block: None,
            annotations_requested_version: None,
            annotations_commerce_revision: 0,
            offline_charge: None,
            fees,
        }));
        if fee_due {
            // "Omitir tasa" depends on the refunds permission the counter setup carries.
            self.refresh_counter_setup(cx);
            self.load_cancellation_fees(cx);
        }
        if synced {
            self.open_annotations(cx);
        } else {
            cx.notify();
        }
    }

    fn close_appointment_details(&mut self, edited_appointment: bool) {
        let Overlay::Details(details) = &mut self.overlay else {
            return;
        };
        self.overlay = match details.return_to.take() {
            Some(AppointmentReturn::TeamShifts(mut desk)) => {
                if edited_appointment {
                    desk.appointment_edited(&details.id);
                }
                Overlay::TeamShifts(desk)
            }
            Some(AppointmentReturn::Unpaid(mut desk)) => {
                desk.needs_refresh = true;
                Overlay::Unpaid(desk)
            }
            Some(AppointmentReturn::Conflict { .. }) => Overlay::Conflicts {
                editing: None,
                error: None,
            },
            None => Overlay::None,
        };
        self.reload_team_shifts();
    }

    fn apply_move(&mut self, cx: &mut Context<Self>) {
        if self.calendar_read_failed {
            return;
        }
        let invalid = self.t(Key::NewStartInvalid);
        let Overlay::Details(d) = &mut self.overlay else {
            return;
        };
        if d.start_fields.invalid {
            d.error = Some(invalid.into());
            cx.notify();
            return;
        }
        let start = (d.start != d.reviewed.starts_at).then_some(d.start);
        let staff = (d.staff_id != d.reviewed.staff_id).then(|| d.staff_id.clone());
        let result = ops::queue_reviewed_appointment_edit(
            &mut self.svc.store,
            &d.id,
            &d.reviewed,
            ops::AppointmentEdit::Move {
                starts_at: start,
                staff_id: staff.as_deref(),
            },
            d.conflict_to_resolve(),
        );
        self.finish_appointment_edit(result, cx);
    }

    fn review_updated_appointment(&mut self, cx: &mut Context<Self>) {
        let Overlay::Details(d) = &mut self.overlay else {
            return;
        };
        let Ok(Some(current)) = calendar::effective_appointment(&self.svc.store, &d.id) else {
            return;
        };
        if d.start == d.reviewed.starts_at
            && !d
                .schedule_conflict()
                .is_some_and(|review| review.keep_start)
        {
            d.start = current.starts_at;
        }
        if d.staff_id == d.reviewed.staff_id
            && !d
                .schedule_conflict()
                .is_some_and(|review| review.keep_staff)
        {
            d.staff_id = current.staff_id.clone();
        }
        d.reviewed = (&current).into();
        d.confirm_cancel = false;
        d.cancel_form = None;
        d.confirm_no_show = false;
        d.error = None;
        cx.notify();
    }

    fn cancel_appointment(&mut self, cx: &mut Context<Self>) {
        if self.calendar_read_failed {
            return;
        }
        let Overlay::Details(d) = &mut self.overlay else {
            return;
        };
        if !d.confirm_cancel {
            d.confirm_cancel = true;
            let proposed = d
                .schedule_conflict()
                .map(|review| review.cancellation.clone())
                .unwrap_or_default();
            let placeholder = i18n::t(self.locale, Key::ClientMessageField);
            let note = cx.new(|cx| {
                let mut field = TextField::new(placeholder, false, cx);
                if let Some(text) = &proposed.note {
                    field.set_text(text, cx);
                }
                field
            });
            d.cancel_form = Some(CancelForm {
                reason: proposed.reason,
                note,
            });
            cx.notify();
            return;
        }
        let details = d.cancel_form.as_ref().map_or_else(
            || Ok(ops::CancelDetails::default()),
            |form| ops::CancelDetails::new(form.reason, form.note.read(cx).text()),
        );
        let Ok(details) = details else {
            d.error = Some(i18n::t(self.locale, Key::ClientMessageTooLong).to_owned());
            cx.notify();
            return;
        };
        let result = ops::queue_reviewed_appointment_edit(
            &mut self.svc.store,
            &d.id,
            &d.reviewed,
            ops::AppointmentEdit::Cancel(details),
            d.conflict_to_resolve(),
        );
        self.finish_appointment_edit(result, cx);
    }

    fn set_outcome(
        &mut self,
        status: AppointmentStatus,
        now: DateTime<Utc>,
        cx: &mut Context<Self>,
    ) {
        if self.calendar_read_failed {
            return;
        }
        let Overlay::Details(d) = &mut self.overlay else {
            return;
        };
        let appointment = self.svc.store.appointment(&d.id).ok().flatten();
        let deposit_status = d.deposit_view(appointment.as_ref());
        if deposit_status.is_some() && d.has_newer_context(appointment.as_ref()) {
            d.error = Some(i18n::t(self.locale, Key::DepositAwaitingSync).to_owned());
            cx.notify();
            return;
        }
        if let Some(block) =
            deposit_status.map_or(d.deposit_outcome_block, |view| view.status.attendance_block)
        {
            let key = deposit_context::attendance_block_label(block);
            d.error = Some(i18n::t(self.locale, key).to_owned());
            cx.notify();
            return;
        }
        let result = ops::queue_reviewed_appointment_edit(
            &mut self.svc.store,
            &d.id,
            &d.reviewed,
            ops::AppointmentEdit::Outcome { status, now },
            d.conflict_to_resolve(),
        );
        self.finish_appointment_edit(result, cx);
    }

    fn finish_appointment_edit(
        &mut self,
        result: sob_core::error::Result<()>,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(()) => {
                self.close_appointment_details(true);
                self.edited(cx);
            }
            Err(error) => {
                let message = match error {
                    CoreError::TimeOffOverlap => self.t(Key::TimeOffOverlap).to_owned(),
                    CoreError::StaffCapacityExceeded => self.t(Key::ConflictSlotTaken).to_owned(),
                    CoreError::AttendanceProtected(block) => self
                        .t(deposit_context::attendance_block_label(block))
                        .to_owned(),
                    CoreError::AppointmentChanged => self.t(Key::AppointmentChanged).to_owned(),
                    CoreError::AppointmentEditsAwaitingSync => {
                        self.t(Key::AppointmentEditsAwaitingSync).to_owned()
                    }
                    CoreError::AppointmentConflictRefreshRequired => {
                        self.t(Key::ConflictAppointmentSync).to_owned()
                    }
                    CoreError::AppointmentConflictActionMismatch => {
                        self.t(Key::ConflictAppointmentAction).to_owned()
                    }
                    CoreError::AppointmentScopeDenied => self.t(Key::ConflictForbidden).to_owned(),
                    CoreError::IncompatibleServices => {
                        self.t(Key::AppointmentStaffIncompatible).to_owned()
                    }
                    other => other.to_string(),
                };
                if let Overlay::Details(d) = &mut self.overlay {
                    d.error = Some(message);
                    cx.notify();
                }
            }
        }
    }

    // ---------------------------------------------------------------- dialogs: conflicts

    fn resolve(&mut self, mutation_id: &str, resolution: Resolution, cx: &mut Context<Self>) {
        if self.calendar_read_failed && matches!(resolution, Resolution::Reschedule { .. }) {
            let message = self.t(Key::CalendarReadFailed).to_owned();
            if let Overlay::Conflicts { error, .. } = &mut self.overlay {
                *error = Some(message);
            }
            cx.notify();
            return;
        }
        match ops::resolve_conflict(&mut self.svc.store, mutation_id, resolution) {
            Ok(()) => {
                self.overlay = Overlay::Conflicts {
                    editing: None,
                    error: None,
                };
                self.edited(cx);
            }
            Err(e) => {
                let message = match e {
                    CoreError::TimeOffOverlap => self.t(Key::TimeOffOverlap).to_owned(),
                    CoreError::AppointmentScopeDenied => self.t(Key::ConflictForbidden).to_owned(),
                    CoreError::StaffCapacityExceeded => self.t(Key::ConflictSlotTaken).to_owned(),
                    other => other.to_string(),
                };
                if let Overlay::Conflicts { error, .. } = &mut self.overlay {
                    *error = Some(message);
                } else if let Overlay::Details(details) = &mut self.overlay {
                    details.error = Some(message);
                }
                cx.notify();
            }
        }
    }

    fn start_conflict_edit(&mut self, c: &Conflict, cx: &mut Context<Self>) {
        if c.kind == ops::APPOINTMENT_NOTES_KIND {
            self.open_appointment_note_conflict(c, cx);
            return;
        }
        if c.kind != "appointment.create" {
            let review = match ops::review_appointment_conflict(&self.svc.store, &c.mutation_id) {
                Ok(review) => review,
                Err(error) => {
                    let key = match error {
                        CoreError::AppointmentConflictRefreshRequired => {
                            self.svc.wake(Wake::Manual);
                            Key::ConflictAppointmentSync
                        }
                        CoreError::AppointmentScopeDenied => Key::ConflictForbidden,
                        _ => Key::AppointmentChanged,
                    };
                    let message = self.t(key).to_owned();
                    if let Overlay::Conflicts { error, .. } = &mut self.overlay {
                        *error = Some(message);
                    }
                    cx.notify();
                    return;
                }
            };
            let proposed_start = review.starts_at;
            let proposed_staff = review.staff_id;
            self.show_appointment_details(
                review.appointment,
                Some(AppointmentReturn::Conflict {
                    mutation_id: c.mutation_id.clone(),
                    schedule: Some(ScheduleConflict {
                        action: review.action,
                        note: review.note,
                        cancellation: review.cancellation,
                        keep_start: proposed_start.is_some(),
                        keep_staff: proposed_staff.is_some(),
                    }),
                }),
                cx,
            );
            if let Some(requested) = requested_attendance(c) {
                let message = i18n::fill(
                    self.t(Key::ConflictAttendanceReview),
                    &[("action", self.t(requested))],
                );
                if let Overlay::Details(details) = &mut self.overlay {
                    details.error = Some(message);
                }
            }
            if review.action == ops::AppointmentConflictAction::Move
                && let Overlay::Details(d) = &mut self.overlay
            {
                if let Some(start) = proposed_start {
                    d.start = start;
                }
                if let Some(staff) = proposed_staff {
                    d.staff_id = staff;
                }
            }
            cx.notify();
            return;
        }
        if !self.calendar_edits_allowed {
            return;
        }
        let start = conflict_requested_start(c).unwrap_or_else(Utc::now);
        let staff_id = c
            .payload
            .get("staffId")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or_else(|| self.staff.first().map(|s| s.id.clone()))
            .unwrap_or_default();
        self.overlay = Overlay::Conflicts {
            editing: Some(ConflictDraft {
                mutation_id: c.mutation_id.clone(),
                start,
                staff_id,
            }),
            error: None,
        };
        cx.notify();
    }

    fn copy_conflict_schedule_note(&mut self, mutation_id: &str, cx: &mut Context<Self>) {
        match ops::review_appointment_conflict(&self.svc.store, mutation_id) {
            Ok(review) => {
                if let Some(note) = review.note {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(note));
                }
            }
            Err(error) => {
                let key = match error {
                    CoreError::AppointmentConflictRefreshRequired => {
                        self.svc.wake(Wake::Manual);
                        Key::ConflictAppointmentSync
                    }
                    CoreError::AppointmentScopeDenied => Key::ConflictForbidden,
                    _ => Key::AppointmentChanged,
                };
                let message = self.t(key).to_owned();
                if let Overlay::Details(details) = &mut self.overlay {
                    details.error = Some(message);
                    cx.notify();
                }
            }
        }
    }

    fn conflict_reason(&self, reason: &str) -> &'static str {
        self.t(match reason {
            "slot_taken" => Key::ConflictSlotTaken,
            "slot_unavailable" => Key::ConflictSlotUnavailable,
            "conflict" => Key::ConflictStale,
            "not_found" => Key::ConflictNotFound,
            "invalid_state" => Key::ConflictInvalidState,
            "sync_generation_changed" => Key::ConflictRestoredHistory,
            "intake_required" => Key::ConflictIntakeRequired,
            "booking_intent_conflict" => Key::ConflictBookingIntent,
            "forbidden" => Key::ConflictForbidden,
            _ => Key::ConflictInvalid,
        })
    }

    // ---------------------------------------------------------------- widgets

    fn kind_colors(kind: Kind) -> (gpui::Rgba, gpui::Rgba, gpui::Rgba, gpui::Rgba) {
        match kind {
            Kind::Primary => (
                theme::accent(),
                theme::on_accent(),
                theme::accent_hover(),
                theme::accent(),
            ),
            Kind::Ghost => (
                theme::panel(),
                theme::text(),
                theme::line_soft(),
                theme::line(),
            ),
            Kind::Danger => (
                theme::panel(),
                theme::conflict_fg(),
                theme::conflict_bg(),
                theme::alpha(theme::conflict_fg(), 0.45),
            ),
            Kind::Quiet => (
                theme::alpha(theme::panel(), 0.),
                theme::text(),
                theme::line_soft(),
                theme::alpha(theme::line(), 0.),
            ),
        }
    }

    /// The shared button frame without its content, so a label or an icon can be added.
    fn button_frame(
        &self,
        id: impl Into<ElementId>,
        kind: Kind,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let (bg, fg, hover, border) = Self::kind_colors(kind);
        div()
            .id(id)
            .role(gpui::Role::Button)
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .gap_2()
            .h(px(34.))
            .px_3()
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(border)
            .bg(bg)
            .text_color(fg)
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .cursor_pointer()
            .when(kind == Kind::Primary, |button| button.shadow_sm())
            .hover(move |s| s.bg(hover))
            .active(|s| s.opacity(0.85))
            .on_click(on_click)
    }

    fn button(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        kind: Kind,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let label = label.into();
        self.button_frame(id, kind, on_click)
            .aria_label(label.clone())
            .child(label)
    }

    /// A labelled button led by a line icon in the label's colour.
    fn icon_text_button(
        &self,
        id: impl Into<ElementId>,
        icon: ui::Icon,
        label: impl Into<SharedString>,
        kind: Kind,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let (_, fg, _, _) = Self::kind_colors(kind);
        let label = label.into();
        self.button_frame(id, kind, on_click)
            .aria_label(label.clone())
            .pl(px(10.))
            .child(ui::icon(icon, px(16.), fg))
            .child(label)
    }

    /// A square, borderless icon button; the tooltip names the action.
    fn icon_button(
        &self,
        id: impl Into<ElementId>,
        icon: ui::Icon,
        tooltip: impl Into<SharedString>,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let tooltip = tooltip.into();
        div()
            .id(id)
            .role(gpui::Role::Button)
            .aria_label(tooltip.clone())
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .size(px(34.))
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(gpui::transparent_black())
            .cursor_pointer()
            .hover(|s| s.bg(theme::line_soft()))
            .active(|s| s.opacity(0.8))
            .tooltip(ui::Tooltip::text(tooltip))
            .on_click(on_click)
            .child(ui::icon(icon, px(18.), theme::muted()))
    }

    fn chip(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        selected: bool,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        div()
            .id(id)
            .px_3()
            .h(px(30.))
            .flex()
            .flex_none()
            .items_center()
            .gap_1()
            .rounded_full()
            .border_1()
            .border_color(if selected {
                theme::alpha(theme::accent(), 0.5)
            } else {
                theme::line()
            })
            .bg(if selected {
                theme::accent_soft()
            } else {
                theme::panel()
            })
            .text_color(if selected {
                theme::accent_soft_fg()
            } else {
                theme::text()
            })
            .text_sm()
            .when(selected, |chip| chip.font_weight(FontWeight::MEDIUM))
            .cursor_pointer()
            .hover(|s| s.bg(theme::accent_soft()))
            .on_click(on_click)
            .when(selected, |chip| {
                chip.pl(px(8.))
                    .child(ui::icon(ui::Icon::Check, px(14.), theme::accent_soft_fg()))
            })
            .child(label.into())
    }

    fn badge(&self, label: &str, fg: gpui::Rgba, bg: gpui::Rgba) -> gpui::Div {
        div()
            .px(px(10.))
            .h(px(22.))
            .flex()
            .flex_none()
            .items_center()
            .rounded_full()
            .bg(bg)
            .text_color(fg)
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .child(SharedString::from(label.to_owned()))
    }

    fn service_indicators(&self, badge: &CalendarServiceBadge) -> gpui::Div {
        div().flex().flex_wrap().gap_1().children(
            appointment_badges::service(badge)
                .into_iter()
                .flatten()
                .map(|badge| badge.chip(self.t(badge.1), false)),
        )
    }

    fn label(&self, key: Key) -> gpui::Div {
        div()
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(theme::muted())
            .child(self.t(key))
    }

    // ---------------------------------------------------------------- render: login

    fn render_login(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = |k| self.t(k);
        div()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(theme::bg())
            .child(
                div()
                    .w(px(400.))
                    .p_8()
                    .flex()
                    .flex_col()
                    .gap_4()
                    .rounded(crate::theme::radius_xl())
                    .border_1()
                    .border_color(theme::line())
                    .bg(theme::panel())
                    .shadow_xl()
                    .child(
                        div()
                            .size(px(48.))
                            .rounded(crate::theme::radius_lg())
                            .overflow_hidden()
                            .child(gpui::img(shell::product_mark()).size_full()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_2xl()
                                    .font_family(crate::theme::display_font())
                                    .font_weight(FontWeight::BOLD)
                                    .child(t(Key::AppTitle)),
                            )
                            .child(
                                div()
                                    .text_color(theme::muted())
                                    .text_sm()
                                    .child(t(Key::BrowserSignInHelp)),
                            ),
                    )
                    .when_some(self.login.error, |d, e| {
                        d.child(
                            div()
                                .id("login-error")
                                .debug_selector(|| "login-error".to_owned())
                                .flex()
                                .items_center()
                                .gap_2()
                                .p_3()
                                .rounded(crate::theme::radius_md())
                                .bg(theme::conflict_bg())
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(ui::icon(ui::Icon::Alert, px(16.), theme::conflict_fg()))
                                // `min_w_0` lets the message wrap inside the box instead of
                                // running past it.
                                .child(
                                    div()
                                        .id("login-error-text")
                                        .flex_1()
                                        .min_w_0()
                                        .debug_selector(|| "login-error-text".to_owned())
                                        .child(t(e)),
                                ),
                        )
                    })
                    .child(
                        self.icon_text_button(
                            "sign-in",
                            ui::Icon::External,
                            if self.login.busy {
                                t(Key::BrowserSignInWaiting)
                            } else {
                                t(Key::BrowserSignIn)
                            },
                            Kind::Primary,
                            cx.listener(|this, _, _, cx| this.submit_login(cx)),
                        )
                        .h(px(42.))
                        .w_full()
                        .font_weight(FontWeight::SEMIBOLD)
                        .mt_2(),
                    )
                    .when(self.login.busy, |d| {
                        d.child(
                            self.button(
                                "cancel-browser-login",
                                t(Key::Cancel),
                                Kind::Ghost,
                                cx.listener(|this, _, _, cx| this.cancel_browser_login(cx)),
                            )
                            .w_full(),
                        )
                    })
                    .child(
                        div()
                            .mt_2()
                            .pt_4()
                            .border_t_1()
                            .border_color(theme::line_soft())
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(ui::icon(ui::Icon::Server, px(16.), theme::muted()))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_xs()
                                    .text_color(theme::muted())
                                    .child(SharedString::from(self.svc.config.api_url.clone())),
                            )
                            .when(!self.svc.config.api_url_locked && !self.login.busy, |d| {
                                d.child(self.button(
                                    "login-server",
                                    t(Key::ChangeServer),
                                    Kind::Quiet,
                                    cx.listener(|this, _, window, cx| {
                                        this.open_server_editor(window, cx)
                                    }),
                                ))
                            }),
                    ),
            )
            .into_any_element()
    }

    // ---------------------------------------------------------------- render: main

    fn cloud_calendar_url(&self) -> Option<url::Url> {
        let origin = self.svc.config.network_origin();
        let mut link = url::Url::parse(&origin)
            .ok()?
            .join("/admin/calendar")
            .ok()?;
        let mut query = link.query_pairs_mut();
        query
            .append_pair("date", &self.date.to_string())
            .append_pair("view", self.calendar_mode.route_name());
        if self.calendar_mode == CalendarMode::Week
            && !self.team_calendar_visible()
            && !self.week_staff_id.is_empty()
        {
            query.append_pair("staff", &self.week_staff_id);
        } else if self.calendar_mode != CalendarMode::Resources && !self.overview_staff.is_empty() {
            query.append_pair(
                "staff",
                &self
                    .overview_staff
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(","),
            );
        }
        drop(query);
        Some(link)
    }

    fn visible_hours(&self, view: &DayView) -> (u32, u32) {
        let (mut first, mut last) = (8u32, 20u32);
        for col in &view.columns {
            for block in &col.blocks {
                let (start, end) = blocks::wall_minutes(&block.time_off, view.date, self.tz);
                if start != 0 || end != 1440 {
                    first = first.min(start / 60);
                    last = last.max(end.div_ceil(60));
                }
            }
            for item in &col.items {
                let s = item.appointment.starts_at.with_timezone(&self.tz);
                let e = item.appointment.ends_at.with_timezone(&self.tz);
                if s.date_naive() == view.date {
                    first = first.min(s.hour());
                }
                let end_h = if e.date_naive() == view.date {
                    e.hour() + u32::from(e.minute() > 0)
                } else {
                    24
                };
                last = last.max(end_h.min(24));
            }
        }
        (first, last.max(first + 1))
    }

    fn calendar_item_colors(&self, item: &CalendarItem) -> (gpui::Rgba, gpui::Rgba) {
        if item.conflict {
            (theme::conflict_bg(), theme::conflict_fg())
        } else if item.pending {
            (theme::pending_bg(), theme::warn())
        } else if let Some(service) = item.appointment.services.first() {
            let color = service
                .service_id
                .as_ref()
                .and_then(|id| self.service_colors.get(id));
            theme::service_color(color.map(String::as_str), &service.name)
        } else {
            (theme::accent_soft(), theme::accent())
        }
    }

    /// "Pendiente de confirmar · Sobrerreserva · Reserva de grupo", or none.
    fn booking_control_marks(&self, a: &Appointment) -> Option<String> {
        let marks: Vec<_> = [
            a.awaiting_approval().then_some(Key::ApprovalPendingMark),
            a.overbooked.then_some(Key::OverbookedMark),
            a.group_booking_id
                .is_some()
                .then_some(Key::GroupBookingMark),
        ]
        .into_iter()
        .flatten()
        .map(|key| self.t(key))
        .collect();
        (!marks.is_empty()).then(|| marks.join(" · "))
    }

    fn render_block(
        &self,
        item: &CalendarItem,
        (start, end): (f32, f32),
        (lane, lane_count): (usize, usize),
        (date, first_hour, total_h): (NaiveDate, u32, f32),
        can_focus: bool,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let a = &item.appointment;
        let top = start - first_hour as f32 * hour_px();
        let (bg, edge) = self.calendar_item_colors(item);
        let id = a.id.clone();
        let services = a
            .services
            .iter()
            .map(|s| s.name.clone())
            .collect::<Vec<_>>()
            .join(", ");
        let indicators = appointment_badges::calendar(item);
        let can_focus = can_focus && matches!(self.overlay, Overlay::None);
        // Two lines of 16 px and the padding: a shorter visit shows its service beside the name
        // instead of a second line cut in half.
        let one_line = end - start < 38.;
        // With room for a third line the service gets its own, instead of being cut after the time.
        let own_line = end - start >= 56.;
        let inline_services = one_line.then(|| SharedString::from(services.clone()));
        let card = div()
            .id(SharedString::from(format!("appt-{}-{date}", a.id)))
            .debug_selector(|| format!("calendar-appointment-{}", a.id))
            .h_full()
            .pl(px(8.))
            .pr_1()
            .py(px(3.))
            .overflow_hidden()
            .rounded(crate::theme::radius_sm())
            .border_l(px(3.))
            .border_color(edge)
            .bg(bg)
            // Online bookings waiting for the salon's confirmation hold the slot but read as
            // provisional: outlined, with a mark below the time.
            .when(a.awaiting_approval(), |card| {
                card.border_t_1()
                    .border_r_1()
                    .border_b_1()
                    .border_color(theme::pending_fg())
            })
            .when(a.overbooked, |card| card.border_color(theme::conflict_fg()))
            .text_xs()
            .line_height(px(16.))
            .cursor_pointer()
            .hover(|s| s.shadow_md())
            .when(can_focus, |card| {
                card.tab_index(0)
                    .focus(|style| style.border_color(theme::text()))
            })
            .when(
                can_focus && self.calendar_edits_allowed && a.status == AppointmentStatus::Booked,
                |card| {
                    let id = a.id.clone();
                    let reviewed = ops::ReviewedAppointment::from(a);
                    card.on_key_down(cx.listener(move |this, event, window, cx| {
                        this.move_from_calendar_key(&id, &reviewed, date, event, window, cx);
                    }))
                },
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                if matches!(this.overlay, Overlay::None) {
                    this.open_details(&id, cx);
                    this.focus.focus(window, cx);
                }
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_1()
                    .child(
                        div()
                            .map(|name| {
                                if one_line {
                                    name.flex_initial()
                                } else {
                                    name.flex_1()
                                }
                            })
                            .min_w_0()
                            .font_weight(FontWeight::SEMIBOLD)
                            .truncate()
                            .child(SharedString::from(
                                item.appointment
                                    .attendee
                                    .as_ref()
                                    .map_or_else(|| item.client_name.clone(), |a| a.name.clone()),
                            )),
                    )
                    .when_some(inline_services, |d, services| {
                        d.child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_color(theme::text())
                                .child(services),
                        )
                    })
                    .when(indicators.iter().any(Option::is_some), |d| {
                        d.child(
                            div()
                                .flex()
                                .flex_none()
                                .flex_wrap()
                                .h(px(16.))
                                .max_w(relative(0.65))
                                .overflow_hidden()
                                .gap(px(2.))
                                .children(
                                    indicators
                                        .into_iter()
                                        .flatten()
                                        .map(|badge| badge.chip(self.t(badge.1), true)),
                                ),
                        )
                    }),
            )
            .when(!one_line, |card| {
                card.child(
                    div()
                        .flex()
                        .when(own_line, |lines| lines.flex_col())
                        .when(!own_line, |line| line.gap_1())
                        .min_w_0()
                        .child(div().flex_none().text_color(theme::muted()).child(
                            SharedString::from(format!(
                                "{} – {}",
                                self.hhmm(a.starts_at),
                                self.hhmm(a.ends_at),
                            )),
                        ))
                        .child(
                            div()
                                .when(!own_line, |line| line.flex_1())
                                .min_w_0()
                                .truncate()
                                .text_color(theme::text())
                                .child(SharedString::from(services)),
                        ),
                )
            })
            .when_some(self.booking_control_marks(a), |d, marks| {
                d.child(
                    div()
                        .text_xs()
                        .truncate()
                        .text_color(if a.awaiting_approval() {
                            theme::pending_fg()
                        } else {
                            theme::muted()
                        })
                        .child(SharedString::from(marks)),
                )
            })
            .when(a.services.iter().any(|s| s.processing.is_some()), |d| {
                let minutes: i64 = a
                    .services
                    .iter()
                    .filter_map(|s| s.processing.as_ref().map(|p| p.minutes))
                    .sum();
                d.child(div().text_xs().text_color(theme::text()).truncate().child(
                    SharedString::from(i18n::fill(
                        self.t(Key::ProcessingDuration),
                        &[("minutes", &minutes.to_string())],
                    )),
                ))
            });
        div()
            .absolute()
            .top(relative(top / total_h))
            .left(relative(lane as f32 / lane_count as f32))
            .w(relative(1.0 / lane_count as f32))
            .h(relative((end - start) / total_h))
            .px(px(3.0))
            .pb(px(1.0))
            .child(card)
            .into_any_element()
    }

    fn render_calendar_read_error(
        &self,
        selector: &'static str,
        retry: &'static str,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .debug_selector(move || selector.into())
            .flex_1()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap_3()
            .p_5()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::CalendarReadFailed)),
            )
            .child(
                div()
                    .text_color(theme::muted())
                    .child(self.t(Key::CalendarReadRetryHelp)),
            )
            .child(
                self.button(
                    retry,
                    self.t(Key::CalendarReadRetry),
                    Kind::Primary,
                    cx.listener(|this, _, _, cx| {
                        this.svc.wake(Wake::RepairCalendar);
                        this.reload(cx);
                    }),
                )
                .debug_selector(move || retry.into())
                .tab_index(0)
                .focus(|style| style.border_color(theme::text())),
            )
    }

    fn render_calendar(
        &self,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let Some(view) = &self.view else {
            return div().into_any_element();
        };
        if view.columns.is_empty() {
            return div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_color(theme::muted())
                .child(self.t(Key::NoStaff))
                .into_any_element();
        }
        let visible_columns = self.calendar_columns();
        let CalendarLayout {
            first,
            last,
            columns_width,
            columns: layouts,
        } = self.calendar_layout.get_or_init(|| {
            let (first, last) = if self.calendar_mode == CalendarMode::Week {
                self.period_views
                    .iter()
                    .map(|view| self.visible_hours(view))
                    .fold((8, 20), |(a, b), (c, d)| (a.min(c), b.max(d)))
            } else {
                self.visible_hours(view)
            };
            let columns: Vec<_> = visible_columns
                .iter()
                .map(|(date, column)| {
                    let (item_indices, bounds): (Vec<_>, Vec<_>) = column
                        .items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| {
                            self.includes_calendar_resource(&item.appointment)
                                && self.agenda_filter.matches(&item.appointment)
                        })
                        .map(|(index, item)| (index, appointment_bounds(item, *date, self.tz)))
                        .unzip();
                    let lanes = appointment_lanes(&bounds);
                    let width =
                        lanes.iter().map(|&(_, count)| count).max().unwrap_or(1) as f32 * 104.0;
                    CalendarColumnLayout {
                        item_indices,
                        bounds,
                        lanes,
                        // A week fits seven days beside the rail; a day keeps roomier columns.
                        width: width.max(if self.calendar_mode == CalendarMode::Week {
                            136.0
                        } else {
                            160.0
                        }),
                    }
                })
                .collect();
            let columns_width = columns.iter().map(|layout| layout.width).sum();
            CalendarLayout {
                first,
                last,
                columns_width,
                columns,
            }
        });
        let (first, last) = (*first, *last);
        let total_h = (last - first) as f32 * hour_px();
        // Keep an hour of cards beyond the viewport. Lane placement still uses the whole column.
        let height = f32::from(viewport.height);
        let handle = &self.vertical_scroll.handle;
        let last_body_height = f32::from(handle.bounds().size.height).min(height);
        // A booking just made is brought into view when its hour is scrolled out of the day.
        if let Some(minute) = self.reveal_minute.take()
            && last_body_height > 0.
        {
            let y = (minute as f32 / 60. - first as f32) * hour_px();
            let top = -f32::from(handle.offset().y);
            if y < top || y + hour_px() > top + last_body_height {
                let target =
                    (y - last_body_height / 3.).clamp(0., (total_h - last_body_height).max(0.));
                handle.set_offset(gpui::point(px(0.), px(-target)));
            }
        }
        let scroll_y =
            (-f32::from(handle.offset().y)).clamp(0., (total_h - last_body_height).max(0.));
        let visible_start = first as f32 * hour_px() + scroll_y;
        let visible_end = visible_start + height;
        let focus_end = visible_start + last_body_height;
        let width_for_focus = (f32::from(viewport.width) - GUTTER_PX - scrollbar::WIDTH).max(0.);
        let scroll_x = (-f32::from(self.horizontal_scroll.handle.offset().x))
            .clamp(0., (*columns_width - width_for_focus).max(0.));
        let mut column_left = 0.;
        let local_now = self.calendar_now.with_timezone(&self.tz);
        let today = local_now.date_naive();
        let minute = local_now.hour() * 60 + local_now.minute();
        let time_position = (first * 60..last * 60)
            .contains(&minute)
            .then(|| relative((minute - first * 60) as f32 / ((last - first) * 60) as f32));
        let hours = div()
            .w(px(GUTTER_PX))
            .flex_none()
            .relative()
            .h_full()
            .min_h(px(total_h))
            .children((first..last).map(|h| {
                div()
                    .absolute()
                    .debug_selector(|| format!("calendar-hour-{h}"))
                    .top(relative((h - first) as f32 / (last - first) as f32))
                    .mt(px(if h == first { 1. } else { -7. }))
                    .right(px(8.))
                    .text_xs()
                    .text_color(theme::muted())
                    .child(SharedString::from(format!("{h:02}:00")))
            }))
            .when_some(
                time_position.filter(|_| visible_columns.iter().any(|(date, _)| *date == today)),
                |rail, top| {
                    rail.child(
                        div()
                            .absolute()
                            .debug_selector(|| "calendar-now-label".to_string())
                            .top(top)
                            .mt(px(-9.))
                            .right(px(2.))
                            .px_1()
                            .rounded(crate::theme::radius_sm())
                            .bg(theme::conflict_fg())
                            .text_color(theme::conflict_bg())
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(local_now.format("%H:%M").to_string()),
                    )
                },
            );
        let selected_slot = self
            .slot_drag
            .as_ref()
            .and_then(|drag| drag.selection(self.vertical_scroll.handle.offset().y));
        let root = cx.entity().downgrade();
        let columns = visible_columns
            .iter()
            .enumerate()
            .map(|(index, (date, col))| {
                let CalendarColumnLayout {
                    item_indices,
                    bounds,
                    lanes,
                    width,
                } = &layouts[index];
                let left = column_left;
                column_left += *width;
                let weak = root.clone();
                let preview = selected_slot
                    .as_ref()
                    .filter(|slot| slot.date == *date && slot.staff_id == col.staff.id);
                div()
                    .debug_selector(|| format!("calendar-col-{index}"))
                    .flex_1()
                    .min_w(px(*width))
                    .relative()
                    .h_full()
                    .border_l_1()
                    .border_color(theme::line())
                    .child(
                        gpui::canvas(
                            // The hitbox keeps a raised popover or dialog from also starting a
                            // slot selection on the grid underneath it.
                            |bounds, window, _| {
                                window.insert_hitbox(bounds, gpui::HitboxBehavior::Normal)
                            },
                            move |bounds, hitbox, window, _| {
                                let clip = window.content_mask().bounds;
                                let weak = weak.clone();
                                window.on_mouse_event(
                                    move |event: &gpui::MouseDownEvent, phase, window, app| {
                                        if phase.bubble()
                                            && bounds.contains(&event.position)
                                            && clip.contains(&event.position)
                                            && hitbox.is_hovered(window)
                                        {
                                            let _ = weak.update(app, |root, _| {
                                                root.start_slot_drag(
                                                    index, bounds, first, last, event,
                                                )
                                            });
                                        }
                                    },
                                );
                                for hour in first..last {
                                    let y = bounds.top()
                                        + bounds.size.height
                                            * ((hour - first) as f32 / (last - first) as f32);
                                    if y >= clip.top() && y < clip.bottom() {
                                        window.paint_quad(gpui::fill(
                                            gpui::Bounds::new(
                                                gpui::point(bounds.left(), y),
                                                gpui::size(bounds.size.width, px(1.)),
                                            ),
                                            theme::line_soft(),
                                        ));
                                    }
                                }
                            },
                        )
                        .absolute()
                        .size_full(),
                    )
                    .when_some(preview, |column, slot| {
                        column.child(
                            div()
                                .absolute()
                                .debug_selector(|| "calendar-slot-selection".to_string())
                                .top(relative(
                                    (slot.start - i64::from(first) * 60) as f32 / total_h
                                        * hour_px()
                                        / 60.,
                                ))
                                .h(relative(
                                    (slot.end - slot.start) as f32 / total_h * hour_px() / 60.,
                                ))
                                .left_0()
                                .right_0()
                                .bg(theme::accent_soft())
                                .border_1()
                                .border_color(theme::accent()),
                        )
                    })
                    .children(
                        col.blocks
                            .iter()
                            .map(|block| self.render_time_off(block, *date, first, last, cx)),
                    )
                    .children(
                        item_indices
                            .iter()
                            .map(|&index| &col.items[index])
                            .zip(bounds.iter().copied().zip(lanes.iter().copied()))
                            .filter(|(_, ((start, end), _))| {
                                *end >= visible_start - hour_px()
                                    && *start <= visible_end + hour_px()
                            })
                            .map(|(item, (bounds, lanes))| {
                                let lane_width = *width / lanes.1 as f32;
                                let card_left = left + lane_width * lanes.0 as f32;
                                let horizontally_visible = *columns_width <= width_for_focus
                                    || (card_left + lane_width > scroll_x
                                        && card_left < scroll_x + width_for_focus);
                                let can_focus = last_body_height > 0.
                                    && horizontally_visible
                                    && bounds.1 > visible_start
                                    && bounds.0 < focus_end;
                                self.render_block(
                                    item,
                                    bounds,
                                    lanes,
                                    (*date, first, total_h),
                                    can_focus,
                                    cx,
                                )
                            }),
                    )
                    .when_some(time_position.filter(|_| *date == today), |column, top| {
                        column.child(
                            div()
                                .debug_selector(|| format!("calendar-now-line-{date}-{index}"))
                                .absolute()
                                .top(top)
                                .left_0()
                                .right_0()
                                .h(px(2.))
                                .bg(theme::conflict_fg()),
                        )
                    })
            });
        let heads = visible_columns
            .iter()
            .enumerate()
            .map(|(index, (date, col))| {
                let head = div()
                    .debug_selector(|| format!("calendar-head-{index}"))
                    .flex_1()
                    .min_w(px(layouts[index].width))
                    .h(px(HEAD_PX))
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .overflow_hidden()
                    .border_l_1()
                    .border_color(theme::line());
                if self.calendar_mode == CalendarMode::Week {
                    let is_today = *date == today;
                    head.justify_center()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(if is_today {
                                    theme::accent_text()
                                } else {
                                    theme::muted()
                                })
                                .child(SharedString::from(
                                    i18n::weekday_short(self.locale, date.weekday()).to_uppercase(),
                                )),
                        )
                        .child(
                            div()
                                .size(px(30.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_full()
                                .text_base()
                                .font_weight(FontWeight::SEMIBOLD)
                                .when(is_today, |day| {
                                    day.bg(theme::accent()).text_color(theme::on_accent())
                                })
                                .child(SharedString::from(date.format("%d").to_string())),
                        )
                } else {
                    let name = col.staff.display_name.clone();
                    let initials: String = name
                        .split_whitespace()
                        .filter_map(|word| word.chars().next())
                        .take(2)
                        .collect::<String>()
                        .to_uppercase();
                    let (tint, edge) = theme::service_color(None, &name);
                    head.child(
                        div()
                            .size(px(30.))
                            .flex()
                            .flex_none()
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .bg(tint)
                            .border_1()
                            .border_color(theme::alpha(edge, 0.4))
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(theme::text())
                            .child(SharedString::from(initials)),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .min_w_0()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .truncate()
                                    .child(SharedString::from(name)),
                            )
                            .when(col.staff.max_concurrent > 1, |d| {
                                d.child(
                                    div().text_xs().text_color(theme::muted()).truncate().child(
                                        SharedString::from(i18n::fill(
                                            self.t(Key::ConcurrentClients),
                                            &[("n", &col.staff.max_concurrent.to_string())],
                                        )),
                                    ),
                                )
                            }),
                    )
                }
            });
        let mut time_view = div()
            .id("calendar-scroll")
            .debug_selector(|| "calendar-scroll".to_string())
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.vertical_scroll.handle)
            .bg(theme::panel())
            .child(
                div()
                    .h_full()
                    .min_h(px(total_h))
                    .flex_none()
                    .flex()
                    .children(columns),
            );
        time_view.style().restrict_scroll_to_axis = Some(true);
        let mut days_view = div()
            .id("calendar-horizontal-scroll")
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_x_scroll()
            .track_scroll(&self.horizontal_scroll.handle)
            .child(
                div()
                    .w_full()
                    .h_full()
                    .min_w(px(*columns_width))
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex()
                            .flex_none()
                            .border_b_1()
                            .border_color(theme::line())
                            .bg(theme::panel())
                            .children(heads),
                    )
                    .child(time_view),
            );
        days_view.style().restrict_scroll_to_axis = Some(true);
        // The time labels and calendar have identical vertical viewports. Sharing their offset
        // keeps the labels aligned even when the wheel is over the fixed left rail.
        let mut hour_view = div()
            .id("calendar-hours-scroll")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.vertical_scroll.handle)
            .child(hours);
        hour_view.style().restrict_scroll_to_axis = Some(true);
        let hour_rail = div()
            .debug_selector(|| "calendar-hour-rail".to_string())
            .flex()
            .flex_col()
            .flex_none()
            .w(px(GUTTER_PX))
            .min_h_0()
            .bg(theme::panel())
            .child(
                div()
                    .flex_none()
                    .h(px(HEAD_PX + 1.))
                    .border_b_1()
                    .border_color(theme::line()),
            )
            .child(hour_view);
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .child(hour_rail)
                    .child(days_view)
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_none()
                            .w(px(scrollbar::WIDTH))
                            .child(div().flex_none().h(px(HEAD_PX + 1.)))
                            .child(self.vertical_scroll.render(scrollbar::Axis::Vertical, cx)),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_none()
                    .pl(px(GUTTER_PX))
                    .pr(px(scrollbar::WIDTH))
                    .child(
                        self.horizontal_scroll
                            .render(scrollbar::Axis::Horizontal, cx),
                    ),
            )
            .into_any_element()
    }

    // ---------------------------------------------------------------- render: overlays

    fn dismiss_overlay(&mut self, cx: &mut Context<Self>) {
        if self.leave_checkout_reward(cx) {
            return;
        }
        if let Overlay::Directory(desk) = &mut self.overlay
            && desk.close_group_picker()
        {
            cx.notify();
            return;
        }
        if self.saving_service_annotations() {
            return;
        }
        if self.dismiss_inventory_document_panel(cx) {
            return;
        }
        if self.dismiss_sales_history(cx) {
            return;
        }
        match &mut self.overlay {
            Overlay::None => return,
            Overlay::CommandPalette(palette) => {
                self.overlay = palette.take_previous();
                cx.notify();
                return;
            }
            Overlay::Plans(_) => {
                self.dismiss_benefit_plans(cx);
                return;
            }
            Overlay::Themes(_) => {
                self.overlay = Overlay::None;
                cx.notify();
                return;
            }
            Overlay::Block(_) => {
                self.close_block_form(cx);
                return;
            }
            Overlay::New(form)
                if form
                    .intake
                    .as_ref()
                    .is_some_and(booking_intake::BookingReview::blocks_dismissal) =>
            {
                return;
            }
            Overlay::New(form)
                if form
                    .visit_review
                    .as_ref()
                    .is_some_and(|review| review.blocks_dismissal()) =>
            {
                return;
            }
            Overlay::Operations(desk) if desk.is_busy() => return,
            Overlay::New(form)
                if form
                    .group
                    .as_ref()
                    .is_some_and(group_booking::GroupDraft::is_busy) =>
            {
                return;
            }
            Overlay::WalkIn(sale) if !sale.can_dismiss() => return,
            Overlay::WalkIn(sale) if sale.is_revision() => {
                self.leave_revision(cx);
                return;
            }
            Overlay::WalkInReceipt(review) if !review.can_go_back() => return,
            Overlay::WalkIn(_)
            | Overlay::WalkInReceipt(_)
            | Overlay::Unpaid(_)
            | Overlay::Operations(_) => {
                self.load_register(cx);
                return;
            }
            Overlay::GiftCards(_) => self.dismiss_gift_cards(cx),
            Overlay::IntakeForms(_) => self.close_intake_forms(cx),
            Overlay::SalonConfiguration(_) => self.close_salon_configuration(cx),
            Overlay::EmailDelivery(_) => self.dismiss_email_delivery(cx),
            Overlay::Marketing(_) => self.dismiss_marketing(cx),
            Overlay::Loyalty(_) => self.dismiss_loyalty(false, cx),
            Overlay::Whatsapp(_) => self.close_whatsapp_desk(cx),
            Overlay::BookingPolicy(_) => self.dismiss_booking_policy(cx),
            Overlay::ServiceAssignments(_) => self.close_service_assignment(cx),
            Overlay::ServiceCatalog(_) => self.close_service_catalog(cx),
            Overlay::ResourceRequirements(_) => self.close_resource_requirements(cx),
            Overlay::ResourcePools(_) => self.close_resource_pools(cx),
            Overlay::Combinations(_) => self.close_combinations(cx),
            Overlay::StaffAccess(_) => self.close_staff_access(cx),
            Overlay::AccountRoles(_) => self.close_account_roles(cx),
            Overlay::Directory(desk) if desk.care.is_some() => self.close_client_care(cx),
            Overlay::Directory(desk) if desk.intake.is_some() => self.back_record(cx),
            Overlay::Directory(desk) if desk.has_controls() => self.back_client_controls(cx),
            Overlay::Directory(desk) if desk.has_files_view() => self.close_client_files(cx),
            Overlay::ReviewModeration(desk) => {
                if !desk.dismiss_editor(cx) {
                    self.overlay = Overlay::None;
                }
            }
            Overlay::Inventory(desk) => {
                if !desk.dismiss_editor(cx) {
                    self.overlay = Overlay::None;
                }
            }
            Overlay::TeamShifts(desk) => {
                if !desk.dismiss_editor(cx) {
                    self.overlay = Overlay::None;
                }
            }
            Overlay::Reviews(desk) if desk.confirm.is_some() && !desk.busy => {
                desk.confirm = None;
            }
            Overlay::StaffPortraits(desk) => {
                if desk.dismiss() {
                    self.overlay = Overlay::None;
                }
            }
            Overlay::Details(details) if details.price_review.is_some() => {
                details.price_review = None;
            }
            Overlay::Details(details) if details.settlement_review.is_some() => {
                details.settlement_review = None;
            }
            Overlay::Details(details) if details.checkout.is_some() => {
                if !details
                    .checkout
                    .as_ref()
                    .is_some_and(|review| review.can_go_back())
                {
                    return;
                }
                details.checkout = None;
                details.checkout_access = None;
                if let Some(visit) = &mut details.visit_payment {
                    visit.receipt_closed();
                }
            }
            Overlay::Details(details) if details.visit_payment.is_some() => {
                if details
                    .visit_payment
                    .as_ref()
                    .is_some_and(visit_payment::Panel::sending)
                {
                    return;
                }
                details.visit_payment = None;
            }
            Overlay::Details(details)
                if details.note_draft.is_some()
                    && calendar::effective_appointment(&self.svc.store, &details.id)
                        .ok()
                        .flatten()
                        .is_some() =>
            {
                self.request_appointment_note_close(cx);
                return;
            }
            Overlay::Details(_) => self.close_appointment_details(false),
            _ => self.overlay = Overlay::None,
        }
        self.refresh_weekly_conflicts_if_ready(cx);
        cx.notify();
    }

    /// A standard dialog. On a small window it shrinks to fit and its content scrolls, so the
    /// actions at the bottom (confirm, cancel, close) always stay reachable.
    /// A dialog's size, or the whole page when a rail workspace is open as one.
    fn page_size_or(&self, size: (gpui::Pixels, gpui::Pixels)) -> (gpui::Pixels, gpui::Pixels) {
        self.page_frame
            .get()
            .map_or(size, |page| (page.width, page.height))
    }

    fn modal(&self, body: gpui::Div) -> gpui::Div {
        let viewport = self.modal_viewport;
        let (width, height) = self.page_size_or((
            px(560.).min((viewport.width - px(32.)).max(px(280.))),
            px(720.).min((viewport.height - px(32.)).max(px(240.))),
        ));
        self.modal_with_height(
            div().child(
                div()
                    .id("modal-content")
                    .size_full()
                    .max_h(height - px(40.))
                    .overflow_y_scroll()
                    .child(body.flex().flex_col().gap_3()),
            ),
            width,
            height,
            None,
        )
    }

    fn modal_with_height(
        &self,
        body: gpui::Div,
        width: gpui::Pixels,
        max_height: gpui::Pixels,
        backdrop_context: Option<&mut Context<Self>>,
    ) -> gpui::Div {
        if let Some(page) = self.page_frame.get() {
            // A workspace page beside the rail: no backdrop, the same card as the calendar.
            return div()
                .flex_1()
                .min_w_0()
                .h_full()
                .p(shell::PAGE_GUTTER)
                .child(
                    body.w(page.width)
                        .h(page.height)
                        .p_6()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .rounded(crate::theme::radius_xl())
                        .border_1()
                        .border_color(theme::line())
                        .bg(theme::panel())
                        .shadow_sm()
                        .overflow_hidden(),
                );
        }
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(theme::backdrop())
            .occlude()
            .when_some(backdrop_context, |frame, cx| {
                frame.child(
                    div()
                        .id("appointment-details-backdrop")
                        .absolute()
                        .top_0()
                        .left_0()
                        .size_full()
                        .on_click(cx.listener(|this, _, _, cx| this.dismiss_overlay(cx))),
                )
            })
            .child(
                body.w(width)
                    .max_h(max_height)
                    .p_5()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .rounded(crate::theme::radius_xl())
                    .border_1()
                    .border_color(theme::line())
                    .bg(theme::panel())
                    .shadow_2xl()
                    .occlude(),
            )
    }

    fn stepper(
        &self,
        prefix: &'static str,
        label: String,
        cx: &mut Context<Self>,
        step: fn(&mut Root, i64, &mut Context<Root>),
    ) -> gpui::Div {
        let mk = |suffix: &'static str, label: Key, minutes: i64, cx: &mut Context<Self>| {
            self.button(
                SharedString::from(format!("{prefix}-{suffix}")),
                self.t(label),
                Kind::Ghost,
                cx.listener(move |this, _, _, cx| step(this, minutes, cx)),
            )
        };
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .child(mk("d-", Key::MovePrevDay, -1440, cx))
            .child(mk("h-", Key::MoveHourEarlier, -60, cx))
            .child(mk("m-", Key::MoveEarlier, -15, cx))
            .child(
                div()
                    .px_2()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(SharedString::from(label)),
            )
            .child(mk("m+", Key::MoveLater, 15, cx))
            .child(mk("h+", Key::MoveHourLater, 60, cx))
            .child(mk("d+", Key::MoveNextDay, 1440, cx))
    }

    fn writable_staff_chips(
        &self,
        staff: &[Staff],
        prefix: &'static str,
        selected: &str,
        cx: &mut Context<Self>,
        pick: fn(&mut Root, String, &mut Context<Root>),
    ) -> gpui::Div {
        self.staff_chips(
            staff
                .iter()
                .filter(|member| self.can_edit_staff_calendar(&member.id)),
            prefix,
            selected,
            cx,
            pick,
        )
    }

    fn staff_chips<'a>(
        &self,
        staff: impl IntoIterator<Item = &'a Staff>,
        prefix: &'static str,
        selected: &str,
        cx: &mut Context<Self>,
        pick: fn(&mut Root, String, &mut Context<Root>),
    ) -> gpui::Div {
        div()
            .flex()
            .flex_wrap()
            .gap_2()
            .children(staff.into_iter().enumerate().map(|(i, member)| {
                let id = member.id.clone();
                self.chip(
                    (prefix, i),
                    SharedString::from(member.display_name.clone()),
                    member.id == selected,
                    cx.listener(move |this, _, _, cx| pick(this, id.clone(), cx)),
                )
                .tab_index(0)
                .focus(|style| style.border_color(theme::text()))
            }))
    }

    fn render_new(
        &self,
        f: &NewForm,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        if let Some(review) = &f.visit_review {
            return self.render_visit_review(review, viewport, cx);
        }
        if let Some(review) = &f.intake {
            return self.render_booking_intake(f, review, viewport, cx);
        }
        const CLIENT_LIMIT: usize = 12;
        let can_book = self.calendar_edits_allowed
            && f.staff_id
                .as_deref()
                .is_none_or(|id| self.can_edit_staff_calendar(id))
            && f.visit_parts
                .iter()
                .all(|part| self.can_edit_staff_calendar(&part.staff_id));
        let review_offline_price = f.combination.is_none()
            && self.status.connectivity != Connectivity::Online
            && !f.services.is_empty();
        let offline_price = if review_offline_price {
            salon_local_instant(self.tz, f.date, f.minutes)
                .map(|start| {
                    ops::offline_peak_quote(
                        &self.svc.store,
                        start,
                        &f.services,
                        f.staff_id.as_deref(),
                    )
                })
                .transpose()
                .map(Option::flatten)
        } else {
            Ok(None)
        };
        let price_error = offline_price.is_err();
        let price_snapshot_unknown = review_offline_price && matches!(offline_price, Ok(None));
        let offline_price = offline_price.ok().flatten();
        let price_adjustment = offline_price
            .as_ref()
            .filter(|price| price.review.is_some())
            .and_then(|price| {
                let currency = price.services.first()?.currency.as_str();
                let surcharge = self.amount_label(
                    price.services.iter().map(|line| line.surcharge_cents).sum(),
                    currency,
                );
                let total = self.amount_label(
                    price.services.iter().map(|line| line.price_cents).sum(),
                    currency,
                );
                Some(format!(
                    "{} · {total}",
                    i18n::fill(self.t(Key::PeakPriceSurcharge), &[("amount", &surcharge)])
                ))
            });
        let peak_review = offline_price.and_then(|price| price.review);
        // Staff may stack a booking on a busy professional after saying so explicitly; the API
        // checks the overbook permission and audits it.
        let offer_overbook = f.error == Some(Key::ConflictSlotTaken)
            && !f.overbook
            // Only when the server says this account may overbook (older servers do not say).
            && self.counter_setup.permissions.overbook != Some(false)
            && f.visit_parts.is_empty()
            && f.recurrence.is_none()
            && f.combination.is_none();
        let wide = viewport.width >= px(850.);
        let staff = f.staff_id.as_deref().unwrap_or_default();
        let combination_staff = f.combination.as_ref().map(|selection| {
            combination_booking::eligible_combination_staff(
                &self.staff,
                self.calendar_scope.as_deref(),
                &selection.offer,
            )
            .cloned()
            .collect::<Vec<_>>()
        });
        let search = f.client_search.read(cx).text().trim().to_owned();
        let selected_client = self
            .clients
            .iter()
            .find(|(id, _)| f.client_id.as_ref() == Some(id));
        let mut candidates: Vec<_> = if search.is_empty() {
            Vec::new()
        } else {
            self.clients
                .iter()
                .zip(&self.client_search_names)
                .filter(|((id, _), key)| {
                    f.client_id.as_ref() != Some(id)
                        && calendar::client_search_matches(key, &search)
                })
                .map(|(client, _)| client)
                .take(CLIENT_LIMIT + 1)
                .collect()
        };
        let has_more = candidates.len() > CLIENT_LIMIT;
        candidates.truncate(CLIENT_LIMIT);
        if let Some(selected) = selected_client {
            candidates.insert(0, selected);
        }
        let clients = div()
            .id("new-clients")
            .max_h(px(120.))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_1()
            .children(candidates.iter().map(|(id, name)| {
                let cid = id.clone();
                let label = match self.client_phones.get(id) {
                    Some(phone) => format!("{name} · {phone}"),
                    None => name.clone(),
                };
                self.chip(
                    SharedString::from(format!("client-{id}")),
                    SharedString::from(label),
                    f.client_id.as_deref() == Some(id.as_str()),
                    cx.listener(move |this, _, _, cx| {
                        if let Overlay::New(form) = &mut this.overlay {
                            form.client_id =
                                (form.client_id.as_deref() != Some(&cid)).then(|| cid.clone());
                            form.error = None;
                        }
                        cx.notify();
                    }),
                )
                .tab_index(0)
                .flex_none()
            }));
        let booking_fields = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(self.label(Key::TimeClockProfessional))
                    .child(self.writable_staff_chips(
                        combination_staff.as_deref().unwrap_or(&self.staff),
                        "new-staff",
                        staff,
                        cx,
                        Root::pick_new_staff,
                    )),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(self.label(Key::Client))
                            .child(
                                self.chip(
                                    "new-no-client",
                                    self.t(Key::NoClient),
                                    f.no_client,
                                    cx.listener(|this, _, _, cx| this.toggle_no_client(cx)),
                                )
                                .debug_selector(|| "new-no-client".into())
                                .tab_index(0)
                                .flex_none(),
                            ),
                    )
                    .when(f.no_client, |section| {
                        section.child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(self.t(Key::NoClientHelp)),
                        )
                    })
                    .when(!f.no_client, |section| {
                        section.child(f.client_search.clone())
                    })
                    .when(!f.no_client && !candidates.is_empty(), |section| {
                        section.child(clients)
                    })
                    .when(
                        !f.no_client && candidates.is_empty() && !search.is_empty(),
                        |section| {
                            section.child(
                                div()
                                    .text_sm()
                                    .text_color(theme::muted())
                                    .child(self.t(Key::NoMatchingClients)),
                            )
                        },
                    )
                    .when(!f.no_client && has_more, |section| {
                        section.child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(self.t(Key::RefineClientSearch)),
                        )
                    })
                    .when(!f.no_client && f.client_id.is_none(), |section| {
                        section.child(self.label(Key::NewClient)).child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(div().flex_1().min_w(px(120.)).child(f.new_client.clone()))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(120.))
                                        .child(f.new_client_phone.clone()),
                                ),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(self.label(Key::Start))
                    .child(self.render_start_fields(
                        "new-start",
                        &f.start,
                        f.date,
                        |this, minutes, cx| {
                            if let Overlay::New(form) = &mut this.overlay {
                                let total = form.minutes + minutes;
                                form.start.reset();
                                form.set_start(
                                    form.date + Span::days(total.div_euclid(1440)),
                                    total.rem_euclid(1440),
                                );
                            }
                            cx.notify();
                        },
                        cx,
                    ))
                    .when(f.editable_checkout(), |section| {
                        section.child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(self.t(Key::CheckoutTime))
                                .child(div().w(px(110.)).child(f.checkout.clone())),
                        )
                    })
                    .children(self.render_combination_slots(f, cx))
                    .when_some(f.selected_end, |section, end| {
                        section.child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
                            self.t(Key::SelectedSlotEnd),
                            &[("time", &format!("{:02}:{:02}", end / 60, end % 60))],
                        )))
                    }),
            )
            .child(f.notes.clone())
            .when(f.visit_parts.is_empty(), |fields| {
                fields.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(f.client_message.clone())
                        .child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::ClientMessageBookingHelp)),
                        ),
                )
            })
            .when(
                f.visit_parts.is_empty() && f.combination.is_none(),
                |fields| fields.child(self.render_recurrence(f.recurrence, f.series_override, cx)),
            )
            .when(!f.visit_parts.is_empty(), |fields| {
                fields.child(self.render_visit_parts(f, cx))
            });

        let search = calendar::fold_search(f.service_search.read(cx).text().trim());
        let combination_picker = self.render_booking_combinations(f, &search, cx);
        let offered = self.matching_services(f, &search);
        let adjustment = f.adjusted_minutes(&self.services, self.tz, cx);
        let visit_times = (|| {
            let last_minutes = adjustment.ok()?;
            let start = f
                .combination
                .as_ref()
                .and_then(|c| c.selected_start)
                .or_else(|| salon_local_instant(self.tz, f.date, f.minutes))?;
            let ordered = f
                .visit_parts
                .iter()
                .flat_map(|part| &part.service_ids)
                .chain(&f.services)
                .map(|id| {
                    let service = self.services.iter().find(|s| &s.id == id)?;
                    Some((
                        if Some(id) == f.services.last() {
                            last_minutes.unwrap_or(service.duration_minutes)
                        } else {
                            service.duration_minutes
                        },
                        service.buffer_minutes,
                    ))
                })
                .collect::<Option<Vec<_>>>()?;
            let (checkout, free) = calendar::visit_end_minutes(ordered)?;
            let label = |key, minutes| {
                let local = (start + Span::minutes(minutes)).with_timezone(&self.tz);
                let pattern = if local.date_naive() == f.date {
                    "%H:%M"
                } else {
                    "%d/%m %H:%M"
                };
                i18n::fill(self.t(key), &[("time", &local.format(pattern).to_string())])
            };
            let mut summary = label(Key::VisitCheckoutTime, checkout);
            if free != checkout {
                summary.push_str(" · ");
                summary.push_str(&label(Key::VisitFreeTime, free));
            }
            Some(summary)
        })();
        let selected_minutes: i64 = self
            .services
            .iter()
            .filter(|service| f.services.contains(&service.id))
            .map(|service| {
                if Some(&service.id) == f.services.last() {
                    adjustment
                        .ok()
                        .flatten()
                        .unwrap_or(service.duration_minutes)
                } else {
                    service.duration_minutes
                }
            })
            .sum();
        // The price of the selection with this professional, so the client hears it before
        // confirming. Hidden prices or mixed currencies show nothing rather than a misleading
        // figure.
        let selected_price = {
            let chosen: Vec<_> = self
                .services
                .iter()
                .filter(|service| f.services.contains(&service.id))
                .collect();
            let currency = chosen.first().map(|service| service.currency.as_str());
            let hidden = chosen.iter().any(|service| {
                matches!(service.price_type, Some(CatalogPrice::Hidden))
                    || Some(service.currency.as_str()) != currency
            });
            let from = chosen.iter().any(|service| {
                matches!(
                    service.price_type,
                    Some(CatalogPrice::From | CatalogPrice::Variable)
                )
            });
            currency
                .filter(|_| !hidden && f.combination.is_none())
                .map(|currency| {
                    let staff = f.staff_id.as_deref();
                    let total = chosen.iter().map(|service| service.price_with(staff)).sum();
                    i18n::fill(
                        self.t(if from {
                            Key::ServiceSelectionPriceFrom
                        } else {
                            Key::ServiceSelectionPrice
                        }),
                        &[("price", &self.amount_label(total, currency))],
                    )
                })
        };
        let service_picker =
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap_2()
                .p_3()
                .rounded(crate::theme::radius_lg())
                .border_1()
                .border_color(theme::line())
                .bg(theme::bg())
                .child(
                    div()
                        .text_base()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::Services)),
                )
                .when(f.combination.is_none(), |list| {
                    list.child(f.service_search.clone())
                })
                .when(
                    offered.is_empty() && combination_picker.is_none(),
                    |section| {
                        section.child(div().p_2().text_sm().text_color(theme::muted()).child(
                            self.t(if search.is_empty() {
                                Key::NoStaffServices
                            } else {
                                Key::NoMatchingServices
                            }),
                        ))
                    },
                )
                .child(
                    div()
                        .id("new-service-list")
                        .debug_selector(|| "new-service-list".to_string())
                        .track_scroll(&f.service_scroll)
                        .max_h((viewport.height * 0.53).clamp(px(144.), px(440.)))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .children(combination_picker)
                        .children(
                            offered
                                .into_iter()
                                .map(|service| self.new_service_row(f, service, cx)),
                        ),
                )
                // Below the list, so picking a service never moves the rows under the pointer.
                .when(
                    f.combination.is_none()
                        && f.recurrence.is_none()
                        && !f.services.is_empty()
                        && f.visit_parts.len() < 7,
                    |list| {
                        list.child(
                            self.button(
                                "visit-add-step",
                                self.t(Key::VisitAddStep),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.add_visit_part(cx)),
                            )
                            .tab_index(0)
                            .focus(|style| style.border_color(theme::text())),
                        )
                    },
                );

        let footer = div()
            .debug_selector(|| "new-appointment-footer".to_string())
            .flex_none()
            .flex()
            .flex_wrap()
            .justify_between()
            .items_center()
            .gap_2()
            .pt_3()
            .border_t_1()
            .border_color(theme::line())
            .when(price_snapshot_unknown, |row| {
                row.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::PeakPriceOfflineUnknown)),
                )
            })
            .when(price_error, |row| {
                row.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(Key::PeakPriceLoadFailed)),
                )
            })
            .when_some(price_adjustment, |row, adjustment| {
                row.child(div().text_sm().child(adjustment))
            })
            .child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
                self.t(Key::ServiceSelection),
                &[
                    ("count", &f.services.len().to_string()),
                    ("duration", &i18n::minutes_label(selected_minutes)),
                ],
            )))
            .when_some(visit_times, |row, times| {
                row.child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(times),
                )
            })
            .when_some(selected_price, |row, price| {
                row.child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(price),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(self.button(
                        "new-cancel",
                        self.t(Key::Cancel),
                        Kind::Ghost,
                        cx.listener(|this, _, _, cx| this.dismiss_overlay(cx)),
                    ))
                    .when(
                        can_book
                            && self.status.connectivity == Connectivity::Online
                            && f.visit_parts.is_empty()
                            && f.recurrence.is_none()
                            && f.combination.is_none(),
                        |actions| {
                            actions.child(self.button(
                                "new-group",
                                self.t(Key::GroupBooking),
                                if f.group.is_some() {
                                    Kind::Primary
                                } else {
                                    Kind::Ghost
                                },
                                cx.listener(|this, _, _, cx| this.toggle_group_booking(cx)),
                            ))
                        },
                    )
                    .when(can_book && offer_overbook, |actions| {
                        let peak_review = peak_review.clone();
                        actions.child(
                            self.button(
                                "new-overbook",
                                self.t(Key::OverbookAnyway),
                                Kind::Danger,
                                cx.listener(move |this, _, _, cx| {
                                    if let Overlay::New(form) = &mut this.overlay {
                                        form.overbook = true;
                                        form.error = None;
                                    }
                                    this.book_reviewed(peak_review.as_deref(), cx)
                                }),
                            )
                            .tab_index(0),
                        )
                    })
                    .when(can_book, |actions| {
                        actions.child(
                            self.button(
                                "new-book",
                                self.t(if f.group.is_some() {
                                    Key::GroupBook
                                } else if !f.visit_parts.is_empty() {
                                    Key::VisitReview
                                } else if f.recurrence.is_some() {
                                    Key::SeriesReview
                                } else {
                                    Key::Book
                                }),
                                Kind::Primary,
                                cx.listener(move |this, _, _, cx| {
                                    this.book_reviewed(peak_review.as_deref(), cx)
                                }),
                            )
                            .tab_index(0)
                            .focus(|style| style.border_color(theme::text())),
                        )
                    }),
            );
        self.modal_with_height(
            div()
                .debug_selector(|| "new-appointment-panel".to_string())
                .tab_group()
                .overflow_hidden()
                .child(
                    div()
                        .flex_none()
                        .text_xl()
                        .font_family(crate::theme::display_font())
                        .font_weight(FontWeight::BOLD)
                        .child(self.t(Key::NewAppointment)),
                )
                .child(
                    div()
                        .id("new-appointment-body")
                        .min_h_0()
                        .overflow_y_scroll()
                        .child(
                            div()
                                .flex()
                                .gap_4()
                                .when(wide, |body| body.items_start())
                                .when(!wide, |body| body.flex_col())
                                .child(booking_fields)
                                .child(service_picker),
                        )
                        .children(self.render_group_guests(f, cx)),
                )
                .when_some(
                    self.booking_form_error(f.error, can_book),
                    |panel, error| {
                        panel.child(
                            div()
                                .flex_none()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(error)),
                        )
                    },
                )
                .when(offer_overbook && can_book, |panel| {
                    panel.child(
                        div()
                            .flex_none()
                            .text_xs()
                            .text_color(theme::muted())
                            .child(self.t(Key::OverbookHelp)),
                    )
                })
                .child(footer),
            (viewport.width - px(24.)).clamp(px(0.), px(if wide { 900. } else { 560. })),
            (viewport.height - px(24.)).clamp(px(0.), px(720.)),
            None,
        )
    }

    fn booking_form_error(&self, error: Option<Key>, can_edit: bool) -> Option<Key> {
        self.calendar_read_failed
            .then_some(Key::CalendarReadFailed)
            .or(error)
            .or((!can_edit).then_some(Key::BookingIntakeAccessChanged))
    }

    fn matching_services(&self, f: &NewForm, search: &str) -> Vec<&Service> {
        let staff = f.staff_id.as_deref().unwrap_or_default();
        let performed: std::collections::HashSet<_> =
            ops::performed_services(&self.svc.store, staff)
                .unwrap_or_default()
                .into_iter()
                .collect();
        self.services
            .iter()
            .filter(|service| {
                service.active
                    && f.combination.is_none()
                    && performed.contains(&service.id)
                    && calendar::matches_booking_service(
                        &service.name,
                        service.category.as_deref(),
                        search,
                    )
                    && !f
                        .visit_parts
                        .iter()
                        .any(|part| part.service_ids.contains(&service.id))
                    && (f.services.contains(&service.id)
                        || ops::validate_catalogue_selection(
                            &self.services,
                            f.services
                                .iter()
                                .map(String::as_str)
                                .chain(std::iter::once(service.id.as_str())),
                        )
                        .is_ok())
            })
            .collect()
    }

    fn toggle_booking_service(
        &mut self,
        id: &str,
        displayed_quote: Option<&str>,
        cx: &mut Context<Self>,
    ) {
        if let Overlay::New(form) = &mut self.overlay {
            if let Some(index) = form.services.iter().position(|service| service == id) {
                form.services.remove(index);
                form.selected_quotes.remove(id);
            } else {
                form.services.push(id.to_owned());
                form.service_search
                    .update(cx, |field, cx| field.set_text("", cx));
                if let Some(quote) = displayed_quote {
                    form.selected_quotes.insert(id.to_owned(), quote.to_owned());
                }
            }
            form.error = None;
        }
        cx.notify();
    }

    fn new_service_row(
        &self,
        form: &NewForm,
        service: &Service,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let id = service.id.clone();
        let displayed_quote = service.quote_hash.clone();
        let selected = form.services.contains(&id);
        let mut duration = i18n::minutes_label(service.duration_minutes);
        if let Some(processing) = &service.processing {
            duration.push_str(" · ");
            duration.push_str(&i18n::fill(
                self.t(Key::ProcessingDuration),
                &[("minutes", &processing.minutes.to_string())],
            ));
        }
        div()
            .id(SharedString::from(format!("new-service-{id}")))
            .tab_index(0)
            .focus(|row| row.border_color(theme::text()))
            .flex_none()
            .flex()
            .items_center()
            .gap_2()
            .min_h(px(44.))
            .px_2()
            .py_1()
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(if selected {
                theme::accent()
            } else {
                theme::line()
            })
            .bg(if selected {
                theme::accent_soft()
            } else {
                theme::panel()
            })
            .hover(|row| row.bg(theme::accent_soft()))
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.toggle_booking_service(&id, displayed_quote.as_deref(), cx);
            }))
            .child(
                div()
                    .size(px(22.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .bg(if selected {
                        theme::accent()
                    } else {
                        theme::line_soft()
                    })
                    .text_color(if selected {
                        theme::on_accent()
                    } else {
                        theme::muted()
                    })
                    .child(if selected { "✓" } else { "+" }),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .child(service.name.clone()),
                    )
                    .child(div().text_xs().text_color(theme::muted()).child(duration)),
            )
            .child(
                div()
                    .flex_none()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(self.amount_label(
                        service.price_with(form.staff_id.as_deref()),
                        &service.currency,
                    )),
            )
    }

    fn amount_label(&self, cents: i64, currency: &str) -> String {
        i18n::amount_label(self.locale, cents, currency)
    }

    fn render_details(
        &self,
        d: &Details,
        viewport_height: gpui::Pixels,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        if self.calendar_access_unreadable {
            return self.modal_with_height(
                self.render_calendar_read_error(
                    "appointment-calendar-read-error",
                    "retry-appointment-calendar",
                    cx,
                ),
                px(560.),
                (viewport_height - px(24.)).clamp(px(0.), px(340.)),
                None,
            );
        }
        if let Some(review) = &d.price_review {
            return self.render_price_review(review, cx);
        }
        if let Some(review) = &d.settlement_review {
            return self.render_settlement_review(review, cx);
        }
        if let Some(checkout) = &d.checkout
            && d.visit_payment
                .as_ref()
                .is_none_or(|panel| panel.visible(self, d))
        {
            return self.render_checkout(checkout, cx);
        }
        if let Some(visit) = &d.visit_payment {
            return self.render_visit_payment(d, visit, viewport_height, cx);
        }
        let projection = calendar::appointment_view(&self.svc.store, &d.id).unwrap_or_default();
        let current = projection.appointment;
        let pending =
            self.svc.store.appointment_edit_sync(&d.id).ok() == Some(AppointmentEditSync::Pending);
        let client = current
            .as_ref()
            .map(|a| self.appointment_client_name(a))
            .unwrap_or_default();
        let stale = current.as_ref().is_none_or(|a| !d.reviewed.matches(a));
        let (shown_start, shown_staff) = current
            .as_ref()
            .map_or((d.reviewed.starts_at, d.reviewed.staff_id.as_str()), |a| {
                (a.starts_at, a.staff_id.as_str())
            });
        let editing_note = d.note_draft.is_some() && current.is_some();
        let editing_service_note =
            matches!(d.annotations, Some(annotations::Annotations::Editing(_)));
        let schedule_conflict = d.schedule_conflict();
        let action = schedule_conflict.map(|review| review.action);
        let waiting_for_conflict = schedule_conflict.is_some()
            && d.conflict_to_resolve().is_some_and(|id| {
                !self
                    .svc
                    .store
                    .appointment_conflict_review_ready(id, &d.id)
                    .unwrap_or(false)
            });
        let editable = !editing_note
            && !editing_service_note
            && !stale
            && !projection.stale_edits
            && !waiting_for_conflict
            && current.as_ref().is_some_and(|a| {
                a.status == AppointmentStatus::Booked && self.can_edit_staff_calendar(&a.staff_id)
            });
        let deposit = d.deposit_view(current.as_ref());
        let can_move =
            editable && action.is_none_or(|action| action == ops::AppointmentConflictAction::Move);
        let can_cancel = editable
            && action.is_none_or(|action| action == ops::AppointmentConflictAction::Cancel);
        let deposit_block = deposit
            .as_ref()
            .map_or(d.deposit_outcome_block, |view| view.status.attendance_block);
        let online = self.status.connectivity == Connectivity::Online;
        let annotation_ready = matches!(d.annotations, Some(annotations::Annotations::Ready(_)));
        let protection = deposit.as_ref().and_then(|view| view.private);
        let awaiting_deposit_sync = deposit.is_some() && d.has_newer_context(current.as_ref());
        let outcomes = current
            .as_ref()
            .filter(|a| {
                !editing_note
                    && !editing_service_note
                    && !stale
                    && !projection.stale_edits
                    && !waiting_for_conflict
                    && !awaiting_deposit_sync
                    && self.can_edit_staff_calendar(&a.staff_id)
                    && deposit_block.is_none()
            })
            .map_or(&[][..], |a| {
                ops::appointment_outcome_options(
                    a,
                    Utc::now(),
                    self.calendar_scope.as_deref() == Some("all"),
                )
            })
            .iter()
            .copied()
            .filter(|status| {
                action
                    .is_none_or(|action| action == ops::AppointmentConflictAction::Outcome(*status))
            });
        let changed =
            can_move && (d.start != d.reviewed.starts_at || d.staff_id != d.reviewed.staff_id);
        let content = div()
            .id("appointment-details")
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .min_w_0()
                            .text_xl()
                            .font_family(crate::theme::display_font())
                            .font_weight(FontWeight::BOLD)
                            .child(SharedString::from(client.clone())),
                    )
                    .when(pending, |x| {
                        x.child(self.badge(
                            self.t(Key::PendingBadge),
                            theme::pending_fg(),
                            theme::pending_bg(),
                        ))
                    }),
            )
            .when_some(
                current.as_ref().and_then(|a| self.booking_control_marks(a)),
                |d, marks| {
                    d.child(
                        div()
                            .debug_selector(|| "appointment-booking-controls".into())
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(SharedString::from(marks)),
                    )
                },
            )
            .when(
                current.as_ref().is_some_and(Appointment::awaiting_approval),
                |d| {
                    d.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::ApprovalPendingHelp)),
                    )
                },
            )
            .children(
                current.as_ref().and_then(|a| {
                    self.render_care_warning(&a.client_id, "appointment-care-warning")
                }),
            )
            .children(
                current
                    .as_ref()
                    .map(|a| self.appointment_messages(a))
                    .filter(|lines| !lines.is_empty())
                    .map(|lines| {
                        div()
                            .debug_selector(|| "appointment-client-messages".into())
                            .flex()
                            .flex_col()
                            .gap_1()
                            .text_sm()
                            .children(lines.into_iter().map(|line| div().child(line)))
                    }),
            )
            .when_some(
                current.as_ref().and_then(|a| a.home_visit.as_ref()),
                |d, visit| {
                    d.child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(
                        SharedString::from(i18n::fill(
                            self.t(Key::AppointmentHomeVisit),
                            &[("address", &format!("{}, {}", visit.address, visit.postcode))],
                        )),
                    ))
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(SharedString::from(i18n::fill(
                                self.t(Key::AppointmentHomeTravel),
                                &[
                                    ("zone", &visit.zone_name),
                                    ("minutes", &visit.travel_minutes.to_string()),
                                ],
                            ))),
                    )
                },
            )
            .when_some(
                current.as_ref().and_then(|a| a.attendee.as_ref()),
                |d, attendee| {
                    d.child(div().text_sm().child(SharedString::from(i18n::fill(
                        self.t(Key::AppointmentForBookedBy),
                        &[("name", &attendee.name), ("client", &client)],
                    ))))
                },
            )
            .child(
                div()
                    .text_sm()
                    .child(SharedString::from(match current.as_ref() {
                        Some(a) if a.starts_at == shown_start => format!(
                            "{} – {}",
                            self.date_time_label(shown_start),
                            self.hhmm(a.ends_at)
                        ),
                        _ => self.date_time_label(shown_start),
                    }))
                    .child(
                        div()
                            .text_color(theme::muted())
                            .child(SharedString::from(self.staff_name(shown_staff))),
                    ),
            )
            .when_some(
                action.and_then(|action| match action {
                    ops::AppointmentConflictAction::Move => Some(Key::ConflictMoveReview),
                    ops::AppointmentConflictAction::Cancel => Some(Key::ConflictCancelReview),
                    ops::AppointmentConflictAction::Outcome(_) => None,
                }),
                |details, key| {
                    details.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(key)),
                    )
                },
            )
            .when_some(
                schedule_conflict.and_then(|review| review.note.as_ref()),
                |details, note| {
                    let section = div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(self.label(Key::ConflictAppointmentProposedNote))
                        .child(div().text_sm().child(note.clone()));
                    let section = section.when_some(
                        d.conflict_to_resolve().filter(|_| !waiting_for_conflict),
                        |section, id| {
                            let id = id.to_owned();
                            section.child(self.button(
                                "copy-appointment-conflict-note",
                                self.t(Key::ConflictAppointmentCopyNote),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.copy_conflict_schedule_note(&id, cx)
                                }),
                            ))
                        },
                    );
                    details.child(section)
                },
            )
            .when_some(deposit.as_ref(), |details, deposit| {
                details.child(
                    self.render_appointment_protection(
                        deposit,
                        !matches!(
                            d.annotations,
                            Some(
                                annotations::Annotations::Loading { .. }
                                    | annotations::Annotations::Editing(_)
                            )
                        ),
                        online
                            && annotation_ready
                            && protection
                                .is_some_and(|p| p.checkout_id.is_some() && !p.receipt_restricted),
                        awaiting_deposit_sync,
                        cx,
                    ),
                )
            })
            .when_some(
                deposit_block.filter(|_| deposit.is_none()),
                |details, block| {
                    details.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(deposit_context::attendance_block_label(block))),
                    )
                },
            )
            .when_some(current.as_ref(), |x, appointment| {
                x.child(
                    div()
                        .debug_selector(|| "appointment-details-services".to_string())
                        .flex()
                        .flex_col()
                        .gap_1()
                        .children(appointment.services.iter().enumerate().map(
                            |(position, service)| {
                                let amount = if service.source_unpriced {
                                    self.t(Key::ImportedPriceUnknown).to_owned()
                                } else {
                                    self.amount_label(service.price_cents, &service.currency)
                                };
                                let line = div()
                                    .flex()
                                    .flex_wrap()
                                    .justify_between()
                                    .gap_2()
                                    .child(SharedString::from(service.name.clone()))
                                    .child(
                                        div()
                                            .text_color(theme::muted())
                                            .child(SharedString::from(amount)),
                                    );
                                div().text_sm().child(line).when_some(
                                    appointment
                                        .service_badges
                                        .iter()
                                        .find(|badge| badge.service_position == position),
                                    |line, badge| line.child(self.service_indicators(badge)),
                                )
                            },
                        ))
                        .when(appointment.externally_settled, |list| {
                            list.child(self.badge(
                                self.t(Key::SettlementSaved),
                                theme::text(),
                                theme::line_soft(),
                            ))
                        })
                        .when_some(appointment.external_balance, |list, balance| {
                            list.child(div().text_sm().child(self.external_balance_label(balance)))
                        })
                        .when(appointment.booksy_unpaid_confirmed, |list| {
                            list.child(div().text_sm().child(self.t(Key::BooksyUnpaidConfirmed)))
                        })
                        .when(
                            appointment.status != AppointmentStatus::Cancelled
                                && !appointment.externally_settled
                                && appointment.external_balance.is_none(),
                            |list| {
                                list.children(appointment.billing_review_reasons().filter_map(
                                    |reason| {
                                        let label = match reason {
                                            BillingReviewReason::PaidInBooksy => Key::ImportedPaid,
                                            BillingReviewReason::InvoicedInBooksy => {
                                                Key::ImportedInvoiced
                                            }
                                            BillingReviewReason::UnknownBooksyPayment => {
                                                Key::DueUnknownBooksyPayment
                                            }
                                            BillingReviewReason::BooksyBalanceChanged => {
                                                Key::DueBooksyBalanceChanged
                                            }
                                            BillingReviewReason::UnknownAmount => {
                                                return None;
                                            }
                                        };
                                        Some(self.badge(
                                            self.t(label),
                                            theme::pending_fg(),
                                            theme::pending_bg(),
                                        ))
                                    },
                                ))
                            },
                        ),
                )
            })
            .when_some(current.as_ref(), |body, appointment| {
                body.when(!appointment.resources.is_empty(), |body| {
                    let moved_locally = pending
                        && self
                            .svc
                            .store
                            .appointment(&appointment.id)
                            .ok()
                            .flatten()
                            .is_some_and(|saved| {
                                saved.starts_at != appointment.starts_at
                                    || saved.staff_id != appointment.staff_id
                            });
                    let label = if moved_locally {
                        Key::AppointmentResourcesPrevious
                    } else {
                        Key::AppointmentResources
                    };
                    body.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .text_sm()
                            .child(div().font_weight(FontWeight::SEMIBOLD).child(self.t(label)))
                            .children(appointment.resources.iter().map(|resource| {
                                div().child(SharedString::from(format!(
                                    "{} × {}",
                                    resource.name, resource.quantity
                                )))
                            })),
                    )
                })
                .child(self.render_annotations(appointment, d, !projection.stale_edits, cx))
                .when(online && !editing_note, |panel| {
                    panel.child(self.render_cancellation_fees(&d.fees, cx))
                })
                .when(!editing_note, |panel| {
                    panel
                        .children(self.render_related_visit(appointment, d, cx))
                        .children(self.visit_payment_button(appointment, d, cx))
                })
            })
            .when(!editing_note && !d.confirm_cancel, |view| {
                view.children(
                    current
                        .as_ref()
                        .and_then(|a| self.render_offline_charge(a, d, cx)),
                )
            })
            .when(
                !editing_note
                    && !d.confirm_cancel
                    && !pending
                    && (deposit.is_none()
                        || protection
                            .is_some_and(|p| p.checkout_id.is_none() && !p.receipt_restricted))
                    && current
                        .as_ref()
                        .is_some_and(|a| self.can_open_appointment_checkout(a)),
                |view| {
                    view.child(self.button(
                        "open-appointment-checkout",
                        self.t(Key::OpenAppointmentCheckout),
                        Kind::Primary,
                        cx.listener(|this, _, _, cx| this.open_appointment_checkout(cx)),
                    ))
                },
            )
            .when(
                !editing_note
                    && !pending
                    && current
                        .as_ref()
                        .is_some_and(|a| self.can_open_price_review(a)),
                |x| {
                    x.child(self.button(
                        "open-imported-price-review",
                        self.t(Key::ReviewImportedPrice),
                        Kind::Ghost,
                        cx.listener(|this, _, _, cx| this.open_price_review(cx)),
                    ))
                },
            )
            .when(!editing_note && !pending, |view| {
                view.children(
                    [
                        ("open-imported-settlement", SettlementMode::Full),
                        ("open-imported-partial-payment", SettlementMode::Partial),
                        ("open-imported-unpaid", SettlementMode::Unpaid),
                    ]
                    .into_iter()
                    .filter(|(_, mode)| {
                        current
                            .as_ref()
                            .is_some_and(|a| self.can_open_settlement_review(a, *mode))
                    })
                    .map(|(id, mode)| {
                        self.button(
                            id,
                            self.t(mode.title()),
                            Kind::Ghost,
                            cx.listener(move |this, _, _, cx| {
                                this.open_settlement_review(mode, cx)
                            }),
                        )
                    }),
                )
            })
            .when(can_move && !d.confirm_cancel, |x| {
                x.child(self.label(Key::MoveTo))
                    .child(self.render_start_fields(
                        "move",
                        &d.start_fields,
                        d.start.with_timezone(&self.tz).date_naive(),
                        |this, minutes, cx| {
                            let invalid = this.t(Key::ErrInvalidLocalStart);
                            if let Overlay::Details(d) = &mut this.overlay {
                                if let Some(start) =
                                    step_appointment_time(this.tz, d.start, minutes)
                                {
                                    d.start_fields.reset();
                                    d.set_start(start);
                                    d.error = None;
                                } else {
                                    d.error = Some(invalid.into());
                                }
                            }
                            cx.notify();
                        },
                        cx,
                    ))
                    .child(self.writable_staff_chips(
                        &self.staff,
                        "move-staff",
                        &d.staff_id,
                        cx,
                        |this, id, cx| {
                            if let Overlay::Details(d) = &mut this.overlay {
                                d.staff_id = id;
                                if let Some(review) = d.schedule_conflict_mut() {
                                    review.keep_staff = true;
                                }
                            }
                            cx.notify();
                        },
                    ))
            })
            .when_some(
                current.as_ref().and_then(|a| match a.status {
                    AppointmentStatus::Completed => Some(Key::Completed),
                    AppointmentStatus::NoShow => Some(Key::NoShow),
                    _ => None,
                }),
                |x, key| x.child(self.badge(self.t(key), theme::text(), theme::line_soft())),
            )
            .when(outcomes.clone().next().is_some(), |panel| {
                panel.child(div().flex().gap_2().children(outcomes.map(|status| {
                    let (id, label, kind) = if status == AppointmentStatus::Completed {
                        ("mark-completed", Key::MarkCompleted, Kind::Primary)
                    } else if d.confirm_no_show {
                        ("mark-no-show", Key::ConfirmNoShow, Kind::Danger)
                    } else {
                        ("mark-no-show", Key::MarkNoShow, Kind::Ghost)
                    };
                    self.button(
                        id,
                        self.t(label),
                        kind,
                        cx.listener(move |this, _, _, cx| {
                            if status == AppointmentStatus::NoShow
                                && let Overlay::Details(d) = &mut this.overlay
                                && !d.confirm_no_show
                            {
                                d.confirm_no_show = true;
                                cx.notify();
                                return;
                            }
                            this.set_outcome(status, Utc::now(), cx)
                        }),
                    )
                    .debug_selector(move || id.to_owned())
                })))
            })
            .when(!editing_note && !editing_service_note && stale, |x| {
                x.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(Key::AppointmentChanged)),
                )
                .when(current.is_some(), |x| {
                    x.child(self.button(
                        "review-current-appointment",
                        self.t(Key::ReviewCurrentAppointment),
                        Kind::Ghost,
                        cx.listener(|this, _, _, cx| this.review_updated_appointment(cx)),
                    ))
                })
            })
            .when(projection.stale_edits, |x| {
                x.child(
                    div()
                        .debug_selector(|| "appointment-queue-review".into())
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(Key::AppointmentEditsAwaitingSync)),
                )
            })
            .when(waiting_for_conflict, |x| {
                x.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(Key::ConflictAppointmentSync)),
                )
            })
            .when_some(
                d.cancel_form
                    .as_ref()
                    .filter(|_| can_cancel && d.confirm_cancel),
                |view, form| view.child(self.render_cancel_form(form, cx)),
            )
            .when_some(
                d.error
                    .clone()
                    .filter(|_| !stale || schedule_conflict.is_some()),
                |x, e| {
                    x.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(SharedString::from(e)),
                    )
                },
            );
        let footer = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .justify_between()
            .gap_2()
            .when(can_cancel, |x| {
                x.child(
                    self.button(
                        "cancel-appointment",
                        self.t(if d.confirm_cancel {
                            Key::ConfirmAppointmentCancellation
                        } else {
                            Key::CancelAppointment
                        }),
                        Kind::Danger,
                        cx.listener(|this, _, _, cx| this.cancel_appointment(cx)),
                    )
                    .debug_selector(|| "cancel-appointment".into()),
                )
            })
            .when_some(
                d.conflict_to_resolve()
                    .filter(|_| schedule_conflict.is_some()),
                |footer, id| {
                    let id = id.to_owned();
                    footer.child(self.button(
                        "keep-saved-appointment",
                        self.t(Key::ConflictAppointmentKeepSaved),
                        Kind::Ghost,
                        cx.listener(move |root, _, _, cx| {
                            root.resolve(&id, Resolution::Dismiss, cx)
                        }),
                    ))
                },
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .ml_auto()
                    .when(
                        self.calendar_edits_allowed
                            && !editing_note
                            && !editing_service_note
                            && current.is_some(),
                        |footer| {
                            footer.child(
                                self.button(
                                    "book-again",
                                    self.t(Key::BookAgain),
                                    Kind::Ghost,
                                    cx.listener(|this, _, window, cx| {
                                        this.book_again_from_details(window, cx)
                                    }),
                                )
                                .debug_selector(|| "book-again".into()),
                            )
                        },
                    )
                    .child(
                        self.button(
                            "details-close",
                            self.t(match d.return_to {
                                Some(AppointmentReturn::TeamShifts(_)) => Key::ShiftBackToSchedule,
                                Some(AppointmentReturn::Unpaid(_)) => Key::DueBack,
                                Some(AppointmentReturn::Conflict { .. }) => Key::Back,
                                None => Key::Close,
                            }),
                            Kind::Ghost,
                            cx.listener(|this, _, _, cx| this.dismiss_overlay(cx)),
                        )
                        .debug_selector(|| "calendar-details-close".to_string()),
                    )
                    .when(changed, |x| {
                        x.child(self.button(
                            "apply-move",
                            self.t(Key::ApplyMove),
                            Kind::Primary,
                            cx.listener(|this, _, _, cx| this.apply_move(cx)),
                        ))
                    }),
            );
        self.modal_with_height(
            div().tab_group().child(content).child(footer),
            // Wide enough for the whole "move to" row.
            px(680.),
            (viewport_height - px(24.)).clamp(px(0.), px(720.)),
            (!changed
                && !editing_note
                && !matches!(d.annotations, Some(annotations::Annotations::Editing(_))))
            .then_some(cx),
        )
    }

    fn render_conflicts(
        &self,
        editing: &Option<ConflictDraft>,
        error: &Option<String>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let cards = self.conflicts.iter().enumerate().map(|(i, c)| {
            let requested_outcome = requested_attendance(c);
            let kind = self.t(match c.kind.as_str() {
                "appointment.create" => Key::ConflictCreate,
                "appointment.reschedule" => Key::ConflictReschedule,
                "appointment.cancel" => Key::ConflictCancel,
                "appointment.set_status" => requested_outcome.unwrap_or(Key::ConflictOther),
                ops::APPOINTMENT_NOTES_KIND => Key::AppointmentAnnotations,
                "time_off.create" | "time_off.update" | "time_off.delete" => Key::TimeOff,
                "settings.update" => Key::SalonConfiguration,
                "service.staff_replace" => Key::ServiceAssignments,
                sob_core::store::SERVICE_CREATION_KIND => Key::CatalogNew,
                sob_core::http::PORTFOLIO_UPLOAD => Key::CatalogPhotos,
                sob_core::store::SERVICE_EDIT_KIND => Key::CatalogTitle,
                sob_core::service_resources::MUTATION_KIND => Key::ResourceRequirements,
                sob_core::resource_pools::CREATE | sob_core::resource_pools::UPDATE => {
                    Key::PoolManagement
                }
                sob_core::combinations::CREATE | sob_core::combinations::UPDATE => {
                    Key::CombinationManagement
                }
                sob_core::product_editor::CREATE | sob_core::product_editor::UPDATE => {
                    Key::InventoryProductDetails
                }
                sob_core::product_editor::PHOTO => Key::InventoryProductPhoto,
                sob_core::inventory_classifications::BRAND_LOGO => Key::InventoryBrandLogo,
                sob_core::inventory_documents::SUPPLIER_SAVE => Key::InventorySuppliers,
                sob_core::inventory_documents::RECEIVE_STOCK => Key::InventoryReceipts,
                sob_core::purchase_orders::PURCHASE_ORDER_WRITE => Key::InventoryOrders,
                sob_core::warehouses::SAVE => Key::InventoryWarehouses,
                sob_core::inventory_classifications::SAVE
                | sob_core::inventory_classifications::REORDER => Key::InventoryClassifications,
                sob_core::warehouses::TRANSFER => Key::InventoryWarehouseTransfer,
                sob_core::warehouses::ADJUST => Key::InventoryWarehouseAdjust,
                kind if kind.starts_with("care.") => Key::CareTitle,
                _ => Key::ConflictOther,
            });
            let when = c
                .payload
                .get("startsAt")
                .and_then(|v| v.as_str())
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|d| self.date_time_label(d.with_timezone(&Utc)))
                .unwrap_or_default();
            let attendance_appointment = requested_outcome.and_then(|_| {
                self.svc
                    .store
                    .appointment(&c.entity_id)
                    .ok()
                    .flatten()
                    .filter(|appointment| {
                        ops::calendar_scope_permits_edit(
                            self.calendar_scope.as_deref(),
                            Some(&appointment.staff_id),
                        )
                    })
            });
            let description = if let Some(appointment) = &attendance_appointment {
                format!(
                    "{} · {}",
                    self.date_time_label(appointment.starts_at),
                    self.appointment_client_name(appointment)
                )
            } else if c.kind == sob_core::warehouses::ADJUST
                && self.svc.store.can_read_cached_orders()
            {
                serde_json::from_value(c.payload.clone())
                    .ok()
                    .map_or_else(String::new, |command| {
                        self.warehouse_adjustment_description(&command)
                    })
            } else if matches!(
                c.kind.as_str(),
                sob_core::store::SERVICE_CREATION_KIND | sob_core::store::SERVICE_EDIT_KIND
            ) {
                c.payload
                    .pointer("/service/name")
                    .or_else(|| c.payload.pointer("/_reviewed/name"))
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_owned()
            } else {
                when
            };
            let staff = attendance_appointment
                .as_ref()
                .map(|appointment| appointment.staff_id.as_str())
                .or_else(|| c.payload["staffId"].as_str())
                .map(|s| self.staff_name(s))
                .unwrap_or_default();
            let mid = c.mutation_id.clone();
            let draft = editing.as_ref().filter(|e| e.mutation_id == c.mutation_id);
            let card = div()
                .flex()
                .flex_col()
                .gap_2()
                .p_3()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::conflict_fg())
                .bg(theme::conflict_bg())
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .items_center()
                        .child(div().font_weight(FontWeight::SEMIBOLD).child(kind))
                        .child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(SharedString::from(format!("{description} {staff}"))),
                        ),
                )
                .child(div().text_sm().child(
                    if c.kind == "appointment.create"
                        && (c.reason == "conflict" || c.payload.get("peakPriceReview").is_some())
                    {
                        self.t(Key::ConflictReviewedTerms)
                    } else if matches!(
                        c.kind.as_str(),
                        sob_core::warehouses::SAVE
                            | sob_core::warehouses::TRANSFER
                            | sob_core::warehouses::ADJUST
                    ) && matches!(
                        c.reason.as_str(),
                        "conflict" | "replica_generation_changed" | "generation_changed"
                    ) {
                        self.t(Key::InventoryWarehouseChanged)
                    } else {
                        self.conflict_reason(&c.reason)
                    },
                ));
            if !c.is_appointment() || c.requires_restored_review() {
                let m = mid.clone();
                return card.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .when(c.is_time_off_revision_conflict(), |row| {
                            let id = mid.clone();
                            row.child(self.button(
                                ("review-time-off", i),
                                self.t(Key::TimeOffReview),
                                Kind::Primary,
                                cx.listener(move |root, _, _, cx| {
                                    root.review_block_conflict(&id, cx)
                                }),
                            ))
                        })
                        .when(
                            c.requires_restored_review()
                                && self.appointment_note_conflict_access(c),
                            |row| {
                                let id = mid.clone();
                                row.child(self.button(
                                    ("copy-restored-appointment-note", i),
                                    self.t(Key::CopyNoteDraft),
                                    Kind::Ghost,
                                    cx.listener(move |root, _, _, cx| {
                                        root.copy_appointment_note_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == "settings.update"
                                && c.payload.get("expectedRevision").is_some()
                                && self.can_configure_salon(),
                            |row| {
                                row.child(self.button(
                                    ("c-settings", i),
                                    self.t(Key::SalonConfiguration),
                                    Kind::Primary,
                                    cx.listener(|root, _, _, cx| root.open_salon_configuration(cx)),
                                ))
                            },
                        )
                        .when(
                            (c.requires_restored_review()
                                && c.kind != ops::APPOINTMENT_NOTES_KIND
                                && !matches!(
                                    c.kind.as_str(),
                                    sob_core::inventory_documents::SUPPLIER_SAVE
                                        | sob_core::inventory_documents::RECEIVE_STOCK
                                        | sob_core::purchase_orders::PURCHASE_ORDER_WRITE
                                ))
                                || matches!(
                                    c.kind.as_str(),
                                    "service.staff_replace"
                                        | sob_core::store::SERVICE_CREATION_KIND
                                ),
                            |row| {
                                let details = serde_json::json!({
                                    "kind": c.kind,
                                    "createdAt": c.created_at,
                                    "entityId": c.entity_id,
                                    "payload": c.payload,
                                });
                                row.child(self.button(
                                    ("c-copy", i),
                                    self.t(Key::ConflictCopyChange),
                                    Kind::Ghost,
                                    move |_, _, cx| {
                                        if let Ok(text) = serde_json::to_string_pretty(&details) {
                                            cx.write_to_clipboard(gpui::ClipboardItem::new_string(
                                                text,
                                            ));
                                        }
                                    },
                                ))
                            },
                        )
                        .when(
                            c.kind == "service.staff_replace" && self.can_configure_salon(),
                            |row| {
                                let id = c.entity_id.clone();
                                let mutation_id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("c-service-assignments", i),
                                    self.t(Key::AssignmentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_service_assignments(Some((&id, &mutation_id)), cx)
                                    }),
                                ))
                            },
                        )
                        .when(c.kind == sob_core::store::SERVICE_CREATION_KIND, |row| {
                            let id = c.mutation_id.clone();
                            row.child(self.button(
                                ("c-service-create", i),
                                self.t(Key::CatalogReview),
                                Kind::Primary,
                                cx.listener(move |root, _, _, cx| {
                                    root.open_catalog_creation(Some(&id), cx)
                                }),
                            ))
                        })
                        .when(
                            c.kind == sob_core::store::SERVICE_EDIT_KIND
                                && self.can_create_catalogue_item(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("c-service-edit", i),
                                    self.t(Key::CatalogReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_catalog_edit_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == sob_core::service_resources::MUTATION_KIND
                                && self.can_create_catalogue_item(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-resource-configuration", i),
                                    self.t(Key::CatalogReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_resource_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            matches!(
                                c.kind.as_str(),
                                sob_core::resource_pools::CREATE | sob_core::resource_pools::UPDATE
                            ) && self.can_create_catalogue_item(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-resource-pool", i),
                                    self.t(Key::CatalogReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_resource_pools(Some(&id), cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            matches!(
                                c.kind.as_str(),
                                sob_core::combinations::CREATE | sob_core::combinations::UPDATE
                            ) && self.can_create_catalogue_item(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-combination", i),
                                    self.t(Key::CatalogReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_combinations(Some(&id), cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            matches!(
                                c.kind.as_str(),
                                sob_core::product_editor::CREATE | sob_core::product_editor::UPDATE
                            ) && self.svc.store.can_queue_product_edits(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-product", i),
                                    self.t(Key::InventoryReviewLatest),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_product_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(c.kind == sob_core::product_editor::PHOTO, |row| {
                            let id = c.mutation_id.clone();
                            row.child(self.button(
                                ("review-product-photo", i),
                                self.t(Key::InventoryPhotoReview),
                                Kind::Primary,
                                cx.listener(move |root, _, _, cx| {
                                    root.open_product_photo_conflict(&id, cx)
                                }),
                            ))
                        })
                        .when(
                            matches!(
                                c.kind.as_str(),
                                sob_core::inventory_documents::SUPPLIER_SAVE
                                    | sob_core::inventory_documents::RECEIVE_STOCK
                                    | sob_core::purchase_orders::PURCHASE_ORDER_WRITE
                            ) && self.svc.store.can_queue_product_edits(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-inventory-document", i),
                                    self.t(Key::InventoryDocumentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_inventory_document_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            matches!(
                                c.kind.as_str(),
                                sob_core::warehouses::SAVE
                                    | sob_core::warehouses::TRANSFER
                                    | sob_core::warehouses::ADJUST
                            ) && self.svc.store.can_read_cached_orders()
                                && self.status.connectivity == Connectivity::Online,
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-warehouse", i),
                                    self.t(Key::InventoryDocumentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_warehouse_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == sob_core::inventory_classifications::BRAND_LOGO
                                && self.svc.store.can_queue_product_edits()
                                && self.status.connectivity == Connectivity::Online,
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-brand-logo", i),
                                    self.t(Key::InventoryDocumentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_brand_logo_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == sob_core::inventory_classifications::REORDER
                                && self.svc.store.can_queue_product_edits()
                                && self.status.connectivity == Connectivity::Online,
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-classification-order", i),
                                    self.t(Key::InventoryDocumentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_classification_order_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == sob_core::inventory_classifications::SAVE
                                && self.svc.store.can_queue_product_edits(),
                            |row| {
                                let id = c.mutation_id.clone();
                                row.child(self.button(
                                    ("review-classification", i),
                                    self.t(Key::InventoryDocumentReview),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_classification_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind == sob_core::http::PORTFOLIO_UPLOAD
                                && self.svc.store.cached_catalogue_access(),
                            |row| {
                                let id = mid.clone();
                                row.child(self.button(
                                    ("c-portfolio", i),
                                    self.t(Key::CatalogPhotosCurrent),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_portfolio_upload_conflict(&id, cx)
                                    }),
                                ))
                            },
                        )
                        .when(
                            c.kind != sob_core::product_editor::PHOTO
                                && c.kind != sob_core::http::PORTFOLIO_UPLOAD,
                            |row| {
                                row.child(self.button(
                                    ("c-dismiss", i),
                                    self.t(Key::ConflictDismiss),
                                    Kind::Ghost,
                                    cx.listener(move |this, _, _, cx| {
                                        this.resolve(&m, Resolution::Dismiss, cx)
                                    }),
                                ))
                            },
                        ),
                );
            }
            if let Some(dr) = draft {
                let m = mid.clone();
                let (start, staff_id) = (dr.start, dr.staff_id.clone());
                return card
                    .child(self.stepper(
                        "c-step",
                        self.date_time_label(dr.start),
                        cx,
                        |this, minutes, cx| {
                            let invalid = this.t(Key::ErrInvalidLocalStart);
                            if let Overlay::Conflicts {
                                editing: Some(e),
                                error,
                            } = &mut this.overlay
                            {
                                if let Some(start) =
                                    step_appointment_time(this.tz, e.start, minutes)
                                {
                                    e.start = start;
                                    *error = None;
                                } else {
                                    *error = Some(invalid.into());
                                }
                            }
                            cx.notify();
                        },
                    ))
                    .child(self.writable_staff_chips(
                        &self.staff,
                        "c-staff",
                        &dr.staff_id,
                        cx,
                        |this, id, cx| {
                            if let Overlay::Conflicts {
                                editing: Some(e), ..
                            } = &mut this.overlay
                            {
                                e.staff_id = id;
                            }
                            cx.notify();
                        },
                    ))
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(self.button(
                                ("c-back", i),
                                self.t(Key::Back),
                                Kind::Ghost,
                                cx.listener(|this, _, _, cx| {
                                    this.overlay = Overlay::Conflicts {
                                        editing: None,
                                        error: None,
                                    };
                                    cx.notify();
                                }),
                            ))
                            .when(!self.calendar_read_failed, |actions| {
                                actions.child(self.button(
                                    ("c-apply", i),
                                    self.t(Key::ApplyMove),
                                    Kind::Primary,
                                    cx.listener(move |this, _, _, cx| {
                                        this.resolve(
                                            &m,
                                            Resolution::Reschedule {
                                                starts_at: start,
                                                staff_id: Some(staff_id.clone()),
                                            },
                                            cx,
                                        )
                                    }),
                                ))
                            }),
                    );
            }
            let (m1, m2, m3, m4) = (mid.clone(), mid.clone(), c.clone(), mid.clone());
            let new_booking = c.kind == "appointment.create";
            let book_anyway = new_booking
                && c.reason == "slot_taken"
                && c.payload.get("peakPriceReview").is_none()
                && c.payload.get("combination").is_none()
                && self.calendar_edits_allowed
                // Only when the server says this account may overbook (older servers do not say).
                && self.counter_setup.permissions.overbook != Some(false);
            card.child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(
                        !new_booking || (self.calendar_edits_allowed && c.reason != "conflict"),
                        |x| {
                            x.child(self.button(
                                ("c-resched", i),
                                self.t(if new_booking {
                                    Key::ConflictPickNewTime
                                } else {
                                    Key::ReviewCurrentAppointment
                                }),
                                Kind::Primary,
                                cx.listener(move |this, _, _, cx| {
                                    this.start_conflict_edit(&m3, cx)
                                }),
                            ))
                        },
                    )
                    .when(book_anyway, |x| {
                        x.child(
                            self.button(
                                ("c-overbook", i),
                                self.t(Key::OverbookAnyway),
                                Kind::Ghost,
                                cx.listener(move |this, _, _, cx| {
                                    this.resolve(&m4, Resolution::BookAnyway, cx)
                                }),
                            )
                            .debug_selector(move || format!("conflict-overbook-{i}")),
                        )
                    })
                    .when(new_booking, |x| {
                        x.child(self.button(
                            ("c-cancel", i),
                            self.t(Key::ConflictDropBooking),
                            Kind::Danger,
                            cx.listener(move |this, _, _, cx| {
                                this.resolve(&m1, Resolution::Cancel, cx)
                            }),
                        ))
                    })
                    .child(self.button(
                        ("c-dismiss", i),
                        self.t(Key::ConflictDismiss),
                        Kind::Ghost,
                        cx.listener(move |this, _, _, cx| {
                            this.resolve(&m2, Resolution::Dismiss, cx)
                        }),
                    )),
            )
        });
        self.modal(
            div()
                .child(
                    div()
                        .text_lg()
                        .font_weight(FontWeight::BOLD)
                        .child(self.t(Key::Conflicts)),
                )
                .when(self.conflicts.is_empty(), |x| {
                    x.child(
                        div()
                            .text_color(theme::muted())
                            .child(self.t(Key::NoConflicts)),
                    )
                })
                .child(
                    div()
                        .id("conflict-list")
                        .flex()
                        .flex_col()
                        .gap_3()
                        .overflow_y_scroll()
                        .children(cards),
                )
                .when_some(error.clone(), |x, e| {
                    x.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(SharedString::from(e)),
                    )
                })
                .child(div().flex().justify_end().child(self.button(
                    "conflicts-close",
                    self.t(Key::Close),
                    Kind::Ghost,
                    cx.listener(|this, _, _, cx| {
                        this.overlay = Overlay::None;
                        cx.notify();
                    }),
                ))),
        )
    }
}

/// The theme chosen on the web travels with the replica, so it also applies offline.
fn apply_saved_theme(store: &sob_core::store::Store) {
    // `SOB_THEME_PREVIEW` shows another theme for visual QA without changing the account's choice.
    let preview = std::env::var("SOB_THEME_PREVIEW")
        .ok()
        .filter(|id| !id.trim().is_empty());
    let saved = store.get_meta(sob_core::sync::THEME_META).ok().flatten();
    theme::set_theme(preview.or(saved).as_deref().unwrap_or(theme::DEFAULT_ID));
}

impl Render for Root {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(field) = self.pending_focus.take() {
            field.read(cx).handle().focus(window, cx);
        }
        self.follow_settings_return(cx);
        if matches!(self.screen, Screen::Main)
            && !self.login.server_editor
            && window.focused(cx).is_none()
        {
            self.focus.focus(window, cx);
        }
        theme::set_dark(self.theme_override.unwrap_or(matches!(
            window.appearance(),
            gpui::WindowAppearance::Dark | gpui::WindowAppearance::VibrantDark
        )));
        #[cfg(target_os = "linux")]
        let title_bar = crate::linux_window::client_title_bar(window, self.locale);
        #[cfg(not(target_os = "linux"))]
        let title_bar = None::<gpui::Div>;
        #[cfg(target_os = "linux")]
        let title_height = if title_bar.is_some() {
            crate::linux_window::CLIENT_TITLE_HEIGHT
        } else {
            px(0.)
        };
        #[cfg(not(target_os = "linux"))]
        let title_height = px(0.);
        let viewport = window.viewport_size();
        let content_viewport =
            gpui::size(viewport.width, (viewport.height - title_height).max(px(0.)));
        self.modal_viewport = content_viewport;
        self.show_typed_start(cx);
        let base = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .relative()
            .bg(theme::bg())
            .text_color(theme::text());
        let content = if self.login.server_editor {
            base.child(self.render_server_editor(cx))
        } else {
            match self.screen {
                Screen::Login => base.child(self.render_login(cx)),
                Screen::Main if self.desk.locked() => base.child(self.render_desk_lock(cx)),
                Screen::Main => {
                    let page = self.is_workspace_page();
                    self.page_frame.set(page.then(|| {
                        gpui::size(
                            (content_viewport.width - self.rail_width() - shell::PAGE_GUTTER * 2.)
                                .max(px(320.)),
                            (content_viewport.height - shell::PAGE_GUTTER * 2.).max(px(240.)),
                        )
                    }));
                    let overlay = match &self.overlay {
                        Overlay::None => None,
                        Overlay::CalendarShortcuts => {
                            Some(self.render_calendar_shortcuts(content_viewport, cx))
                        }
                        Overlay::CommandPalette(palette) => {
                            Some(self.render_command_palette(palette, content_viewport, cx))
                        }
                        Overlay::Themes(picker) => {
                            Some(self.render_theme_picker(picker, content_viewport, cx))
                        }
                        Overlay::Plans(desk) => {
                            Some(self.render_benefit_plans(desk, content_viewport, cx))
                        }
                        Overlay::Backups(desk) => {
                            Some(self.render_backups(desk, content_viewport, cx))
                        }
                        Overlay::OfflinePayments => {
                            Some(self.render_offline_payments(content_viewport, cx))
                        }
                        Overlay::Cloud(desk) => {
                            Some(self.render_web_management(desk, content_viewport, cx))
                        }
                        Overlay::SalonConfiguration(desk) => {
                            Some(self.render_salon_configuration(desk, content_viewport, cx))
                        }
                        Overlay::Whatsapp(desk) => {
                            Some(self.render_whatsapp_desk(desk, content_viewport, cx))
                        }
                        Overlay::EmailDelivery(desk) => {
                            Some(self.render_email_delivery(desk, content_viewport, cx))
                        }
                        Overlay::Marketing(desk) => {
                            Some(self.render_marketing(desk, content_viewport, cx))
                        }
                        Overlay::BookingPolicy(desk) => {
                            Some(self.render_booking_policy(desk, content_viewport, cx))
                        }
                        Overlay::IntakeForms(desk) => {
                            Some(self.render_intake_forms(desk, content_viewport, cx))
                        }
                        Overlay::New(f) => Some(self.render_new(f, content_viewport, cx)),
                        Overlay::Slot(slot) => Some(self.render_slot_actions(slot, cx)),
                        Overlay::Details(d) => {
                            Some(self.render_details(d, content_viewport.height, cx))
                        }
                        Overlay::Block(f) => Some(self.render_block_form(f, content_viewport, cx)),
                        Overlay::Blocks => Some(self.render_time_off_list(cx)),
                        Overlay::Inbox(inbox) => {
                            Some(self.render_inbox(inbox, content_viewport, cx))
                        }
                        Overlay::Cash(desk) => Some(self.render_cash_register(desk, cx)),
                        Overlay::Loyalty(desk) => {
                            Some(self.render_loyalty(desk, content_viewport, cx))
                        }
                        Overlay::WalkIn(sale) => {
                            Some(self.render_walk_in(sale, content_viewport, cx))
                        }
                        Overlay::WalkInReceipt(review) => Some(self.render_checkout(review, cx)),
                        Overlay::GiftCards(desk) => {
                            Some(self.render_gift_cards(desk, content_viewport, cx))
                        }
                        Overlay::SalesHistory(history) => {
                            Some(self.render_sales_history(history, content_viewport, cx))
                        }
                        Overlay::Unpaid(desk) => {
                            Some(self.render_unpaid(desk, content_viewport, cx))
                        }
                        Overlay::Inventory(desk) => {
                            Some(self.render_inventory(desk, content_viewport, cx))
                        }
                        Overlay::Reports(desk) => {
                            Some(self.render_reports(desk, content_viewport, cx))
                        }
                        Overlay::Commissions(desk) => {
                            Some(self.render_commissions(desk, content_viewport, cx))
                        }
                        Overlay::Operations(desk) => {
                            Some(self.render_operations(desk, content_viewport, cx))
                        }
                        Overlay::CalendarDate(picker) => {
                            Some(self.render_calendar_date(picker, content_viewport, cx))
                        }
                        Overlay::TeamShifts(desk) => {
                            Some(self.render_team_shifts(desk, content_viewport, cx))
                        }
                        Overlay::TimeClock(desk) => {
                            Some(self.render_time_clock(desk, content_viewport, cx))
                        }
                        Overlay::Messages(desk) => {
                            Some(self.render_messages(desk, content_viewport, cx))
                        }
                        Overlay::StaffPortraits(desk) => {
                            Some(self.render_staff_portraits(desk, content_viewport, cx))
                        }
                        Overlay::AccountRoles(desk) => {
                            Some(self.render_account_roles(desk, content_viewport, cx))
                        }
                        Overlay::StaffAccess(desk) => {
                            Some(self.render_staff_access(desk, content_viewport, cx))
                        }
                        Overlay::ServiceAssignments(desk) => {
                            Some(self.render_service_assignments(desk, content_viewport, cx))
                        }
                        Overlay::ServiceCatalog(desk) => {
                            Some(self.render_service_catalog(desk, content_viewport, cx))
                        }
                        Overlay::ResourceRequirements(desk) => {
                            Some(self.render_resource_requirements(desk, content_viewport, cx))
                        }
                        Overlay::ResourcePools(desk) => {
                            Some(self.render_resource_pools(desk, content_viewport, cx))
                        }
                        Overlay::Combinations(desk) => {
                            Some(self.render_combinations(desk, content_viewport, cx))
                        }
                        Overlay::Reviews(desk) => {
                            Some(self.render_review_requests(desk, content_viewport, cx))
                        }
                        Overlay::ReviewModeration(desk) => {
                            Some(self.render_review_moderation(desk, content_viewport, cx))
                        }
                        Overlay::Waitlist(desk) => {
                            Some(self.render_waitlist(desk, content_viewport, cx))
                        }
                        Overlay::Directory(directory) => {
                            Some(self.render_directory(directory, content_viewport, cx))
                        }
                        Overlay::Conflicts { editing, error } => {
                            Some(self.render_conflicts(editing, error, cx))
                        }
                    };
                    self.page_frame.set(None);
                    if page {
                        // A rail workspace replaces the calendar beside the rail.
                        base.flex()
                            .flex_row()
                            .child(self.render_rail(cx))
                            .children(overlay)
                            .children(self.render_account_popover(cx))
                            .children(self.render_centre_menu(cx))
                    } else {
                        let main_viewport = gpui::size(
                            (content_viewport.width
                                - self.rail_width()
                                - shell::PAGE_GUTTER * 2.
                                - px(2.))
                            .max(px(0.)),
                            content_viewport.height,
                        );
                        let calendar = div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_h_0()
                            .mx(shell::PAGE_GUTTER)
                            .mb(px(16.))
                            .rounded(theme::radius_xl())
                            .border_1()
                            .border_color(theme::line())
                            .bg(theme::panel())
                            .shadow_sm()
                            .overflow_hidden()
                            .when(self.calendar_read_failed, |frame| {
                                frame.child(self.render_calendar_read_error(
                                    "calendar-read-error",
                                    "retry-calendar-read",
                                    cx,
                                ))
                            })
                            .when(!self.calendar_read_failed, |frame| {
                                frame
                                    .when(self.calendar_preferences_open, |frame| {
                                        frame.child(self.render_calendar_preferences(cx))
                                    })
                                    .when(
                                        self.agenda_filters_open
                                            && self.calendar_mode != CalendarMode::Resources,
                                        |frame| frame.child(self.render_agenda_filter(cx)),
                                    )
                                    .when(self.calendar_mode == CalendarMode::Resources, |frame| {
                                        frame.child(
                                            self.render_resource_calendar(main_viewport.width, cx),
                                        )
                                    })
                                    .when(self.calendar_mode != CalendarMode::Resources, |frame| {
                                        frame.children(self.render_calendar_resource_filter(cx))
                                    })
                                    .when(self.calendar_mode == CalendarMode::Week, |frame| {
                                        frame.child(self.render_week_controls(cx))
                                    })
                                    .when(self.team_calendar_visible(), |frame| {
                                        frame.child(self.render_overview_filter(cx)).child(
                                            self.render_team_calendar(main_viewport.width, cx),
                                        )
                                    })
                                    .when(self.calendar_mode.is_overview(), |frame| {
                                        frame
                                            .child(self.render_overview_filter(cx))
                                            .child(self.render_calendar_overview(cx))
                                    })
                                    .when(
                                        self.calendar_mode != CalendarMode::Resources
                                            && !self.calendar_mode.is_overview()
                                            && !self.team_calendar_visible(),
                                        |frame| {
                                            frame
                                                .when(
                                                    self.calendar_mode == CalendarMode::Day
                                                        && !self.overview_staff.is_empty(),
                                                    |frame| {
                                                        frame.child(
                                                            self.render_overview_staff_filter(cx),
                                                        )
                                                    },
                                                )
                                                .child(self.render_calendar(main_viewport, cx))
                                        },
                                    )
                            });
                        base.flex()
                            .flex_row()
                            .child(self.render_rail(cx))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .flex_1()
                                    .min_w_0()
                                    .h_full()
                                    .child(self.render_header(cx))
                                    .child(self.render_calendar_toolbar(cx))
                                    .child(calendar),
                            )
                            .when(
                                !self.calendar_access_unreadable && !self.notices.is_empty(),
                                |d| d.child(self.render_notices(cx)),
                            )
                            .children(self.render_slot_tooltip(viewport, title_height))
                            .children(self.render_account_popover(cx))
                            .children(self.render_centre_menu(cx))
                            .children(overlay)
                    }
                }
            }
        };
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let content = content.children(
            self.update_button(cx)
                .map(|button| div().absolute().bottom(px(10.)).left(px(10.)).child(button)),
        );
        window.set_rem_size(theme::base_size());
        div()
            .size_full()
            .font_family(theme::text_font())
            .track_focus(&self.focus)
            .flex()
            .flex_col()
            .text_color(theme::text())
            .capture_any_mouse_down(
                cx.listener(|this, _: &gpui::MouseDownEvent, _, _| this.touch_desk()),
            )
            .capture_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                this.touch_desk();
                if matches!(this.screen, Screen::Main)
                    && !this.login.server_editor
                    && (this.desk_key(&event.keystroke.key, cx)
                        || this.command_palette_key(event, window, cx)
                        || this.theme_picker_key(event, cx))
                {
                    cx.stop_propagation();
                }
            }))
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.key == "tab"
                    && matches!(this.overlay, Overlay::CalendarShortcuts)
                {
                    cx.stop_propagation();
                    return;
                }
                if event.keystroke.key == "tab"
                    && matches!(this.screen, Screen::Main)
                    && !this.login.server_editor
                    && (matches!(
                        this.overlay,
                        Overlay::None
                            | Overlay::Directory(_)
                            | Overlay::Details(_)
                            | Overlay::New(_)
                            | Overlay::Marketing(_)
                            | Overlay::Loyalty(_)
                            | Overlay::Waitlist(_)
                    ) || this.checkout_review_mut().is_some())
                {
                    if event.keystroke.modifiers.shift {
                        window.focus_prev(cx);
                    } else {
                        window.focus_next(cx);
                    }
                    cx.stop_propagation();
                    return;
                }
                if event.keystroke.key == "escape"
                    && matches!(this.screen, Screen::Main)
                    && !this.login.server_editor
                    && !matches!(this.overlay, Overlay::None)
                {
                    if !event.is_held {
                        this.dismiss_overlay(cx);
                        if matches!(this.overlay, Overlay::None) {
                            this.focus.focus(window, cx);
                        }
                    }
                    cx.stop_propagation();
                    return;
                }
                this.handle_calendar_shortcut(event, window, cx);
            }))
            .on_mouse_move(cx.listener(|this, event: &gpui::MouseMoveEvent, _, cx| {
                this.touch_desk();
                this.drag_slot(event, cx)
            }))
            .capture_any_mouse_up(cx.listener(|this, event: &gpui::MouseUpEvent, _, cx| {
                this.finish_slot_drag(event, cx)
            }))
            .children(title_bar)
            .child(content)
    }
}

#[cfg(test)]
mod tests {
    //! Interaction tests: real `Root` view, real SQLite replica, GPUI's deterministic test
    //! runtime. The API URL points at a closed port, so everything here is the offline path.

    use gpui::TestAppContext;
    use serde_json::json;
    use sob_core::auth::{FileTokenStore, TokenStore};
    use sob_core::store::Store;

    #[test]
    fn calendar_lanes_keep_overlapping_cards_separate_and_reclaim_width() {
        assert_eq!(
            super::appointment_lanes(&[(0.0, 22.0), (10.0, 32.0), (22.0, 36.0), (60.0, 90.0)]),
            vec![(0, 2), (1, 2), (0, 2), (0, 1)],
        );
    }

    use super::*;

    const ANA: &str = "01a1d81e-0000-7000-8000-000000000001";
    const BEA: &str = "01a1d81e-0000-7000-8000-000000000002";
    pub(super) const CUT: &str = "01a1d81e-0000-7000-8000-0000000000a1";
    pub(super) const NAILS: &str = "01a1d81e-0000-7000-8000-0000000000a2";
    const LUCIA: &str = "01a1d81e-0000-7000-8000-0000000000c1";
    pub(super) const EXISTING: &str = "01a1d81e-0000-7000-8000-0000000000e1";
    const T0: &str = "2026-03-01T10:00:00.000Z";

    fn up(seq: i64, entity: &str, id: &str, data: serde_json::Value) -> RawChange {
        RawChange {
            seq,
            entity: entity.into(),
            id: id.into(),
            op: "upsert".into(),
            data: Some(data),
        }
    }

    /// A signed-in desk with a synced replica: two stylists, services, one client, one booking.
    pub(super) fn desk() -> (tempfile::TempDir, Config) {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            api_url: "http://127.0.0.1:9".into(),
            api_url_locked: false,
            data_dir: dir.path().to_path_buf(),
            locale: Locale::En,
            start_date: Some("2026-03-09".parse().unwrap()),
            start_view: None,
        };
        let session = Session {
            cookie: "better-auth.session_token=x".into(),
            oauth: None,
            user_id: "u".into(),
            name: "Owner".into(),
            email: "o@x.test".into(),
            role: "owner".into(),
        };
        let mut store = Store::open(&config.db_path(&session)).unwrap();
        store
            .apply_page(
                &[
                    up(1, "salon_settings", "1", json!({"name": "SoB", "timezone": "America/Argentina/Buenos_Aires",
                        "slotGranularityMinutes": 15, "minNoticeMinutes": 60, "maxDaysAhead": 60, "updatedAt": T0})),
                    up(2, "staff", ANA, json!({"id": ANA, "displayName": "Ana", "active": true, "userId": null, "updatedAt": T0})),
                    up(3, "staff", BEA, json!({"id": BEA, "displayName": "Bea", "active": true, "userId": null, "updatedAt": T0})),
                    up(4, "service", CUT, json!({"id": CUT, "name": "Haircut", "description": null, "durationMinutes": 45, "bufferMinutes": 15, "priceCents": 1, "currency": "ARS", "active": true, "updatedAt": T0, "quoteHash": "a".repeat(64)})),
                    up(5, "service", NAILS, json!({"id": NAILS, "name": "Manicure", "description": null, "durationMinutes": 45, "bufferMinutes": 0, "priceCents": 1, "currency": "ARS", "active": true, "updatedAt": T0, "quoteHash": "a".repeat(64)})),
                    up(6, "service_staff", "l1", json!({"id": "l1", "serviceId": CUT, "staffId": ANA})),
                    up(7, "service_staff", "l2", json!({"id": "l2", "serviceId": NAILS, "staffId": BEA})),
                    up(8, "client", LUCIA, json!({"id": LUCIA, "name": "Lucia", "phone": null, "email": null, "notes": null, "createdAt": T0, "updatedAt": T0})),
                    up(9, "appointment", EXISTING, json!({"id": EXISTING, "staffId": ANA, "clientId": LUCIA,
                        "startsAt": "2026-03-09T15:00:00.000Z", "endsAt": "2026-03-09T16:00:00.000Z", "status": "booked",
                        "notes": null, "version": 3, "services": [{"serviceId": CUT, "name": "Haircut", "durationMinutes": 45, "bufferMinutes": 15, "priceCents": 1, "currency": "ARS"}],
                        "createdAt": T0, "updatedAt": T0})),
                ],
                9,
            )
            .unwrap();
        FileTokenStore::new(config.session_path())
            .save(&session)
            .unwrap();
        (dir, config)
    }

    pub(super) fn open(cx: &mut TestAppContext) -> (tempfile::TempDir, gpui::WindowHandle<Root>) {
        let (dir, config) = desk();
        let win = cx.add_window(|window, cx| Root::new(config, window, cx));
        cx.run_until_parked();
        (dir, win)
    }

    fn outbox_kinds(root: &Root) -> Vec<String> {
        root.svc
            .store
            .outbox(50)
            .unwrap()
            .into_iter()
            .map(|e| e.kind)
            .collect()
    }

    #[gpui::test]
    async fn ctrl_k_searches_everything_and_escape_returns_to_the_page(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.overlay = Overlay::Blocks;
            cx.notify();
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "ctrl-k m a n i");
        win.update(cx, |root, _, cx| {
            assert!(matches!(root.overlay, Overlay::CommandPalette(_)));
            let hits = root.palette_hits(cx);
            assert!(hits.iter().any(|hit| hit.title == "Manicure"
                && hit.target == command_palette::Target::Service(NAILS.into())));
            assert!(hits.iter().all(|hit| hit.title != "Haircut"));
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "escape");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::Blocks))
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "ctrl-k b e a");
        win.update(cx, |root, _, cx| {
            let hits = root.palette_hits(cx);
            assert_eq!(hits[0].title, "Bea");
            assert_eq!(hits[0].target, command_palette::Target::Staff(BEA.into()));
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "ctrl-k");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::Blocks))
        })
        .unwrap();

        win.update(cx, |root, _, cx| {
            root.overlay = Overlay::None;
            cx.notify();
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "ctrl-k b l o c k s");
        win.update(cx, |root, _, cx| {
            let hits = root.palette_hits(cx);
            assert_eq!(hits.len(), 1);
            assert_eq!(
                hits[0].target,
                command_palette::Target::Place(command_palette::Place::TimeOff)
            );
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "down enter");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::Blocks))
        })
        .unwrap();
    }

    #[gpui::test]
    async fn unreadable_calendar_access_preserves_an_open_booking_until_the_next_read(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let session = FileTokenStore::new(config.session_path())
            .load()
            .unwrap()
            .unwrap();
        let connection = rusqlite::Connection::open(config.db_path(&session)).unwrap();
        let win = cx.add_window(|window, cx| Root::new(config, window, cx));
        win.update(cx, |root, window, cx| {
            root.svc.stop_sync();
            let access_keys = [
                ("calendar_scope", "all"),
                ("time_off_scope", "all"),
                ("viewer_edit_calendar", "1"),
                ("sync_generation", "initial"),
            ];
            for (key, value) in access_keys {
                root.svc.store.set_meta(key, value).unwrap();
            }
            root.reload(cx);
            root.open_new(window, cx);
            let Overlay::New(form) = &root.overlay else {
                panic!("expected the booking form");
            };
            form.notes
                .update(cx, |field, cx| field.set_text("Synthetic draft", cx));

            for (key, value) in access_keys {
                connection
                    .execute("UPDATE meta SET value = x'ff' WHERE key = ?1", [key])
                    .unwrap();
                root.reload(cx);
                assert!(matches!(root.overlay, Overlay::New(_)));
                assert!(
                    root.calendar_read_failed && !root.calendar_edits_allowed,
                    "{key}"
                );
                assert_eq!(root.calendar_scope.as_deref(), Some("all"));
                root.book(cx);
                assert!(outbox_kinds(root).is_empty());

                let data_version = root.svc.store.data_version().unwrap();
                root.svc.store.set_meta(key, value).unwrap();
                assert_eq!(root.svc.store.data_version().unwrap(), data_version);
                root.tick(cx);
                assert!(
                    !root.calendar_read_failed && root.calendar_edits_allowed,
                    "{key}"
                );
                assert!(matches!(&root.overlay, Overlay::New(form)
                    if form.notes.read(cx).text() == "Synthetic draft"));
            }

            connection
                .execute(
                    "INSERT INTO meta (key, value) VALUES ('client_directory', x'ff')",
                    [],
                )
                .unwrap();
            root.tick(cx);
            assert!(!root.calendar_read_failed && root.calendar_edits_allowed);

            connection
                .execute(
                    "UPDATE meta SET value = 'none' WHERE key = 'calendar_scope'",
                    [],
                )
                .unwrap();
            root.tick(cx);
            assert!(!root.calendar_edits_allowed);
            assert!(matches!(root.overlay, Overlay::None));

            connection
                .execute("DELETE FROM meta WHERE key = 'calendar_scope'", [])
                .unwrap();
            root.tick(cx);
            root.open_new(window, cx);
            assert!(matches!(root.overlay, Overlay::New(_)));
            connection
                .execute(
                    "INSERT INTO meta (key, value) VALUES ('calendar_scope', 'none')",
                    [],
                )
                .unwrap();
            root.tick(cx);
            assert!(matches!(root.overlay, Overlay::None));

            root.svc
                .store
                .set_meta("client_directory", "allowed")
                .unwrap();
            root.open_directory(cx);
            assert!(matches!(root.overlay, Overlay::Directory(_)));
            connection
                .execute(
                    "UPDATE meta SET value = x'ff' WHERE key = 'viewer_edit_calendar'",
                    [],
                )
                .unwrap();
            connection
                .execute(
                    "UPDATE meta SET value = 'denied' WHERE key = 'client_directory'",
                    [],
                )
                .unwrap();
            root.reload(cx);
            assert!(root.calendar_read_failed);
            assert!(matches!(root.overlay, Overlay::None));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn appointment_details_are_hidden_while_calendar_access_is_unreadable(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let session = FileTokenStore::new(config.session_path())
            .load()
            .unwrap()
            .unwrap();
        let connection = rusqlite::Connection::open(config.db_path(&session)).unwrap();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.svc
                .store
                .set_meta("viewer_edit_calendar", "1")
                .unwrap();
            root.open_details(EXISTING, cx);
            root.notices.push((
                CalendarNoticeKind::New,
                root.svc.store.appointment(EXISTING).unwrap().unwrap(),
                Instant::now() + Duration::from_secs(60),
            ));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-details-services").is_some());
        assert!(cx.debug_bounds("calendar-notices").is_some());

        connection
            .execute(
                "UPDATE meta SET value = x'ff' WHERE key = 'viewer_edit_calendar'",
                [],
            )
            .unwrap();
        root.update(cx, |root, cx| root.reload(cx));
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-calendar-read-error").is_some());
        assert!(cx.debug_bounds("appointment-details-services").is_none());
        assert!(cx.debug_bounds("calendar-notices").is_none());

        root.update(cx, |root, cx| {
            root.svc
                .store
                .set_meta("viewer_edit_calendar", "1")
                .unwrap();
            root.tick(cx);
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-details-services").is_some());
    }

    #[gpui::test]
    async fn an_unreadable_calendar_blocks_new_appointments_until_it_recovers(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        cx.run_until_parked();
        cx.update(|window, app| {
            root.update(app, |root, cx| {
                root.svc.stop_sync();
                assert!(root.calendar_edits_allowed);
                root.svc
                    .store
                    .set_meta("client_directory", "allowed")
                    .unwrap();
                ops::create_time_off(
                    &mut root.svc.store,
                    BEA,
                    "2026-03-09T21:00:00Z".parse().unwrap(),
                    "2026-03-09T21:30:00Z".parse().unwrap(),
                    "Retained offline block",
                )
                .unwrap();
                root.open_new(window, cx);
                assert!(matches!(root.overlay, Overlay::New(_)));
                root.date = NaiveDate::MAX;
                root.set_calendar_mode(CalendarMode::Month, cx);
                assert!(!root.calendar_edits_allowed);
                root.book(cx);
                assert!(matches!(&root.overlay, Overlay::New(form)
                    if root.booking_form_error(form.error, false) == Some(Key::CalendarReadFailed)));
                assert_eq!(outbox_kinds(root), ["time_off.create"]);
                root.overlay = Overlay::None;
                root.open_new(window, cx);
                root.open_block(None, root.date, cx);
                assert!(matches!(root.overlay, Overlay::None));
                root.open_directory(cx);
                assert!(matches!(root.overlay, Overlay::Directory(_)));
                root.overlay = Overlay::None;
                cx.notify();
            });
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-read-error").is_some());
        let retry = cx.debug_bounds("retry-calendar-read").unwrap().center();
        cx.simulate_click(retry, Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-read-error").is_some());
        root.update(cx, |root, _| {
            root.date = "2026-03-09".parse().unwrap();
            root.calendar_mode = CalendarMode::Day;
        });
        cx.simulate_click(retry, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(root.calendar_edits_allowed);
            assert!(!root.calendar_read_failed);
            assert_eq!(root.view.as_ref().unwrap().columns[0].items.len(), 1);
            assert_eq!(outbox_kinds(root), ["time_off.create"]);
        });
    }

    #[gpui::test]
    async fn a_saved_session_opens_the_calendar_straight_away_even_offline(
        cx: &mut TestAppContext,
    ) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, _| {
            assert!(matches!(root.screen, Screen::Main));
            let view = root.view.as_ref().expect("day view");
            assert_eq!(
                view.columns
                    .iter()
                    .map(|c| c.staff.display_name.as_str())
                    .collect::<Vec<_>>(),
                ["Ana", "Bea"]
            );
            assert_eq!(view.columns[0].items.len(), 1);
            assert_eq!(view.columns[0].items[0].client_name, "Lucia");
        })
        .unwrap();
    }

    #[gpui::test]
    async fn appointment_badges_distinguish_partial_billing_and_keep_note_flags(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = open(cx);
        window
            .update(cx, |root, _, _| {
                let mut item = root.view.as_ref().unwrap().columns[0].items[0].clone();
                let service = item.appointment.services[0].clone();
                item.appointment.services.push(service);
                item.appointment.service_badges.push(CalendarServiceBadge {
                    service_position: 0,
                    paid: true,
                    invoiced: true,
                    billing_source: Some(CalendarBillingSource::Booksy),
                    requested: true,
                    internal_note: true,
                    customer_comment: true,
                });
                item.pending = true;
                let labels = appointment_badges::calendar(&item)
                    .into_iter()
                    .flatten()
                    .map(|badge| root.t(badge.1))
                    .collect::<Vec<_>>();
                assert_eq!(
                    labels,
                    [
                        root.t(Key::PendingBadge),
                        root.t(Key::AppointmentPartialBillingBadge),
                        root.t(Key::RequestedProfessional),
                        root.t(Key::AppointmentInternalNote),
                        root.t(Key::AppointmentCustomerComment),
                    ]
                );
                let tooltip =
                    appointment_badges::service(&item.appointment.service_badges[0])[0].unwrap();
                assert_eq!(root.t(tooltip.1), root.t(Key::ImportedPaid));
            })
            .unwrap();
    }

    #[gpui::test]
    async fn web_calendar_link_uses_the_connected_server_and_current_view(cx: &mut TestAppContext) {
        let (_dir, window) = open(cx);
        window
            .update(cx, |root, _, cx| {
                assert_eq!(
                    root.cloud_calendar_url().unwrap().as_str(),
                    format!(
                        "http://127.0.0.1:9/admin/calendar?date={}&view=day",
                        root.date
                    )
                );
                root.set_calendar_mode(CalendarMode::Week, cx);
                let link = root.cloud_calendar_url().unwrap();
                let query: std::collections::HashMap<_, _> = link.query_pairs().collect();
                assert_eq!(query["date"], root.date.to_string());
                assert_eq!(query["view"], "week");
                assert_eq!(query["staff"], root.week_staff_id);
            })
            .unwrap();
    }

    #[gpui::test]
    async fn an_older_queued_cancellation_keeps_current_details_readable(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (entity, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        entity.update(cx, |root, cx| {
            root.svc.stop_sync();
            let store = &mut root.svc.store;
            let mut saved = store.appointment(EXISTING).unwrap().unwrap();
            ops::cancel_appointment(store, EXISTING).unwrap();
            saved.starts_at += chrono::Duration::hours(2);
            saved.ends_at += chrono::Duration::hours(2);
            saved.version += 1;
            store.apply_page(&[up(11, "appointment", EXISTING, json!(saved))], 11).unwrap();
            root.open_details(EXISTING, cx);
            assert!(matches!(&root.overlay, Overlay::Details(details) if details.reviewed.matches(&saved)));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-queue-review").is_some());
        assert!(cx.debug_bounds("edit-appointment-note").is_none());
    }

    #[gpui::test]
    async fn opening_a_notice_selects_the_appointment_day_and_details(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            let appointment = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            let day = appointment.starts_at.with_timezone(&root.tz).date_naive();
            root.date = day + Span::days(7);
            root.calendar_mode = CalendarMode::Week;
            root.notices.push((
                CalendarNoticeKind::New,
                appointment,
                Instant::now() + Duration::from_secs(12),
            ));
            root.show_notice(EXISTING, cx);
            assert_eq!(root.date, day);
            assert_eq!(root.calendar_mode, CalendarMode::Day);
            assert!(root.notices.is_empty());
            assert!(matches!(&root.overlay, Overlay::Details(details) if details.id == EXISTING));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_cancellation_notice_stays_available_without_replacing_an_open_draft(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            let mut cancelled = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            cancelled.status = AppointmentStatus::Cancelled;
            cancelled.version += 1;
            root.svc
                .store
                .apply_page(&[up(10, "appointment", EXISTING, json!(cancelled))], 10)
                .unwrap();
            root.notices.push((
                CalendarNoticeKind::Cancelled,
                cancelled,
                Instant::now() + Duration::from_secs(12),
            ));
            root.open_new(window, cx);
            root.show_notice(EXISTING, cx);
            assert!(matches!(&root.overlay, Overlay::New(_)));
            assert_eq!(root.notices.len(), 1);
            let later = Instant::now() + Duration::from_secs(60);
            root.expire_notices(later);
            assert!(root.notices[0].2 > later);
            root.dismiss_overlay(cx);
            root.show_notice(EXISTING, cx);
            assert!(root.notices.is_empty());
            assert!(matches!(&root.overlay, Overlay::Details(details) if details.id == EXISTING));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn startup_opens_today_in_the_salons_timezone_not_the_utc_day(cx: &mut TestAppContext) {
        let (_dir, mut config) = desk();
        config.start_date = None;
        let zone = if Utc::now().hour() < 10 {
            "Pacific/Honolulu"
        } else {
            "Pacific/Kiritimati"
        };
        let tz: Tz = zone.parse().unwrap();
        let mut store = Store::open(
            &config.db_path(
                &FileTokenStore::new(config.session_path())
                    .load()
                    .unwrap()
                    .unwrap(),
            ),
        )
        .unwrap();
        store.apply_page(&[up(10, "salon_settings", "1", json!({"name": "SoB", "timezone": zone,
            "slotGranularityMinutes": 15, "minNoticeMinutes": 60, "maxDaysAhead": 60, "updatedAt": T0}))], 10).unwrap();
        drop(store);
        let before = Utc::now().with_timezone(&tz).date_naive();
        let win = cx.add_window(|window, cx| Root::new(config, window, cx));
        let after = Utc::now().with_timezone(&tz).date_naive();
        win.update(cx, |root, _, _| {
            assert!(
                root.date == before || root.date == after,
                "startup should show the salons local day"
            )
        })
        .unwrap();
    }

    #[gpui::test]
    async fn first_sync_uses_local_today_but_preserves_a_deliberately_chosen_day(
        cx: &mut TestAppContext,
    ) {
        for (navigate, explicit) in [
            (false, None),
            (true, None),
            (false, Some("2026-01-01".parse().unwrap())),
        ] {
            let (_dir, mut config) = desk();
            config.start_date = explicit;
            Store::open(
                &config.db_path(
                    &FileTokenStore::new(config.session_path())
                        .load()
                        .unwrap()
                        .unwrap(),
                ),
            )
            .unwrap()
            .reset_replica()
            .unwrap();
            let zone = if Utc::now().hour() < 10 {
                "Pacific/Honolulu"
            } else {
                "Pacific/Kiritimati"
            };
            let tz: Tz = zone.parse().unwrap();
            let win = cx.add_window(|window, cx| Root::new(config, window, cx));
            win.update(cx, |root, _, cx| {
                if navigate { root.shift_day(-30, cx); }
                let chosen = root.date;
                root.svc.store.apply_page(&[up(1, "salon_settings", "1", json!({"name": "SoB", "timezone": zone,
                    "slotGranularityMinutes": 15, "minNoticeMinutes": 60, "maxDaysAhead": 60, "updatedAt": T0}))], 1).unwrap();
                let before = Utc::now().with_timezone(&tz).date_naive();
                root.reload(cx);
                let after = Utc::now().with_timezone(&tz).date_naive();
                if navigate || explicit.is_some() { assert_eq!(root.date, chosen); }
                else { assert!(root.date == before || root.date == after, "first synced catalog should open local today"); }
            }).unwrap();
        }
    }

    #[gpui::test]
    async fn the_synced_theme_applies_on_reload_and_hides_the_light_switch(
        cx: &mut TestAppContext,
    ) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.svc
                .store
                .set_meta(sob_core::sync::THEME_META, "medianoche")
                .unwrap();
            root.reload(cx);
            assert_eq!(theme::active().id, "medianoche");
            assert!(theme::is_dark() && !theme::can_toggle());
            root.svc
                .store
                .set_meta(sob_core::sync::THEME_META, theme::DEFAULT_ID)
                .unwrap();
            root.reload(cx);
            assert!(theme::can_toggle());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_theme_change_is_saved_for_the_next_launch(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.set_theme(true, cx);
            assert_eq!(root.svc.config.saved_theme(), Some(true));
            assert!(theme::is_dark());
            root.set_theme(false, cx);
            assert_eq!(root.svc.config.saved_theme(), Some(false));
            assert!(!theme::is_dark());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn week_view_starts_on_monday_and_navigates_in_whole_weeks(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.date = "2026-03-11".parse().unwrap();
            root.set_calendar_mode(CalendarMode::Week, cx);
            assert_eq!(root.date.to_string(), "2026-03-11");
            let columns = root.calendar_columns();
            assert_eq!(columns.len(), 7);
            assert_eq!(columns[0].0.to_string(), "2026-03-09");
            assert_eq!(columns[6].0.to_string(), "2026-03-15");
            root.shift_day(1, cx);
            assert_eq!(root.date.to_string(), "2026-03-18");
            assert_eq!(root.calendar_columns()[0].0.to_string(), "2026-03-16");
            root.set_calendar_mode(CalendarMode::Day, cx);
            assert_eq!(root.calendar_columns().len(), 2);
            root.shift_day(-1, cx);
            assert_eq!(root.date.to_string(), "2026-03-17");
        })
        .unwrap();
    }

    #[gpui::test]
    async fn drawing_a_range_can_prefill_and_save_a_block(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(600.)));
        cx.run_until_parked();
        let column = cx.debug_bounds("calendar-col-1").unwrap();
        let start = gpui::point(column.left() + px(40.), column.top() + px(64.));
        let end = gpui::point(column.left() + px(40.), column.top() + px(119.));
        cx.simulate_mouse_down(end, gpui::MouseButton::Left, Default::default());
        let intermediate = gpui::point(px(795.), column.top() + px(96.));
        cx.simulate_mouse_move(intermediate, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        let tooltip = cx
            .debug_bounds("calendar-slot-tooltip")
            .expect("live slot range on the first move");
        assert!(tooltip.right() < intermediate.x);
        root.update(cx, |root, _| {
            let slot = root
                .slot_drag
                .as_ref()
                .unwrap()
                .selection(root.vertical_scroll.handle.offset().y)
                .unwrap();
            assert_eq!(slot.time_label(), "09:30–10:00");
        });

        cx.simulate_mouse_move(start, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-slot-selection").is_some());
        let tooltip = cx
            .debug_bounds("calendar-slot-tooltip")
            .expect("live slot range");
        assert!(tooltip.bottom() <= start.y);
        root.update(cx, |root, _| {
            let drag = root.slot_drag.as_ref().unwrap();
            let slot = drag
                .selection(root.vertical_scroll.handle.offset().y)
                .unwrap();
            assert_eq!(slot.time_label(), "09:00–10:00");
        });
        cx.simulate_mouse_up(start, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(&root.overlay, Overlay::Slot(slot)
                if slot.staff_id == BEA && slot.start == 540 && slot.end == 600));
            assert!(
                root.render_slot_tooltip(gpui::size(px(800.), px(600.)), px(0.))
                    .is_none()
            );
            assert!(outbox_kinds(root).is_empty());
        });
        let block_button = cx.debug_bounds("calendar-slot-block").unwrap().center();
        cx.simulate_click(block_button, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            assert!(matches!(root.overlay, Overlay::Block(_)));
            root.save_block(cx);
            let block = &root.view.as_ref().unwrap().columns[1].blocks[0].time_off;
            assert_eq!(block.staff_id, BEA);
            assert_eq!(root.hhmm(block.starts_at), "09:00");
            assert_eq!(root.hhmm(block.ends_at), "10:00");
            assert_eq!(outbox_kinds(root), ["time_off.create"]);
        });
    }

    #[gpui::test]
    async fn booking_from_a_drawn_range_preserves_the_start_and_checks_service_duration(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(600.)));
        cx.run_until_parked();
        let column = cx.debug_bounds("calendar-col-0").unwrap();
        let start = gpui::point(column.left() + px(40.), column.top() + px(64.));
        let end = gpui::point(column.left() + px(40.), column.top() + px(115.));
        cx.simulate_click(start, Default::default());
        root.update(cx, |root, _| assert!(matches!(root.overlay, Overlay::None)));
        cx.simulate_mouse_down(start, gpui::MouseButton::Left, Default::default());
        cx.simulate_mouse_move(end, gpui::MouseButton::Left, Default::default());
        cx.simulate_mouse_up(end, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        let book_button = cx.debug_bounds("calendar-slot-book").unwrap().center();
        cx.simulate_click(book_button, Default::default());
        root.update(cx, |root, cx| {
            let Overlay::New(form) = &mut root.overlay else { panic!("new booking should be open") };
            assert_eq!((form.minutes, form.selected_end, form.staff_id.as_deref()), (540, Some(600), Some(ANA)));
            form.selected_end = Some(585);
            form.client_id = Some(LUCIA.into());
            form.services = vec![CUT.into()];
            root.book(cx);
            assert!(matches!(&root.overlay, Overlay::New(form) if form.error == Some(Key::SelectedSlotTooShort)));
            assert!(outbox_kinds(root).is_empty());
        });
    }

    #[gpui::test]
    async fn a_large_window_fills_the_calendar_and_keeps_the_drag_on_the_hour_grid(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(550.)));
        cx.run_until_parked();
        let width = cx.debug_bounds("calendar-col-1").unwrap().size.width;

        cx.simulate_resize(gpui::size(px(1600.), px(1100.)));
        cx.run_until_parked();
        let grid = cx.debug_bounds("calendar-scroll").unwrap();
        let column = cx.debug_bounds("calendar-col-1").unwrap();
        let header = cx.debug_bounds("calendar-head-1").unwrap();
        assert!(column.size.width > width);
        assert_eq!(column.left(), header.left());
        assert_eq!(column.right(), header.right());
        assert_eq!(column.bottom(), grid.bottom());
        assert_eq!(column.right(), grid.right());
        assert!(column.size.height > px(900.));
        let hour = column.size.height / 12.;
        let x = column.left() + px(40.);
        let start = gpui::point(x, column.top() + hour + px(4.));
        let end = gpui::point(x, column.top() + hour * 2. - px(4.));
        cx.simulate_mouse_down(start, gpui::MouseButton::Left, Default::default());
        cx.simulate_mouse_move(end, gpui::MouseButton::Left, Default::default());
        cx.simulate_mouse_up(end, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert_eq!(root.vertical_scroll.handle.offset().y, px(0.));
            assert!(matches!(&root.overlay, Overlay::Slot(slot)
                if slot.staff_id == BEA && slot.start == 540 && slot.end == 600));
        });
    }

    #[gpui::test]
    async fn escape_closes_one_modal_at_a_time_even_without_a_focused_field(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_details(EXISTING, cx);
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            details.checkout = Some(checkout::CheckoutReview::Failed);
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "escape");
        win.update(cx, |root, _, _| {
            assert!(
                matches!(&root.overlay, Overlay::Details(details) if details.checkout.is_none())
            );
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "escape");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::None));
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn calendar_shortcuts_use_the_current_view_and_leave_form_input_alone(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        let initial = win.update(cx, |root, _, _| root.date).unwrap();

        cx.simulate_keystrokes(win.into(), "w right");
        win.update(cx, |root, _, _| {
            assert_eq!(root.calendar_mode, CalendarMode::Week);
            assert_eq!(root.date, initial + Span::weeks(1));
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "ctrl-d n");
        win.update(cx, |root, window, cx| {
            assert_eq!(root.calendar_mode, CalendarMode::Week);
            let Overlay::New(form) = &root.overlay else {
                panic!("expected booking form");
            };
            assert_eq!(form.date, initial + Span::weeks(1));
            form.client_search.read(cx).handle().focus(window, cx);
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "d w");
        win.update(cx, |root, _, cx| {
            let Overlay::New(form) = &root.overlay else {
                panic!("expected booking form");
            };
            assert_eq!(form.client_search.read(cx).text(), "dw");
            assert_eq!(root.calendar_mode, CalendarMode::Week);
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();

        cx.simulate_keystrokes(win.into(), "escape m left l d shift-/->?");
        win.update(cx, |root, _, _| {
            assert_eq!(root.calendar_mode, CalendarMode::Day);
            assert_eq!(
                root.date,
                CalendarMode::Month.shift(initial + Span::weeks(1), -1)
            );
            assert!(matches!(root.overlay, Overlay::CalendarShortcuts));
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "tab");
        win.update(cx, |root, window, _| {
            assert!(root.shortcuts_close_focus.is_focused(window));
        })
        .unwrap();
        let mut visual = gpui::VisualTestContext::from_window(win.into(), cx);
        visual.simulate_event(gpui::KeyDownEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
            is_held: false,
            prefer_character_input: false,
        });
        visual.simulate_event(gpui::KeyUpEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
        });
        cx.simulate_keystrokes(win.into(), "t");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::None));
            assert_eq!(root.date, Utc::now().with_timezone(&root.tz).date_naive());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn booking_checkout_tracks_services_and_allows_an_edit(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            root.pick_new_staff(ANA.into(), cx);
            let Overlay::New(form) = &mut root.overlay else {
                panic!()
            };
            form.minutes = 600;
            root.show_typed_start(cx);
            let Overlay::New(form) = &mut root.overlay else {
                panic!()
            };
            assert_eq!(form.checkout.read(cx).text(), "10:15");
            form.services.push(CUT.into());
            root.show_typed_start(cx);
            let Overlay::New(form) = &mut root.overlay else {
                panic!()
            };
            assert_eq!(form.checkout.read(cx).text(), "10:45");
            form.checkout
                .update(cx, |field, cx| field.set_text("11:00", cx));
            assert_eq!(
                form.adjusted_minutes(&root.services, root.tz, cx).unwrap(),
                Some(60)
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn booking_search_enter_adds_the_unique_match(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            root.pick_new_staff(ANA.into(), cx);
            let Overlay::New(form) = &root.overlay else {
                panic!()
            };
            form.service_search.read(cx).handle().focus(window, cx);
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "h a i r enter");
        win.update(cx, |root, _, cx| {
            let Overlay::New(form) = &root.overlay else {
                panic!()
            };
            assert_eq!(form.services, [CUT]);
            assert!(form.service_search.read(cx).text().is_empty());
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn escape_closes_the_booking_form_with_a_focused_field(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(form) = &root.overlay else {
                panic!("expected booking form");
            };
            form.client_search.read(cx).handle().focus(window, cx);
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "escape");
        win.update(cx, |root, _, _| {
            assert!(matches!(root.overlay, Overlay::None));
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_details_modal_blocks_the_calendar_and_closes_in_one_click(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(600.)));
        cx.run_until_parked();
        const SELECTOR: &str = "calendar-appointment-01a1d81e-0000-7000-8000-0000000000e1";
        let card = cx.debug_bounds(SELECTOR).unwrap();
        let point = gpui::point(card.left() + px(15.), card.center().y);
        cx.simulate_click(point, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::Details(_)))
        });

        let close = cx.debug_bounds("calendar-details-close").unwrap();
        cx.simulate_event(gpui::ScrollEvent {
            position: point,
            delta: gpui::ScrollDelta::Lines(gpui::point(0., 12.)),
            ..Default::default()
        });
        let content = cx.debug_bounds("appointment-details-services").unwrap();
        cx.simulate_click(content.center(), Default::default());
        cx.run_until_parked();
        assert_eq!(cx.debug_bounds(SELECTOR).unwrap(), card);
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::Details(_)))
        });
        cx.simulate_click(point, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::None));
            assert!(root.slot_drag.is_none());
            assert!(outbox_kinds(root).is_empty());
        });

        cx.simulate_click(point, Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::Details(_)))
        });
        cx.simulate_click(close.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| assert!(matches!(root.overlay, Overlay::None)));
    }

    #[test]
    fn a_same_day_booking_starts_at_the_next_quarter_hour() {
        let tz: Tz = "Europe/Madrid".parse().unwrap();
        let at = |time: &str| {
            tz.from_local_datetime(&format!("2026-12-04T{time}").parse().unwrap())
                .unwrap()
        };
        let today = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
        assert_eq!(default_booking_minutes(at("16:52:10"), today), 17 * 60);
        assert_eq!(default_booking_minutes(at("16:45:00"), today), 16 * 60 + 45);
        assert_eq!(default_booking_minutes(at("23:58:00"), today), 23 * 60 + 45);
        assert_eq!(
            default_booking_minutes(at("16:52:10"), today.succ_opt().unwrap()),
            10 * 60
        );
    }

    #[gpui::test]
    async fn sign_out_needs_a_second_click_and_can_be_cancelled(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1440.), px(800.)));
        cx.run_until_parked();
        let sign_out = cx.debug_bounds("sign-out").unwrap();
        cx.simulate_click(sign_out.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.screen, Screen::Main));
            assert!(root.sign_out_armed);
        });
        let cancel = cx.debug_bounds("cancel-sign-out").unwrap();
        cx.simulate_click(cancel.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.screen, Screen::Main));
            assert!(!root.sign_out_armed);
        });
        let sign_out = cx.debug_bounds("sign-out").unwrap();
        cx.simulate_click(sign_out.center(), Default::default());
        cx.run_until_parked();
        let confirm = cx.debug_bounds("confirm-sign-out").unwrap();
        cx.simulate_click(confirm.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, _| assert!(matches!(root.screen, Screen::Login)));
    }

    #[gpui::test]
    async fn a_long_sign_in_error_wraps_inside_its_box(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.screen = Screen::Login;
            root.login.error = Some(Key::ErrServerResponse);
            cx.notify();
        });
        cx.run_until_parked();
        let (frame, text) = (
            cx.debug_bounds("login-error").expect("the error box"),
            cx.debug_bounds("login-error-text").expect("the error text"),
        );
        assert!(
            text.right() <= frame.right() && text.left() >= frame.left(),
            "the message ({text:?}) must stay inside its box ({frame:?})"
        );
        assert!(
            text.size.height > px(20.),
            "a message this long takes more than one line"
        );
    }

    #[gpui::test]
    async fn manual_booking_rejects_skipped_and_repeated_hours_before_queueing_a_client(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.tz = chrono_tz::Europe::Madrid;
            root.open_new(window, cx);
            for date in ["2026-03-29", "2026-10-25"] {
                let Overlay::New(form) = &mut root.overlay else {
                    panic!("expected booking form");
                };
                form.date = date.parse().unwrap();
                form.minutes = 150;
                form.staff_id = Some(ANA.into());
                form.services = vec![CUT.into()];
                form.new_client
                    .update(cx, |field, cx| field.set_text("Synthetic DST contact", cx));
                root.book(cx);
                assert!(matches!(
                    &root.overlay,
                    Overlay::New(form) if form.error == Some(Key::ErrInvalidLocalStart)
                ));
                assert!(outbox_kinds(root).is_empty());
            }
            let Overlay::New(form) = &mut root.overlay else {
                panic!("expected booking form");
            };
            form.minutes = 180;
            root.book(cx);
            assert_eq!(outbox_kinds(root), ["client.create", "appointment.create"]);
            let queued = root.svc.store.outbox(2).unwrap();
            let start = queued[1].payload["startsAt"].as_str().unwrap();
            assert_eq!(
                DateTime::parse_from_rfc3339(start).unwrap(),
                "2026-10-25T02:00:00Z".parse::<DateTime<Utc>>().unwrap()
            );
        })
        .unwrap();
    }

    #[test]
    fn changing_day_keeps_the_local_hour_across_the_clock_change() {
        let tz = chrono_tz::Europe::Madrid;
        for (before, after, elapsed) in [
            ("2026-03-28", "2026-03-29", 23),
            ("2026-10-24", "2026-10-25", 25),
        ] {
            let before = before.parse().unwrap();
            let after = after.parse().unwrap();
            let start = salon_local_instant(tz, before, 600).unwrap();
            let next = step_appointment_time(tz, start, 1440).unwrap();
            assert_eq!(next, salon_local_instant(tz, after, 600).unwrap());
            assert_eq!((next - start).num_hours(), elapsed);
            assert_eq!(step_appointment_time(tz, next, -1440), Some(start));
            let near_change = salon_local_instant(tz, before, 150).unwrap();
            assert!(step_appointment_time(tz, near_change, 1440).is_none());
        }
    }

    #[gpui::test]
    async fn the_calendar_and_dragged_ranges_follow_local_time_on_clock_change_days(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, _| {
            let tz = chrono_tz::Europe::Madrid;
            let spring = NaiveDate::from_ymd_opt(2026, 3, 29).unwrap();
            let autumn = NaiveDate::from_ymd_opt(2026, 10, 25).unwrap();
            let mut item = root.view.as_ref().unwrap().columns[0].items[0].clone();
            let (start, end) = slots::slot_times(tz, spring, 540, 600).unwrap();
            item.appointment.starts_at = start;
            item.appointment.ends_at = end;
            assert_eq!(appointment_bounds(&item, spring, tz).0, 9. * hour_px());
            assert!(slots::slot_times(tz, spring, 120, 180).is_none());
            assert!(slots::slot_times(tz, autumn, 120, 180).is_none());
            let (start, end) = slots::slot_times(tz, spring, 90, 210).unwrap();
            assert_eq!((end - start).num_minutes(), 60);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn large_catalog_stays_in_the_booking_panel_and_scrolls(cx: &mut TestAppContext) {
        let (_dir, mut config) = desk();
        config.start_view = Some("new".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(690.)));
        root.update(cx, |root, cx| {
            let template = root
                .services
                .iter()
                .find(|service| service.id == CUT)
                .unwrap()
                .clone();
            let mut changes = Vec::new();
            for i in 0..160 {
                let mut service = template.clone();
                service.id = format!("01a1d81e-0000-7000-8001-{i:012x}");
                service.name = format!("Synthetic service {i}");
                let id = service.id.clone();
                let link = format!("fixture-service-staff-{i}");
                changes.push(up(
                    10 + i * 2,
                    "service",
                    &id,
                    serde_json::to_value(service).unwrap(),
                ));
                changes.push(up(
                    11 + i * 2,
                    "service_staff",
                    &link,
                    json!({"id": link, "serviceId": id, "staffId": ANA}),
                ));
            }
            root.svc.store.apply_page(&changes, 329).unwrap();
            root.reload(cx);
        });
        cx.run_until_parked();
        let panel = cx.debug_bounds("new-appointment-panel").unwrap();
        let list = cx.debug_bounds("new-service-list").unwrap();
        let footer = cx.debug_bounds("new-appointment-footer").unwrap();
        assert!(list.bottom() <= footer.top());
        assert!(footer.bottom() <= panel.bottom() && panel.bottom() < px(690.));
        cx.simulate_event(gpui::ScrollEvent {
            position: list.center(),
            delta: gpui::ScrollDelta::Lines(gpui::point(0., -6.)),
            ..Default::default()
        });
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let Overlay::New(form) = &root.overlay else {
                panic!("missing booking");
            };
            assert!(form.service_scroll.offset().y < px(0.));
        });
        assert_eq!(cx.debug_bounds("new-appointment-footer").unwrap(), footer);
        cx.simulate_resize(gpui::size(px(530.), px(410.)));
        cx.run_until_parked();
        let narrow = cx.debug_bounds("new-appointment-footer").unwrap();
        assert!(narrow.right() < px(530.) && narrow.bottom() < px(410.));
    }

    #[gpui::test]
    async fn calendar_now_marker_moves_with_the_centres_clock_and_only_shows_today(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1050.), px(690.)));
        root.update(cx, |root, cx| {
            root.calendar_now = "2026-03-09T13:00:00Z".parse().unwrap();
            cx.notify();
        });
        cx.run_until_parked();
        let earlier = cx.debug_bounds("calendar-now-line-2026-03-09-0").unwrap();
        assert_eq!(
            cx.debug_bounds("calendar-now-line-2026-03-09-1")
                .unwrap()
                .top(),
            earlier.top()
        );
        root.update(cx, |root, cx| {
            root.calendar_now += Span::minutes(15);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(
            (cx.debug_bounds("calendar-now-line-2026-03-09-0")
                .unwrap()
                .top()
                - earlier.top())
                >= px(14.)
        );
        root.update(cx, |root, cx| {
            root.set_calendar_mode(CalendarMode::Week, cx)
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-now-line-2026-03-09-0").is_some());
        assert!(cx.debug_bounds("calendar-now-line-2026-03-10-1").is_none());
        root.update(cx, |root, cx| root.shift_day(1, cx));
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let today = root.calendar_now.with_timezone(&root.tz).date_naive();
            assert!(
                root.calendar_columns()
                    .iter()
                    .all(|(date, _)| *date != today)
            );
        });
    }

    #[gpui::test]
    async fn calendar_wheel_scrolls_the_hours_without_moving_the_headers(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (_root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(550.)));
        cx.run_until_parked();
        let before = cx
            .debug_bounds("calendar-col-0")
            .expect("first professional");
        let header = cx
            .debug_bounds("calendar-head-0")
            .expect("professional heading");
        let hour = cx.debug_bounds("calendar-hour-12").unwrap();
        cx.simulate_event(gpui::ScrollEvent {
            position: gpui::point(px(350.), px(400.)),
            delta: gpui::ScrollDelta::Lines(gpui::point(0., -12.)),
            ..Default::default()
        });
        cx.run_until_parked();
        let after = cx.debug_bounds("calendar-col-0").unwrap();
        assert!(after.origin.y < before.origin.y - px(100.));
        assert_eq!(after.origin.x, before.origin.x);
        assert_eq!(cx.debug_bounds("calendar-head-0").unwrap(), header);
        let moved_hour = cx.debug_bounds("calendar-hour-12").unwrap();
        assert_eq!(
            moved_hour.origin.y - hour.origin.y,
            after.origin.y - before.origin.y
        );
        let rail = cx.debug_bounds("calendar-hour-rail").unwrap();
        cx.simulate_event(gpui::ScrollEvent {
            position: gpui::point(rail.left() + px(10.), px(420.)),
            delta: gpui::ScrollDelta::Lines(gpui::point(0., 12.)),
            ..Default::default()
        });
        cx.run_until_parked();
        assert_eq!(cx.debug_bounds("calendar-col-0").unwrap(), before);
        assert_eq!(cx.debug_bounds("calendar-hour-12").unwrap(), hour);
    }

    #[gpui::test]
    async fn a_typed_start_books_that_minute_and_the_calendar_scrolls_to_it(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(900.), px(550.)));
        cx.run_until_parked();
        root.update_in(cx, |root, window, cx| {
            root.open_new(window, cx);
            root.pick_new_staff(ANA.into(), cx);
        });
        cx.run_until_parked();
        let (date, time) = root.update(cx, |root, _| {
            let Overlay::New(form) = &root.overlay else {
                panic!("the form is open");
            };
            (form.start.date.clone(), form.start.time.clone())
        });
        let day = root.update(cx, |root, _| root.date + Span::days(1));
        for (field, text) in [(&date, "31/02/2026"), (&time, "1830")] {
            field.update(cx, |field, cx| {
                field.set_text(text, cx);
                cx.emit(FieldEvent::Changed);
            });
        }
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            root.book(cx);
            let Overlay::New(form) = &root.overlay else {
                panic!("an unfinished date never books");
            };
            assert_eq!(form.error, Some(Key::NewStartInvalid));
        });
        date.update(cx, |field, cx| {
            field.set_text(&day.format("%d/%m/%Y").to_string(), cx);
            cx.emit(FieldEvent::Changed);
        });
        cx.run_until_parked();
        let starts_at = root.update(cx, |root, _| {
            let Overlay::New(form) = &root.overlay else {
                panic!("the form is open");
            };
            assert_eq!((form.date, form.minutes), (day, 18 * 60 + 30));
            assert_eq!(form.error, None);
            salon_local_instant(root.tz, form.date, form.minutes).unwrap()
        });
        root.update(cx, |root, cx| root.finish_new_booking(starts_at, cx));
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert_eq!(root.date, day);
            assert!(root.vertical_scroll.handle.offset().y < px(-100.));
        });
    }

    #[gpui::test]
    async fn calendar_scrollbar_can_drag_to_later_hours(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(550.)));
        cx.run_until_parked();
        let track = cx.debug_bounds("calendar-vertical-scrollbar").unwrap();
        let x = track.left() + px(6.);
        cx.simulate_mouse_down(
            gpui::point(x, track.top() + px(6.)),
            gpui::MouseButton::Left,
            Default::default(),
        );
        cx.simulate_event(gpui::MouseMoveEvent {
            position: gpui::point(x, track.bottom() - px(6.)),
            pressed_button: Some(gpui::MouseButton::Left),
            ..Default::default()
        });
        cx.simulate_mouse_up(
            gpui::point(x, track.bottom() - px(6.)),
            gpui::MouseButton::Left,
            Default::default(),
        );
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let handle = &root.vertical_scroll.handle;
            assert!(handle.max_offset().y > px(100.));
            assert_eq!(handle.offset().y, -handle.max_offset().y);
        });
    }

    #[gpui::test]
    async fn a_narrow_week_calendar_scrolls_headers_and_days_together(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            root.set_calendar_mode(CalendarMode::Week, cx)
        });
        cx.simulate_resize(gpui::size(px(800.), px(700.)));
        cx.run_until_parked();
        let before = cx.debug_bounds("calendar-head-6").expect("Sunday heading");
        let hour = cx.debug_bounds("calendar-hour-12").unwrap();
        assert!(before.right() > px(800.));
        cx.simulate_event(gpui::ScrollEvent {
            position: gpui::point(px(400.), px(400.)),
            delta: gpui::ScrollDelta::Pixels(gpui::point(px(-600.), px(0.))),
            ..Default::default()
        });
        cx.run_until_parked();
        let after = cx.debug_bounds("calendar-head-6").unwrap();
        assert!(
            after.origin.x < before.origin.x - px(100.),
            "horizontal scroll must reveal later days"
        );
        assert!(after.right() <= px(800.));
        assert_eq!(cx.debug_bounds("calendar-hour-12").unwrap(), hour);
        assert_eq!(
            after.origin.x,
            cx.debug_bounds("calendar-col-6").unwrap().origin.x
        );
    }

    #[gpui::test]
    async fn week_view_changes_staff_without_mixing_their_calendars(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.set_calendar_mode(CalendarMode::Week, cx);
            assert!(
                root.calendar_columns()
                    .iter()
                    .all(|(_, col)| col.staff.id == ANA)
            );
            root.set_week_staff(BEA.to_owned(), cx);
            assert_eq!(root.calendar_columns().len(), 7);
            assert!(
                root.calendar_columns()
                    .iter()
                    .all(|(_, col)| col.staff.id == BEA)
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn booking_offline_queues_a_create_and_shows_it_as_pending(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!("form not open")
            };
            f.staff_id = Some(ANA.into());
            f.services = vec![CUT.into()];
            f.client_id = Some(LUCIA.into());
            f.minutes = 10 * 60;
            root.book(cx);
            assert!(matches!(root.overlay, Overlay::None));
            assert_eq!(outbox_kinds(root), ["appointment.create"]);
            let e = &root.svc.store.outbox(5).unwrap()[0];
            // 10:00 in Buenos Aires (UTC-3).
            assert_eq!(e.payload["startsAt"], json!("2026-03-09T13:00:00.000Z"));
            let pending: Vec<_> = root.view.as_ref().unwrap().columns[0]
                .items
                .iter()
                .filter(|i| i.pending)
                .collect();
            assert_eq!(pending.len(), 1);
            assert_eq!(root.summary.pending, 1);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_rejected_block_removal_requires_review_of_the_current_block(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = open(cx);
        window
            .update(cx, |root, _, cx| {
                let mut saved = TimeOff {
                    id: "01a1d81e-0000-7000-8000-0000000000ff".into(),
                    staff_id: root.staff[0].id.clone(),
                    starts_at: "2026-03-09T18:30:00Z".parse().unwrap(),
                    ends_at: "2026-03-09T19:00:00Z".parse().unwrap(),
                    reason: Some("Original block".into()),
                    updated_at: T0.parse().unwrap(),
                    external: false,
                };
                let change =
                    |seq, row: &TimeOff| up(seq, "time_off", &row.id, serde_json::json!(row));
                let store = &mut root.svc.store;
                store.apply_page(&[change(11, &saved)], 11).unwrap();
                ops::delete_time_off(store, &saved).unwrap();
                let sent = store.outbox(10).unwrap();
                saved.reason = Some("Changed in Cloud".into());
                saved.updated_at = "2026-03-09T09:01:00Z".parse().unwrap();
                store.apply_page(&[change(12, &saved)], 12).unwrap();
                let mutation_id = sent[0].mutation_id.clone();
                store
                    .apply_push_results(
                        &sent,
                        &[MutationResult::Rejected {
                            mutation_id: mutation_id.clone(),
                            reason: "conflict".into(),
                            message: "Changed in Cloud".into(),
                            replayed: false,
                        }],
                    )
                    .unwrap();
                root.overlay = Overlay::Conflicts {
                    editing: None,
                    error: None,
                };
                root.review_block_conflict(&mutation_id, cx);
                assert!(matches!(root.overlay, Overlay::Block(_)));
                root.remove_block(cx);
                assert_eq!(root.svc.store.outbox_len().unwrap(), 0);
                assert!(root.svc.store.conflict(&mutation_id).unwrap().is_some());
                root.remove_block(cx);
                let pending = root.svc.store.outbox(10).unwrap();
                assert_eq!(pending[0].kind, "time_off.delete");
                assert_eq!(
                    pending[0].payload["expectedUpdatedAt"],
                    "2026-03-09T09:01:00.000Z"
                );
                assert!(root.svc.store.conflict(&mutation_id).unwrap().is_none());
                assert!(matches!(root.overlay, Overlay::Conflicts { .. }));
            })
            .unwrap();
    }

    #[gpui::test]
    async fn a_legacy_block_edit_keeps_unselected_cloud_values(cx: &mut TestAppContext) {
        let (_dir, window) = open(cx);
        window
            .update(cx, |root, _, cx| {
                let saved = TimeOff {
                    id: "01a1d81e-0000-7000-8000-0000000000ff".into(),
                    staff_id: root.staff[0].id.clone(),
                    starts_at: "2026-03-09T19:30:00Z".parse().unwrap(),
                    ends_at: "2026-03-09T20:00:00Z".parse().unwrap(),
                    reason: Some("Cloud reason".into()),
                    updated_at: "2026-03-09T09:01:00Z".parse().unwrap(),
                    external: false,
                };
                let store = &mut root.svc.store;
                store
                    .apply_page(&[up(11, "time_off", &saved.id, json!(saved))], 11)
                    .unwrap();
                let sent = store
                    .enqueue(
                        "time_off.update",
                        &saved.id,
                        json!({
                            "id": saved.id, "staffId": saved.staff_id, "expectedUpdatedAt": T0,
                            "startsAt": "2026-03-09T18:30:00Z", "endsAt": "2026-03-09T19:00:00Z",
                            "reason": "Offline reason",
                        }),
                    )
                    .unwrap();
                let mutation_id = sent.mutation_id.clone();
                store
                    .apply_push_results(
                        &[sent],
                        &[MutationResult::Rejected {
                            mutation_id: mutation_id.clone(),
                            reason: "conflict".into(),
                            message: String::new(),
                            replayed: false,
                        }],
                    )
                    .unwrap();
                root.overlay = Overlay::Conflicts {
                    editing: None,
                    error: None,
                };
                root.review_block_conflict(&mutation_id, cx);
                root.save_block(cx);
                assert!(root.svc.store.conflict(&mutation_id).unwrap().is_some());
                assert_eq!(root.svc.store.outbox_len().unwrap(), 0);
                root.use_block_proposal_field(blocks::BlockField::Reason, cx);
                root.save_block(cx);
                let pending = root.svc.store.outbox(10).unwrap().remove(0);
                assert_eq!(pending.payload["reason"], "Offline reason");
                assert!(pending.payload.get("startsAt").is_none());
                assert!(pending.payload.get("endsAt").is_none());
            })
            .unwrap();
    }

    #[gpui::test]
    async fn time_off_is_visible_offline_and_removal_needs_confirmation(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_block(None, root.date, cx);
            assert!(matches!(root.overlay, Overlay::Block(_)));
            root.save_block(cx);
            assert!(matches!(root.overlay, Overlay::None));
            let column = &root.view.as_ref().unwrap().columns[0];
            assert_eq!(column.items[0].appointment.id, EXISTING);
            let block = &column.blocks[0];
            assert!(block.pending);
            root.open_block(Some(block.time_off.clone()), root.date, cx);
            root.remove_block(cx);
            assert_eq!(outbox_kinds(root), ["time_off.create"]);
            root.remove_block(cx);
            assert!(matches!(root.overlay, Overlay::None));
            assert!(root.view.as_ref().unwrap().columns[0].blocks.is_empty());
            assert_eq!(outbox_kinds(root), ["time_off.create", "time_off.delete"]);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn booking_inside_a_block_keeps_the_form_and_queues_no_new_client(
        cx: &mut TestAppContext,
    ) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_block(None, root.date, cx);
            root.save_block(cx);
            root.open_new(window, cx);
            let Overlay::New(form) = &mut root.overlay else {
                panic!("booking form not open");
            };
            form.staff_id = Some(ANA.into());
            form.services = vec![CUT.into()];
            form.minutes = 10 * 60;
            form.new_client.update(cx, |field, cx| field.set_text("Marta", cx));
            root.book(cx);
            assert!(matches!(&root.overlay, Overlay::New(form) if form.error == Some(Key::TimeOffOverlap)));
            assert_eq!(outbox_kinds(root), ["time_off.create"]);
            assert!(calendar::known_clients(&root.svc.store).unwrap().iter().all(|(_, name)| name != "Marta"));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn an_incomplete_form_shows_an_error_and_queues_nothing(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            root.book(cx);
            let Overlay::New(f) = &root.overlay else {
                panic!("form closed")
            };
            assert_eq!(f.error, Some(Key::ErrPickService));
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn switching_staff_drops_services_they_do_not_perform(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.staff_id = Some(ANA.into());
            f.services = vec![CUT.into(), NAILS.into()];
            root.pick_new_staff(BEA.into(), cx);
            let Overlay::New(f) = &root.overlay else {
                panic!()
            };
            assert_eq!(f.staff_id.as_deref(), Some(BEA));
            assert_eq!(f.services, vec![NAILS.to_string()]);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_visit_can_be_booked_without_a_client(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            let known = root.clients.clone();
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.staff_id = Some(BEA.into());
            f.services = vec![NAILS.into()];
            root.toggle_no_client(cx);
            root.book(cx);
            assert_eq!(outbox_kinds(root), ["client.create", "appointment.create"]);
            let queued = root.svc.store.outbox(2).unwrap();
            assert_eq!(queued[0].payload["anonymous"], true);
            assert_eq!(
                root.view.as_ref().unwrap().columns[1].items[0].client_name,
                root.t(Key::NoClient)
            );
            assert_eq!(root.clients, known);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn choosing_no_client_lets_go_of_the_chosen_one(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.client_id = Some("someone".into());
            root.toggle_no_client(cx);
            let Overlay::New(f) = &root.overlay else {
                panic!()
            };
            assert!(f.no_client && f.client_id.is_none());
            root.toggle_no_client(cx);
            assert!(matches!(&root.overlay, Overlay::New(f) if !f.no_client));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_new_client_and_booking_are_queued_in_dependency_order(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.staff_id = Some(BEA.into());
            f.services = vec![NAILS.into()];
            f.new_client.update(cx, |t, cx| t.set_text("Marta", cx));
            root.book(cx);
            assert_eq!(outbox_kinds(root), ["client.create", "appointment.create"]);
            assert_eq!(
                root.view.as_ref().unwrap().columns[1].items[0].client_name,
                "Marta"
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn the_offline_calendar_uses_combination_prices_and_assigned_professional(
        cx: &mut TestAppContext,
    ) {
        use sob_core::combinations::{
            CombinationCatalogue, CombinationDraft, FixedCombinationTerms, ManagedCombination,
        };

        let (_directory, win) = open(cx);
        win.update(cx, |root, window, cx| {
            let changes = root
                .services
                .iter()
                .cloned()
                .zip(1000..)
                .map(|(mut service, seq)| {
                    service.currency = "EUR".into();
                    RawChange {
                        seq,
                        entity: "service".into(),
                        id: service.id.clone(),
                        op: "upsert".into(),
                        data: Some(serde_json::to_value(service).unwrap()),
                    }
                })
                .collect::<Vec<_>>();
            root.svc.store.apply_page(&changes, 1005).unwrap();
            let id = uuid::Uuid::now_v7().to_string();
            let catalogue = CombinationCatalogue {
                generation: root.svc.store.verified_reviewed_generation().unwrap(),
                combinations: vec![ManagedCombination {
                    id: id.clone(),
                    version: 1,
                    bookable: true,
                    draft: CombinationDraft {
                        name: "Centre manicure pair".into(),
                        service_ids: vec![NAILS.into(), CUT.into()],
                        active: true,
                        fixed_terms: Some(FixedCombinationTerms {
                            prices_cents: vec![850, 1440],
                            staff_ids: vec![BEA.into()],
                            online_booking: Some(false),
                        }),
                        ..Default::default()
                    },
                }],
            };
            root.svc
                .store
                .set_meta(
                    "booking_combination_catalogue",
                    &serde_json::to_string(&catalogue).unwrap(),
                )
                .unwrap();
            root.svc.store.set_meta("calendar_scope", "all").unwrap();
            root.status.connectivity = Connectivity::Offline;
            root.reload(cx);
            root.open_new(window, cx);
            let Overlay::New(form) = &mut root.overlay else {
                unreachable!()
            };
            form.staff_id = Some(ANA.into());
            form.selected_end = Some(form.minutes + 15);
            form.new_client
                .update(cx, |field, cx| field.set_text("Combination client", cx));
            root.pick_booking_combination(&id, cx);
            let Overlay::New(form) = &root.overlay else {
                unreachable!()
            };
            assert_eq!(form.staff_id.as_deref(), Some(BEA));
            assert!(form.selected_end.is_none());
            assert_eq!(form.services, [NAILS, CUT]);
            root.book(cx);
            let entries = root.svc.store.outbox(10).unwrap();
            assert_eq!(outbox_kinds(root), ["client.create", "appointment.create"]);
            assert_eq!(entries[1].payload["combination"]["id"], id);
            assert_eq!(
                entries[1].payload["_reviewedServices"][0]["priceCents"],
                850
            );
            assert_eq!(
                entries[1].payload["_reviewedServices"][1]["priceCents"],
                1440
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn read_only_calendar_blocks_new_shortcuts_and_keeps_existing_details(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.svc
                .store
                .set_meta("viewer_edit_calendar", "0")
                .unwrap();
            root.reload(cx);
        })
        .unwrap();
        cx.simulate_keystrokes(win.into(), "n");
        win.update(cx, |root, _, cx| {
            assert!(matches!(root.overlay, Overlay::None));
            root.open_details(EXISTING, cx);
            assert!(matches!(root.overlay, Overlay::Details(_)));
            assert!(outbox_kinds(root).is_empty());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn calendar_card_shortcuts_move_by_a_slot_and_validate_the_next_staff_member(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1440.), px(1080.)));
        cx.run_until_parked();

        cx.simulate_keystrokes("tab tab alt-down");
        root.update(cx, |root, _| {
            let moved = calendar::effective_appointment(&root.svc.store, EXISTING)
                .unwrap()
                .unwrap();
            assert_eq!(
                moved.starts_at,
                "2026-03-09T15:15:00Z".parse::<DateTime<Utc>>().unwrap()
            );
            assert_eq!(moved.staff_id, ANA);
            assert_eq!(outbox_kinds(root), ["appointment.reschedule"]);
            assert!(matches!(root.overlay, Overlay::None));
        });
        cx.simulate_keystrokes("alt-right");
        root.update(cx, |root, cx| {
            assert_eq!(outbox_kinds(root), ["appointment.reschedule"]);
            assert!(
                matches!(&root.overlay, Overlay::Details(details)
                    if details.error.as_deref() == Some(root.t(Key::AppointmentStaffIncompatible)))
            );
            root.svc
                .store
                .apply_page(
                    &[up(
                        10,
                        "service_staff",
                        "l3",
                        json!({"id":"l3", "staffId":BEA, "serviceId":CUT}),
                    )],
                    10,
                )
                .unwrap();
            root.reload(cx);
        });
        cx.simulate_keystrokes("escape tab tab alt-right");
        root.update(cx, |root, _| {
            let moved = calendar::effective_appointment(&root.svc.store, EXISTING)
                .unwrap()
                .unwrap();
            assert_eq!(moved.staff_id, BEA);
            let pending = root.svc.store.outbox(5).unwrap();
            assert_eq!(pending.len(), 2);
            assert_eq!(pending[1].payload["version"], json!(4));
            assert!(matches!(root.overlay, Overlay::None));
        });
    }

    #[gpui::test]
    async fn calendar_card_shortcuts_ignore_appointments_beyond_the_scrolled_viewport(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(520.)));
        cx.run_until_parked();

        cx.simulate_keystrokes("pagedown");
        root.update(cx, |root, cx| {
            let scroll = &root.vertical_scroll.handle;
            assert!(scroll.offset().y < px(0.));
            let view = root.view.as_ref().unwrap();
            let item = &view.columns[0].items[0];
            let (_, end) = appointment_bounds(item, root.date, root.tz);
            let first = root.visible_hours(view).0;
            let offset = px(end - first as f32 * hour_px() + 8.);
            assert!(scroll.max_offset().y >= offset);
            scroll.set_offset(gpui::point(px(0.), -offset));
            cx.notify();
        });
        cx.run_until_parked();
        assert!(
            cx.debug_bounds("calendar-appointment-01a1d81e-0000-7000-8000-0000000000e1")
                .is_some()
        );
        cx.simulate_keystrokes("tab tab alt-down");
        root.update(cx, |root, _| assert!(outbox_kinds(root).is_empty()));
    }

    #[gpui::test]
    async fn moving_then_cancelling_queues_consecutive_versions_and_cancel_needs_confirmation(
        cx: &mut TestAppContext,
    ) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_details(EXISTING, cx);
            let Overlay::Details(d) = &mut root.overlay else {
                panic!("no details")
            };
            d.start += Span::minutes(15);
            root.apply_move(cx);
            assert!(matches!(root.overlay, Overlay::None));

            root.open_details(EXISTING, cx);
            root.cancel_appointment(cx);
            assert!(
                matches!(&root.overlay, Overlay::Details(d) if d.confirm_cancel),
                "first click only asks"
            );
            assert_eq!(outbox_kinds(root), ["appointment.reschedule"]);
            root.cancel_appointment(cx);
            assert_eq!(
                outbox_kinds(root),
                ["appointment.reschedule", "appointment.cancel"]
            );
            let q = root.svc.store.outbox(5).unwrap();
            assert_eq!(
                (
                    q[0].payload["version"].clone(),
                    q[1].payload["version"].clone()
                ),
                (json!(3), json!(4))
            );
            assert!(
                root.view.as_ref().unwrap().columns[0].items.is_empty(),
                "cancelled bookings leave the grid"
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_cloud_move_requires_review_before_saving_the_open_desktop_draft(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_details(EXISTING, cx);
            root.cancel_appointment(cx);
            let Overlay::Details(draft) = &mut root.overlay else {
                panic!("missing appointment details");
            };
            draft.start += Span::minutes(15);
            let proposed_start = draft.start;
            let mut cloud = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            cloud.version += 1;
            cloud.starts_at += Span::hours(2);
            cloud.ends_at += Span::hours(2);
            root.svc
                .store
                .apply_page(&[up(10, "appointment", EXISTING, json!(&cloud))], 10)
                .unwrap();

            root.cancel_appointment(cx);
            root.apply_move(cx);
            assert!(outbox_kinds(root).is_empty());
            root.review_updated_appointment(cx);
            assert!(matches!(&root.overlay, Overlay::Details(reviewed)
                if !reviewed.confirm_cancel && reviewed.start == proposed_start
                    && reviewed.reviewed.matches(&cloud)));
            root.apply_move(cx);
            let queued = root.svc.store.outbox(5).unwrap();
            assert_eq!(queued.len(), 1);
            assert_eq!(queued[0].payload["version"], json!(cloud.version));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_cancellation_conflict_offers_only_the_confirmed_cancellation(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (entity, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        entity.update(cx, |root, cx| {
            root.svc.stop_sync();
            let store = &mut root.svc.store;
            let mut saved = store.appointment(EXISTING).unwrap().unwrap();
            ops::cancel_appointment(store, EXISTING).unwrap();
            let sent = store.outbox(1).unwrap();
            let id = sent[0].mutation_id.clone();
            store.apply_push_results(&sent, &[MutationResult::Rejected {
                mutation_id: id.clone(), reason: "conflict".into(),
                message: "Cloud moved the appointment".into(), replayed: false,
            }]).unwrap();
            store.set_meta(&format!("appointment_review_head:{id}"), "11").unwrap();
            let conflict = store.conflict(&id).unwrap().unwrap();
            root.overlay = Overlay::Conflicts { editing: None, error: None };
            root.start_conflict_edit(&conflict, cx);
            assert!(matches!(&root.overlay, Overlay::Conflicts { error: Some(_), .. }));
            let store = &mut root.svc.store;
            saved.version += 1;
            saved.starts_at += Span::hours(2);
            saved.ends_at += Span::hours(2);
            store.apply_page(&[up(11, "appointment", EXISTING, json!(saved))], 11).unwrap();
            root.start_conflict_edit(&conflict, cx);
            assert!(matches!(&root.overlay, Overlay::Details(details)
                if details.reviewed.matches(&saved)
                && details.schedule_conflict().is_some_and(|schedule| schedule.action == ops::AppointmentConflictAction::Cancel)));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("cancel-appointment").is_some());
        assert!(cx.debug_bounds("mark-no-show").is_none());
        assert!(cx.debug_bounds("mark-completed").is_none());
        entity.update(cx, |root, cx| {
            root.cancel_appointment(cx);
            assert!(outbox_kinds(root).is_empty());
            root.cancel_appointment(cx);
            assert_eq!(outbox_kinds(root), ["appointment.cancel"]);
            assert_eq!(root.svc.store.outbox(1).unwrap()[0].payload["version"], 4);
            assert!(root.svc.store.conflicts().unwrap().is_empty());
        });
    }

    #[gpui::test]
    async fn reviewing_a_conflict_queues_only_the_intended_change_after_review(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            let proposed = "2026-03-09T17:00:00Z".parse().unwrap();
            ops::reschedule_appointment(&mut root.svc.store, EXISTING, Some(proposed), Some(ANA))
                .unwrap();
            let sent = root.svc.store.outbox(1).unwrap();
            root.svc
                .store
                .apply_push_results(
                    &sent,
                    &[MutationResult::Rejected {
                        mutation_id: sent[0].mutation_id.clone(),
                        reason: "conflict".into(),
                        message: "Cloud appointment moved".into(),
                        replayed: false,
                    }],
                )
                .unwrap();
            let conflict = root.svc.store.conflicts().unwrap().remove(0);
            root.svc
                .store
                .set_meta(
                    &format!("appointment_review_head:{}", conflict.mutation_id),
                    "0",
                )
                .unwrap();
            root.start_conflict_edit(&conflict, cx);
            assert!(matches!(&root.overlay, Overlay::Details(d) if d.start == proposed));
            let mut cloud = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            cloud.version += 1;
            cloud.staff_id = BEA.into();
            cloud.starts_at += Span::hours(4);
            cloud.ends_at += Span::hours(4);
            root.svc
                .store
                .apply_page(&[up(10, "appointment", EXISTING, json!(&cloud))], 10)
                .unwrap();
            root.apply_move(cx);
            assert!(root.svc.store.outbox(1).unwrap().is_empty());
            assert_eq!(root.svc.store.conflicts().unwrap().len(), 1);
            root.review_updated_appointment(cx);
            assert!(matches!(&root.overlay, Overlay::Details(details)
                if details.staff_id == ANA && details.reviewed.staff_id == BEA));
            root.apply_move(cx);
            assert!(matches!(root.overlay, Overlay::Conflicts { .. }));
            assert!(root.svc.store.conflicts().unwrap().is_empty());
            let next = root.svc.store.outbox(1).unwrap().remove(0);
            assert_eq!(next.payload["version"], json!(cloud.version));
            assert_eq!(next.payload["staffId"], json!(ANA));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_personal_calendar_can_record_but_cannot_correct_attendance(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.svc.store.set_meta("calendar_scope", ANA).unwrap();
            root.reload(cx);
            root.open_details(EXISTING, cx);
            root.set_outcome(
                AppointmentStatus::Completed,
                "2026-03-10T12:00:00Z".parse().unwrap(),
                cx,
            );
            assert!(matches!(root.overlay, Overlay::None));
            assert_eq!(outbox_kinds(root), ["appointment.set_status"]);
            assert_eq!(
                root.svc.store.outbox(5).unwrap()[0].payload["version"],
                json!(3)
            );
            let current = calendar::effective_appointment(&root.svc.store, EXISTING)
                .unwrap()
                .unwrap();
            assert_eq!(current.status, AppointmentStatus::Completed);
            root.open_details(EXISTING, cx);
            root.set_outcome(
                AppointmentStatus::NoShow,
                "2026-03-10T12:00:00Z".parse().unwrap(),
                cx,
            );
            assert!(matches!(&root.overlay, Overlay::Details(d) if d.error.is_some()));
            assert_eq!(outbox_kinds(root).len(), 1);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn the_details_show_protection_and_hide_attendance_until_the_deposit_is_paid(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(1000.)));
        let now = "2026-03-10T12:00:00Z".parse().unwrap();
        root.update(cx, |root, cx| {
            root.open_details(EXISTING, cx);
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            let notes = serde_json::from_value(json!({
                "appointmentVersion": 3, "canEdit": true, "rows": [],
                "protection": {
                    "state": "pending", "attendanceBlock": "pending_deposit",
                    "expiresAt": now, "cancellationCutoff": now, "depositCents": 2500
                }
            }))
            .unwrap();
            details.install_annotation_context(notes);
            root.set_outcome(AppointmentStatus::Completed, now, cx);
            assert!(outbox_kinds(root).is_empty());
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-protection").is_some());
        assert!(cx.debug_bounds("mark-completed").is_none());
        root.update(cx, |root, cx| {
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            details.annotations = Some(annotations::Annotations::Unavailable);
            root.set_outcome(AppointmentStatus::Completed, now, cx);
            assert!(outbox_kinds(root).is_empty());
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("mark-completed").is_none());

        root.update(cx, |root, cx| {
            let mut appointment = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            appointment.version += 1;
            root.svc
                .store
                .apply_page(&[up(10, "appointment", EXISTING, json!(appointment))], 10)
                .unwrap();
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            let notes = serde_json::from_value(json!({
                "appointmentVersion": 4, "canEdit": true, "rows": [],
                "protection": {
                    "state": "confirmed", "expiresAt": now, "cancellationCutoff": now,
                    "depositCents": 2500
                }
            }))
            .unwrap();
            details.install_annotation_context(notes);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("mark-completed").is_none());
        root.update(cx, |root, cx| root.review_updated_appointment(cx));
        cx.run_until_parked();
        assert!(cx.debug_bounds("mark-completed").is_some());
    }

    #[gpui::test]
    async fn opening_a_synced_appointment_offline_keeps_its_protection_status(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(1000.)));
        root.update(cx, |root, cx| {
            root.status.connectivity = Connectivity::Offline;
            let mut booking =
                serde_json::to_value(root.svc.store.appointment(EXISTING).unwrap().unwrap())
                    .unwrap();
            booking["depositStatus"] = json!({
                "state": "pending", "attendanceBlock": "pending_deposit",
                "expiresAt": "2026-03-09T14:00:00Z",
                "cancellationCutoff": "2026-03-08T15:00:00Z"
            });
            root.svc
                .store
                .apply_page(&[up(10, "appointment", EXISTING, booking)], 10)
                .unwrap();
            root.open_details(EXISTING, cx);
            root.set_outcome(
                AppointmentStatus::Completed,
                "2026-03-10T12:00:00Z".parse().unwrap(),
                cx,
            );
            assert!(outbox_kinds(root).is_empty());
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("appointment-protection").is_some());
        assert!(cx.debug_bounds("mark-completed").is_none());
        assert!(cx.debug_bounds("open-deposit-receipt").is_none());
        root.update(cx, |root, _| {
            let mut appointment = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            let confirmed = serde_json::from_value(json!({
                "appointmentVersion": 4, "rows": [],
                "protection": {
                    "state": "confirmed", "depositCents": 2500,
                    "expiresAt": "2026-03-09T14:00:00Z",
                    "cancellationCutoff": "2026-03-08T15:00:00Z"
                }
            }))
            .unwrap();
            details.install_annotation_context(confirmed);
            let view = details.deposit_view(Some(&appointment)).unwrap();
            assert_eq!(view.status.state, AppointmentProtectionState::Confirmed);
            assert_eq!(view.private.and_then(|p| p.deposit_cents), Some(2500));

            appointment.version = 5;
            let status = appointment.deposit_status.as_mut().unwrap();
            status.state = AppointmentProtectionState::NoShow;
            status.attendance_block = Some(AttendanceProtectionBlock::ClosedProtection);
            let view = details.deposit_view(Some(&appointment)).unwrap();
            assert_eq!(
                view.status.attendance_block,
                Some(AttendanceProtectionBlock::ClosedProtection)
            );
            assert!(view.private.is_none());
        });
    }

    #[gpui::test]
    async fn deposit_receipts_require_a_current_checkout_link_and_drop_it_when_access_changes(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(1000.)));
        root.update(cx, |root, cx| {
            root.open_details(EXISTING, cx);
            root.status.connectivity = Connectivity::Online;
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            let context = serde_json::from_value(json!({
                "appointmentVersion": 3, "rows": [],
                "protection": {
                    "state": "confirmed",
                    "expiresAt": "2026-03-09T14:00:00Z",
                    "cancellationCutoff": "2026-03-08T15:00:00Z"
                }
            }))
            .unwrap();
            details.install_annotation_context(context);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("open-deposit-receipt").is_none());
        root.update(cx, |root, cx| {
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            let context = serde_json::from_value(json!({
                "appointmentVersion": 3, "rows": [],
                "protection": {
                    "state": "confirmed",
                    "checkoutId": "01a1d81e-0000-7000-8000-000000000f01",
                    "expiresAt": "2026-03-09T14:00:00Z",
                    "cancellationCutoff": "2026-03-08T15:00:00Z"
                }
            }))
            .unwrap();
            details.install_annotation_context(context);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("open-deposit-receipt").is_some());
        root.update(cx, |root, cx| {
            let Overlay::Details(details) = &mut root.overlay else {
                panic!("expected appointment details");
            };
            details.checkout = Some(checkout::CheckoutReview::Failed);
            details.checkout_access = Some(DetailsCheckoutAccess {
                scope: root.time_off_scope.clone(),
                deposit: true,
            });
            root.status.connectivity = Connectivity::Offline;
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("deposit-receipt-offline").is_some());
        root.update(cx, |root, cx| {
            for deposit in [true, false] {
                root.svc.store.set_meta("time_off_scope", "all").unwrap();
                root.reload(cx);
                let Overlay::Details(details) = &mut root.overlay else {
                    panic!("expected appointment details");
                };
                details.checkout = Some(checkout::CheckoutReview::Failed);
                details.checkout_access = Some(DetailsCheckoutAccess {
                    scope: root.time_off_scope.clone(),
                    deposit,
                });
                root.svc.store.set_meta("time_off_scope", "none").unwrap();
                root.reload(cx);
                assert!(
                    matches!(&root.overlay, Overlay::Details(details) if details.checkout.is_none())
                );
            }
            root.status.connectivity = Connectivity::Offline;
            assert!(root.ready_deposit_receipt().is_none());
        });
    }

    #[gpui::test]
    async fn an_all_calendar_editor_can_correct_a_closed_appointment_from_details(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(1000.)));
        root.update(cx, |root, cx| {
            root.svc.store.set_meta("calendar_scope", "all").unwrap();
            root.reload(cx);
            root.open_details(EXISTING, cx);
            root.set_outcome(
                AppointmentStatus::NoShow,
                "2026-03-10T12:00:00Z".parse().unwrap(),
                cx,
            );
            root.open_details(EXISTING, cx);
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("mark-no-show").is_none());
        let correction = cx.debug_bounds("mark-completed").unwrap().center();
        cx.simulate_click(correction, gpui::Modifiers::none());
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::None));
            let jobs = root.svc.store.outbox(5).unwrap();
            assert_eq!(jobs.len(), 2);
            assert_eq!(jobs[1].payload["version"], json!(4));
            assert_eq!(jobs[1].payload["status"], json!("completed"));
        });
    }

    #[gpui::test]
    async fn attendance_conflict_review_shows_the_rejected_outcome_without_resending_it(
        cx: &mut TestAppContext,
    ) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            ops::set_appointment_status(
                &mut root.svc.store,
                EXISTING,
                AppointmentStatus::NoShow,
                "2026-03-10T12:00:00Z".parse().unwrap(),
            )
            .unwrap();
            let sent = root.svc.store.outbox(1).unwrap();
            root.svc.store.apply_push_results(&sent, &[MutationResult::Rejected {
                mutation_id: sent[0].mutation_id.clone(),
                reason: "conflict".into(),
                message: "Cloud appointment changed".into(),
                replayed: false,
            }]).unwrap();
            let conflict = root.svc.store.conflicts().unwrap().remove(0);
            root.svc.store.set_meta(&format!("appointment_review_head:{}", conflict.mutation_id), "0").unwrap();
            let expected = i18n::fill(
                root.t(Key::ConflictAttendanceReview),
                &[("action", root.t(Key::MarkNoShow))],
            );
            root.start_conflict_edit(&conflict, cx);
            assert!(matches!(&root.overlay, Overlay::Details(details) if details.error.as_deref() == Some(expected.as_str())));
            assert!(outbox_kinds(root).is_empty());
        }).unwrap();
    }

    #[gpui::test]
    async fn a_rejected_booking_is_resolved_by_picking_another_time(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.staff_id = Some(ANA.into());
            f.services = vec![CUT.into()];
            f.client_id = Some(LUCIA.into());
            root.book(cx);
            // The server said no (what a sync cycle would do).
            let sent = root.svc.store.outbox(1).unwrap();
            let rej = MutationResult::Rejected {
                mutation_id: sent[0].mutation_id.clone(),
                reason: "slot_taken".into(),
                message: "taken".into(),
                replayed: false,
            };
            root.svc.store.apply_push_results(&sent, &[rej]).unwrap();
            root.reload(cx);
            assert_eq!(root.summary.conflicts, 1);
            assert!(
                root.view.as_ref().unwrap().columns[0]
                    .items
                    .iter()
                    .all(|i| i.appointment.id == EXISTING)
            );

            let c = root.conflicts[0].clone();
            root.start_conflict_edit(&c, cx);
            let Overlay::Conflicts {
                editing: Some(e), ..
            } = &mut root.overlay
            else {
                panic!("no draft")
            };
            e.start += Span::hours(2);
            let (start, staff) = (e.start, e.staff_id.clone());
            root.resolve(
                &c.mutation_id,
                Resolution::Reschedule {
                    starts_at: start,
                    staff_id: Some(staff),
                },
                cx,
            );
            assert_eq!(root.summary.conflicts, 1);
            assert!(root.svc.store.outbox(5).unwrap().is_empty());
            let Overlay::Conflicts {
                editing: Some(e),
                error: Some(_),
                ..
            } = &mut root.overlay
            else {
                panic!("occupied retry must keep the draft");
            };
            e.start += Span::hours(1);
            let (start, staff) = (e.start, e.staff_id.clone());
            root.resolve(
                &c.mutation_id,
                Resolution::Reschedule {
                    starts_at: start,
                    staff_id: Some(staff),
                },
                cx,
            );
            assert_eq!(root.summary.conflicts, 0);
            let q = root.svc.store.outbox(5).unwrap();
            assert_eq!(q.len(), 1);
            assert_eq!(q[0].payload["startsAt"], json!("2026-03-09T16:00:00.000Z"));
            assert_ne!(q[0].mutation_id, c.mutation_id);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_taken_time_can_be_booked_anyway_from_the_conflict_list(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(800.)));
        root.update_in(cx, |root, window, cx| {
            root.svc.stop_sync();
            root.open_new(window, cx);
            let Overlay::New(f) = &mut root.overlay else {
                panic!()
            };
            f.staff_id = Some(ANA.into());
            f.services = vec![CUT.into()];
            f.client_id = Some(LUCIA.into());
            root.book(cx);
            let sent = root.svc.store.outbox(1).unwrap();
            let rejected = MutationResult::Rejected {
                mutation_id: sent[0].mutation_id.clone(),
                reason: "slot_taken".into(),
                message: "taken".into(),
                replayed: false,
            };
            root.svc
                .store
                .apply_push_results(&sent, &[rejected])
                .unwrap();
            root.reload(cx);
            root.overlay = Overlay::Conflicts {
                editing: None,
                error: None,
            };
            cx.notify();
        });
        cx.run_until_parked();
        let button = cx
            .debug_bounds("conflict-overbook-0")
            .expect("a taken time offers booking anyway");
        cx.simulate_click(button.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert_eq!(root.summary.conflicts, 0);
            let queued = root.svc.store.outbox(5).unwrap();
            assert_eq!(queued.len(), 1);
            assert_eq!(queued[0].payload["overbook"], json!(true));
        });
    }

    #[gpui::test]
    async fn conflict_reasons_have_user_facing_copy(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, _| {
            for r in [
                "slot_taken",
                "slot_unavailable",
                "conflict",
                "not_found",
                "invalid_state",
                "sync_generation_changed",
                "forbidden",
                "invalid",
                "other",
            ] {
                assert!(!root.conflict_reason(r).is_empty());
            }
            assert_eq!(
                root.conflict_reason("slot_taken"),
                "That time is no longer available."
            );
            assert_eq!(root.conflict_reason("intake_required"), "Complete the current required forms in the web application, then retry this proposal. If you booked there, discard this proposal to avoid another visit.");
        })
        .unwrap();
    }

    #[gpui::test]
    async fn signing_out_returns_to_login_and_forgets_the_session(cx: &mut TestAppContext) {
        let (_d, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.sign_out(cx);
            assert!(matches!(root.screen, Screen::Login));
            assert!(root.svc.tokens.load().unwrap().is_none());
            assert!(root.svc.current_session().is_none());
        })
        .unwrap();
    }

    #[gpui::test]
    async fn the_front_desk_locks_when_idle_and_works_as_whoever_types_their_pin(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let session = FileTokenStore::new(config.session_path())
            .load()
            .unwrap()
            .unwrap();
        let team: sob_core::desk::DeskOperators = serde_json::from_value(json!({
            "enabled": true,
            "idleMinutes": 2,
            "operators": [{"staffId": ANA, "displayName": "Ana",
                "salt": "Y2l0YW1lLWRlc2stc2FsdA==",
                "hash": "/2RX8XllunVPIegABWK0DeFmG2LGeNF/TiWEUOL/QZI=", "iterations": 10000}],
        }))
        .unwrap();
        Store::open(&config.db_path(&session))
            .unwrap()
            .cache_desk_operators(&team)
            .unwrap();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, _| root.svc.stop_sync());
        cx.run_until_parked();
        assert!(cx.debug_bounds("desk-key-1").is_some(), "starts locked");

        cx.simulate_keystrokes("1 2 3 5");
        root.update(cx, |root, _| {
            assert!(root.desk.locked());
            assert_eq!(*root.svc.desk_operator.read().unwrap(), None);
        });

        cx.simulate_keystrokes("1 2 3 4");
        cx.run_until_parked();
        assert!(cx.debug_bounds("desk-lock-now").is_some());
        root.update(cx, |root, cx| {
            assert!(!root.desk.locked());
            assert_eq!(root.svc.desk_operator.read().unwrap().as_deref(), Some(ANA));
            root.desk.active_at = Instant::now() - Duration::from_secs(3 * 60);
            root.tick(cx);
            assert!(root.desk.locked(), "two idle minutes lock it again");
            assert_eq!(*root.svc.desk_operator.read().unwrap(), None);
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("desk-key-1").is_some());
    }

    #[gpui::test]
    async fn the_rail_shows_the_cached_salon_logo_instead_of_the_citame_mark(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, _| root.svc.stop_sync());
        cx.run_until_parked();
        assert!(cx.debug_bounds("rail-salon-logo").is_none());

        root.update(cx, |root, cx| {
            root.svc
                .store
                .cache_app_logo(Some(("v1", &[255, 216, 255, 224])))
                .unwrap();
            root.load_app_logo();
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("rail-salon-logo").is_some());
    }

    #[gpui::test]
    async fn the_waitlist_opens_from_another_section_too(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.svc
                .store
                .set_meta("client_directory", "allowed")
                .unwrap();
            root.calendar_edits_allowed = true;
            root.status.connectivity = Connectivity::Offline;
            root.open_reports(cx);
        });
        cx.run_until_parked();
        let bounds = cx
            .debug_bounds("rail-waitlist")
            .expect("waitlist in the rail");
        cx.simulate_click(bounds.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(matches!(root.overlay, Overlay::Waitlist(_)));
        });
    }

    #[gpui::test]
    async fn the_agenda_returns_to_the_calendar_from_another_section(cx: &mut TestAppContext) {
        let (_dir, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(740.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Offline;
            root.open_reports(cx);
        });
        cx.run_until_parked();
        let bounds = cx.debug_bounds("rail-agenda").expect("agenda in the rail");
        cx.simulate_click(bounds.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(
                matches!(root.overlay, Overlay::None),
                "the calendar is showing"
            );
        });
    }
}
