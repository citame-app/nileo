use super::*;
use chrono::{Days, NaiveDate};
use sob_core::sync::TransportError;
use sob_core::time_clock::{TimeClockPage, TimeClockStatus, TimeEntry, duration_label};

/// Working-time record on Desktop: clock in and out and read the week's hours. Managers
/// correct entries on the web, where the audited reason is entered.
pub(super) struct Desk {
    instance: Arc<()>,
    note: Entity<TextField>,
    status: Option<TimeClockStatus>,
    entries: Option<TimeClockPage>,
    week: NaiveDate,
    page: u32,
    busy: bool,
    error: Option<Key>,
    export_pending: bool,
    export_notice: Option<Key>,
}

enum Action {
    Load,
    Punch(bool),
}

fn error_key(error: &TransportError, punching: bool) -> Key {
    match error {
        TransportError::Unauthorized | TransportError::Forbidden(_) => Key::TimeClockDenied,
        TransportError::Offline(_) => Key::TimeClockOffline,
        _ if punching => Key::TimeClockPunchFailed,
        _ => Key::TimeClockFailed,
    }
}

impl Desk {
    fn range(&self) -> (NaiveDate, NaiveDate) {
        (self.week, self.week + Days::new(6))
    }
}

impl Root {
    pub(super) fn open_time_clock(&mut self, cx: &mut Context<Self>) {
        let today = Utc::now().with_timezone(&self.tz).date_naive();
        let week = sob_core::team_shifts::week_start(today).unwrap_or(today);
        let note = cx.new(|cx| TextField::new(self.t(Key::TimeClockNote), false, cx));
        self.overlay = Overlay::TimeClock(Box::new(Desk {
            instance: Arc::new(()),
            note,
            status: None,
            entries: None,
            week,
            page: 1,
            busy: false,
            error: None,
            export_pending: false,
            export_notice: None,
        }));
        self.run_time_clock(Action::Load, cx);
    }

    fn shift_time_clock_week(&mut self, forward: bool, cx: &mut Context<Self>) {
        let Overlay::TimeClock(desk) = &mut self.overlay else {
            return;
        };
        if desk.busy {
            return;
        }
        desk.week = if forward {
            desk.week + Days::new(7)
        } else {
            desk.week - Days::new(7)
        };
        desk.page = 1;
        desk.entries = None;
        self.run_time_clock(Action::Load, cx);
    }

    fn page_time_clock(&mut self, page: u32, cx: &mut Context<Self>) {
        if let Overlay::TimeClock(desk) = &mut self.overlay
            && !desk.busy
        {
            desk.page = page.max(1);
            self.run_time_clock(Action::Load, cx);
        }
    }

