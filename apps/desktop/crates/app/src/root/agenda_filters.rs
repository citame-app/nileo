//! Agenda filters and preferences, the cancel reason form, the messages sent to the client and
//! booking an appointment again. The decisions live in `sob_core::calendar_filters` and `ops`.

use super::*;
use sob_core::calendar_filters::{
    AssignmentFilter, CalendarPreferences, CalendarView, FILTER_STATUSES, PaymentFilter, RowDensity,
};

pub(super) fn cancellation_reason_label(reason: CancellationReason) -> Key {
    match reason {
        CancellationReason::ClientRequest => Key::CancelReasonClientRequest,
        CancellationReason::SalonIssue => Key::CancelReasonSalonIssue,
        CancellationReason::StaffUnavailable => Key::CancelReasonStaffUnavailable,
        CancellationReason::Duplicate => Key::CancelReasonDuplicate,
        CancellationReason::Other => Key::CancelReasonOther,
    }
}

fn status_label(status: AppointmentStatus) -> Key {
    match status {
        AppointmentStatus::Booked => Key::ReportBooked,
        AppointmentStatus::Completed => Key::Completed,
        AppointmentStatus::Cancelled => Key::CalendarCancelled,
        AppointmentStatus::NoShow => Key::NoShow,
    }
}

fn view_label(view: CalendarView) -> Key {
    match view {
        CalendarView::Day => Key::ViewDay,
        CalendarView::Week => Key::ViewWeek,
        CalendarView::Month => Key::ViewMonth,
        CalendarView::List => Key::ViewList,
    }
}

impl Root {
    /// The cancellation reason and the messages the client received, one line each.
    pub(super) fn appointment_messages(&self, appointment: &Appointment) -> Vec<SharedString> {
        let mut lines = Vec::new();
        if let Some(cancellation) = &appointment.cancellation {
            if let Some(reason) = cancellation.reason {
                lines.push(SharedString::from(i18n::fill(
                    self.t(Key::CancellationReasonShown),
                    &[("reason", self.t(cancellation_reason_label(reason)))],
                )));
            }
            if let Some(note) = &cancellation.note {
                lines.push(SharedString::from(i18n::fill(
                    self.t(Key::ClientMessageShown),
                    &[("message", note)],
                )));
            }
        }
        if let Some(message) = &appointment.client_message {
            lines.push(SharedString::from(i18n::fill(
                self.t(Key::ClientMessageShown),
                &[("message", message)],
            )));
        }
        lines
    }

    pub(super) fn render_cancel_form(
        &self,
        form: &CancelForm,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .debug_selector(|| "appointment-cancel-form".into())
            .flex()
            .flex_col()
            .gap_2()
            .child(self.label(Key::CancelReasonLabel))
            .child(div().flex().flex_wrap().gap_2().children(
                CancellationReason::ALL.into_iter().map(|reason| {
                    self.chip(
                        SharedString::from(format!("cancel-reason-{}", reason.as_str())),
                        self.t(cancellation_reason_label(reason)),
                        form.reason == Some(reason),
                        cx.listener(move |root, _, _, cx| {
                            if let Overlay::Details(d) = &mut root.overlay
                                && let Some(form) = &mut d.cancel_form
                            {
                                form.reason = (form.reason != Some(reason)).then_some(reason);
                                cx.notify();
                            }
                        }),
                    )
                    .tab_index(0)
                }),
            ))
            .child(form.note.clone())
            .child(
                div()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(self.t(Key::ClientMessageCancelHelp)),
            )
    }

    pub(super) fn book_again_from_details(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Overlay::Details(d) = &self.overlay else {
            return;
        };
        let Ok(Some(source)) = calendar::effective_appointment(&self.svc.store, &d.id) else {
            return;
        };
        self.rebook(&source, window, cx);
    }

