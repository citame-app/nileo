use super::*;
use sob_core::reports::{
    ClientReport, Outcome, ReportQuery, ReportSummary, StaffWorkReport, StatusCounts,
    decimal_amount,
};
use sob_core::sync::TransportError;

mod chain;
mod clients;
mod finance;
mod financial;
mod outcomes;
mod profitability;
mod ranking;
mod staff_work;

use sob_core::reports::financial::{AppointmentProfitability, FinancialReport};

const PAGE_SIZE: usize = 15;
const RETRY_DELAY: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
enum ReportPage {
    Main,
    SettledItems,
    Forecast,
    StaffWork,
}

enum ReportData {
    Summary(
        Box<ReportSummary>,
        Option<Result<StaffWorkReport, TransportError>>,
        Box<Option<ReportSummary>>,
        Option<sob_core::reports::finance::ReportTrend>,
    ),
    Finance(Box<finance::FinanceData>),
    Clients(ClientReport),
    Financial(Box<FinancialReport>),
    Profitability(AppointmentProfitability),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReportMode {
    Overview,
    Clients,
    Financial,
    Finance,
    Profitability,
    Outcome(Outcome),
}

struct ClientSalesScope {
    client_id: String,
    directory: Box<directory::Directory>,
}

impl ReportMode {
    fn uses_summary(self) -> bool {
        matches!(self, Self::Overview | Self::Outcome(_))
    }

