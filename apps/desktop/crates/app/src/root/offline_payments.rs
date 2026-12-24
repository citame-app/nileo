//! Charging an appointment while Cloud is unreachable (cash or the salon's card terminal), and the
//! list of offline payments that are waiting to be sent or need the desk.

use sob_core::billing::parse_reviewed_amount;
use sob_core::store::offline_payments::{
    self as offline, OfflinePayment, OfflinePaymentState, OfflineTender, ReviewReason,
};

use super::*;

pub(super) struct Charge {
    amount: Entity<TextField>,
    tender: OfflineTender,
    error: Option<Key>,
}

impl Root {
    fn may_charge_offline(&self) -> bool {
        self.status.connectivity != Connectivity::Online
            && self
                .svc
                .current_session()
                .is_some_and(|session| matches!(session.role.as_str(), "owner" | "staff"))
    }

    fn start_offline_charge(&mut self, cx: &mut Context<Self>) {
        let Overlay::Details(details) = &self.overlay else {
            return;
        };
        let Some(suggested) = calendar::effective_appointment(&self.svc.store, &details.id)
            .ok()
            .flatten()
            .and_then(|a| offline::suggested_cents(&a))
        else {
            return;
        };
        let placeholder = self.t(Key::CheckoutAmount);
        let text = self.amount_input(suggested);
        let amount = cx.new(|cx| {
            let mut field = TextField::new(placeholder, false, cx);
            field.set_text(&text, cx);
            field
        });
        cx.subscribe(
            &amount,
            |root: &mut Root, _, event: &FieldEvent, cx| match event {
                FieldEvent::Submit => root.confirm_offline_charge(cx),
                FieldEvent::Changed => {
                    if let Overlay::Details(details) = &mut root.overlay
                        && let Some(charge) = &mut details.offline_charge
                        && charge.error.take().is_some()
                    {
                        cx.notify();
                    }
                }
                _ => {}
            },
        )
        .detach();
        self.pending_focus = Some(amount.clone());
        if let Overlay::Details(details) = &mut self.overlay {
            details.offline_charge = Some(Charge {
                amount,
                tender: OfflineTender::Cash,
                error: None,
            });
        }
        cx.notify();
    }

    /// `45,50` in Spanish, `45.50` in English, as the desk types amounts.
    fn amount_input(&self, cents: u32) -> String {
        let separator = if self.locale == Locale::Es { ',' } else { '.' };
        format!("{}{separator}{:02}", cents / 100, cents % 100)
    }

    fn choose_offline_tender(&mut self, tender: OfflineTender, cx: &mut Context<Self>) {
        if let Overlay::Details(details) = &mut self.overlay
            && let Some(charge) = &mut details.offline_charge
        {
            charge.tender = tender;
            cx.notify();
        }
    }

    fn cancel_offline_charge(&mut self, cx: &mut Context<Self>) {
        if let Overlay::Details(details) = &mut self.overlay {
            details.offline_charge = None;
            cx.notify();
        }
    }

    fn confirm_offline_charge(&mut self, cx: &mut Context<Self>) {
        let Overlay::Details(details) = &self.overlay else {
            return;
        };
        let Some(charge) = &details.offline_charge else {
            return;
        };
        let id = details.id.clone();
        let tender = charge.tender;
        let amount = parse_reviewed_amount(charge.amount.read(cx).text())
            .filter(|cents| (1..=offline::MAX_OFFLINE_CENTS).contains(cents));
        let result = match amount {
            Some(cents) => self
                .svc
                .store
                .record_offline_payment(&id, tender, cents, Utc::now())
                .map_err(|_| Key::OfflineChargeFailed),
            None => Err(Key::OfflineChargeAmount),
        };
        if let Overlay::Details(details) = &mut self.overlay {
            match result {
                Ok(_) => details.offline_charge = None,
                Err(key) => {
                    if let Some(charge) = &mut details.offline_charge {
                        charge.error = Some(key);
                    }
                }
            }
        }
        cx.notify();
    }