    /// Opens a new booking for today with the same client, professional and services.
    pub(super) fn rebook(
        &mut self,
        source: &Appointment,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.calendar_edits_allowed {
            return;
        }
        let today = self.calendar_now.with_timezone(&self.tz).date_naive();
        self.overlay = Overlay::None;
        self.open_new(window, cx);
        let staff_id = Some(source.staff_id.as_str())
            .filter(|id| {
                self.can_edit_staff_calendar(id)
                    && self
                        .staff
                        .iter()
                        .any(|member| member.id == *id && member.active)
            })
            .map(str::to_owned);
        let known_client = self.clients.iter().any(|(id, _)| *id == source.client_id);
        let Overlay::New(form) = &mut self.overlay else {
            return;
        };
        if staff_id.is_some() {
            form.staff_id = staff_id;
        }
        let performed = form
            .staff_id
            .as_deref()
            .map(|id| ops::performed_services(&self.svc.store, id).unwrap_or_default());
        if known_client {
            form.client_id = Some(source.client_id.clone());
        }
        for id in source.services.iter().filter_map(|s| s.service_id.as_ref()) {
            let Some(service) = self.services.iter().find(|row| row.id == *id && row.active) else {
                continue;
            };
            if form.services.contains(id)
                || performed
                    .as_ref()
                    .is_some_and(|performed| !performed.contains(id))
            {
                continue;
            }
            form.services.push(id.clone());
            if let Some(quote) = &service.quote_hash {
                form.selected_quotes.insert(id.clone(), quote.clone());
            }
        }
        form.date = today;
        form.minutes = default_booking_minutes(self.calendar_now.with_timezone(&self.tz), today);
        cx.notify();
    }

    fn agenda_filter_changed(&mut self, cx: &mut Context<Self>) {
        self.calendar_layout.take();
        cx.notify();
    }

    pub(super) fn render_agenda_toolbar_buttons(&self, cx: &mut Context<Self>) -> gpui::Div {
        let active = [
            self.agenda_filter.payment != PaymentFilter::All,
            self.agenda_filter.assignment != AssignmentFilter::All,
            !self.agenda_filter.statuses().is_empty(),
        ]
        .into_iter()
        .filter(|on| *on)
        .count();
        let filters = if active == 0 {
            self.t(Key::CalendarFilters).to_owned()
        } else {
            i18n::fill(
                self.t(Key::CalendarFiltersActive),
                &[("n", &active.to_string())],
            )
        };
        div()
            .flex()
            .items_center()
            .gap_2()
            .when(self.calendar_mode != CalendarMode::Resources, |row| {
                row.child(
                    self.chip(
                        "calendar-filters",
                        filters,
                        self.agenda_filters_open || active > 0,
                        cx.listener(|root, _, _, cx| {
                            root.agenda_filters_open = !root.agenda_filters_open;
                            cx.notify();
                        }),
                    )
                    .debug_selector(|| "calendar-filters".into()),
                )
            })
            .child(
                self.chip(
                    "calendar-preferences",
                    self.t(Key::CalendarPreferences),
                    self.calendar_preferences_open,
                    cx.listener(|root, _, _, cx| {
                        root.calendar_preferences_open = !root.calendar_preferences_open;
                        cx.notify();
                    }),
                )
                .debug_selector(|| "calendar-preferences".into()),
            )
    }

