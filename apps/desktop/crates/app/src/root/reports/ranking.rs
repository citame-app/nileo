use super::{Desk as ReportDesk, *};
use sob_core::reports::{ClientRankingPage, RankingSort};

/// Client ranking below the client report: every client with activity in the period,
/// ordered by net collections or completed visits.
#[derive(Default)]
pub(super) struct Desk {
    request: Option<Arc<()>>,
    result: Option<ClientRankingPage>,
    error: Option<Key>,
    sort: RankingSort,
}

impl Desk {
    pub(super) fn reset_page(&mut self) {
        self.request = None;
        self.result = None;
        self.error = None;
    }
}

impl ReportDesk {
    fn ranking_query(&self) -> Option<ReportQuery> {
        if self.request.is_some()
            || self.mode != ReportMode::Clients
            || !self.can_view_financial_reports
        {
            return None;
        }
        let report = self.client_report.as_ref()?;
        let query = self.submitted.clone()?;
        ((query.from, query.to) == (report.from, report.to)).then_some(query)
    }
}

impl Root {
    pub(super) fn refresh_ranking_page(&mut self, cx: &mut Context<Self>) {
        if let Overlay::Reports(desk) = &self.overlay {
            let page = desk.ranking.result.as_ref().map_or(1, |result| result.page);
            self.load_ranking_page(page, cx);
        }
    }

    fn sort_ranking(&mut self, sort: RankingSort, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        if desk.ranking.sort == sort {
            return;
        }
        desk.ranking.sort = sort;
        desk.ranking.reset_page();
        self.load_ranking_page(1, cx);
    }

    fn load_ranking_page(&mut self, page: u32, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &mut self.overlay else {
            return;
        };
        let Some(query) = desk.ranking_query() else {
            return;
        };
        let Some(transport) = self.svc.transport() else {
            desk.ranking.error = Some(Key::ReportOffline);
            cx.notify();
            return;
        };
        let sort = desk.ranking.sort;
        let session = self.svc.session.clone();
        let token = Arc::new(());
        desk.ranking.request = Some(token.clone());
        desk.ranking.error = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.report_client_ranking(&query, sort, page) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Reports(desk) = &mut root.overlay else {
                    return;
                };
                let ranking = &mut desk.ranking;
                if !ranking
                    .request
                    .as_ref()
                    .is_some_and(|request| Arc::ptr_eq(request, &token))
                {
                    return;
                }
                ranking.request = None;
                match result {
                    Ok(page) => ranking.result = Some(page),
                    Err(TransportError::Unauthorized | TransportError::Forbidden(_)) => {
                        ranking.result = None;
                        ranking.error = Some(Key::ReportRestricted);
                    }
                    Err(TransportError::Offline(_)) => ranking.error = Some(Key::ReportOffline),
                    Err(_) => ranking.error = Some(Key::ReportFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn save_ranking(&mut self, cx: &mut Context<Self>) {
        let Overlay::Reports(desk) = &self.overlay else {
            return;
        };
        let Some(query) = desk.ranking_query() else {
            return;
        };
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let sort = desk.ranking.sort;
        let name = format!(
            "client-ranking-{}-{}-{}.csv",
            sort.value(),
            query.from,
            query.to
        );
        self.choose_report_export(
            name,
            move |output| {
                transport
                    .write_report_client_ranking_csv(&query, sort, output)
                    .map_err(std::io::Error::other)
            },
            cx,
        );
    }

    pub(super) fn render_client_ranking(
        &self,
        desk: &ReportDesk,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let ranking = &desk.ranking;
        let loading = ranking.request.is_some() || desk.request.is_some();
        let mut body = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_base()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::ReportRankingTitle)),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportRankingBasis)),
            )
            .child(
                div().flex().flex_wrap().gap_2().children(
                    [
                        (RankingSort::Spend, Key::ReportClientCollectionsNet),
                        (RankingSort::Visits, Key::ReportRankingVisits),
                    ]
                    .into_iter()
                    .enumerate()
                    .map(|(index, (sort, label))| {
                        self.chip(
                            ("ranking-sort", index),
                            self.t(label),
                            ranking.sort == sort,
                            cx.listener(move |root, _, _, cx| root.sort_ranking(sort, cx)),
                        )
                    }),
                ),
            );
        if let Some(error) = ranking.error {
            body = body.child(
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
                        "ranking-retry",
                        self.t(Key::ReportApply),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.refresh_ranking_page(cx)),
                    )),
            );
        }
        if loading {
            body = body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportLoading)),
            );
        }
        let Some(page) = ranking.result.as_ref() else {
            return body;
        };
        if page.total == 0 {
            return body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ReportRankingEmpty)),
            );
        }
        let pages = page.total.div_ceil(u64::from(page.page_size.max(1)));
        let page_number = page.page;
        let can_export = self.status.connectivity == Connectivity::Online
            && !loading
            && !desk.export_pending
            && ranking.error.is_none();
        let currency = sob_core::reports::financial::CURRENCY;
        let header = ranking_row(
            [
                Key::ReportRankingRank,
                Key::ReportOutcomeClient,
                Key::ReportRankingVisits,
                Key::ReportClientCollectionsNet,
                Key::ReportRankingAverage,
                Key::ReportRankingLastVisit,
            ]
            .map(|key| self.t(key).to_owned()),
            true,
        );
        body.child(
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap_2()
                .child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
                    self.t(Key::ReportRankingTotal),
                    &[("n", &page.total.to_string())],
                )))
                .when(can_export, |view| {
                    view.child(self.button(
                        "ranking-export",
                        self.t(Key::ReportRankingExport),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.save_ranking(cx)),
                    ))
                }),
        )
        .child(
            div()
                .id("ranking-table")
                .debug_selector(|| "ranking-table".to_string())
                .overflow_x_scroll()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::line())
                .child(
                    div()
                        .min_w(px(640.))
                        .child(header)
                        .children(page.rows.iter().map(|row| {
                            ranking_row(
                                [
                                    row.rank.to_string(),
                                    row.name.clone(),
                                    row.visits.to_string(),
                                    self.amount_label(row.net_cents, currency),
                                    row.average_cents.map_or_else(
                                        || "—".to_owned(),
                                        |cents| self.amount_label(cents, currency),
                                    ),
                                    row.last_visit.map_or_else(
                                        || "—".to_owned(),
                                        |day| i18n::date_label(self.locale, day),
                                    ),
                                ],
                                false,
                            )
                        })),
                ),
        )
        .when(pages > 1, |view| {
            view.child(
                div()
                    .flex()
                    .justify_end()
                    .items_center()
                    .gap_2()
                    .when(page_number > 1 && !loading, |view| {
                        view.child(self.button(
                            "ranking-prev",
                            self.t(Key::InboxPrevious),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.load_ranking_page(page_number - 1, cx)
                            }),
                        ))
                    })
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(format!("{page_number} / {pages}")),
                    )
                    .when(u64::from(page_number) < pages && !loading, |view| {
                        view.child(self.button(
                            "ranking-next",
                            self.t(Key::InboxNext),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.load_ranking_page(page_number + 1, cx)
                            }),
                        ))
                    }),
            )
        })
    }
}

