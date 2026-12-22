//! Ctrl+K: one search box that jumps to a section, client, upcoming appointment, service,
//! team member, product, sold package or membership, or gift card — as the web palette does.
//! Local groups read the replica; products, passes and gift cards ask the server when online.

use super::*;
use sob_core::http::client_holdings::PassHit;
use sob_core::inventory::ProductQuery;
use sob_core::waitlist::WaitlistView;
use uuid::Uuid;

/// Rows per group, so one long group never hides the others.
const LIMIT: usize = 5;
/// Upcoming appointments come from the next month of the replica.
const APPOINTMENT_DAYS: i64 = 30;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Place {
    Agenda,
    NewAppointment,
    Clients,
    Waitlist,
    Cash,
    NewSale,
    Sales,
    Unpaid,
    GiftCards,
    Plans,
    Inventory,
    Services,
    Reports,
    Commissions,
    Shifts,
    TimeClock,
    TimeOff,
    Messages,
    Inbox,
    Reputation,
    Portraits,
    Team,
    Marketing,
    Loyalty,
    Settings,
    AllSettings,
    BookingPolicy,
    StaffAccess,
    Assignments,
    Combinations,
    ResourcePools,
    ResourceRequirements,
    Forms,
    Whatsapp,
    Email,
    Themes,
}

impl Place {
    const ALL: [Self; 36] = [
        Self::Agenda,
        Self::NewAppointment,
        Self::Clients,
        Self::Waitlist,
        Self::Cash,
        Self::NewSale,
        Self::Sales,
        Self::Unpaid,
        Self::GiftCards,
        Self::Plans,
        Self::Inventory,
        Self::Services,
        Self::Reports,
        Self::Commissions,
        Self::Shifts,
        Self::TimeClock,
        Self::TimeOff,
        Self::Messages,
        Self::Inbox,
        Self::Reputation,
        Self::Portraits,
        Self::Team,
        Self::Marketing,
        Self::Loyalty,
        Self::Settings,
        Self::AllSettings,
        Self::BookingPolicy,
        Self::StaffAccess,
        Self::Assignments,
        Self::Combinations,
        Self::ResourcePools,
        Self::ResourceRequirements,
        Self::Forms,
        Self::Whatsapp,
        Self::Email,
        Self::Themes,
    ];

    fn label(self) -> Key {
        match self {
            Self::Agenda => Key::Agenda,
            Self::NewAppointment => Key::NewAppointment,
            Self::Clients => Key::ClientDirectory,
            Self::Waitlist => Key::Waitlist,
            Self::Cash => Key::CashRegister,
            Self::NewSale => Key::WalkInSale,
            Self::Sales => Key::SalesHistory,
            Self::Unpaid => Key::DueAppointments,
            Self::GiftCards => Key::GiftCards,
            Self::Plans => Key::PlansTitle,
            Self::Inventory => Key::Inventory,
            Self::Services => Key::CatalogTitle,
            Self::Reports => Key::Reports,
            Self::Commissions => Key::Commissions,
            Self::Shifts => Key::TeamShifts,
            Self::TimeClock => Key::TimeClock,
            Self::TimeOff => Key::TimeOffList,
            Self::Messages => Key::Messages,
            Self::Inbox => Key::CalendarInbox,
            Self::Reputation => Key::Reputation,
            Self::Portraits => Key::StaffPortraits,
            Self::Team => Key::OpsTeam,
            Self::Marketing => Key::CloudMarketing,
            Self::Loyalty => Key::LoyaltyTitle,
            Self::Settings => Key::SalonConfiguration,
            Self::AllSettings => Key::CloudManagement,
            Self::BookingPolicy => Key::BookingPolicy,
            Self::StaffAccess => Key::StaffAccess,
            Self::Assignments => Key::ServiceAssignments,
            Self::Combinations => Key::CombinationManagement,
            Self::ResourcePools => Key::PoolManagement,
            Self::ResourceRequirements => Key::ResourceRequirements,
            Self::Forms => Key::FormAdmin,
            Self::Whatsapp => Key::CloudWhatsapp,
            Self::Email => Key::EmailDelivery,
            Self::Themes => Key::Themes,
        }
    }