    fn outcome(self) -> Option<Outcome> {
        match self {
            Self::Outcome(status) => Some(status),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Group {
    Day,
    Hour,
    Service,
    Category,
    Addon,
    Promotion,
    Staff,
}

impl Group {
    fn label(self) -> Key {
        match self {
            Self::Day => Key::ReportDay,
            Self::Hour => Key::ReportHour,
            Self::Service => Key::ReportService,
            Self::Category => Key::ReportCategory,
            Self::Addon => Key::ReportAddon,
            Self::Promotion => Key::ReportBookingPromotion,
            Self::Staff => Key::ReportStaff,
        }
    }

    fn shows_revenue(self) -> bool {
        matches!(self, Self::Day | Self::Staff)
    }
}

pub(super) struct Desk {
    instance: Arc<()>,
    from: Entity<TextField>,
    to: Entity<TextField>,
    staff_id: Option<String>,
    currency: Option<String>,
    submitted: Option<ReportQuery>,
    summary: Option<ReportSummary>,
    previous_summary: Option<ReportSummary>,
    trend: Option<sob_core::reports::finance::ReportTrend>,
    finance: Option<finance::FinanceData>,
    staff_work: Option<StaffWorkReport>,
    staff_work_failed: bool,
    staff_work_upcoming: bool,
    staff_work_page: usize,
    mode: ReportMode,
    can_view_financial_reports: bool,
    client_sales: Option<ClientSalesScope>,
    client_report: Option<ClientReport>,
    financial_report: Option<FinancialReport>,
    can_view_profitability: bool,
    profitability_report: Option<AppointmentProfitability>,
    profitability_draft: Option<profitability::CostDraft>,
    group: Group,
    page: usize,
    item_page: usize,
    forecast_page: usize,
    request: Option<Arc<()>>,
    observed_cursor: i64,
    retry_at: Option<Instant>,
    error: Option<Key>,
    export_pending: bool,
    export_notice: Option<Key>,
    outcomes: outcomes::Desk,
    ranking: ranking::Desk,
    chain: chain::Desk,
}

fn occupancy_label(rate: Option<f64>) -> String {
    rate.map_or_else(
        || "—".to_string(),
        |rate| {
            // The API returns four decimal places. Round the integer basis points at the display boundary.
            let basis_points = (rate * 10_000.).round() as u32;
            format!("{}%", (basis_points + 50) / 100)
        },
    )
}

pub(super) fn parse_report_date(value: &str) -> Option<NaiveDate> {
    let input = value.trim();
    let date = NaiveDate::parse_from_str(input, "%Y-%m-%d").ok()?;
    (input.len() == 10 && date.year() > 0 && date.to_string() == input).then_some(date)
}

impl Root {
    pub(super) fn open_outcome_report(
        &mut self,
        status: sob_core::reports::Outcome,
        cx: &mut Context<Self>,
    ) {
        self.open_reports(cx);
        self.select_report_mode(ReportMode::Outcome(status), cx);
    }

    pub(super) fn open_reports(&mut self, cx: &mut Context<Self>) {
        self.show_reports(None, cx);
    }

    pub(super) fn open_client_sales(
        &mut self,
        client_id: String,
        directory: Box<directory::Directory>,
        cx: &mut Context<Self>,
    ) {
        self.show_reports(
            Some(ClientSalesScope {
                client_id,
                directory,
            }),
            cx,
        );
    }

    fn show_reports(&mut self, client_sales: Option<ClientSalesScope>, cx: &mut Context<Self>) {
        let scoped = client_sales.is_some();
        let today = Utc::now().with_timezone(&self.tz).date_naive();
        let from = (today - Span::days(29)).to_string();
        let to = today.to_string();
        self.overlay = Overlay::Reports(Box::new(Desk {
            instance: Arc::new(()),
            from: cx.new(|cx| report_date_field(&from, cx)),
            to: cx.new(|cx| report_date_field(&to, cx)),
            staff_id: None,
            currency: None,
            submitted: None,
            summary: None,
            previous_summary: None,
            trend: None,
            finance: None,
            staff_work: None,
            staff_work_failed: false,
            staff_work_upcoming: false,
            staff_work_page: 0,
            mode: if scoped {
                ReportMode::Financial
            } else {
                ReportMode::Overview
            },
            can_view_financial_reports: scoped,
            client_sales,
            client_report: None,
            financial_report: None,
            can_view_profitability: false,
            profitability_report: None,
            profitability_draft: None,
            group: Group::Day,
            page: 0,
            item_page: 0,
            forecast_page: 0,
            request: None,
            observed_cursor: 0,
            retry_at: None,
            error: None,
            export_pending: false,
            export_notice: None,
            outcomes: outcomes::Desk::default(),
            ranking: ranking::Desk::default(),
            chain: chain::Desk::default(),
        }));
        self.submit_report(cx);
    }

    fn return_to_report_client(&mut self, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        if let Some(subject) = desk.client_sales.take() {
            self.overlay = Overlay::Directory(subject.directory);
            self.reload_directory();
            self.load_directory_financial_scope(cx);
            cx.notify();
        }
    }

    fn submit_report(&mut self, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        let dates = parse_report_date(desk.from.read(cx).text())
            .zip(parse_report_date(desk.to.read(cx).text()))
            .filter(|(from, to)| (0..366).contains(&to.signed_duration_since(*from).num_days()));
        let Some((from, to)) = dates else {
            desk.request = None;
            desk.client_report = None;
            desk.finance = None;
            desk.financial_report = None;
            desk.profitability_report = None;
            desk.profitability_draft = None;
            desk.outcomes.reset_page();
            desk.ranking.reset_page();
            desk.chain.reset();
            desk.error = Some(Key::ReportRange);
            cx.notify();
            return;
        };
        let query = ReportQuery {
            from,
            to,
            staff_id: desk.staff_id.clone(),
            currency: desk.currency.clone(),
        };
        if desk.submitted.as_ref() != Some(&query) {
            desk.summary = None;
            desk.previous_summary = None;
            desk.trend = None;
            desk.finance = None;
            desk.staff_work = None;
            desk.staff_work_failed = false;
            desk.staff_work_page = 0;
            desk.client_report = None;
            desk.financial_report = None;
            desk.profitability_report = None;
            desk.profitability_draft = None;
            desk.page = 0;
            desk.item_page = 0;
            desk.forecast_page = 0;
            desk.outcomes.reset_page();
            desk.ranking.reset_page();
        }
        desk.submitted = Some(query);
        self.load_report(self.status.cursor, cx);
    }

    pub(super) fn refresh_open_report(&mut self, status: &SyncStatus, cx: &mut Context<Self>) {
        if status.connectivity != Connectivity::Online {
            return;
        }
        if matches!(&self.overlay, Overlay::Reports(desk)
        if desk.request.is_none() && desk.submitted.is_some() &&
            !matches!(desk.error, Some(Key::ReportRestricted | Key::ReportRange)) &&
            desk.retry_at.map_or(
                desk.observed_cursor != status.cursor || self.status.connectivity != Connectivity::Online
                    || desk.staff_work.as_ref().is_some_and(|work| {
                        let zone = work.timezone.parse().unwrap_or(self.tz);
                        work.upcoming.from != Utc::now().with_timezone(&zone).date_naive()
                    }),
                |retry| Instant::now() >= retry,
            ))
        {
            self.load_report(status.cursor, cx);
        }
    }

    fn load_report(&mut self, cursor: i64, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        let Some(query) = desk.submitted.clone() else {
            return;
        };
        let Some(transport) = self.svc.transport() else {
            desk.error = Some(Key::ReportOffline);
            cx.notify();
            return;
        };
        let request = Arc::new(());
        let session = self.svc.session.clone();
        let mode = desk.mode;
        let page = (desk.page as u32).saturating_add(1);
        let reviewed = desk
            .profitability_draft
            .as_ref()
            .map(|draft| draft.appointment_id);
        let client_id = desk
            .client_sales
            .as_ref()
            .map(|scope| scope.client_id.clone());
        desk.request = Some(request.clone());
        desk.error = None;
        desk.retry_at = None;
        desk.observed_cursor = cursor;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    match mode {
                        ReportMode::Clients => {
                            transport.report_clients(&query).map(ReportData::Clients)
                        }
                        ReportMode::Financial => match client_id {
                            Some(id) => transport.client_financial_report(&query, &id),
                            None => transport.financial_report(&query),
                        }
                        .map(|report| ReportData::Financial(Box::new(report))),
                        ReportMode::Finance => finance::load_finance(&transport, &query)
                            .map(|data| ReportData::Finance(Box::new(data))),
                        ReportMode::Profitability => transport
                            .appointment_profitability(&query, client_id.as_deref(), page, reviewed)
                            .map(ReportData::Profitability),
                        ReportMode::Overview => {
                            transport
                                .report_summary_with_overview(&query)
                                .map(|summary| {
                                    let work = if let [only] = summary.per_staff.as_slice() {
                                        only.staff_id.as_ref().map(|staff_id| {
                                            transport.staff_work_report(&ReportQuery {
                                                staff_id: Some(staff_id.clone()),
                                                ..query.clone()
                                            })
                                        })
                                    } else {
                                        None
                                    };
                                    let previous =
                                        finance::load_previous_summary(&transport, &query);
                                    let trend = finance::load_trend(&transport, &query);
                                    ReportData::Summary(
                                        Box::new(summary),
                                        work,
                                        Box::new(previous),
                                        trend,
                                    )
                                })
                        }
                        ReportMode::Outcome(_) => transport.report_summary(&query).map(|summary| {
                            ReportData::Summary(Box::new(summary), None, Box::new(None), None)
                        }),
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Reports(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .request
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &request))
                {
                    return;
                }
                desk.request = None;
                match result {
                    Ok(ReportData::Summary(summary, work, previous, trend)) => {
                        if mode == ReportMode::Overview {
                            desk.previous_summary = *previous;
                            desk.trend = trend;
                        }
                        let (staff_work, failed) = match work {
                            Some(Ok(work)) => (Some(work), false),
                            Some(Err(_)) => (None, true),
                            None => (None, false),
                        };
                        desk.staff_work = staff_work;
                        desk.staff_work_failed = failed;
                        if summary.appointment_breakdown.is_none() && !desk.group.shows_revenue() {
                            desk.group = Group::Day;
                            desk.page = 0;
                        }
                        desk.can_view_financial_reports = summary.can_report_clients;
                        desk.summary = Some(*summary);
                        root.refresh_outcome_page(cx);
                        root.load_chain(cx);
                    }
                    Ok(ReportData::Clients(report)) => {
                        desk.client_report = Some(report);
                        root.refresh_ranking_page(cx);
                    }
                    Ok(ReportData::Financial(report)) => {
                        desk.can_view_profitability = report.appointment_profitability;
                        desk.financial_report = Some(*report);
                    }
                    Ok(ReportData::Finance(data)) => desk.finance = Some(*data),
                    Ok(ReportData::Profitability(report)) => {
                        desk.profitability_report = Some(report)
                    }
                    Err(TransportError::Forbidden(_) | TransportError::Unauthorized) => {
                        desk.summary = None;
                        desk.previous_summary = None;
                        desk.trend = None;
                        desk.finance = None;
                        desk.staff_work = None;
                        desk.staff_work_failed = false;
                        desk.client_report = None;
                        desk.financial_report = None;
                        desk.profitability_report = None;
                        desk.profitability_draft = None;
                        desk.can_view_profitability = false;
                        desk.can_view_financial_reports = false;
                        desk.outcomes.reset_page();
                        desk.ranking.reset_page();
                        desk.error = Some(Key::ReportRestricted);
                    }
                    Err(TransportError::Offline(_)) => {
                        desk.error = Some(Key::ReportOffline);
                        desk.retry_at = Some(Instant::now() + RETRY_DELAY);
                    }
                    Err(TransportError::Server(_)) => {
                        desk.error = Some(Key::ReportFailed);
                        desk.retry_at = Some(Instant::now() + RETRY_DELAY);
                    }
                    Err(TransportError::RateLimited(delay)) => {
                        desk.error = Some(Key::ReportFailed);
                        let delay = delay.unwrap_or_default().max(RETRY_DELAY);
                        desk.retry_at = Instant::now().checked_add(delay);
                    }
                    Err(_) => desk.error = Some(Key::ReportFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn report_staff(&mut self, id: String, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &mut self.overlay {
            desk.staff_id = (!id.is_empty()).then_some(id);
            self.submit_report(cx);
        }
    }

    fn report_currency(&mut self, currency: String, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &mut self.overlay {
            desk.currency = Some(currency);
            self.submit_report(cx);
        }
    }

    fn report_group(&mut self, group: Group, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &mut self.overlay {
            desk.group = group;
            desk.page = 0;
            cx.notify();
        }
    }

    fn report_page(&mut self, target: ReportPage, page: usize, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &mut self.overlay {
            match target {
                ReportPage::Main => desk.page = page,
                ReportPage::SettledItems => desk.item_page = page,
                ReportPage::Forecast => desk.forecast_page = page,
                ReportPage::StaffWork => desk.staff_work_page = page,
            }
            cx.notify();
        }
    }

    fn report_next_thirty_days(&mut self, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &mut self.overlay {
            let today = Utc::now().with_timezone(&self.tz).date_naive();
            let last = today + Span::days(29);
            desk.from
                .update(cx, |field, cx| field.set_text(&today.to_string(), cx));
            desk.to
                .update(cx, |field, cx| field.set_text(&last.to_string(), cx));
            self.submit_report(cx);
        }
    }

    fn save_report(&mut self, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        if desk.export_pending || desk.request.is_some() || desk.error == Some(Key::ReportRange) {
            return;
        }
        if desk.mode == ReportMode::Profitability {
            self.export_appointment_profitability(cx);
            return;
        }
        let (filename, csv) = match desk.mode {
            ReportMode::Clients if desk.error.is_none() => {
                let Some(report) = desk.client_report.as_ref().filter(|r| !r.rows.is_empty())
                else {
                    return;
                };
                (
                    format!("clients-{}-{}.csv", report.from, report.to),
                    report.to_csv(),
                )
            }
            ReportMode::Financial if desk.error.is_none() => {
                let Some(report) = desk.financial_report.as_ref() else {
                    return;
                };
                (report.csv_filename(), report.to_csv())
            }
            ReportMode::Overview => {
                let Some(report) = desk
                    .summary
                    .as_ref()
                    .filter(|report| report.has_overview_data())
                else {
                    return;
                };
                (
                    format!("report-{}-{}.csv", report.from, report.to),
                    report.to_csv(),
                )
            }
            _ => return,
        };
        self.choose_report_export(
            filename,
            move |output| {
                use std::io::Write;
                output.write_all(csv.as_bytes())
            },
            cx,
        );
    }

    fn choose_report_export(
        &mut self,
        filename: String,
        write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        if desk.export_pending {
            return;
        }
        let instance = desk.instance.clone();
        let expected_instance = instance.clone();
        let session = self.svc.session.clone();
        let mode = desk.mode;
        let query = desk.submitted.clone();
        desk.export_pending = true;
        desk.export_notice = None;
        cx.notify();
        prompt_csv_export(
            &filename,
            move |root| {
                Arc::ptr_eq(&session, &root.svc.session)
                    && root.svc.status().connectivity != Connectivity::AuthRequired
                    && matches!(&root.overlay, Overlay::Reports(current)
                    if Arc::ptr_eq(&expected_instance, &current.instance)
                        && current.mode == mode && current.submitted == query
                        && current.error != Some(Key::ReportRange)
                        && (mode.uses_summary() || (
                            current.can_view_financial_reports && current.error.is_none()
                                && current.request.is_none()
                        )))
            },
            write,
            move |root, notice, cx| {
                if let Overlay::Reports(desk) = &mut root.overlay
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

    pub(super) fn render_reports(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let dimensions = (
            (viewport.width - px(32.)).clamp(px(280.), px(900.)),
            (viewport.height - px(32.)).clamp(px(200.), px(800.)),
        );
        let dimensions = self.page_size_or(dimensions);
        let body = div()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).child(self.t(
                        if desk.client_sales.is_some() {
                            Key::ClientSalesReport
                        } else {
                            Key::Reports
                        },
                    )))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .when(desk.client_sales.is_none(), |view| {
                                view.child(self.button(
                                    "commissions",
                                    self.t(Key::Commissions),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.open_commissions(cx)),
                                ))
                            })
                            .when(desk.client_sales.is_some(), |view| {
                                view.child(
                                    self.button(
                                        "reports-back-to-client",
                                        self.t(Key::ReportBackToClient),
                                        Kind::Ghost,
                                        cx.listener(|root, _, _, cx| {
                                            root.return_to_report_client(cx)
                                        }),
                                    )
                                    .debug_selector(|| "reports-back-to-client".to_owned()),
                                )
                            })
                            .child(self.button(
                                "reports-close",
                                self.t(Key::Close),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
                            )),
                    ),
            )
            .child(
                div()
                    .id("report-content")
                    .debug_selector(|| "report-content".to_string())
                    .overflow_y_scroll()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_end()
                            .gap_2()
                            .children(
                                [(Key::ReportFrom, &desk.from), (Key::ReportTo, &desk.to)].map(
                                    |(key, input)| {
                                        div()
                                            .w(px(150.))
                                            .flex()
                                            .flex_col()
                                            .gap_1()
                                            .child(div().text_sm().child(self.t(key)))
                                            .child(input.clone())
                                    },
                                ),
                            )
                            .child(self.button(
                                "reports-apply",
                                self.t(Key::ReportApply),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.submit_report(cx)),
                            ))
                            .when(desk.mode == ReportMode::Financial, |filters| {
                                filters.child(self.button(
                                    "reports-next-thirty-days",
                                    self.t(Key::FinancialForecastNext30),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.report_next_thirty_days(cx)),
                                ))
                            }),
                    )
                    .when(self.calendar_scope.as_deref() == Some("all"), |view| {
                        view.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(self.chip(
                                    "reports-entire-team",
                                    self.t(Key::ReportAllStaff),
                                    desk.staff_id.is_none(),
                                    cx.listener(|root, _, _, cx| {
                                        root.report_staff(String::new(), cx)
                                    }),
                                ))
                                .child(self.staff_chips(
                                    &self.report_staff_options,
                                    "reports-team",
                                    desk.staff_id.as_deref().unwrap_or_default(),
                                    cx,
                                    Self::report_staff,
                                )),
                        )
                    })
                    .when_some(
                        desk.error
                            .or((!online && desk.request.is_none()).then_some(Key::ReportOffline)),
                        |view, error| {
                            view.child(
                                div()
                                    .text_sm()
                                    .text_color(theme::conflict_fg())
                                    .child(self.t(error)),
                            )
                        },
                    )
                    .when(desk.request.is_some(), |view| {
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(self.t(Key::ReportLoading)),
                        )
                    })
                    .when(
                        desk.client_sales.is_none()
                            && (desk.summary.is_some() || !desk.mode.uses_summary()),
                        |view| view.child(self.render_report_mode(desk, cx)),
                    )
                    .when(desk.mode == ReportMode::Clients, |view| {
                        view.when_some(desk.client_report.as_ref(), |view, report| {
                            view.child(self.render_client_report(desk, report, cx))
                                .when(desk.can_view_financial_reports, |view| {
                                    view.child(self.render_client_ranking(desk, cx))
                                })
                        })
                    })
                    .when(desk.mode == ReportMode::Financial, |view| {
                        view.when_some(desk.financial_report.as_ref(), |view, report| {
                            view.child(self.render_financial_report(desk, report, cx))
                        })
                    })
                    .when(desk.mode == ReportMode::Finance, |view| {
                        view.when_some(desk.finance.as_ref(), |view, data| {
                            view.child(self.render_finance(desk, data, cx))
                        })
                    })
                    .when(desk.mode == ReportMode::Profitability, |view| {
                        view.when_some(desk.profitability_report.as_ref(), |view, report| {
                            view.child(self.render_appointment_profitability(desk, report, cx))
                        })
                    })
                    .when_some(
                        desk.summary.as_ref().filter(|_| {
                            desk.mode.uses_summary() && desk.error != Some(Key::ReportRange)
                        }),
                        |view, report| {
                            view.child(self.render_report_period(desk, report, cx))
                                .when(desk.mode == ReportMode::Overview, |view| {
                                    view.child(self.render_report_summary(desk, report, cx))
                                        .when_some(desk.trend.as_ref(), |view, trend| {
                                            view.child(self.render_report_trend(trend))
                                        })
                                        .when(desk.staff_work_failed, |view| {
                                            view.child(self.t(Key::ReportStaffWorkError)).child(
                                                self.button(
                                                    "retry-staff-work",
                                                    self.t(Key::ReportStaffWorkRetry),
                                                    Kind::Ghost,
                                                    cx.listener(|root, _, _, cx| {
                                                        root.submit_report(cx)
                                                    }),
                                                ),
                                            )
                                        })
                                        .when_some(desk.staff_work.as_ref(), |view, work| {
                                            view.child(self.render_staff_work(desk, work, cx))
                                        })
                                        .when_some(self.render_chain(desk, cx), |view, chain| {
                                            view.child(chain)
                                        })
                                })
                                .when_some(desk.mode.outcome(), |view, status| {
                                    view.child(self.render_outcomes(desk, status, cx))
                                })
                        },
                    ),
            );
        self.modal_with_height(body, dimensions.0, dimensions.1, Some(cx))
    }

