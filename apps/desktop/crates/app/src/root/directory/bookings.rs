//! "Buscar por reservas": narrows the client list to clients with an appointment in a date range,
//! of one service, with one professional and in one status. The server evaluates it (the local
//! replica only holds recent appointments) and returns the matching ids, like a group.
use super::*;
use sob_core::http::client_segments::BookingFilter;
use std::collections::HashSet;
use uuid::Uuid;

const STATUSES: [(AppointmentStatus, Key); 4] = [
    (AppointmentStatus::Booked, Key::BookingSearchStatusBooked),
    (AppointmentStatus::Completed, Key::Completed),
    (
        AppointmentStatus::Cancelled,
        Key::BookingSearchStatusCancelled,
    ),
    (AppointmentStatus::NoShow, Key::NoShow),
];

/// Services and professionals offered as chips before the list scrolls.
const CHOICE_LIMIT: usize = 40;

pub(in crate::root) struct BookingSearch {
    pub(super) open: bool,
    from: Entity<TextField>,
    to: Entity<TextField>,
    service: Option<Uuid>,
    staff: Option<Uuid>,
    status: Option<AppointmentStatus>,
    /// The filter in force and, once loaded, the ids of its clients.
    pub(super) applied: Option<(BookingFilter, Option<HashSet<String>>, u32)>,
    request: Option<Arc<()>>,
    error: Option<Key>,
    _changed: Vec<Subscription>,
}

impl BookingSearch {
    /// A search still loading shows nobody rather than everybody.
    pub(super) fn keeps(&self, id: &str) -> bool {
        match &self.applied {
            None => true,
            Some((_, ids, _)) => ids.as_ref().is_some_and(|ids| ids.contains(id)),
        }
    }

    fn filter(&self, cx: &App) -> Result<BookingFilter, Key> {
        let date = |field: &Entity<TextField>| {
            let text = field.read(cx).text().trim();
            if text.is_empty() {
                Ok(None)
            } else {
                parse_booking_date(text)
                    .map(Some)
                    .ok_or(Key::BookingSearchInvalidDate)
            }
        };
        let filter = BookingFilter {
            from: date(&self.from)?,
            to: date(&self.to)?,
            service_id: self.service,
            staff_id: self.staff,
            status: self.status,
        };
        if filter.valid() {
            Ok(filter)
        } else if filter == BookingFilter::default() {
            Err(Key::BookingSearchEmpty)
        } else {
            Err(Key::BookingSearchInvalidDate)
        }
    }
}

/// `2026-12-01` or `1/12/2026`, as staff type dates in Spain.
pub(super) fn parse_booking_date(text: &str) -> Option<NaiveDate> {
    let text = text.trim();
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .or_else(|_| NaiveDate::parse_from_str(text, "%d/%m/%Y"))
        .ok()
        .filter(|date| (2000..=2100).contains(&date.year()))
}

impl Root {
    pub(super) fn toggle_booking_search(&mut self, cx: &mut Context<Self>) {
        let placeholder = self.t(Key::BookingSearchDateHint);
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        if let Some(search) = &mut desk.bookings {
            search.open = !search.open;
        } else {
            let from = cx.new(|cx| TextField::new(placeholder, false, cx));
            let to = cx.new(|cx| TextField::new(placeholder, false, cx));
            let changed = vec![
                cx.observe(&from, |_, _, cx| cx.notify()),
                cx.observe(&to, |_, _, cx| cx.notify()),
            ];
            desk.bookings = Some(BookingSearch {
                open: true,
                from,
                to,
                service: None,
                staff: None,
                status: None,
                applied: None,
                request: None,
                error: None,
                _changed: changed,
            });
        }
        cx.notify();
    }

    fn edit_booking_search(
        &mut self,
        edit: impl FnOnce(&mut BookingSearch),
        cx: &mut Context<Self>,
    ) {
        if let Overlay::Directory(desk) = &mut self.overlay
            && let Some(search) = &mut desk.bookings
        {
            edit(search);
            search.error = None;
            cx.notify();
        }
    }

