//! Sending the amount to a connected card terminal or cash machine and following its answer. The
//! server talks to the device and records the payment; the desk only asks and looks.
use super::*;
use sob_core::billing::counter::{TerminalAction, TerminalCharge, TerminalStatus};
use std::time::Duration;

const LOOK_EVERY: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct TerminalDesk {
    charge: Option<TerminalCharge>,
    /// The request whose answer was lost, so sending it again cannot charge twice.
    unconfirmed: Option<(Uuid, u32, Uuid)>,
    looked_up: bool,
    /// The loop that waits for the device; a newer one replaces it.
    following: Option<Arc<()>>,
}

impl TerminalDesk {
    pub(super) fn waiting(&self) -> bool {
        self.charge
            .as_ref()
            .is_some_and(|charge| charge.status == TerminalStatus::Waiting)
    }

    fn key_for(&mut self, method: Uuid, amount: u32) -> Uuid {
        match self.unconfirmed {
            Some((sent, cents, key)) if (sent, cents) == (method, amount) => key,
            _ => {
                let key = Uuid::now_v7();
                self.unconfirmed = Some((method, amount, key));
                key
            }
        }
    }
}

/// What a button about a sent amount does; the receipt and the visit keep their own state.
pub(in crate::root) type Settle = fn(&mut Root, TerminalAction, &mut Context<Root>);
pub(in crate::root) type TerminalStep = fn(&mut Root, &mut Context<Root>);

impl ReceiptForm {
    /// The chosen method, when it has a device and no other payment is being retried.
    pub(super) fn connected_terminal(&self) -> Option<Uuid> {
        self.counter
            .as_ref()
            .filter(|choice| {
                choice.terminal && self.selected == Some(choice.tender) && self.request.is_none()
            })
            .and_then(|choice| choice.id)
    }
}

impl Root {
    fn terminal_form(&mut self) -> Option<&mut ReceiptForm> {
        match self.checkout_review_mut()? {
            CheckoutReview::Receipt(form) => Some(form),
            _ => None,
        }
    }

    /// Asks once per opened receipt whether a device still has its amount.
    pub(super) fn look_up_terminal(&mut self, cx: &mut Context<Self>) {
        if !self.counter_setup.has_terminal()
            || self.status.connectivity != Connectivity::Online
            || self
                .terminal_form()
                .is_none_or(|form| form.terminal.looked_up || form.receipt.status != "open")
        {
            return;
        }
        self.follow_terminal(Duration::ZERO, cx);
    }

