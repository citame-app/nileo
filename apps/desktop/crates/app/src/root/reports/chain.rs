use super::{Desk as ReportDesk, *};
use sob_core::reports::{ChainReport, ChainSummary};

/// The chain of centres below the overview, for owners of a centre linked to others: the
/// figures of each centre for the same dates and what the centres owe each other.
#[derive(Default)]
pub(super) struct Desk {
    request: Option<Arc<()>>,
    result: Option<ChainReport>,
    error: Option<Key>,
}

impl Desk {
    pub(super) fn reset(&mut self) {
        self.request = None;
        self.result = None;
        self.error = None;
    }
}

impl ReportDesk {
    fn chain_query(&self) -> Option<ReportQuery> {
        if self.request.is_some() || self.mode != ReportMode::Overview {
            return None;
        }
        self.submitted.clone()
    }
}

impl Root {
    fn is_owner(&self) -> bool {
        self.svc
            .current_session()
            .is_some_and(|session| session.role == "owner")
    }

    pub(super) fn load_chain(&mut self, cx: &mut Context<Self>) {
        let owner = self.is_owner();
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        desk.chain.reset();
        let Some(query) = desk.chain_query().filter(|_| owner) else {
            return;
        };
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let token = Arc::new(());
        desk.chain.request = Some(token.clone());
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.report_chain(&query) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Reports(desk) = &mut root.overlay else {
                    return;
                };
                let chain = &mut desk.chain;
                if !chain
                    .request
                    .as_ref()
                    .is_some_and(|request| Arc::ptr_eq(request, &token))
                {
                    return;
                }
                chain.request = None;
                match result {
                    Ok(report) => chain.result = Some(report),
                    // Not an owner any more: the chain is simply not shown.
                    Err(TransportError::Unauthorized | TransportError::Forbidden(_)) => {}
                    Err(TransportError::Offline(_)) => chain.error = Some(Key::ReportOffline),
                    Err(_) => chain.error = Some(Key::ReportFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_chain(
        &self,
        desk: &ReportDesk,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let chain = &desk.chain;
        let title = div()
            .text_base()
            .font_weight(FontWeight::SEMIBOLD)
            .child(self.t(Key::ReportChainTitle));
        if let Some(error) = chain.error {
            return Some(
                div().flex().flex_col().gap_2().child(title).child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(error)),
                        )
                        .child(self.button(
                            "chain-retry",
                            self.t(Key::ReportApply),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.load_chain(cx)),
                        )),
                ),
            );
        }
        let report = chain
            .result
            .as_ref()
            .filter(|report| report.has_other_centres())?;
        let currency = sob_core::reports::financial::CURRENCY;
        let money = |cents: i64| self.amount_label(cents, currency);
        let figures = |summary: &ChainSummary| {
            [
                summary.appointments.to_string(),
                summary.by_status.completed.to_string(),
                money(summary.revenue_cents),
                money(summary.net_collected_cents),
                summary.visiting_clients.to_string(),
                occupancy_label(self.locale, summary.no_show_rate),
            ]
        };
        let header = chain_row(
            self.t(Key::ReportChainCentre).to_owned(),
            [
                Key::ReportChainAppointments,
                Key::ReportChainCompleted,
                Key::ReportChainRevenue,
                Key::ReportChainCollected,
                Key::ReportChainClients,
                Key::ReportChainNoShows,
            ]
            .map(|key| self.t(key).to_owned()),
            true,
        );
        let rows = report
            .overview
            .centres
            .iter()
            .map(|row| match &row.summary {
                Some(summary) => chain_row(row.name.clone(), figures(summary), false),
                None => chain_row(
                    row.name.clone(),
                    [
                        self.t(Key::ReportChainNoAnswer).to_owned(),
                        String::new(),
                        String::new(),
                        String::new(),
                        String::new(),
                        String::new(),
                    ],
                    false,
                ),
            });
        let mut body =
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(title)
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::ReportChainBasis)),
                )
                .child(
                    div()
                        .id("chain-table")
                        .debug_selector(|| "chain-table".to_string())
                        .overflow_x_scroll()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .child(div().min_w(px(720.)).child(header).children(rows).child(
                            chain_row(
                                self.t(Key::ReportChainTotal).to_owned(),
                                figures(&report.overview.totals),
                                true,
                            ),
                        )),
                )
                .child(
                    div()
                        .text_base()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::ReportChainSettlementTitle)),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::ReportChainSettlementBasis)),
                );
        let settlement = &report.settlement;
        if settlement.centres.is_empty() {
            body = body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportChainSettlementEmpty)),
            );
        } else {
            let signed = |cents: i64| {
                if cents > 0 {
                    format!("+{}", money(cents))
                } else {
                    money(cents)
                }
            };
            body = body.child(
                div()
                    .id("chain-settlement")
                    .debug_selector(|| "chain-settlement".to_string())
                    .overflow_x_scroll()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .min_w(px(480.))
                            .child(settlement_row(
                                [
                                    Key::ReportChainCentre,
                                    Key::ReportChainOwedToUs,
                                    Key::ReportChainOwedByUs,
                                    Key::ReportChainNet,
                                ]
                                .map(|key| self.t(key).to_owned()),
                                true,
                            ))
                            .children(settlement.centres.iter().map(|row| {
                                settlement_row(
                                    [
                                        row.name.clone(),
                                        money(row.owed_to_us_cents),
                                        money(row.owed_by_us_cents),
                                        signed(row.net_cents),
                                    ],
                                    false,
                                )
                            }))
                            .child(settlement_row(
                                [
                                    self.t(Key::ReportChainTotal).to_owned(),
                                    money(settlement.totals.owed_to_us_cents),
                                    money(settlement.totals.owed_by_us_cents),
                                    signed(settlement.totals.net_cents),
                                ],
                                true,
                            )),
                    ),
            );
        }
        if settlement.reversing > 0 {
            body = body.child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
                self.t(Key::ReportChainReversing),
                &[("n", &settlement.reversing.to_string())],
            )));
        }
        Some(body)
    }
}