fn ranking_row([rank, client, visits, net, average, last]: [String; 6], header: bool) -> gpui::Div {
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
        .child(div().w(px(64.)).flex_shrink_0().child(rank))
        .child(div().flex_1().min_w(px(140.)).child(client))
        .child(div().w(px(90.)).flex_shrink_0().text_right().child(visits))
        .child(div().w(px(100.)).flex_shrink_0().text_right().child(net))
        .child(
            div()
                .w(px(100.))
                .flex_shrink_0()
                .text_right()
                .child(average),
        )
        .child(div().w(px(110.)).flex_shrink_0().text_right().child(last))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn ranking_shows_rows_and_a_new_sort_starts_from_the_first_page(cx: &mut TestAppContext) {
        let (_dir, mut config) = super::super::super::tests::desk();
        config.start_view = Some("reports".into());
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(800.), px(900.)));
        root.update(cx, |root, cx| {
            let Overlay::Reports(desk) = &mut root.overlay else {
                panic!("missing reports overlay");
            };
            let submitted = desk.submitted.clone().unwrap();
            desk.request = None;
            desk.mode = ReportMode::Clients;
            desk.can_view_financial_reports = true;
            desk.client_report = Some(
                serde_json::from_value(serde_json::json!({
                    "from": submitted.from, "to": submitted.to,
                    "totals": {"newClients": 0, "returningClients": 1},
                    "rows": [],
                }))
                .unwrap(),
            );
            desk.ranking.result = Some(
                serde_json::from_value(serde_json::json!({
                    "total": 30, "page": 2, "pageSize": 25, "sort": "spend",
                    "rows": [{
                        "rank": 26, "clientId": "c-1", "name": "Fixture client",
                        "visits": 2, "netCents": 9000, "averageCents": 4500,
                        "lastVisit": "2026-11-18"
                    }],
                }))
                .unwrap(),
            );
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("ranking-table").is_some());
        root.update(cx, |root, cx| {
            root.sort_ranking(RankingSort::Visits, cx);
            let Overlay::Reports(desk) = &root.overlay else {
                panic!("missing reports overlay");
            };
            assert!(desk.ranking.result.is_none());
            assert_eq!(desk.ranking.sort, RankingSort::Visits);
        });
    }
}