    /// Looks for the device's answer until it stops waiting or the receipt is closed.
    fn follow_terminal(&mut self, first: Duration, cx: &mut Context<Self>) {
        let session = self.svc.session.clone();
        let Some(form) = self.terminal_form() else {
            return;
        };
        let token = Arc::new(());
        form.terminal.looked_up = true;
        form.terminal.following = Some(token.clone());
        cx.spawn(async move |root, cx| {
            let mut pause = first;
            loop {
                if !pause.is_zero() {
                    cx.background_executor().timer(pause).await;
                }
                pause = LOOK_EVERY;
                let Ok(Some((transport, Ok(receipt)))) = root.update(cx, |root, _| {
                    if !Arc::ptr_eq(&session, &root.svc.session) {
                        return None;
                    }
                    let transport = root.svc.transport()?;
                    let form = root.terminal_form()?;
                    form.terminal
                        .following
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, &token))
                        .then(|| (transport, form.receipt.id.parse::<Uuid>()))
                }) else {
                    return;
                };
                let answer = cx
                    .background_executor()
                    .spawn(async move { transport.terminal_charge(receipt) })
                    .await;
                let keep = root.update(cx, |root, cx| {
                    let Some(form) = root.terminal_form().filter(|form| {
                        form.terminal
                            .following
                            .as_ref()
                            .is_some_and(|current| Arc::ptr_eq(current, &token))
                    }) else {
                        return false;
                    };
                    match answer {
                        Ok(charge) => root.apply_terminal(charge, cx),
                        // Offline for a moment: the device goes on, so keep looking. A lookup
                        // that never found a charge is repeated when the receipt is reopened.
                        Err(TransportError::Unauthorized | TransportError::Forbidden(_)) => {
                            form.terminal.following = None;
                        }
                        Err(_) => {}
                    }
                    root.terminal_form()
                        .is_some_and(|form| form.terminal.waiting())
                });
                if !matches!(keep, Ok(true)) {
                    return;
                }
            }
        })
        .detach();
    }

    pub(super) fn apply_terminal(
        &mut self,
        charge: Option<TerminalCharge>,
        cx: &mut Context<Self>,
    ) {
        let Some(form) = self.terminal_form() else {
            return;
        };
        let recorded = charge
            .as_ref()
            .filter(|charge| charge.status == TerminalStatus::Approved)
            .and_then(|charge| charge.payment_id)
            .is_some_and(|payment| !form.receipt.contains_payment(payment));
        form.terminal.charge = charge;
        if recorded {
            form.selected = None;
            form.counter = None;
            form.error = None;
            // The rest is due now, whatever part was typed for this payment.
            let due = amount_entry(form.receipt.collectible_cents());
            form.amount.update(cx, |field, cx| field.set_text(&due, cx));
            form.observed_revision = -1;
            self.svc.wake(Wake::Manual);
            self.refresh_checkout_if_changed(cx);
        }
        cx.notify();
    }

    fn send_to_terminal(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(form) = self.terminal_form() else {
            return;
        };
        let Some((method, amount)) = form.connected_terminal().zip(form.reviewed_amount(cx)) else {
            return;
        };
        if !form.is_idle() || form.refreshing {
            return;
        }
        let key = form.terminal.key_for(method, amount);
        form.busy = true;
        form.error = None;
        form.terminal.charge = None;
        let receipt = form.receipt.clone();
        cx.notify();
        let locale = self.locale;
        cx.spawn(async move |root, cx| {
            let sent = receipt.clone();
            let result = cx
                .background_executor()
                .spawn(async move { transport.charge_terminal(&sent, method, amount, key) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let unconfirmed = root.t(Key::CheckoutTerminalUnconfirmed).to_owned();
                let Some(form) = root
                    .terminal_form()
                    .filter(|form| Arc::ptr_eq(&form.receipt, &receipt))
                else {
                    return;
                };
                form.busy = false;
                match result {
                    Ok(charge) => {
                        form.terminal.unconfirmed = None;
                        let waiting = charge.status == TerminalStatus::Waiting;
                        root.apply_terminal(Some(charge), cx);
                        if waiting {
                            root.follow_terminal(LOOK_EVERY, cx);
                        }
                    }
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        form.terminal.unconfirmed = None;
                        form.error = Some(sob_core::server_text::reason(locale, &message));
                    }
                    Err(_) => {
                        // The device may already have it: look before offering to send again.
                        form.error = Some(unconfirmed);
                        root.follow_terminal(Duration::ZERO, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn settle_terminal(&mut self, action: TerminalAction, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(form) = self.terminal_form().filter(|form| !form.busy) else {
            return;
        };
        let Some(charge) = form.terminal.charge.clone() else {
            return;
        };
        form.busy = true;
        form.error = None;
        cx.notify();
        let locale = self.locale;
        cx.spawn(async move |root, cx| {
            let id = charge.id;
            let result = cx
                .background_executor()
                .spawn(async move { transport.settle_terminal_charge(&charge, action) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let unconfirmed = root.t(Key::CheckoutTerminalUnconfirmed).to_owned();
                let Some(form) = root.terminal_form().filter(|form| {
                    form.terminal
                        .charge
                        .as_ref()
                        .is_some_and(|charge| charge.id == id)
                }) else {
                    return;
                };
                form.busy = false;
                match result {
                    Ok(charge) => root.apply_terminal(Some(charge), cx),
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        form.error = Some(sob_core::server_text::reason(locale, &message));
                        // It may have answered meanwhile.
                        root.follow_terminal(Duration::ZERO, cx);
                    }
                    Err(_) => form.error = Some(unconfirmed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_terminal_send(&self, amount: &str, cx: &mut Context<Self>) -> gpui::Div {
        self.terminal_send_view(
            Key::CheckoutTerminalHint,
            amount,
            Self::send_to_terminal,
            |root, cx| root.record_checkout_payment(None, cx),
            cx,
        )
    }

    pub(in crate::root) fn terminal_send_view(
        &self,
        hint: Key,
        amount: &str,
        send: TerminalStep,
        manual: TerminalStep,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(hint)),
            )
            .child(
                self.button(
                    "checkout-terminal-send",
                    i18n::fill(self.t(Key::CheckoutTerminalSend), &[("amount", amount)]),
                    Kind::Primary,
                    cx.listener(move |this, _, _, cx| send(this, cx)),
                )
                .debug_selector(|| "checkout-terminal-send".to_owned()),
            )
            .child(
                self.button(
                    "checkout-terminal-manual",
                    self.t(Key::CheckoutTerminalManual),
                    Kind::Ghost,
                    cx.listener(move |this, _, _, cx| manual(this, cx)),
                )
                .debug_selector(|| "checkout-terminal-manual".to_owned()),
            )
    }

    pub(super) fn render_terminal_waiting(
        &self,
        form: &ReceiptForm,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let amount = form
            .terminal
            .charge
            .as_ref()
            .map_or(0, |charge| charge.amount_cents);
        self.terminal_waiting_view(amount, Self::settle_terminal, cx)
    }

    pub(in crate::root) fn terminal_waiting_view(
        &self,
        amount: u32,
        settle: Settle,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .debug_selector(|| "checkout-terminal-waiting".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .child(div().font_weight(FontWeight::SEMIBOLD).child(i18n::fill(
                self.t(Key::CheckoutTerminalWaiting),
                &[("amount", &self.amount_label(i64::from(amount), "EUR"))],
            )))
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::CheckoutTerminalWaitingHelp)),
            )
            .child(
                self.button(
                    "checkout-terminal-cancel",
                    self.t(Key::Cancel),
                    Kind::Ghost,
                    cx.listener(move |this, _, _, cx| settle(this, TerminalAction::Cancel, cx)),
                )
                .self_start()
                .debug_selector(|| "checkout-terminal-cancel".to_owned()),
            )
    }

    /// How the last amount sent ended, while the receipt still needs something about it.
    pub(super) fn render_terminal_outcome(
        &self,
        form: &ReceiptForm,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let charge = form.terminal.charge.as_ref()?;
        self.terminal_outcome_view(
            charge,
            form.receipt.status == "open",
            form.busy,
            Self::settle_terminal,
            cx,
        )
    }

    pub(in crate::root) fn terminal_outcome_view(
        &self,
        charge: &TerminalCharge,
        open: bool,
        busy: bool,
        settle: Settle,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let open = open && !busy;
        let amount = self.amount_label(i64::from(charge.amount_cents), "EUR");
        let text = match charge.status {
            TerminalStatus::Declined if open => match &charge.message {
                Some(reason) => format!("{}: {reason}", self.t(Key::CheckoutTerminalDeclined)),
                None => self.t(Key::CheckoutTerminalDeclined).to_owned(),
            },
            TerminalStatus::Expired if open => self.t(Key::CheckoutTerminalExpired).to_owned(),
            TerminalStatus::Failed if open => self.t(Key::CheckoutTerminalFailed).to_owned(),
            TerminalStatus::Cancelled if open => self.t(Key::CheckoutTerminalCancelled).to_owned(),
            TerminalStatus::Unrecorded => i18n::fill(
                self.t(if charge.amount_differs() {
                    Key::CheckoutTerminalMismatch
                } else {
                    Key::CheckoutTerminalUnrecorded
                }),
                &[("amount", &amount)],
            ),
            _ => return None,
        };
        let unrecorded = charge.status == TerminalStatus::Unrecorded && !busy;
        Some(
            div()
                .debug_selector(|| "checkout-terminal-outcome".to_owned())
                .flex()
                .flex_col()
                .gap_2()
                .child(div().text_sm().text_color(theme::conflict_fg()).child(text))
                .when(unrecorded, |view| {
                    view.child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .when(!charge.amount_differs(), |row| {
                                row.child(self.button(
                                    "checkout-terminal-record",
                                    self.t(Key::CheckoutTerminalRecord),
                                    Kind::Primary,
                                    cx.listener(move |this, _, _, cx| {
                                        settle(this, TerminalAction::Record, cx)
                                    }),
                                ))
                            })
                            .child(self.button(
                                "checkout-terminal-resolve",
                                self.t(Key::CheckoutTerminalResolve),
                                Kind::Ghost,
                                cx.listener(move |this, _, _, cx| {
                                    settle(this, TerminalAction::Resolve, cx)
                                }),
                            )),
                    )
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;
    use serde_json::json;

    #[gpui::test]
    async fn a_connected_method_sends_the_amount_and_blocks_other_payments_while_it_waits(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(800.)));
        let receipt = Uuid::now_v7();
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            root.apply_counter_setup(
                serde_json::from_value(json!({
                    "counterMethods": [
                        {"id": Uuid::now_v7(), "builtin": "cash", "name": null, "kind": "cash",
                         "enabled": true},
                        {"id": Uuid::now_v7(), "builtin": "external_card", "name": null,
                         "kind": "card", "enabled": true, "terminal": true}
                    ]
                }))
                .unwrap(),
                cx,
            );
            let receipt = serde_json::from_value::<AppointmentCheckout>(json!({
                "id": receipt, "currency": "EUR", "status": "open",
                "totalCents": 2000, "paidCents": 0, "discountCents": 0, "balanceCents": 2000,
                "payments": []
            }))
            .unwrap();
            root.overlay = Overlay::WalkInReceipt(CheckoutReview::from_receipt(receipt, 0, cx));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-terminal-send").is_none());
        let card = cx.debug_bounds("checkout-counter-1").unwrap();
        cx.simulate_click(card.center(), Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-terminal-send").is_some());
        assert!(cx.debug_bounds("checkout-terminal-manual").is_some());

        let charge = |status: &str, message: Option<&str>| {
            serde_json::from_value::<TerminalCharge>(json!({
                "id": Uuid::now_v7(), "checkoutId": receipt, "amountCents": 2000,
                "status": status, "message": message
            }))
            .unwrap()
        };
        root.update(cx, |root, cx| {
            root.apply_terminal(Some(charge("waiting", None)), cx)
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-terminal-waiting").is_some());
        assert!(cx.debug_bounds("checkout-terminal-cancel").is_some());
        assert!(cx.debug_bounds("checkout-counter-0").is_none());

        root.update(cx, |root, cx| {
            root.apply_terminal(Some(charge("declined", Some("Fondos insuficientes"))), cx)
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-terminal-outcome").is_some());
        assert!(cx.debug_bounds("checkout-counter-0").is_some());
        assert!(cx.debug_bounds("checkout-terminal-send").is_some());
    }

    #[test]
    fn a_lost_answer_is_retried_with_the_same_key_until_the_amount_changes() {
        let mut desk = TerminalDesk::default();
        let method = Uuid::now_v7();
        let key = desk.key_for(method, 2000);
        assert_eq!(desk.key_for(method, 2000), key);
        assert_ne!(desk.key_for(method, 1500), key);
    }
}