    fn apply_booking_search(&mut self, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        let Some(search) = &mut desk.bookings else {
            return;
        };
        let filter = match search.filter(cx) {
            Ok(filter) => filter,
            Err(key) => {
                search.error = Some(key);
                cx.notify();
                return;
            }
        };
        let Some(transport) = transport else {
            search.error = Some(Key::SegmentsOffline);
            cx.notify();
            return;
        };
        let request = Arc::new(());
        search.request = Some(request.clone());
        search.applied = Some((filter.clone(), None, 0));
        search.error = None;
        search.open = false;
        desk.page = 0;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.client_booking_ids(&filter) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Directory(desk) = &mut root.overlay else {
                    return;
                };
                let Some(search) = &mut desk.bookings else {
                    return;
                };
                if !search
                    .request
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &request))
                {
                    return;
                }
                search.request = None;
                match result {
                    Ok(page) => {
                        if let Some((_, ids, total)) = &mut search.applied {
                            *total = page.total;
                            *ids = Some(page.ids.into_iter().collect());
                        }
                    }
                    Err(_) => {
                        search.applied = None;
                        search.open = true;
                        search.error = Some(Key::BookingSearchFailed);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn clear_booking_search(&mut self, cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay
            && let Some(search) = &mut desk.bookings
        {
            search.applied = None;
            search.request = None;
            search.error = None;
            search.service = None;
            search.staff = None;
            search.status = None;
            for field in [&search.from, &search.to] {
                field.update(cx, |field, cx| field.set_text("", cx));
            }
            desk.page = 0;
            cx.notify();
        }
    }

    /// The summary of the search in force, shown above the list.
    pub(super) fn booking_search_summary(&self, search: &BookingSearch) -> Option<String> {
        let (_, ids, total) = search.applied.as_ref()?;
        Some(match ids {
            None => self.t(Key::CheckoutLoading).to_owned(),
            Some(_) => i18n::fill(
                self.t(Key::BookingSearchResults),
                &[("count", &total.to_string())],
            ),
        })
    }

    pub(super) fn render_booking_search(
        &self,
        search: &BookingSearch,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let chips = |items: Vec<(Uuid, String)>,
                     current: Option<Uuid>,
                     prefix: &'static str,
                     staff: bool,
                     cx: &mut Context<Self>| {
            div()
                .flex()
                .flex_wrap()
                .gap_1()
                .child(self.chip(
                    SharedString::from(format!("{prefix}-any")),
                    self.t(Key::BookingSearchAny),
                    current.is_none(),
                    cx.listener(move |root, _, _, cx| {
                        root.edit_booking_search(
                            |search| {
                                if staff {
                                    search.staff = None;
                                } else {
                                    search.service = None;
                                }
                            },
                            cx,
                        )
                    }),
                ))
                .children(items.into_iter().map(|(id, name)| {
                    self.chip(
                        SharedString::from(format!("{prefix}-{id}")),
                        name,
                        current == Some(id),
                        cx.listener(move |root, _, _, cx| {
                            root.edit_booking_search(
                                |search| {
                                    if staff {
                                        search.staff = Some(id);
                                    } else {
                                        search.service = Some(id);
                                    }
                                },
                                cx,
                            )
                        }),
                    )
                }))
        };
        let services: Vec<_> = self
            .services
            .iter()
            .filter(|service| service.active)
            .filter_map(|service| Some((Uuid::parse_str(&service.id).ok()?, service.name.clone())))
            .take(CHOICE_LIMIT)
            .collect();
        let staff: Vec<_> = self
            .staff
            .iter()
            .filter(|member| member.active)
            .filter_map(|member| {
                Some((
                    Uuid::parse_str(&member.id).ok()?,
                    member.display_name.clone(),
                ))
            })
            .take(CHOICE_LIMIT)
            .collect();
        let current_status = search.status;
        div()
            .debug_selector(|| "directory-booking-search".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .p_2()
            .border_1()
            .border_color(theme::line_soft())
            .rounded(theme::radius_md())
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::BookingSearch)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(self.label(Key::BookingSearchFrom))
                            .child(search.from.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(self.label(Key::BookingSearchTo))
                            .child(search.to.clone()),
                    ),
            )
            .child(self.label(Key::BookingSearchService))
            .child(chips(
                services,
                search.service,
                "directory-booking-service",
                false,
                cx,
            ))
            .child(self.label(Key::Staff))
            .child(chips(
                staff,
                search.staff,
                "directory-booking-staff",
                true,
                cx,
            ))
            .child(self.label(Key::BookingSearchStatus))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .child(self.chip(
                        "directory-booking-status-any",
                        self.t(Key::BookingSearchAny),
                        current_status.is_none(),
                        cx.listener(|root, _, _, cx| {
                            root.edit_booking_search(|search| search.status = None, cx)
                        }),
                    ))
                    .children(STATUSES.iter().enumerate().map(|(index, (status, key))| {
                        let status = *status;
                        self.chip(
                            ("directory-booking-status", index),
                            self.t(*key),
                            current_status == Some(status),
                            cx.listener(move |root, _, _, cx| {
                                root.edit_booking_search(|search| search.status = Some(status), cx)
                            }),
                        )
                    })),
            )
            .when_some(search.error, |body, key| {
                body.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(key)),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        self.directory_button(
                            "directory-booking-apply",
                            self.t(Key::BookingSearchApply),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.apply_booking_search(cx)),
                        )
                        .debug_selector(|| "directory-booking-apply".to_owned()),
                    )
                    .child(self.directory_button(
                        "directory-booking-clear",
                        self.t(Key::CalendarFiltersClear),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.clear_booking_search(cx)),
                    )),
            )
    }

    /// The summary row of an applied search, with a button to drop it.
    pub(super) fn render_booking_search_summary(
        &self,
        search: &BookingSearch,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let summary = self.booking_search_summary(search)?;
        Some(
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .text_sm()
                .child(format!("{} · {summary}", self.t(Key::BookingSearch)))
                .child(self.directory_button(
                    "directory-booking-remove",
                    self.t(Key::CalendarFiltersClear),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.clear_booking_search(cx)),
                )),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn booking_dates_accept_iso_and_spanish_formats() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 1);
        assert_eq!(parse_booking_date("2026-12-01"), day);
        assert_eq!(parse_booking_date(" 1/12/2026 "), day);
        assert_eq!(parse_booking_date("12/31/2026"), None);
        assert_eq!(parse_booking_date("1/12/26"), None);
    }
}