    fn render_report_period(
        &self,
        desk: &Desk,
        report: &ReportSummary,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let currency = report.currency.as_deref().unwrap_or_default();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(format!(
                                "{} – {}",
                                i18n::date_label(self.locale, report.from),
                                i18n::date_label(self.locale, report.to),
                            )),
                    )
                    .children(report.currencies.iter().enumerate().map(|(index, code)| {
                        let code = code.clone();
                        self.chip(
                            ("reports-currency", index),
                            SharedString::from(code.clone()),
                            currency == code,
                            cx.listener(move |root, _, _, cx| {
                                root.report_currency(code.clone(), cx)
                            }),
                        )
                    }))
                    .when(
                        !desk.export_pending
                            && desk.request.is_none()
                            && desk.mode == ReportMode::Overview
                            && report.has_overview_data(),
                        |view| {
                            view.child(self.button(
                                "reports-export",
                                self.t(Key::ReportExport),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.save_report(cx)),
                            ))
                        },
                    ),
            )
            .when_some(desk.export_notice, |view, notice| {
                view.child(div().text_sm().child(self.t(notice)))
            })
    }

    fn render_report_summary(
        &self,
        desk: &Desk,
        report: &ReportSummary,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let mut groups = vec![Group::Day];
        if report.appointment_breakdown.is_some() {
            groups.extend([Group::Hour, Group::Service, Group::Category, Group::Addon]);
            if report.promotion_breakdown.is_some() {
                groups.push(Group::Promotion);
            }
        }
        groups.push(Group::Staff);
        let has_appointments = report.totals.appointments > 0;
        let has_occupancy = report.has_occupancy_minutes();
        let group = if has_appointments && groups.contains(&desk.group) {
            desk.group
        } else {
            Group::Staff
        };
        let is_breakdown = !group.shows_revenue();
        let report_breakdown = report
            .appointment_breakdown
            .as_ref()
            .map(|breakdown| match group {
                Group::Hour => breakdown.hour.as_slice(),
                Group::Service => breakdown.service.as_slice(),
                Group::Category => breakdown.category.as_slice(),
                Group::Addon => breakdown.addon.as_slice(),
                Group::Promotion => report.promotion_breakdown.as_deref().unwrap_or_default(),
                Group::Day | Group::Staff => &[],
            });
        let total = match group {
            Group::Day => report.series.len(),
            Group::Staff => report.per_staff.len(),
            _ => report_breakdown.unwrap_or_default().len(),
        };
        let pages = total.div_ceil(PAGE_SIZE).max(1);
        let page = desk.page.min(pages - 1);
        let start = page * PAGE_SIZE;
        let currency = report.currency.as_deref().unwrap_or_default();
        let row = |label, appointments: u64, counts: &StatusCounts, revenue: Option<u64>| {
            report_table_row(
                label,
                [
                    appointments.to_string(),
                    counts.booked.to_string(),
                    counts.completed.to_string(),
                    counts.cancelled.to_string(),
                    counts.no_show.to_string(),
                ],
                revenue.map(|cents| self.report_amount(cents, currency)),
                false,
            )
        };
        let rows: Vec<_> = match has_appointments.then_some(group) {
            Some(Group::Day) => report
                .series
                .iter()
                .skip(start)
                .take(PAGE_SIZE)
                .map(|entry| {
                    row(
                        i18n::date_label(self.locale, entry.date),
                        entry.slice.appointments,
                        &entry.slice.by_status,
                        Some(entry.slice.revenue_cents),
                    )
                })
                .collect(),
            Some(Group::Staff) => report
                .per_staff
                .iter()
                .skip(start)
                .take(PAGE_SIZE)
                .map(|entry| {
                    row(
                        entry.display_name.clone(),
                        entry.slice.appointments,
                        &entry.slice.by_status,
                        Some(entry.slice.revenue_cents),
                    )
                })
                .collect(),
            Some(_) => report_breakdown
                .unwrap_or_default()
                .iter()
                .skip(start)
                .take(PAGE_SIZE)
                .map(|entry| {
                    row(
                        entry
                            .label
                            .clone()
                            .unwrap_or_else(|| self.t(Key::ReportUncategorized).to_string()),
                        entry.appointments,
                        &entry.by_status,
                        None,
                    )
                })
                .collect(),
            None => Vec::new(),
        };
        let previous = desk
            .previous_summary
            .as_ref()
            .filter(|previous| previous.currency == report.currency);
        let mut metrics = vec![
            (
                Key::ReportAppointments,
                report.totals.appointments.to_string(),
                None,
            ),
            (
                Key::ReportCompleted,
                report.totals.by_status.completed.to_string(),
                None,
            ),
            (
                Key::ReportNoShow,
                report.totals.by_status.no_show.to_string(),
                None,
            ),
            (
                Key::ReportRevenue,
                self.report_amount(report.totals.revenue_cents, currency),
                None,
            ),
        ];
        if let Some(overview) = &report.business_overview {
            metrics.extend([
                (
                    Key::ReportVisitingClients,
                    overview.visiting_clients.to_string(),
                    Some(Key::ReportAllServiceCurrencies),
                ),
                (
                    Key::ReportOverviewOccupancy,
                    occupancy_label(overview.occupancy_rate),
                    Some(Key::ReportAllServiceCurrencies),
                ),
                (
                    Key::ReportOverviewNetCollections,
                    self.amount_label(overview.net_collected_cents, "EUR"),
                    Some(Key::ReportRecordedNet),
                ),
                (
                    Key::ReportOverviewLowStock,
                    overview.low_stock_products.to_string(),
                    Some(Key::ReportCentreStock),
                ),
            ]);
        }
        let overview = report.business_overview.as_ref();
        let before = previous.and_then(|p| p.business_overview.as_ref());
        // (current, previous) for each comparable figure; the others show no change.
        let values = |key: Key| -> Option<(f64, Option<f64>)> {
            Some(match key {
                Key::ReportAppointments => (
                    report.totals.appointments as f64,
                    previous.map(|p| p.totals.appointments as f64),
                ),
                Key::ReportCompleted => (
                    report.totals.by_status.completed as f64,
                    previous.map(|p| p.totals.by_status.completed as f64),
                ),
                Key::ReportNoShow => (
                    report.totals.by_status.no_show as f64,
                    previous.map(|p| p.totals.by_status.no_show as f64),
                ),
                Key::ReportRevenue => (
                    report.totals.revenue_cents as f64,
                    previous.map(|p| p.totals.revenue_cents as f64),
                ),
                Key::ReportVisitingClients => (
                    overview?.visiting_clients as f64,
                    before.map(|b| b.visiting_clients as f64),
                ),
                Key::ReportOverviewOccupancy => (
                    overview?.occupancy_rate?,
                    before.and_then(|b| b.occupancy_rate),
                ),
                Key::ReportOverviewNetCollections => (
                    overview?.net_collected_cents as f64,
                    before.map(|b| b.net_collected_cents as f64),
                ),
                _ => return None,
            })
        };
        let changes: Vec<Option<String>> = metrics
            .iter()
            .map(|(key, _, _)| {
                let (now, then) = values(*key)?;
                finance::change_text(self.locale, now, then)
            })
            .collect();
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .children(metrics.into_iter().zip(changes).map(
                        |((key, value, hint), change)| {
                            div()
                                .flex_1()
                                .min_w(px(120.))
                                .flex()
                                .flex_col()
                                .gap_1()
                                .rounded(crate::theme::radius_lg())
                                .bg(theme::line_soft())
                                .p_4()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(theme::muted())
                                        .child(self.t(key)),
                                )
                                .child(div().text_2xl().font_weight(FontWeight::BOLD).child(value))
                                .when_some(change, |tile, change| {
                                    tile.child(
                                        div()
                                            .debug_selector(move || {
                                                format!("report-change-{key:?}")
                                            })
                                            .text_xs()
                                            .child(change),
                                    )
                                })
                                .when_some(hint, |tile, hint| {
                                    tile.child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::muted())
                                            .child(self.t(hint)),
                                    )
                                })
                        },
                    )),
            )
            .when(report.totals.unpriced_services > 0, |view| {
                view.child(
                    div()
                        .debug_selector(|| "report-unpriced-services".to_string())
                        .text_sm()
                        .text_color(theme::muted())
                        .child(
                            self.t(Key::ReportUnpricedServices)
                                .replace("{count}", &report.totals.unpriced_services.to_string()),
                        ),
                )
            })
            .when(has_appointments, |view| {
                view.child(div().flex().flex_wrap().gap_2().children(
                    groups.iter().enumerate().map(|(index, &option)| {
                        self.chip(
                            ("report-group", index),
                            self.t(option.label()),
                            group == option,
                            cx.listener(move |root, _, _, cx| root.report_group(option, cx)),
                        )
                    }),
                ))
            })
            .when(!has_appointments, |view| {
                view.child(
                    div()
                        .debug_selector(|| "report-empty-period".to_string())
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::ReportNoAppointments)),
                )
            })
            .when(has_appointments && total == 0, |view| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::ReportNoRows)),
                )
            })
            .when(has_appointments && total > 0, |view| {
                view.child(
                    div()
                        .id("report-table")
                        .debug_selector(|| "report-table".to_string())
                        .overflow_x_scroll()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .child(
                            div()
                                .min_w(px(if is_breakdown { 630. } else { 750. }))
                                .child(report_table_row(
                                    self.t(group.label()).to_string(),
                                    [
                                        Key::ReportAppointments,
                                        Key::ReportBooked,
                                        Key::ReportCompleted,
                                        Key::ReportCancelled,
                                        Key::ReportNoShow,
                                    ]
                                    .map(|key| self.t(key).to_string()),
                                    (!is_breakdown).then(|| self.t(Key::ReportRevenue).to_string()),
                                    true,
                                ))
                                .children(rows),
                        ),
                )
            })
            .when((has_appointments || has_occupancy) && pages > 1, |view| {
                view.child(self.render_report_pager(ReportPage::Main, page, pages, cx))
            })
            .when(group == Group::Staff && has_occupancy, |view| {
                view.children(self.render_staff_occupancy(report, start))
            })
    }

    fn render_staff_occupancy(
        &self,
        report: &ReportSummary,
        start: usize,
    ) -> Option<impl IntoElement> {
        let staff = report.per_staff.iter().skip(start).take(PAGE_SIZE);
        let rows: Vec<_> = staff
            .filter_map(|entry| {
                let occupancy = entry.occupancy.as_ref()?;
                let rate = occupancy_label(occupancy.occupancy_rate);
                Some(report_table_row(
                    entry.display_name.clone(),
                    occupancy.minutes().map(|value| value.to_string()),
                    Some(rate),
                    false,
                ))
            })
            .collect();
        if rows.is_empty() {
            return None;
        }
        Some(
            div()
                .id("staff-occupancy")
                .debug_selector(|| "staff-occupancy".to_string())
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::TeamOccupancy)),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::TeamOccupancyHelp)),
                )
                .child(
                    div()
                        .id("staff-occupancy-grid")
                        .overflow_x_scroll()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .child(
                            div()
                                .min_w(px(680.))
                                .child(self.occupancy_table_head(Group::Staff.label()))
                                .children(rows),
                        ),
                ),
        )
    }

    fn occupancy_table_head(&self, title: Key) -> impl IntoElement {
        report_table_row(
            self.t(title).to_string(),
            [
                Key::OccupancyScheduled,
                Key::OccupancyBlocked,
                Key::OccupancyReserved,
                Key::OccupancyCompleted,
                Key::OccupancyMissed,
            ]
            .map(|key| self.t(key).to_string()),
            Some(self.t(Key::OccupancyRate).to_string()),
            true,
        )
    }

    fn render_report_pager(
        &self,
        target: ReportPage,
        page: usize,
        pages: usize,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let (previous_id, next_id, previous_label, next_label) = match target {
            ReportPage::Main => (
                "reports-previous",
                "reports-next",
                Key::InboxPrevious,
                Key::InboxNext,
            ),
            ReportPage::SettledItems => (
                "report-items-previous",
                "report-items-next",
                Key::FinancialItemsPrevious,
                Key::FinancialItemsNext,
            ),
            ReportPage::StaffWork => (
                "report-staff-work-previous",
                "report-staff-work-next",
                Key::InboxPrevious,
                Key::InboxNext,
            ),
            ReportPage::Forecast => (
                "reports-forecast-previous",
                "reports-forecast-next",
                Key::InboxPrevious,
                Key::InboxNext,
            ),
        };
        div()
            .flex()
            .justify_end()
            .items_center()
            .gap_2()
            .when(page > 0, |view| {
                view.child(self.button(
                    previous_id,
                    self.t(previous_label),
                    Kind::Ghost,
                    cx.listener(move |root, _, _, cx| root.report_page(target, page - 1, cx)),
                ))
            })
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(format!("{} / {pages}", page + 1)),
            )
            .when(page + 1 < pages, |view| {
                view.child(self.button(
                    next_id,
                    self.t(next_label),
                    Kind::Ghost,
                    cx.listener(move |root, _, _, cx| root.report_page(target, page + 1, cx)),
                ))
            })
    }

    fn report_amount(&self, cents: u64, currency: &str) -> String {
        if currency.is_empty() {
            return i18n::decimal_label(self.locale, cents);
        }
        i18n::amount_label(
            self.locale,
            i64::try_from(cents).unwrap_or(i64::MAX),
            currency,
        )
    }
}

