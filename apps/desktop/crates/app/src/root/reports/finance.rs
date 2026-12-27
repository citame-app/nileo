//! "Fiscal y cobros": VAT by rate, tips, discounts, aged receivables and clients at risk, plus
//! the 12-month trend and the change against the previous period on the overview.

use super::*;
use sob_core::http::HttpTransport;
use sob_core::reports::finance::{
    ClientsAtRisk, DiscountsReport, FiscalReport, ReceivablesReport, ReportTrend,
    StaffMethodsReport, TipsReport, change_label, percent_change, previous_range, vat_rate_label,
};
use sob_core::reports::financial::CURRENCY;

pub(super) struct FinanceData {
    pub fiscal: FiscalReport,
    /// Missing from servers that do not offer it yet.
    pub income: Option<StaffMethodsReport>,
    pub tips: Option<TipsReport>,
    pub discounts: Option<DiscountsReport>,
    pub receivables: Option<ReceivablesReport>,
    pub at_risk: Option<ClientsAtRisk>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum FinanceExport {
    Fiscal,
    Income,
    Tips,
    Discounts,
    Receivables,
    AtRisk,
}

/// The fiscal report decides access; the others are best-effort (receivables and clients at
/// risk also need client access). Receivables cover the year that ends on the chosen date.
pub(super) fn load_finance(
    transport: &HttpTransport,
    query: &ReportQuery,
) -> Result<FinanceData, TransportError> {
    let fiscal = transport.fiscal_report(query)?;
    let year = ReportQuery {
        from: query.to - Span::days(365),
        ..query.clone()
    };
    Ok(FinanceData {
        fiscal,
        income: transport.staff_methods_report(query).ok(),
        tips: transport.tips_report(query).ok(),
        discounts: transport.discounts_report(query).ok(),
        receivables: transport.receivables_report(&year).ok(),
        at_risk: transport.clients_at_risk().ok(),
    })
}

/// The summary for the period just before, to compare with; failures only hide the change.
pub(super) fn load_previous_summary(
    transport: &HttpTransport,
    query: &ReportQuery,
) -> Option<ReportSummary> {
    let (from, to) = previous_range(query.from, query.to);
    transport
        .report_summary_with_overview(&ReportQuery {
            from,
            to,
            ..query.clone()
        })
        .ok()
}

pub(super) fn load_trend(transport: &HttpTransport, query: &ReportQuery) -> Option<ReportTrend> {
    transport.report_trend(query.staff_id.as_deref()).ok()
}

/// `+25 % vs previous period`, or nothing without a comparable base.
pub(super) fn change_text(locale: Locale, current: f64, previous: Option<f64>) -> Option<String> {
    let previous = previous?;
    let change = percent_change(current, previous)?;
    Some(i18n::fill(
        i18n::t(locale, Key::ReportChangeVsPrevious),
        &[("change", &change_label(change))],
    ))
}

impl Root {
    pub(super) fn save_finance_csv(&mut self, which: FinanceExport, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &self.overlay else {
            return;
        };
        let Some(data) = desk.finance.as_ref() else {
            return;
        };
        let (filename, csv) = match which {
            FinanceExport::Fiscal => (
                format!("fiscal-vat-{}-{}.csv", data.fiscal.from, data.fiscal.to),
                data.fiscal.to_csv(),
            ),
            FinanceExport::Income => match &data.income {
                Some(r) => (
                    format!("income-by-professional-{}-{}.csv", r.from, r.to),
                    r.to_csv(),
                ),
                None => return,
            },
            FinanceExport::Tips => match &data.tips {
                Some(r) => (format!("tips-{}-{}.csv", r.from, r.to), r.to_csv()),
                None => return,
            },
            FinanceExport::Discounts => match &data.discounts {
                Some(r) => (format!("discounts-{}-{}.csv", r.from, r.to), r.to_csv()),
                None => return,
            },
            FinanceExport::Receivables => match &data.receivables {
                Some(r) => (format!("receivables-{}-{}.csv", r.from, r.to), r.to_csv()),
                None => return,
            },
            FinanceExport::AtRisk => match &data.at_risk {
                Some(r) => (format!("clients-at-risk-{}.csv", r.as_of), r.to_csv()),
                None => return,
            },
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

    fn finance_heading(
        &self,
        title: Key,
        help: Key,
        export: Option<(&'static str, FinanceExport)>,
        desk: &Desk,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(self.t(title)))
                    .when_some(
                        export.filter(|_| !desk.export_pending && desk.request.is_none()),
                        |row, (id, which)| {
                            row.child(self.button(
                                id,
                                self.t(Key::ReportExport),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.save_finance_csv(which, cx)),
                            ))
                        },
                    ),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(help)),
            )
    }