    pub(super) fn render_agenda_filter(&self, cx: &mut Context<Self>) -> gpui::Div {
        let filter = &self.agenda_filter;
        let payments = [
            (PaymentFilter::All, Key::FilterPaymentAll),
            (PaymentFilter::Paid, Key::FilterPaid),
            (PaymentFilter::Unpaid, Key::FilterUnpaid),
        ];
        let assignments = [
            (AssignmentFilter::All, Key::FilterAssignmentAll),
            (AssignmentFilter::Requested, Key::FilterRequested),
            (AssignmentFilter::Assigned, Key::FilterAssigned),
        ];
        let payment = self
            .segmented()
            .children(payments.into_iter().map(|(choice, label)| {
                self.segment(
                    SharedString::from(format!("agenda-payment-{choice:?}")),
                    self.t(label),
                    filter.payment == choice,
                    cx.listener(move |root, _, _, cx| {
                        root.agenda_filter.payment = choice;
                        root.agenda_filter_changed(cx);
                    }),
                )
            }));
        let assignment =
            self.segmented()
                .children(assignments.into_iter().map(|(choice, label)| {
                    self.segment(
                        SharedString::from(format!("agenda-assignment-{choice:?}")),
                        self.t(label),
                        filter.assignment == choice,
                        cx.listener(move |root, _, _, cx| {
                            root.agenda_filter.assignment = choice;
                            root.agenda_filter_changed(cx);
                        }),
                    )
                }));
        let statuses = div()
            .flex()
            .flex_wrap()
            .gap_2()
            .child(self.chip(
                "agenda-status-all",
                self.t(Key::SalesAllStatuses),
                filter.statuses().is_empty(),
                cx.listener(|root, _, _, cx| {
                    root.agenda_filter.clear_statuses();
                    root.agenda_filter_changed(cx);
                }),
            ))
            .children(FILTER_STATUSES.into_iter().map(|status| {
                self.chip(
                    SharedString::from(format!("agenda-status-{}", status.as_str())),
                    self.t(status_label(status)),
                    filter.has_status(status),
                    cx.listener(move |root, _, _, cx| {
                        root.agenda_filter.toggle_status(status);
                        root.agenda_filter_changed(cx);
                    }),
                )
            }));
        div()
            .debug_selector(|| "agenda-filter".into())
            .flex()
            .flex_wrap()
            .items_center()
            .gap_3()
            .px_4()
            .py_2()
            .border_b_1()
            .border_color(theme::line_soft())
            .child(payment)
            .child(assignment)
            .child(statuses)
            .when(filter.is_active(), |row| {
                row.child(self.button(
                    "agenda-filter-clear",
                    self.t(Key::CalendarFiltersClear),
                    Kind::Quiet,
                    cx.listener(|root, _, _, cx| {
                        root.agenda_filter = Default::default();
                        root.agenda_filter_changed(cx);
                    }),
                ))
            })
    }

    fn set_calendar_preferences(
        &mut self,
        preferences: CalendarPreferences,
        cx: &mut Context<Self>,
    ) {
        if preferences.density != self.calendar_preferences.density {
            set_compact_rows(preferences.density == RowDensity::Compact);
            self.calendar_layout.take();
        }
        self.calendar_preferences = preferences;
        if let Err(error) = self.svc.config.save_calendar_preferences(preferences) {
            eprintln!("could not save calendar preferences: {error}");
        }
        cx.notify();
    }