fn report_table_row(
    label: String,
    counts: [String; 5],
    revenue: Option<String>,
    header: bool,
) -> gpui::Div {
    div()
        .flex()
        .items_center()
        .gap_1()
        .px_3()
        .py_2()
        .text_sm()
        .border_b_1()
        .border_color(theme::line())
        .when(header, |row| {
            row.bg(theme::bg()).font_weight(FontWeight::SEMIBOLD)
        })
        .child(div().flex_1().min_w(px(90.)).child(label))
        .children(counts.map(|value| div().w(px(98.)).flex_shrink_0().text_right().child(value)))
        .when_some(revenue, |row, value| {
            row.child(div().w(px(114.)).flex_shrink_0().text_right().child(value))
        })
}

fn report_date_field(date: &str, cx: &mut Context<TextField>) -> TextField {
    let mut field = TextField::new("YYYY-MM-DD", false, cx);
    field.set_text(date, cx);
    field
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[test]
    fn occupancy_rounds_the_server_rate_to_the_nearest_percent() {
        for (rate, expected) in [
            (None, "—"),
            (Some(0.), "0%"),
            (Some(0.1449), "14%"),
            (Some(0.145), "15%"),
            (Some(0.285), "29%"),
            (Some(0.565), "57%"),
            (Some(0.575), "58%"),
            (Some(1.), "100%"),
        ] {
            assert_eq!(occupancy_label(rate), expected);
        }
    }

    #[gpui::test]
    async fn an_empty_report_exposes_capacity_and_csv_only_if_there_are_scheduled_minutes(
        cx: &mut TestAppContext,
    ) {
        let (dir, mut config) = super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("Missing report desk")
            };
            desk.request = None;
            desk.error = None;
            let counts = serde_json::json!({
                "booked": 0, "completed": 0, "cancelled": 0, "no_show": 0,
            });
            let empty = serde_json::json!({
                "date": "2026-11-18", "appointments": 0, "byStatus": counts, "revenueCents": 0,
            });
            desk.summary = Some(serde_json::from_value(serde_json::json!({
                "from": "2026-11-18", "to": "2026-11-18", "currency": "EUR",
                "totals": empty, "series": [empty], "topServices": [],
                "perStaff": [{
                    "displayName": "Ana", "appointments": 0, "byStatus": counts, "revenueCents": 0,
                    "occupancy": { "scheduledMinutes": 0, "blockedMinutes": 0,
                        "reservedMinutes": 0, "completedMinutes": 0, "noShowMinutes": 0,
                        "occupancyRate": null },
                }],
            })).unwrap());
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("report-empty-period").is_some());
        assert!(cx.debug_bounds("report-table").is_none());
        assert!(cx.debug_bounds("staff-occupancy").is_none());
        root.update(cx, |root, cx| {
            root.save_report(cx);
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("Missing report desk")
            };
            assert!(!desk.export_pending);
            let occupancy = desk.summary.as_mut().unwrap().per_staff[0]
                .occupancy
                .as_mut()
                .unwrap();
            occupancy.scheduled_minutes = 240;
            occupancy.occupancy_rate = Some(0.);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("staff-occupancy").is_some());
        let export = dir.path().join("capacity.csv");
        root.update(cx, |root, cx| root.save_report(cx));
        cx.simulate_new_path_selection(|_| Some(export.clone()));
        cx.run_until_parked();
        assert!(
            std::fs::read_to_string(export)
                .unwrap()
                .contains("Ana,240,0,0,0,0,0.0000")
        );
    }

    #[gpui::test]
    async fn report_filters_open_with_dates_and_the_panel_scrolls_in_a_short_window(
        cx: &mut TestAppContext,
    ) {
        let (dir, mut config) = super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(640.), px(450.)));
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("report desk did not open");
            };
            assert!(parse_report_date(desk.from.read(cx).text()).is_some());
            assert!(parse_report_date(desk.to.read(cx).text()).is_some());
            assert!(desk.submitted.is_some());
            desk.request = None;
            desk.error = None;
            let counts = serde_json::json!({
                "booked": 0, "completed": 1, "cancelled": 0, "no_show": 0,
            });
            let row = serde_json::json!({
                "date": "2026-11-18", "appointments": 1, "byStatus": counts, "revenueCents": 0,
                "unpricedServices": 1,
            });
            desk.summary = Some(serde_json::from_value(serde_json::json!({
                "from": "2026-11-18", "to": "2026-11-18", "currency": "EUR",
                "totals": row, "series": vec![row; 40], "topServices": [],
                "perStaff": [{
                    "displayName": "Ana", "appointments": 1, "byStatus": counts, "revenueCents": 0,
                    "occupancy": { "scheduledMinutes": 240, "blockedMinutes": 30,
                        "reservedMinutes": 45, "completedMinutes": 150, "noShowMinutes": 60,
                        "occupancyRate": 0.2143 },
                }],
                "appointmentBreakdown": {"hour": [], "service": [], "category": [], "addon": []},
            })).unwrap());
            cx.notify();
        });
        cx.run_until_parked();
        let content = cx.debug_bounds("report-content").unwrap();
        let warning = cx.debug_bounds("report-unpriced-services").unwrap();
        let table = cx.debug_bounds("report-table").unwrap();
        assert!(content.bottom() < px(450.));
        assert!(warning.bottom() < table.top());
        assert!(table.bottom() > content.bottom());
        cx.simulate_event(gpui::ScrollEvent {
            position: content.center(),
            delta: gpui::ScrollDelta::Lines(gpui::point(0., -6.)),
            ..Default::default()
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("report-table").unwrap().top() < table.top());
        let export = dir.path().join("appointments.csv");
        root.update(cx, |root, cx| root.save_report(cx));
        cx.simulate_new_path_selection(|_| Some(export.clone()));
        cx.run_until_parked();
        let csv = std::fs::read_to_string(&export).unwrap();
        assert!(csv.contains("2026-11-18,1,0,1,0,0,0.00,EUR,1"));
        assert!(csv.contains("Ana,240,30,45,150,60,0.2143\r\n"));
        root.update(cx, |root, cx| root.report_group(Group::Staff, cx));
        cx.run_until_parked();
        assert!(cx.debug_bounds("staff-occupancy").is_some());
        let failed_export = dir.path().join("interrupted.csv");
        root.update(cx, |root, cx| {
            root.choose_report_export(
                "interrupted.csv".into(),
                |output| {
                    use std::io::Write;
                    output.write_all(b"incomplete").unwrap();
                    Err(std::io::Error::other("synthetic failed export"))
                },
                cx,
            );
        });
        cx.simulate_new_path_selection(|_| Some(failed_export.clone()));
        cx.run_until_parked();
        assert!(!failed_export.exists());
        root.update(cx, |root, cx| {
            assert!(matches!(&root.overlay, Overlay::Reports(desk)
                if desk.export_notice == Some(Key::ReportExportFailed)));
            root.report_page(ReportPage::Main, 1, cx);
            root.report_group(Group::Hour, cx);
            assert!(matches!(&root.overlay, Overlay::Reports(desk) if desk.page == 0));
            root.dismiss_overlay(cx);
            assert!(matches!(root.overlay, Overlay::None));
        });
    }
}