fn chain_row(name: String, values: [String; 6], strong: bool) -> gpui::Div {
    div()
        .flex()
        .items_start()
        .gap_3()
        .px_3()
        .py_2()
        .text_sm()
        .border_b_1()
        .border_color(theme::line())
        .when(strong, |row| {
            row.bg(theme::bg()).font_weight(FontWeight::SEMIBOLD)
        })
        .child(div().flex_1().min_w(px(140.)).child(name))
        .children(
            values
                .into_iter()
                .map(|value| div().w(px(90.)).flex_shrink_0().text_right().child(value)),
        )
}

fn settlement_row(values: [String; 4], strong: bool) -> gpui::Div {
    let [name, owed_to_us, owed_by_us, net] = values;
    div()
        .flex()
        .items_start()
        .gap_3()
        .px_3()
        .py_2()
        .text_sm()
        .border_b_1()
        .border_color(theme::line())
        .when(strong, |row| {
            row.bg(theme::bg()).font_weight(FontWeight::SEMIBOLD)
        })
        .child(div().flex_1().min_w(px(140.)).child(name))
        .child(
            div()
                .w(px(110.))
                .flex_shrink_0()
                .text_right()
                .child(owed_to_us),
        )
        .child(
            div()
                .w(px(110.))
                .flex_shrink_0()
                .text_right()
                .child(owed_by_us),
        )
        .child(div().w(px(100.)).flex_shrink_0().text_right().child(net))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn chain_shows_each_centre_and_the_settlement(cx: &mut TestAppContext) {
        let (_dir, mut config) = super::super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(900.), px(900.)));
        let summary = serde_json::json!({
            "appointments": 5, "byStatus": {"booked": 1, "completed": 4, "cancelled": 0, "no_show": 0},
            "revenueCents": 12000, "netCollectedCents": 12000, "visitingClients": 4,
            "noShowRate": 0.0, "lowStockProducts": 1, "centres": 1
        });
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("missing reports overlay");
            };
            desk.request = None;
            desk.error = None;
            desk.mode = ReportMode::Overview;
            let counts = serde_json::json!({
                "booked": 0, "completed": 0, "cancelled": 0, "no_show": 0,
            });
            let empty = serde_json::json!({
                "date": "2026-12-01", "appointments": 0, "byStatus": counts, "revenueCents": 0,
            });
            desk.summary = Some(
                serde_json::from_value(serde_json::json!({
                    "from": "2026-12-01", "to": "2026-12-07", "currency": "EUR",
                    "totals": empty, "series": [empty], "topServices": [], "perStaff": [],
                }))
                .unwrap(),
            );
            desk.chain.result = Some(ChainReport {
                overview: serde_json::from_value(serde_json::json!({
                    "from": "2026-12-01", "to": "2026-12-07",
                    "centres": [
                        {"centreId": null, "name": "Centro 1", "url": null, "summary": summary, "error": null},
                        {"centreId": "c-2", "name": "Centro 2", "url": "https://centro2.example", "summary": null, "error": "unreachable"}
                    ],
                    "totals": summary,
                }))
                .unwrap(),
                settlement: serde_json::from_value(serde_json::json!({
                    "from": "2026-12-01", "to": "2026-12-07", "timezone": "Europe/Madrid",
                    "centres": [{
                        "centreId": "c-2", "name": "Centro 2", "owedToUsCents": 5000,
                        "owedToUsCount": 2, "owedByUsCents": 2000, "owedByUsCount": 1, "netCents": 3000
                    }],
                    "totals": {"owedToUsCents": 5000, "owedByUsCents": 2000, "netCents": 3000},
                    "reversing": 0
                }))
                .unwrap(),
            });
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("chain-table").is_some());
        assert!(cx.debug_bounds("chain-settlement").is_some());
    }
}