    pub(super) fn render_calendar_preferences(&self, cx: &mut Context<Self>) -> gpui::Div {
        let saved = self.calendar_preferences;
        let views = self
            .segmented()
            .children(CalendarView::ALL.into_iter().map(|view| {
                self.segment(
                    SharedString::from(format!("preferred-view-{}", view.as_str())),
                    self.t(view_label(view)),
                    saved.view == view,
                    cx.listener(move |root, _, _, cx| {
                        root.set_calendar_preferences(CalendarPreferences { view, ..saved }, cx)
                    }),
                )
            }));
        let densities = self.segmented().children(
            [
                (RowDensity::Normal, Key::DensityNormal),
                (RowDensity::Compact, Key::DensityCompact),
            ]
            .into_iter()
            .map(|(density, label)| {
                self.segment(
                    SharedString::from(format!("row-density-{}", density.as_str())),
                    self.t(label),
                    saved.density == density,
                    cx.listener(move |root, _, _, cx| {
                        root.set_calendar_preferences(CalendarPreferences { density, ..saved }, cx)
                    }),
                )
            }),
        );
        div()
            .debug_selector(|| "calendar-preferences-panel".into())
            .flex()
            .flex_wrap()
            .items_center()
            .gap_3()
            .px_4()
            .py_2()
            .border_b_1()
            .border_color(theme::line_soft())
            .child(self.label(Key::CalendarDefaultView))
            .child(views)
            .child(self.label(Key::CalendarDensity))
            .child(densities)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::root::tests::{EXISTING, open};
    use gpui::TestAppContext;

    #[gpui::test]
    async fn cancelling_sends_the_chosen_reason_and_the_client_message(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_details(EXISTING, cx);
            root.cancel_appointment(cx);
            let Overlay::Details(d) = &mut root.overlay else {
                panic!("details should stay open");
            };
            let form = d.cancel_form.as_mut().expect("the cancel form opens");
            form.reason = Some(CancellationReason::StaffUnavailable);
            form.note.update(cx, |field, cx| {
                field.set_text("  Te llamamos para cambiarla  ", cx)
            });
            root.cancel_appointment(cx);
            let job = root.svc.store.outbox(10).unwrap().remove(0);
            assert_eq!(job.kind, "appointment.cancel");
            assert_eq!(job.payload["reason"], "staff_unavailable");
            assert_eq!(job.payload["note"], "Te llamamos para cambiarla");
        })
        .unwrap();
    }

    #[gpui::test]
    async fn a_too_long_client_message_keeps_the_cancel_form_open(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.open_details(EXISTING, cx);
            root.cancel_appointment(cx);
            if let Overlay::Details(d) = &mut root.overlay {
                let text = "a".repeat(501);
                d.cancel_form
                    .as_mut()
                    .unwrap()
                    .note
                    .update(cx, |field, cx| field.set_text(&text, cx));
            }
            root.cancel_appointment(cx);
            assert!(root.svc.store.outbox(10).unwrap().is_empty());
            assert!(matches!(&root.overlay, Overlay::Details(d) if d.error.is_some()));
        })
        .unwrap();
    }

    #[gpui::test]
    async fn booking_again_prefills_client_professional_and_services(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            let source = root.svc.store.appointment(EXISTING).unwrap().unwrap();
            root.open_details(EXISTING, cx);
            root.book_again_from_details(window, cx);
            let Overlay::New(form) = &root.overlay else {
                panic!("the booking form should open");
            };
            assert_eq!(form.client_id.as_deref(), Some(source.client_id.as_str()));
            assert_eq!(form.staff_id.as_deref(), Some(source.staff_id.as_str()));
            let expected: Vec<_> = source
                .services
                .iter()
                .filter_map(|s| s.service_id.clone())
                .collect();
            assert_eq!(form.services, expected);
            assert_eq!(
                form.date,
                root.calendar_now.with_timezone(&root.tz).date_naive()
            );
        })
        .unwrap();
    }

    #[gpui::test]
    async fn the_booking_form_sends_the_client_message(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, window, cx| {
            root.open_details(EXISTING, cx);
            root.book_again_from_details(window, cx);
            let date = root.date;
            if let Overlay::New(form) = &mut root.overlay {
                form.date = date;
                form.minutes = 10 * 60;
                form.client_message
                    .update(cx, |field, cx| field.set_text("  Trae ropa cómoda ", cx));
            }
            root.book(cx);
            let job = root
                .svc
                .store
                .outbox(10)
                .unwrap()
                .into_iter()
                .find(|job| job.kind == "appointment.create")
                .expect("the booking is queued offline");
            assert_eq!(job.payload["clientMessage"], "Trae ropa cómoda");
        })
        .unwrap();
    }

    #[gpui::test]
    async fn filters_hide_appointments_from_the_day_grid(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            let shown = |root: &Root| {
                root.view.as_ref().unwrap().columns[0]
                    .items
                    .iter()
                    .filter(|item| root.agenda_filter.matches(&item.appointment))
                    .count()
            };
            assert_eq!(shown(root), 1);
            root.agenda_filter.payment = PaymentFilter::Paid;
            root.agenda_filter_changed(cx);
            assert_eq!(shown(root), 0);
            root.agenda_filter.payment = PaymentFilter::Unpaid;
            root.agenda_filter.assignment = AssignmentFilter::Assigned;
            assert_eq!(shown(root), 1);
        })
        .unwrap();
    }

    #[gpui::test]
    async fn calendar_preferences_are_saved_and_applied_on_the_next_start(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.set_calendar_preferences(
                CalendarPreferences {
                    view: CalendarView::Week,
                    density: RowDensity::Compact,
                },
                cx,
            );
            assert_eq!(hour_px(), 40.);
            let saved = root.svc.config.saved_calendar_preferences();
            assert_eq!(saved.view, CalendarView::Week);
            assert_eq!(saved.density, RowDensity::Compact);
            root.enter_main(cx);
            assert_eq!(root.calendar_mode, CalendarMode::Week);
            root.set_calendar_preferences(CalendarPreferences::default(), cx);
            assert_eq!(hour_px(), 60.);
        })
        .unwrap();
    }
}