    fn offline_payment_line(&self, payment: &OfflinePayment) -> String {
        let tender = self.t(match payment.tender {
            OfflineTender::Cash => Key::OfflineTenderCash,
            OfflineTender::Card => Key::OfflineTenderCard,
        });
        let amount = self.amount_label(i64::from(payment.amount_cents), &payment.currency);
        let state = match (&payment.state, &payment.reason) {
            (OfflinePaymentState::Pending, _) => self.t(Key::OfflinePaymentPending).to_owned(),
            (OfflinePaymentState::Sent, _) => self.t(Key::OfflinePaymentSent).to_owned(),
            (OfflinePaymentState::Closed, _) => self.t(Key::OfflinePaymentClosed).to_owned(),
            (OfflinePaymentState::Review, Some(ReviewReason::RegisterClosed)) => {
                self.t(Key::OfflinePaymentRegisterClosed).to_owned()
            }
            (OfflinePaymentState::Review, Some(ReviewReason::Remaining(cents))) => i18n::fill(
                self.t(Key::OfflinePaymentRemaining),
                &[(
                    "amount",
                    &self.amount_label(i64::from(*cents), &payment.currency),
                )],
            ),
            (OfflinePaymentState::Review, Some(ReviewReason::AboveCollectible(cents))) => {
                i18n::fill(
                    self.t(Key::OfflinePaymentAbove),
                    &[(
                        "amount",
                        &self.amount_label(i64::from(*cents), &payment.currency),
                    )],
                )
            }
            (OfflinePaymentState::Review, _) => self.t(Key::OfflinePaymentRefused).to_owned(),
        };
        format!("{amount} · {tender} · {state}")
    }