    fn run_time_clock(&mut self, action: Action, cx: &mut Context<Self>) {
        let Overlay::TimeClock(desk) = &mut self.overlay else {
            return;
        };
        if desk.busy {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            desk.error = Some(Key::TimeClockOffline);
            cx.notify();
            return;
        };
        let instance = desk.instance.clone();
        let session = self.svc.session.clone();
        let (from, to) = desk.range();
        let page = desk.page;
        let note = desk.note.read(cx).text().to_owned();
        let punching = matches!(action, Action::Punch(_));
        desk.busy = true;
        desk.error = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    if let Action::Punch(clock_in) = action {
                        transport.punch_time_clock(clock_in, &note)?;
                    }
                    let status = transport.time_clock_status()?;
                    let entries = transport.time_clock_entries(from, to, page)?;
                    Ok::<_, TransportError>((status, entries))
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::TimeClock(desk) = &mut root.overlay else {
                    return;
                };
                if !Arc::ptr_eq(&instance, &desk.instance) {
                    return;
                }
                desk.busy = false;
                match result {
                    Ok((status, entries)) => {
                        if punching {
                            desk.note.update(cx, |field, cx| field.clear(cx));
                        }
                        desk.page = entries.page;
                        desk.status = Some(status);
                        desk.entries = Some(entries);
                    }
                    Err(error) => desk.error = Some(error_key(&error, punching)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn save_time_clock(&mut self, cx: &mut Context<Self>) {
        let Overlay::TimeClock(desk) = &mut self.overlay else {
            return;
        };
        if desk.export_pending {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let (from, to) = desk.range();
        let instance = desk.instance.clone();
        let expected = instance.clone();
        let session = self.svc.session.clone();
        desk.export_pending = true;
        desk.export_notice = None;
        cx.notify();
        prompt_csv_export(
            &format!("time-record-{from}-{to}.csv"),
            move |root| {
                Arc::ptr_eq(&session, &root.svc.session)
                    && matches!(&root.overlay, Overlay::TimeClock(current)
                        if Arc::ptr_eq(&expected, &current.instance) && current.range() == (from, to))
            },
            move |output| {
                transport
                    .write_time_clock_csv(from, to, output)
                    .map_err(std::io::Error::other)
            },
            move |root, notice, cx| {
                if let Overlay::TimeClock(desk) = &mut root.overlay
                    && Arc::ptr_eq(&instance, &desk.instance)
                {
                    desk.export_pending = false;
                    desk.export_notice = notice;
                    cx.notify();
                }
            },
            cx,
        );
    }

    fn local_time(&self, instant: &chrono::DateTime<Utc>, timezone: &str) -> String {
        let tz = timezone.parse::<Tz>().unwrap_or(self.tz);
        let local = instant.with_timezone(&tz);
        format!("{:02}:{:02}", local.hour(), local.minute())
    }

    pub(super) fn render_time_clock(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let width = (viewport.width - px(32.)).clamp(px(280.), px(820.));
        let height = (viewport.height - px(32.)).clamp(px(200.), px(780.));
        let (width, height) = self.page_size_or((width, height));
        let (from, to) = desk.range();
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .child(self.t(Key::TimeClock)),
            )
            .child(self.button(
                "time-clock-close",
                self.t(Key::Close),
                Kind::Ghost,
                cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
            ));
        let mut content = div()
            .id("time-clock-content")
            .debug_selector(|| "time-clock-content".into())
            .overflow_y_scroll()
            .min_h_0()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::TimeClockLead)),
            );
        if let Some(error) = desk.error {
            content = content.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .text_sm()
                    .child(div().text_color(theme::conflict_fg()).child(self.t(error)))
                    .when(!desk.busy && desk.status.is_none(), |row| {
                        row.child(self.button(
                            "time-clock-retry",
                            self.t(Key::InboxRefresh),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.run_time_clock(Action::Load, cx)),
                        ))
                    }),
            );
        }
        if desk.busy && desk.status.is_none() {
            content = content.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportLoading)),
            );
        }
        if let Some(status) = desk.status.as_ref() {
            content = content.child(self.render_own_clock(desk, status, online, cx));
            if status.can_manage {
                content = content.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::TimeClockCorrectOnWeb)),
                );
            }
        }
        content = content.child(
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .child(self.button(
                    "time-clock-prev-week",
                    self.t(Key::ShiftPreviousWeek),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.shift_time_clock_week(false, cx)),
                ))
                .child(div().text_sm().child(format!(
                    "{} – {}",
                    i18n::date_label(self.locale, from),
                    i18n::date_label(self.locale, to)
                )))
                .child(self.button(
                    "time-clock-next-week",
                    self.t(Key::ShiftNextWeek),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.shift_time_clock_week(true, cx)),
                ))
                .when(
                    online
                        && !desk.export_pending
                        && desk.entries.as_ref().is_some_and(|page| page.total > 0),
                    |row| {
                        row.child(self.button(
                            "time-clock-export",
                            self.t(Key::TimeClockExport),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.save_time_clock(cx)),
                        ))
                    },
                ),
        );
        if let Some(notice) = desk.export_notice {
            content = content.child(div().text_sm().child(self.t(notice)));
        }
        if let Some(page) = desk.entries.as_ref() {
            content = content.child(self.render_time_entries(desk, page, cx));
        }
        self.modal_with_height(
            div().flex().flex_col().gap_3().child(header).child(content),
            width,
            height,
            Some(cx),
        )
    }

    fn render_own_clock(
        &self,
        desk: &Desk,
        status: &TimeClockStatus,
        online: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let card = div()
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(theme::line())
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::TimeClockOwn)),
            );
        if status.staff_id.is_none() {
            return card.child(div().text_sm().child(self.t(Key::TimeClockNoProfile)));
        }
        let state = match status.open.as_ref() {
            Some(open) => i18n::fill(
                self.t(Key::TimeClockOnShift),
                &[("time", &self.local_time(&open.started_at, &status.timezone))],
            ),
            None => self.t(Key::TimeClockOffShift).to_owned(),
        };
        let clock_in = status.open.is_none();
        card.child(
            div()
                .debug_selector(|| "time-clock-state".into())
                .text_sm()
                .child(format!(
                    "{state} {}",
                    i18n::fill(
                        self.t(Key::TimeClockToday),
                        &[("duration", &duration_label(status.today_minutes))],
                    )
                )),
        )
        .child(
            div()
                .flex()
                .flex_wrap()
                .items_end()
                .gap_2()
                .child(
                    div()
                        .min_w(px(200.))
                        .flex_1()
                        .child(div().text_sm().child(self.t(Key::TimeClockNote)))
                        .child(desk.note.clone()),
                )
                .when(online && !desk.busy, |row| {
                    row.child(self.button(
                        "time-clock-punch",
                        self.t(if clock_in {
                            Key::TimeClockIn
                        } else {
                            Key::TimeClockOut
                        }),
                        Kind::Primary,
                        cx.listener(move |root, _, _, cx| {
                            root.run_time_clock(Action::Punch(clock_in), cx)
                        }),
                    ))
                }),
        )
    }

    fn render_time_entries(
        &self,
        desk: &Desk,
        page: &TimeClockPage,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        if page.total == 0 {
            return div()
                .text_sm()
                .text_color(theme::muted())
                .child(self.t(Key::TimeClockEmpty));
        }
        let pages = page.total.div_ceil(u64::from(page.page_size.max(1)));
        let page_number = page.page;
        let tz = page.timezone.parse::<Tz>().unwrap_or(self.tz);
        let header = entry_row(
            [
                Key::TimeClockProfessional,
                Key::TimeClockDay,
                Key::TimeClockStart,
                Key::TimeClockEnd,
                Key::TimeClockDuration,
            ]
            .map(|key| self.t(key).to_owned()),
            true,
        );
        let row = |entry: &TimeEntry| {
            entry_row(
                [
                    entry.staff_name.clone(),
                    i18n::date_label(
                        self.locale,
                        entry.started_at.with_timezone(&tz).date_naive(),
                    ),
                    self.local_time(&entry.started_at, &page.timezone),
                    entry.ended_at.as_ref().map_or_else(
                        || self.t(Key::TimeClockOpenEntry).to_owned(),
                        |end| self.local_time(end, &page.timezone),
                    ),
                    entry.minutes.map_or_else(|| "—".to_owned(), duration_label),
                ],
                false,
            )
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .children(page.totals.iter().map(|total| {
                        let mut detail = i18n::fill(
                            self.t(Key::TimeClockDays),
                            &[("n", &total.days.to_string())],
                        );
                        if total.open > 0 {
                            detail.push_str(" · ");
                            detail.push_str(&i18n::fill(
                                self.t(Key::TimeClockOpenCount),
                                &[("n", &total.open.to_string())],
                            ));
                        }
                        div()
                            .min_w(px(180.))
                            .p_3()
                            .rounded(crate::theme::radius_md())
                            .border_1()
                            .border_color(theme::line())
                            .child(div().text_sm().child(total.staff_name.clone()))
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(duration_label(total.minutes)),
                            )
                            .child(div().text_sm().text_color(theme::muted()).child(detail))
                    })),
            )
            .child(
                div()
                    .id("time-clock-table")
                    .debug_selector(|| "time-clock-table".to_string())
                    .overflow_x_scroll()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .min_w(px(560.))
                            .child(header)
                            .children(page.entries.iter().map(row)),
                    ),
            )
            .when(pages > 1, |view| {
                view.child(
                    div()
                        .flex()
                        .justify_end()
                        .items_center()
                        .gap_2()
                        .when(page_number > 1 && !desk.busy, |view| {
                            view.child(self.button(
                                "time-clock-prev",
                                self.t(Key::InboxPrevious),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.page_time_clock(page_number - 1, cx)
                                }),
                            ))
                        })
                        .child(div().text_sm().child(format!("{page_number} / {pages}")))
                        .when(u64::from(page_number) < pages && !desk.busy, |view| {
                            view.child(self.button(
                                "time-clock-next",
                                self.t(Key::InboxNext),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.page_time_clock(page_number + 1, cx)
                                }),
                            ))
                        }),
                )
            })
    }
}