    fn finance_note(&self, text: String) -> gpui::Div {
        div().text_sm().text_color(theme::muted()).child(text)
    }

    pub(super) fn render_finance(
        &self,
        desk: &Desk,
        data: &FinanceData,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let amount = |cents: i64| self.amount_label(cents, CURRENCY);
        let fiscal = &data.fiscal;
        let mut view = div()
            .id("finance-reports")
            .debug_selector(|| "finance-reports".to_string())
            .flex()
            .flex_col()
            .gap_3()
            .when_some(desk.export_notice, |view, notice| {
                view.child(div().text_sm().child(self.t(notice)))
            })
            // Fiscal report by VAT rate.
            .child(
                self.finance_heading(
                    Key::FiscalReportTitle,
                    Key::FiscalReportHelp,
                    (fiscal.source != "none")
                        .then_some(("finance-export-fiscal", FinanceExport::Fiscal)),
                    desk,
                    cx,
                ),
            )
            .child(self.finance_note(self.t(fiscal.source_label()).to_string()))
            .children(fiscal.rates.iter().map(|rate| {
                self.financial_row(
                    &format!("{} %", vat_rate_label(rate.tax_basis_points)),
                    [
                        (Key::FiscalBase, amount(rate.amounts.base_cents)),
                        (Key::FiscalVat, amount(rate.amounts.tax_cents)),
                        (Key::FiscalTotal, amount(rate.amounts.total_cents)),
                        (Key::FiscalDocuments, rate.amounts.documents.to_string()),
                    ],
                )
                .debug_selector(|| format!("fiscal-rate-{}", rate.tax_basis_points))
            }))
            .when(!fiscal.rates.is_empty(), |view| {
                view.child(self.financial_row(
                    self.t(Key::FiscalTotal),
                    [
                        (Key::FiscalBase, amount(fiscal.totals.base_cents)),
                        (Key::FiscalVat, amount(fiscal.totals.tax_cents)),
                        (Key::FiscalTotal, amount(fiscal.totals.total_cents)),
                        (Key::FiscalDocuments, fiscal.totals.documents.to_string()),
                    ],
                ))
            })
            .children(fiscal.by_kind.iter().map(|kind| {
                self.financial_row(
                    self.t(FiscalReport::kind_label(&kind.kind)),
                    [
                        (Key::FiscalBase, amount(kind.amounts.base_cents)),
                        (Key::FiscalVat, amount(kind.amounts.tax_cents)),
                        (Key::FiscalDocuments, kind.amounts.documents.to_string()),
                    ],
                )
            }))
            .when(fiscal.replacements > 0, |view| {
                view.child(self.finance_note(i18n::fill(
                    self.t(Key::FiscalReplacements),
                    &[("count", &fiscal.replacements.to_string())],
                )))
            });

        if let Some(income) = &data.income {
            view = view
                .child(
                    self.finance_heading(
                        Key::StaffMethodsTitle,
                        Key::StaffMethodsHelp,
                        (!income.rows.is_empty())
                            .then_some(("finance-export-income", FinanceExport::Income)),
                        desk,
                        cx,
                    ),
                )
                .when(income.rows.is_empty(), |view| {
                    view.child(self.finance_note(self.t(Key::StaffMethodsEmpty).to_string()))
                })
                .children(income.rows.iter().enumerate().map(|(index, row)| {
                    self.financial_row(
                        row.display_name
                            .as_deref()
                            .unwrap_or_else(|| self.t(Key::ReportNoProfessional)),
                        [(Key::StaffMethodsTotal, amount(row.total_cents))],
                    )
                    .child(
                        div().flex().flex_wrap().gap_3().text_sm().children(
                            income
                                .methods
                                .iter()
                                .zip(&row.net_cents)
                                .filter(|(_, cents)| **cents != 0)
                                .map(|(method, cents)| {
                                    let label = i18n::payment_method_label(
                                        self.locale,
                                        &method.method,
                                        method.method_label.as_deref(),
                                    );
                                    div()
                                        .child(div().text_color(theme::muted()).child(label))
                                        .child(amount(*cents))
                                }),
                        ),
                    )
                    .debug_selector(move || format!("income-row-{index}"))
                }));
        }

        if let Some(tips) = &data.tips {
            view = view
                .child(self.finance_heading(
                    Key::TipsReportTitle,
                    Key::TipsReportHelp,
                    (!tips.rows.is_empty()).then_some(("finance-export-tips", FinanceExport::Tips)),
                    desk,
                    cx,
                ))
                .when(tips.rows.is_empty(), |view| {
                    view.child(self.finance_note(self.t(Key::TipsReportEmpty).to_string()))
                })
                .children(tips.rows.iter().map(|row| {
                    self.financial_row(
                        row.display_name
                            .as_deref()
                            .unwrap_or_else(|| self.t(Key::ReportNoProfessional)),
                        [
                            (Key::TipsAmount, amount(row.tips_cents)),
                            (Key::TipsReceipts, row.receipts.to_string()),
                            (Key::TipsAverage, amount(row.average_cents)),
                        ],
                    )
                }));
        }

        if let Some(discounts) = &data.discounts {
            view = view
                .child(
                    self.finance_heading(
                        Key::DiscountsReportTitle,
                        Key::DiscountsReportHelp,
                        (discounts.receipts > 0)
                            .then_some(("finance-export-discounts", FinanceExport::Discounts)),
                        desk,
                        cx,
                    ),
                )
                .when(discounts.receipts == 0, |view| {
                    view.child(self.finance_note(self.t(Key::DiscountsReportEmpty).to_string()))
                })
                .children(discounts.by_source.iter().map(|row| {
                    self.financial_row(
                        self.t(DiscountsReport::source_label(&row.source)),
                        [
                            (Key::DiscountsAmount, amount(row.amount_cents)),
                            (Key::DiscountsReceipts, row.count.to_string()),
                        ],
                    )
                }))
                .children(discounts.by_promotion.iter().map(|row| {
                    let name = match &row.code {
                        Some(code) => format!("{} ({code})", row.name),
                        None => row.name.clone(),
                    };
                    self.financial_row(
                        &name,
                        [
                            (Key::DiscountsAmount, amount(row.amount_cents)),
                            (Key::DiscountsReceipts, row.count.to_string()),
                        ],
                    )
                }))
                .children(discounts.by_staff.iter().map(|row| {
                    self.financial_row(
                        row.display_name
                            .as_deref()
                            .unwrap_or_else(|| self.t(Key::ReportNoProfessional)),
                        [
                            (Key::DiscountsAmount, amount(row.amount_cents)),
                            (Key::DiscountsLines, row.count.to_string()),
                        ],
                    )
                }))
                .children(discounts.by_item.iter().take(PAGE_SIZE).map(|row| {
                    self.financial_row(
                        &row.name,
                        [
                            (Key::DiscountsAmount, amount(row.amount_cents)),
                            (Key::DiscountsLines, row.count.to_string()),
                        ],
                    )
                }));
        }

        if let Some(receivables) = &data.receivables {
            view = view
                .child(
                    self.finance_heading(
                        Key::ReceivablesReportTitle,
                        Key::ReceivablesReportHelp,
                        (!receivables.rows.is_empty())
                            .then_some(("finance-export-receivables", FinanceExport::Receivables)),
                        desk,
                        cx,
                    ),
                )
                .when(receivables.rows.is_empty(), |view| {
                    view.child(self.finance_note(self.t(Key::ReceivablesEmpty).to_string()))
                })
                .when(!receivables.rows.is_empty(), |view| {
                    view.child(self.finance_note(i18n::fill(
                        self.t(Key::ReceivablesTotal),
                        &[("amount", &amount(receivables.total_cents))],
                    )))
                    .children(receivables.buckets.iter().map(|bucket| {
                        self.financial_row(
                            self.t(ReceivablesReport::bucket_label(&bucket.bucket)),
                            [
                                (Key::ReceivablesAmount, amount(bucket.amount_cents)),
                                (Key::ReceivablesItems, bucket.items.to_string()),
                            ],
                        )
                        .debug_selector(|| format!("receivables-{}", bucket.bucket))
                    }))
                })
                .children(receivables.rows.iter().take(PAGE_SIZE).map(|row| {
                    let concept = match (row.kind.as_str(), row.description.as_str()) {
                        ("cancellation_fee", "no_show") => self.t(Key::ReceivablesNoShowFee).into(),
                        ("cancellation_fee", _) => self.t(Key::ReceivablesLateFee).into(),
                        _ => row.description.clone(),
                    };
                    self.financial_row(
                        &row.client_name,
                        [
                            (Key::ReportDay, i18n::date_label(self.locale, row.date)),
                            (Key::ReceivablesConcept, concept),
                            (Key::ReceivablesAge, row.age_days.to_string()),
                            (
                                Key::ReceivablesAmount,
                                row.amount_cents.map_or_else(
                                    || self.t(Key::ReceivablesUnknown).to_string(),
                                    amount,
                                ),
                            ),
                        ],
                    )
                }));
        }

        if let Some(risk) = &data.at_risk {
            let factor = format!("{}", risk.factor);
            view = view
                .child(
                    self.finance_heading(
                        Key::AtRiskTitle,
                        Key::AtRiskHelp,
                        (!risk.clients.is_empty() || !risk.waitlist.is_empty())
                            .then_some(("finance-export-at-risk", FinanceExport::AtRisk)),
                        desk,
                        cx,
                    ),
                )
                .child(self.finance_note(i18n::fill(
                    self.t(Key::AtRiskRule),
                    &[
                        ("visits", &risk.min_visits.to_string()),
                        ("factor", &factor),
                    ],
                )))
                .when(risk.clients.is_empty(), |view| {
                    view.child(self.finance_note(self.t(Key::AtRiskEmpty).to_string()))
                })
                .children(
                    risk.clients
                        .iter()
                        .take(PAGE_SIZE)
                        .enumerate()
                        .map(|(index, row)| {
                            let profile_id = row.client_id.clone();
                            let message_id = row.client_id.clone();
                            self.financial_row(
                                &row.name,
                                [
                                    (Key::AtRiskVisits, row.visits.to_string()),
                                    (
                                        Key::AtRiskLastVisit,
                                        i18n::date_label(self.locale, row.last_visit),
                                    ),
                                    (
                                        Key::AtRiskInterval,
                                        format!("{:.0}", row.average_interval_days),
                                    ),
                                    (Key::AtRiskOverdue, row.overdue_days.to_string()),
                                ],
                            )
                            .child(
                                div()
                                    .pt_2()
                                    .flex()
                                    .flex_wrap()
                                    .gap_2()
                                    .when(self.directory_enabled(), |actions| {
                                        actions.child(self.button(
                                            ("at-risk-profile", index),
                                            self.t(Key::AtRiskOpenProfile),
                                            Kind::Ghost,
                                            cx.listener(move |root, _, _, cx| {
                                                root.open_client_profile(&profile_id, cx)
                                            }),
                                        ))
                                    })
                                    .when(
                                        self.status.connectivity == Connectivity::Online,
                                        |actions| {
                                            actions.child(self.button(
                                                ("at-risk-message", index),
                                                self.t(Key::AtRiskSendMessage),
                                                Kind::Ghost,
                                                cx.listener(move |root, _, _, cx| {
                                                    root.compose_campaign_for(
                                                        vec![message_id.clone()],
                                                        cx,
                                                    )
                                                }),
                                            ))
                                        },
                                    ),
                            )
                        }),
                )
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::AtRiskWaitlist)),
                )
                .when(risk.waitlist.is_empty(), |view| {
                    view.child(self.finance_note(self.t(Key::AtRiskWaitlistEmpty).to_string()))
                })
                .children(risk.waitlist.iter().take(PAGE_SIZE).map(|row| {
                    self.financial_row(
                        &row.name,
                        [
                            (Key::AtRiskServices, row.service_names.join(", ")),
                            (
                                Key::AtRiskDates,
                                format!(
                                    "{} – {}",
                                    i18n::date_label(self.locale, row.from_date),
                                    i18n::date_label(self.locale, row.to_date)
                                ),
                            ),
                        ],
                    )
                }));
        }
        div().child(view)
    }

    /// Twelve months of appointments and net collections, with bars scaled to the busiest
    /// month and the forecast for the current one.
    pub(super) fn render_report_trend(&self, trend: &ReportTrend) -> gpui::Div {
        let money = trend.months.iter().all(|m| m.net_collected_cents.is_some());
        let peak = trend
            .months
            .iter()
            .map(|m| {
                if money {
                    m.net_collected_cents.unwrap_or_default().max(0) as f32
                } else {
                    m.appointments as f32
                }
            })
            .fold(1f32, f32::max);
        div()
            .debug_selector(|| "report-trend".to_string())
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::ReportTrendTitle)),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportTrendHelp)),
            )
            .children(trend.months.iter().map(|m| {
                let value = if money {
                    m.net_collected_cents.unwrap_or_default().max(0) as f32
                } else {
                    m.appointments as f32
                };
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_sm()
                    .child(div().w(px(72.)).flex_shrink_0().child(m.month.clone()))
                    .child(
                        div()
                            .flex_1()
                            .h(px(10.))
                            .rounded_sm()
                            .bg(theme::line_soft())
                            .child(
                                div()
                                    .h_full()
                                    .rounded_sm()
                                    .bg(theme::accent())
                                    .w(gpui::relative(value / peak)),
                            ),
                    )
                    .child(
                        div()
                            .w(px(56.))
                            .flex_shrink_0()
                            .text_right()
                            .child(m.appointments.to_string()),
                    )
                    .when(money, |row| {
                        row.child(div().w(px(110.)).flex_shrink_0().text_right().child(
                            self.amount_label(m.net_collected_cents.unwrap_or_default(), CURRENCY),
                        ))
                    })
            }))
            .when_some(trend.forecast.as_ref(), |view, forecast| {
                let appointments = forecast.appointments.to_string();
                let text = match forecast.net_collected_cents {
                    Some(cents) => i18n::fill(
                        self.t(Key::ReportTrendForecast),
                        &[
                            ("month", &forecast.month),
                            ("appointments", &appointments),
                            ("amount", &self.amount_label(cents, CURRENCY)),
                        ],
                    ),
                    None => i18n::fill(
                        self.t(Key::ReportTrendForecastCount),
                        &[("month", &forecast.month), ("appointments", &appointments)],
                    ),
                };
                view.child(
                    div()
                        .debug_selector(|| "report-trend-forecast".to_string())
                        .text_sm()
                        .text_color(theme::muted())
                        .child(text),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    fn finance() -> FinanceData {
        FinanceData {
            fiscal: serde_json::from_value(serde_json::json!({
                "from": "2026-02-01", "to": "2026-02-28", "timezone": "Europe/Madrid",
                "source": "mixed",
                "rates": [{"taxBasisPoints": 2100, "baseCents": 1000, "taxCents": 210,
                    "totalCents": 1210, "documents": 1}],
                "byKind": [{"kind": "F2", "baseCents": 1000, "taxCents": 210,
                    "totalCents": 1210, "documents": 1}],
                "totals": {"baseCents": 1000, "taxCents": 210, "totalCents": 1210, "documents": 1},
                "replacements": 0
            }))
            .unwrap(),
            income: serde_json::from_value(serde_json::json!({
                "from": "2026-02-01", "to": "2026-02-28", "totalCents": 1500,
                "methods": [{"method": "cash", "methodLabel": null, "netCents": 1500}],
                "rows": [{"staffId": null, "displayName": "Ana", "totalCents": 1500,
                    "netCents": [1500]}]
            }))
            .ok(),
            tips: None,
            discounts: None,
            receivables: serde_json::from_value(serde_json::json!({
                "asOf": "2026-03-02", "from": "2025-03-02", "to": "2026-03-02",
                "totalCents": 3000, "unknownAmounts": 0,
                "buckets": [{"bucket": "0_30", "amountCents": 3000, "items": 1},
                    {"bucket": "over_90", "amountCents": 0, "items": 0}],
                "rows": [{"kind": "cancellation_fee", "id": "a", "appointmentId": "a",
                    "clientId": "c", "clientName": "Lucía", "staffId": null,
                    "date": "2026-02-20", "ageDays": 10, "bucket": "0_30",
                    "amountCents": 3000, "description": "no_show"}]
            }))
            .ok(),
            at_risk: None,
        }
    }

    #[test]
    fn changes_need_a_previous_value() {
        assert_eq!(
            change_text(Locale::En, 150., Some(100.)).as_deref(),
            Some("+50 % vs previous period")
        );
        assert_eq!(change_text(Locale::En, 1., Some(0.)), None);
        assert_eq!(change_text(Locale::Es, 1., None), None);
    }

    fn summary(appointments: u64) -> ReportSummary {
        let counts = serde_json::json!({
            "booked": 0, "completed": appointments, "cancelled": 0, "no_show": 0,
        });
        let slice = serde_json::json!({
            "date": "2026-11-18", "appointments": appointments, "byStatus": counts,
            "revenueCents": appointments * 1000,
        });
        serde_json::from_value(serde_json::json!({
            "from": "2026-11-18", "to": "2026-11-18", "currency": "EUR",
            "totals": slice, "series": [slice], "topServices": [], "perStaff": [],
        }))
        .unwrap()
    }

    #[gpui::test]
    async fn the_overview_compares_with_the_previous_period_and_shows_the_trend(
        cx: &mut TestAppContext,
    ) {
        let (_dir, mut config) = super::super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("Missing report desk")
            };
            desk.request = None;
            desk.error = None;
            desk.summary = Some(summary(6));
            desk.previous_summary = Some(summary(4));
            desk.trend = Some(
                serde_json::from_value(serde_json::json!({
                    "timezone": "Europe/Madrid",
                    "months": (1..=12).map(|m| serde_json::json!({
                        "month": format!("2026-{m:02}"), "appointments": m,
                        "completed": m, "netCollectedCents": m * 1000,
                    })).collect::<Vec<_>>(),
                    "forecast": {"month": "2026-12", "appointments": 40,
                        "netCollectedCents": 50000, "bookedValueCents": 38000,
                        "pendingPriceAppointments": 0},
                }))
                .unwrap(),
            );
            cx.notify();
        });
        cx.run_until_parked();
        assert!(
            cx.debug_bounds("report-change-ReportAppointments")
                .is_some()
        );
        assert!(cx.debug_bounds("report-change-ReportRevenue").is_some());
        assert!(cx.debug_bounds("report-trend").is_some());
        assert!(cx.debug_bounds("report-trend-forecast").is_some());
    }

    #[gpui::test]
    async fn the_finance_reports_show_vat_rates_and_export_receivables(cx: &mut TestAppContext) {
        let (dir, mut config) = super::super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("Missing report desk")
            };
            desk.request = None;
            desk.error = None;
            desk.can_view_financial_reports = true;
            desk.mode = ReportMode::Finance;
            desk.finance = Some(finance());
            desk.trend = Some(
                serde_json::from_value(serde_json::json!({
                    "timezone": "Europe/Madrid",
                    "months": (1..=12).map(|m| serde_json::json!({
                        "month": format!("2026-{m:02}"), "appointments": m,
                        "completed": m, "netCollectedCents": m * 1000,
                    })).collect::<Vec<_>>(),
                    "forecast": {"month": "2026-12", "appointments": 40,
                        "netCollectedCents": 50000, "bookedValueCents": 38000,
                        "pendingPriceAppointments": 0},
                }))
                .unwrap(),
            );
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("finance-reports").is_some());
        assert!(cx.debug_bounds("fiscal-rate-2100").is_some());
        assert!(cx.debug_bounds("income-row-0").is_some());
        assert!(cx.debug_bounds("receivables-0_30").is_some());
        let export = dir.path().join("receivables.csv");
        root.update(cx, |root, cx| {
            root.save_finance_csv(FinanceExport::Receivables, cx)
        });
        cx.simulate_new_path_selection(|_| Some(export.clone()));
        cx.run_until_parked();
        let csv = std::fs::read_to_string(&export).unwrap();
        assert!(csv.contains("\"0_30\",\"3000\",\"1\",\"EUR\""));
        assert!(csv.contains("\"cancellation_fee\",\"2026-02-20\",\"10\""));
    }
}