    /// Other words people look for a section by, already folded for the search.
    fn aliases(self) -> &'static str {
        match self {
            Self::AllSettings | Self::Settings => {
                "configuracion preferencias horario apertura settings opening hours"
            }
            Self::NewSale => "ticket tpv cobrar venta sale charge",
            Self::Cash => "arqueo efectivo till cash",
            Self::ResourcePools => "recursos salas maquinas rooms equipment",
            Self::BookingPolicy => "senal deposito cancelacion deposit no-show",
            Self::StaffAccess => "permisos usuarios roles permissions users",
            Self::Forms => "consentimientos cuestionarios consent",
            Self::Email => "mail email smtp",
            Self::Themes => "colores oscuro apariencia dark colours",
            _ => "",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Target {
    Place(Place),
    Client(String),
    Appointment(String, NaiveDate),
    Service(String),
    Staff(String),
    Product(Uuid),
    Pass(String),
    Gift(Uuid),
}

pub(super) struct Hit {
    pub(super) group: Key,
    pub(super) title: String,
    pub(super) detail: String,
    pub(super) target: Target,
}

#[derive(Default)]
struct Remote {
    query: String,
    products: Vec<(Uuid, String, String)>,
    passes: Vec<PassHit>,
    gifts: Vec<(Uuid, String, String)>,
}

pub(super) struct Palette {
    search: Entity<TextField>,
    _search: Subscription,
    cursor: usize,
    /// The page under the palette, back on Escape.
    previous: Overlay,
    remote: Remote,
    request: Option<Arc<()>>,
}

impl Palette {
    pub(super) fn take_previous(&mut self) -> Overlay {
        std::mem::replace(&mut self.previous, Overlay::None)
    }
}

fn matches(text: &str, query: &str) -> bool {
    calendar::fold_search(text).contains(query)
}

impl Root {
    fn palette(&mut self) -> Option<&mut Palette> {
        match &mut self.overlay {
            Overlay::CommandPalette(palette) => Some(palette),
            _ => None,
        }
    }

    /// Ctrl+K (Cmd+K on macOS) from the calendar or any rail page; again to close.
    pub(super) fn toggle_command_palette(&mut self, cx: &mut Context<Self>) {
        if matches!(self.overlay, Overlay::CommandPalette(_)) {
            self.dismiss_overlay(cx);
            return;
        }
        if !matches!(self.screen, Screen::Main)
            || self.login.server_editor
            || self.desk.locked()
            || !(matches!(self.overlay, Overlay::None) || self.is_workspace_page())
        {
            return;
        }
        let search = cx.new(|cx| TextField::new(self.t(Key::PalettePlaceholder), false, cx));
        let subscription = cx.subscribe(&search, |root: &mut Root, _, event, cx| {
            if matches!(event, FieldEvent::Changed) {
                if let Some(palette) = root.palette() {
                    palette.cursor = 0;
                }
                root.search_palette_remote(cx);
                cx.notify();
            }
        });
        let previous = std::mem::replace(&mut self.overlay, Overlay::None);
        self.pending_focus = Some(search.clone());
        self.overlay = Overlay::CommandPalette(Box::new(Palette {
            search,
            _search: subscription,
            cursor: 0,
            previous,
            remote: Remote::default(),
            request: None,
        }));
        cx.notify();
    }

    /// Arrow keys and Enter while the palette is open; true when the key was used.
    pub(super) fn command_palette_key(
        &mut self,
        event: &gpui::KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let key = &event.keystroke;
        let mods = key.modifiers;
        if (mods.control || mods.platform)
            && !mods.alt
            && !mods.shift
            && key.key.eq_ignore_ascii_case("k")
            && matches!(self.screen, Screen::Main)
            && !self.login.server_editor
        {
            if !event.is_held {
                self.toggle_command_palette(cx);
            }
            return true;
        }
        if !matches!(self.overlay, Overlay::CommandPalette(_)) {
            return false;
        }
        let count = self.palette_hits(cx).len();
        match key.key.as_str() {
            "down" | "up" => {
                let down = key.key == "down";
                if let Some(palette) = self.palette() {
                    palette.cursor = match (down, count) {
                        (_, 0) => 0,
                        (true, _) => (palette.cursor + 1) % count,
                        (false, _) => (palette.cursor + count - 1) % count,
                    };
                }
                cx.notify();
                true
            }
            "enter" if !event.is_held => {
                let cursor = self.palette().map_or(0, |palette| palette.cursor);
                self.activate_palette_hit(cursor, window, cx);
                true
            }
            _ => false,
        }
    }

    fn palette_query(&self, cx: &App) -> String {
        match &self.overlay {
            Overlay::CommandPalette(palette) => {
                calendar::fold_search(palette.search.read(cx).text().trim())
            }
            _ => String::new(),
        }
    }

    fn place_allowed(&self, place: Place) -> bool {
        match place {
            Place::NewAppointment => self.calendar_edits_allowed,
            Place::Clients => self.directory_enabled(),
            Place::Waitlist => self.can_view_waitlist(),
            Place::AllSettings => self.cloud_calendar_url().is_some(),
            Place::Settings
            | Place::BookingPolicy
            | Place::StaffAccess
            | Place::Assignments
            | Place::Forms
            | Place::Whatsapp
            | Place::Email => self.can_configure_salon(),
            Place::Plans
            | Place::Combinations
            | Place::ResourcePools
            | Place::ResourceRequirements => self.can_create_catalogue_item(),
            _ => true,
        }
    }

    /// Every row for the current query, in display order.
    pub(super) fn palette_hits(&self, cx: &App) -> Vec<Hit> {
        let Overlay::CommandPalette(palette) = &self.overlay else {
            return Vec::new();
        };
        let query = self.palette_query(cx);
        let mut hits: Vec<Hit> = Place::ALL
            .into_iter()
            .filter(|place| self.place_allowed(*place))
            .filter(|place| {
                query.is_empty()
                    || matches(self.t(place.label()), &query)
                    || matches(place.aliases(), &query)
            })
            .map(|place| Hit {
                group: Key::PaletteSections,
                title: self.t(place.label()).to_owned(),
                detail: String::new(),
                target: Target::Place(place),
            })
            .collect();
        if query.is_empty() {
            return hits;
        }
        let store = &self.svc.store;
        if self.directory_enabled()
            && let Ok(directory) = calendar::directory_clients(store)
        {
            hits.extend(
                calendar::search_directory(&directory, &query, None)
                    .into_iter()
                    .take(LIMIT)
                    .map(|client| Hit {
                        group: Key::PaletteClients,
                        title: client.name.clone(),
                        detail: [client.phone.as_deref(), client.email.as_deref()]
                            .into_iter()
                            .flatten()
                            .collect::<Vec<_>>()
                            .join(" · "),
                        target: Target::Client(client.id.clone()),
                    }),
            );
        }
        let now = Utc::now();
        let until = now + Span::days(APPOINTMENT_DAYS);
        if let Ok(appointments) =
            store.appointments_between(now.timestamp_millis(), until.timestamp_millis())
        {
            hits.extend(
                appointments
                    .into_iter()
                    .filter(|a| a.status == AppointmentStatus::Booked && a.starts_at >= now)
                    .filter(|a| {
                        a.client_name
                            .as_deref()
                            .is_some_and(|name| matches(name, &query))
                            || a.services.iter().any(|s| matches(&s.name, &query))
                    })
                    .take(LIMIT)
                    .map(|a| Hit {
                        group: Key::PaletteAppointments,
                        title: a.client_name.clone().unwrap_or_default(),
                        detail: format!(
                            "{} · {}",
                            self.date_time_label(a.starts_at),
                            a.services
                                .iter()
                                .map(|s| s.name.as_str())
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                        target: Target::Appointment(
                            a.id.clone(),
                            a.starts_at.with_timezone(&self.tz).date_naive(),
                        ),
                    }),
            );
        }
        if let Ok(services) = store.services() {
            hits.extend(
                services
                    .into_iter()
                    .filter(|s| s.active && matches(&s.name, &query))
                    .take(LIMIT)
                    .map(|s| Hit {
                        group: Key::PaletteServices,
                        detail: self.amount_label(s.price_cents, &s.currency),
                        title: s.name,
                        target: Target::Service(s.id),
                    }),
            );
        }
        if let Ok(staff) = store.staff_including_inactive() {
            hits.extend(
                staff
                    .into_iter()
                    .filter(|s| {
                        matches(&s.display_name, &query)
                            || s.job_title.as_deref().is_some_and(|t| matches(t, &query))
                    })
                    .take(LIMIT)
                    .map(|s| Hit {
                        group: Key::PaletteTeam,
                        detail: if s.active {
                            s.job_title.clone().unwrap_or_default()
                        } else {
                            self.t(Key::PaletteInactive).to_owned()
                        },
                        title: s.display_name,
                        target: Target::Staff(s.id),
                    }),
            );
        }
        let remote = &palette.remote;
        if remote.query == query {
            hits.extend(remote.products.iter().map(|(id, name, detail)| Hit {
                group: Key::PaletteProducts,
                title: name.clone(),
                detail: detail.clone(),
                target: Target::Product(*id),
            }));
            hits.extend(remote.passes.iter().map(|pass| Hit {
                group: Key::PalettePasses,
                title: match &pass.client_name {
                    Some(holder) => format!("{} · {holder}", pass.name),
                    None => pass.name.clone(),
                },
                detail: format!(
                    "{} · {}",
                    self.t(if pass.kind == "membership" {
                        Key::PaletteMembership
                    } else {
                        Key::PalettePackage
                    }),
                    self.t(match pass.status.as_str() {
                        "active" => Key::PalettePassActive,
                        "pending" => Key::PalettePassPending,
                        _ => Key::PalettePassEnded,
                    })
                ),
                target: Target::Pass(pass.client_id.to_string()),
            }));
            hits.extend(remote.gifts.iter().map(|(id, title, detail)| Hit {
                group: Key::PaletteGiftCards,
                title: title.clone(),
                detail: detail.clone(),
                target: Target::Gift(*id),
            }));
        }
        hits
    }

    /// Products, passes and gift cards, a moment after typing stops.
    fn search_palette_remote(&mut self, cx: &mut Context<Self>) {
        let query = self.palette_query(cx);
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let offline_gifts = (!online)
            .then(|| self.svc.current_session())
            .flatten()
            .and_then(|session| {
                self.svc
                    .store
                    .gift_catalogue(&session.user_id)
                    .ok()
                    .flatten()
            });
        let locale = self.locale;
        let Some(palette) = self.palette() else {
            return;
        };
        if query.chars().count() < 2 {
            palette.request = None;
            palette.remote = Remote::default();
            return;
        }
        let gift_row = move |card: &sob_core::http::gift_cards::GiftCard| {
            let amount = i18n::amount_label(
                locale,
                i64::from(card.balance.available_cents),
                &card.balance.currency,
            );
            (
                card.id,
                if card.label.trim().is_empty() {
                    format!("•••• {}", card.balance.code_last4)
                } else {
                    card.label.clone()
                },
                format!(
                    "•••• {} · {}",
                    card.balance.code_last4,
                    i18n::fill(
                        i18n::t(locale, Key::PaletteGiftAvailable),
                        &[("amount", &amount)]
                    )
                ),
            )
        };
        let Some(transport) = transport else {
            palette.request = None;
            palette.remote = Remote {
                gifts: offline_gifts
                    .map(|catalogue| {
                        catalogue
                            .search(1, &query, None, Utc::now())
                            .cards
                            .iter()
                            .take(LIMIT)
                            .map(gift_row)
                            .collect()
                    })
                    .unwrap_or_default(),
                query,
                ..Remote::default()
            };
            return;
        };
        let token = Arc::new(());
        palette.request = Some(token.clone());
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(250))
                .await;
            let current = root
                .update(cx, |root, _| {
                    root.palette()
                        .and_then(|palette| palette.request.as_ref())
                        .is_some_and(|active| Arc::ptr_eq(active, &token))
                })
                .unwrap_or(false);
            if !current {
                return;
            }
            let term = query.clone();
            let remote = cx
                .background_executor()
                .spawn(async move {
                    let products = transport
                        .inventory_products(
                            &ProductQuery {
                                search: term.clone(),
                                ..ProductQuery::default()
                            },
                            1,
                        )
                        .map(|page| {
                            page.products
                                .into_iter()
                                .take(LIMIT)
                                .map(|p| (p.id, p.name, p.sku))
                                .collect()
                        })
                        .unwrap_or_default();
                    let passes = transport
                        .search_passes(&term)
                        .map(|mut passes| {
                            passes.truncate(LIMIT);
                            passes
                        })
                        .unwrap_or_default();
                    let gifts = transport
                        .gift_cards(1, &term, None)
                        .map(|page| page.cards.iter().take(LIMIT).map(gift_row).collect())
                        .unwrap_or_default();
                    Remote {
                        query: term,
                        products,
                        passes,
                        gifts,
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(palette) = root.palette().filter(|palette| {
                    palette
                        .request
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &token))
                }) else {
                    return;
                };
                palette.request = None;
                palette.remote = remote;
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn activate_palette_hit(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(target) = self
            .palette_hits(cx)
            .into_iter()
            .nth(index)
            .map(|hit| hit.target)
        else {
            return;
        };
        self.overlay = Overlay::None;
        self.focus.focus(window, cx);
        match target {
            Target::Place(place) => self.open_place(place, window, cx),
            Target::Client(id) | Target::Pass(id) => self.open_client_profile(&id, cx),
            Target::Appointment(id, date) => {
                if self.date != date {
                    self.date = date;
                    self.reload(cx);
                }
                self.open_details(&id, cx);
            }
            Target::Service(id) => {
                self.open_service_catalog(cx);
                self.select_catalog_service(&id, cx);
            }
            Target::Staff(id) => self.open_team_member(id, cx),
            Target::Product(id) => self.open_inventory_product(id, cx),
            Target::Gift(id) => {
                self.open_gift_cards(cx);
                self.open_gift_detail(id, cx);
            }
        }
        cx.notify();
    }

    fn open_place(&mut self, place: Place, window: &mut Window, cx: &mut Context<Self>) {
        match place {
            Place::Agenda => {}
            Place::NewAppointment => self.open_new(window, cx),
            Place::Clients => self.open_directory(cx),
            Place::Waitlist => self.open_waitlist(WaitlistView::Active, 1, cx),
            Place::Cash => self.load_register(cx),
            Place::NewSale => self.open_walk_in(Some(window), cx),
            Place::Sales => self.open_sales_history(cx),
            Place::Unpaid => self.open_unpaid(cx),
            Place::GiftCards => self.open_gift_cards(cx),
            Place::Plans => self.open_benefit_plans(cx),
            Place::Themes => self.open_theme_picker(cx),
            Place::Inventory => self.open_inventory(cx),
            Place::Services => self.open_service_catalog(cx),
            Place::Reports => self.open_reports(cx),
            Place::Commissions => self.open_commissions(cx),
            Place::Shifts => self.open_team_shifts(cx),
            Place::TimeClock => self.open_time_clock(cx),
            Place::TimeOff => self.overlay = Overlay::Blocks,
            Place::Messages => self.open_messages(cx),
            Place::Inbox => self.open_inbox(false, 1, cx),
            Place::Reputation => self.open_review_requests(cx),
            Place::Portraits => self.open_staff_portraits(cx),
            Place::Team => self.open_operations(operations::Tab::Team, cx),
            Place::Marketing => self.open_marketing(cx),
            Place::Loyalty => self.open_loyalty(cx),
            Place::Settings => self.open_salon_configuration(cx),
            Place::AllSettings => self.open_web_management(cx),
            Place::BookingPolicy => self.open_booking_policy(cx),
            Place::StaffAccess => self.open_staff_access(cx),
            Place::Assignments => self.open_service_assignments(None, cx),
            Place::Combinations => self.open_combinations(None, cx),
            Place::ResourcePools => self.open_resource_pools(None, cx),
            Place::ResourceRequirements => self.open_resource_requirements(cx),
            Place::Forms => self.open_intake_forms(cx),
            Place::Whatsapp => self.open_whatsapp_desk(cx),
            Place::Email => self.open_email_delivery(cx),
        }
    }

    pub(super) fn render_command_palette(
        &self,
        palette: &Palette,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let hits = self.palette_hits(cx);
        let query = palette.search.read(cx).text().trim().to_owned();
        let cursor = palette.cursor.min(hits.len().saturating_sub(1));
        let mut rows: Vec<gpui::AnyElement> = Vec::new();
        let mut group = None;
        for (index, hit) in hits.iter().enumerate() {
            if group != Some(hit.group) {
                group = Some(hit.group);
                rows.push(
                    div()
                        .px_2()
                        .pt_3()
                        .pb_1()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(theme::muted())
                        .child(self.t(hit.group))
                        .into_any_element(),
                );
            }
            let selected = index == cursor;
            rows.push(
                div()
                    .id(("palette-hit", index))
                    .debug_selector(move || format!("palette-hit-{index}"))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .px_2()
                    .h(px(34.))
                    .rounded(theme::radius_md())
                    .cursor_pointer()
                    .when(selected, |row| {
                        row.bg(theme::accent_soft())
                            .text_color(theme::accent_soft_fg())
                    })
                    .when(!selected, |row| row.hover(|row| row.bg(theme::line_soft())))
                    .on_click(cx.listener(move |root, _, window, cx| {
                        root.activate_palette_hit(index, window, cx)
                    }))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .child(SharedString::from(hit.title.clone())),
                    )
                    .when(!hit.detail.is_empty(), |row| {
                        row.child(
                            div()
                                .flex_none()
                                .max_w(px(260.))
                                .truncate()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(SharedString::from(hit.detail.clone())),
                        )
                    })
                    .into_any_element(),
            );
        }
        self.modal_with_height(
            div()
                .debug_selector(|| "command-palette".to_owned())
                .child(div().flex_none().child(palette.search.clone()))
                .child(
                    div()
                        .id("palette-results")
                        .min_h_0()
                        .flex_1()
                        .overflow_y_scroll()
                        .children(rows)
                        .when(hits.is_empty(), |list| {
                            list.child(
                                div().py_3().text_color(theme::muted()).child(i18n::fill(
                                    self.t(Key::PaletteEmpty),
                                    &[("query", &query)],
                                )),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .flex_none()
                        .justify_between()
                        .gap_3()
                        .pt_2()
                        .border_t_1()
                        .border_color(theme::line())
                        .text_xs()
                        .text_color(theme::muted())
                        .child(self.t(Key::PaletteKeys))
                        .when(palette.request.is_some(), |footer| {
                            footer.child(self.t(Key::PaletteSearching))
                        }),
                ),
            px(640.).min((viewport.width - px(24.)).max(px(0.))),
            px(560.).min((viewport.height - px(24.)).max(px(0.))),
            None,
        )
    }
}