    /// The offline charge controls of an appointment's details, if any apply.
    pub(super) fn render_offline_charge(
        &self,
        appointment: &Appointment,
        d: &Details,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let taken: Vec<OfflinePayment> = self
            .svc
            .store
            .offline_payments_for(&appointment.id)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.state != OfflinePaymentState::Closed)
            .collect();
        let waiting = taken
            .iter()
            .any(|p| p.state == OfflinePaymentState::Pending);
        let status = (!taken.is_empty()).then(|| {
            div()
                .flex()
                .flex_col()
                .gap_1()
                .text_sm()
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .child(self.t(Key::OfflinePayments)),
                )
                .children(
                    taken
                        .iter()
                        .map(|p| div().child(SharedString::from(self.offline_payment_line(p)))),
                )
        });
        let can_charge = self.may_charge_offline()
            && !waiting
            && !taken.iter().any(|p| p.state == OfflinePaymentState::Sent)
            && offline::can_take_offline(appointment);
        let form = match (&d.offline_charge, can_charge) {
            (Some(charge), true) => Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::OfflineChargeHelp)),
                    )
                    .child(self.label(Key::CheckoutAmount))
                    .child(charge.amount.clone())
                    .child(self.label(Key::CheckoutMethod))
                    .child(
                        div().flex().gap_2().children(
                            [
                                (OfflineTender::Cash, "offline-cash", Key::OfflineTenderCash),
                                (OfflineTender::Card, "offline-card", Key::OfflineTenderCard),
                            ]
                            .into_iter()
                            .map(|(tender, id, label)| {
                                self.chip(
                                    id,
                                    self.t(label),
                                    charge.tender == tender,
                                    cx.listener(move |this, _, _, cx| {
                                        this.choose_offline_tender(tender, cx)
                                    }),
                                )
                            }),
                        ),
                    )
                    .when_some(charge.error, |form, key| {
                        form.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(key)),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(self.button(
                                "offline-charge-cancel",
                                self.t(Key::Cancel),
                                Kind::Ghost,
                                cx.listener(|this, _, _, cx| this.cancel_offline_charge(cx)),
                            ))
                            .child(self.button(
                                "offline-charge-confirm",
                                self.t(Key::OfflineChargeConfirm),
                                Kind::Primary,
                                cx.listener(|this, _, _, cx| this.confirm_offline_charge(cx)),
                            )),
                    ),
            ),
            (None, true) => Some(div().child(self.button(
                "offline-charge",
                self.t(Key::OfflineCharge),
                Kind::Primary,
                cx.listener(|this, _, _, cx| this.start_offline_charge(cx)),
            ))),
            _ => None,
        };
        if status.is_none() && form.is_none() {
            return None;
        }
        Some(
            div()
                .flex()
                .flex_col()
                .gap_2()
                .children(status)
                .children(form),
        )
    }

    /// Status bar badge for offline payments still open, if any.
    pub(super) fn offline_payments_badge(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<Stateful<gpui::Div>> {
        let open = self.svc.store.open_offline_payments().ok()?;
        if open.is_empty() {
            return None;
        }
        let review = open
            .iter()
            .filter(|p| p.state == OfflinePaymentState::Review)
            .count();
        let (label, fg, bg) = if review > 0 {
            (
                i18n::fill(
                    self.t(Key::OfflinePaymentsReview),
                    &[("n", &review.to_string())],
                ),
                theme::conflict_fg(),
                theme::conflict_bg(),
            )
        } else {
            (
                i18n::fill(
                    self.t(Key::OfflinePaymentsWaiting),
                    &[("n", &open.len().to_string())],
                ),
                theme::pending_fg(),
                theme::pending_bg(),
            )
        };
        Some(
            div()
                .id("offline-payments-badge")
                .cursor_pointer()
                .on_click(cx.listener(|this, _, _, cx| {
                    this.overlay = Overlay::OfflinePayments;
                    cx.notify();
                }))
                .child(self.badge(&label, fg, bg)),
        )
    }

    fn retry_offline_payment(&mut self, id: String, cx: &mut Context<Self>) {
        if self.svc.store.retry_offline_payment(&id).is_ok() {
            self.svc.wake(Wake::Manual);
        }
        cx.notify();
    }

    fn close_offline_payment(&mut self, id: String, cx: &mut Context<Self>) {
        let _ = self.svc.store.close_offline_payment(&id);
        cx.notify();
    }

    pub(super) fn render_offline_payments(
        &self,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let open = self.svc.store.open_offline_payments().unwrap_or_default();
        let rows = open.into_iter().enumerate().map(|(index, payment)| {
            let appointment = self
                .svc
                .store
                .appointment(&payment.appointment_id)
                .ok()
                .flatten();
            let title = appointment.as_ref().map_or_else(String::new, |a| {
                let local = a.starts_at.with_timezone(&self.tz);
                format!(
                    "{} · {} {}",
                    self.appointment_client_name(a),
                    i18n::date_label(self.locale, local.date_naive()),
                    self.hhmm(a.starts_at)
                )
            });
            let retry = matches!(
                payment.reason,
                Some(ReviewReason::RegisterClosed | ReviewReason::Refused)
            );
            let review = payment.state == OfflinePaymentState::Review;
            let id = payment.id.clone();
            let close_id = payment.id.clone();
            let appointment_id = payment.appointment_id.clone();
            div()
                .flex()
                .flex_col()
                .gap_1()
                .py_2()
                .border_b_1()
                .border_color(theme::line_soft())
                .child(div().font_weight(FontWeight::MEDIUM).child(title))
                .child(div().text_sm().child(self.offline_payment_line(&payment)))
                .when_some(
                    payment.message.clone().filter(|_| review),
                    |row, message| {
                        row.child(div().text_xs().text_color(theme::muted()).child(message))
                    },
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .when(appointment.is_some(), |actions| {
                            actions.child(self.button(
                                ("offline-open", index),
                                self.t(Key::OfflinePaymentOpen),
                                Kind::Ghost,
                                cx.listener(move |this, _, _, cx| {
                                    this.open_details(&appointment_id, cx)
                                }),
                            ))
                        })
                        .when(retry, |actions| {
                            actions.child(self.button(
                                ("offline-retry", index),
                                self.t(Key::OfflinePaymentRetry),
                                Kind::Ghost,
                                cx.listener(move |this, _, _, cx| {
                                    this.retry_offline_payment(id.clone(), cx)
                                }),
                            ))
                        })
                        .when(review, |actions| {
                            actions.child(self.button(
                                ("offline-close", index),
                                self.t(Key::OfflinePaymentDone),
                                Kind::Primary,
                                cx.listener(move |this, _, _, cx| {
                                    this.close_offline_payment(close_id.clone(), cx)
                                }),
                            ))
                        }),
                )
        });
        self.modal_with_height(
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_lg()
                                .font_weight(FontWeight::BOLD)
                                .child(self.t(Key::OfflinePayments)),
                        )
                        .child(self.button(
                            "close-offline-payments",
                            self.t(Key::Close),
                            Kind::Ghost,
                            cx.listener(|this, _, _, cx| this.dismiss_overlay(cx)),
                        )),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::OfflinePaymentsHelp)),
                )
                .child(
                    div()
                        .id("offline-payments-list")
                        .min_h_0()
                        .overflow_y_scroll()
                        .children(rows),
                ),
            px(620.).min((viewport.width - px(24.)).max(px(0.))),
            px(640.).min((viewport.height - px(24.)).max(px(0.))),
            None,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{EXISTING, desk};
    use super::*;
    use gpui::TestAppContext;
    use sob_core::model::RawChange;

    #[gpui::test]
    async fn the_desk_charges_an_appointment_while_offline(cx: &mut TestAppContext) {
        let (_directory, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            // A booking priced in euros, as in the salon.
            let mut json =
                serde_json::to_value(root.svc.store.appointment(EXISTING).unwrap().unwrap())
                    .unwrap();
            json["services"][0]["priceCents"] = serde_json::json!(4550);
            json["services"][0]["currency"] = serde_json::json!("EUR");
            root.svc
                .store
                .apply_page(
                    &[RawChange {
                        seq: 10,
                        entity: "appointment".into(),
                        id: EXISTING.into(),
                        op: "upsert".into(),
                        data: Some(json),
                    }],
                    10,
                )
                .unwrap();
            root.open_details(EXISTING, cx);
            root.status.connectivity = Connectivity::Offline;
            root.start_offline_charge(cx);
            let Overlay::Details(details) = &root.overlay else {
                panic!("expected the appointment details");
            };
            let amount = details.offline_charge.as_ref().unwrap().amount.clone();
            // English desk: the suggested total uses a decimal point.
            assert_eq!(amount.read(cx).text(), "45.50");
            amount.update(cx, |field, cx| field.set_text("40 €", cx));
            root.choose_offline_tender(OfflineTender::Card, cx);
            root.confirm_offline_charge(cx);

            let taken = root.svc.store.offline_payments_for(EXISTING).unwrap();
            assert_eq!(taken.len(), 1);
            assert_eq!(taken[0].amount_cents, 4000);
            assert_eq!(taken[0].tender, OfflineTender::Card);
            assert_eq!(taken[0].state, OfflinePaymentState::Pending);
            let Overlay::Details(details) = &root.overlay else {
                panic!("expected the appointment details");
            };
            assert!(details.offline_charge.is_none());
            // A second payment for the same appointment is not offered while one waits.
            root.start_offline_charge(cx);
            let Overlay::Details(details) = &root.overlay else {
                panic!("expected the appointment details");
            };
            assert!(details.offline_charge.is_some());
            root.confirm_offline_charge(cx);
            assert_eq!(
                root.svc.store.offline_payments_for(EXISTING).unwrap().len(),
                1
            );
        });
    }
}