fn entry_row([staff, day, start, end, duration]: [String; 5], header: bool) -> gpui::Div {
    div()
        .flex()
        .items_start()
        .gap_3()
        .px_3()
        .py_2()
        .text_sm()
        .border_b_1()
        .border_color(theme::line())
        .when(header, |row| {
            row.bg(theme::bg()).font_weight(FontWeight::SEMIBOLD)
        })
        .child(div().flex_1().min_w(px(120.)).child(staff))
        .child(div().w(px(130.)).flex_shrink_0().child(day))
        .child(div().w(px(70.)).flex_shrink_0().child(start))
        .child(div().w(px(80.)).flex_shrink_0().child(end))
        .child(
            div()
                .w(px(100.))
                .flex_shrink_0()
                .text_right()
                .child(duration),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn shows_the_own_state_and_the_week_entries(cx: &mut TestAppContext) {
        let (_dir, config) = super::super::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(900.), px(800.)));
        root.update(cx, |root, cx| {
            root.open_time_clock(cx);
            let Overlay::TimeClock(desk) = &mut root.overlay else {
                panic!("missing time clock");
            };
            desk.busy = false;
            desk.error = None;
            desk.status = Some(
                serde_json::from_value(serde_json::json!({
                    "staffId": "s", "todayMinutes": 95, "timezone": "Europe/Madrid",
                    "canManage": false,
                    "open": {
                        "id": "e", "staffId": "s", "staffName": "Ana",
                        "startedAt": "2026-12-01T08:00:00Z", "endedAt": null, "minutes": null,
                        "source": "desktop", "note": null, "correction": null, "version": 1
                    }
                }))
                .unwrap(),
            );
            desk.entries = Some(
                serde_json::from_value(serde_json::json!({
                    "timezone": "Europe/Madrid", "total": 1, "page": 1, "pageSize": 25,
                    "entries": [{
                        "id": "e", "staffId": "s", "staffName": "Ana",
                        "startedAt": "2026-12-01T08:00:00Z", "endedAt": null, "minutes": null,
                        "source": "desktop", "note": null, "correction": null, "version": 1
                    }],
                    "totals": [{"staffId": "s", "staffName": "Ana", "minutes": 0, "days": 1, "open": 1}]
                }))
                .unwrap(),
            );
            let (from, to) = desk.range();
            assert_eq!((to - from).num_days(), 6);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("time-clock-table").is_some());
        assert!(cx.debug_bounds("time-clock-state").is_some());
        root.update(cx, |root, cx| {
            let before = match &root.overlay {
                Overlay::TimeClock(desk) => desk.week,
                _ => panic!("missing time clock"),
            };
            root.shift_time_clock_week(false, cx);
            let Overlay::TimeClock(desk) = &root.overlay else {
                panic!("missing time clock");
            };
            assert_eq!(before - desk.week, chrono::TimeDelta::days(7));
            assert!(desk.entries.is_none());
        });
    }
}
