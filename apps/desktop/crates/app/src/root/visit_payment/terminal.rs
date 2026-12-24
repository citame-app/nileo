//! One charge on a connected terminal for every receipt of a visit. The server records each part
//! once the device confirms; the desk sends the reviewed balance and looks for the answer.
use super::*;
use sob_core::billing::counter::{TerminalAction, TerminalCharge, TerminalStatus};
use sob_core::sync::TransportError;
use std::time::Duration;

const LOOK_EVERY: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct VisitTerminal {
    charge: Option<TerminalCharge>,
    /// The request whose answer was lost, so sending it again cannot charge twice.
    unconfirmed: Option<(Uuid, String, Uuid)>,
    /// The loop that waits for the device; a newer one replaces it.
    following: Option<Arc<()>>,
    pub(super) busy: bool,
    error: Option<String>,
    /// What the terminal has just collected, shown above the balances reloaded after it.
    collected: Option<u32>,
}

impl VisitTerminal {
    pub(super) fn waiting(&self) -> bool {
        self.charge
            .as_ref()
            .is_some_and(|charge| charge.status == TerminalStatus::Waiting)
    }

    fn follows(&self, token: &Arc<()>) -> bool {
        self.following
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, token))
    }

    fn key_for(&mut self, method: Uuid, review: &str) -> Uuid {
        match &self.unconfirmed {
            Some((sent, token, key)) if *sent == method && token == review => *key,
            _ => {
                let key = Uuid::now_v7();
                self.unconfirmed = Some((method, review.to_owned(), key));
                key
            }
        }
    }
}

impl Root {
    fn visit_panel_mut(&mut self) -> Option<&mut Panel> {
        match &mut self.overlay {
            Overlay::Details(details) => details.visit_payment.as_mut(),
            _ => None,
        }
    }

    /// Picks up a charge that was still on the device when the visit was opened.
    pub(super) fn look_up_visit_terminal(&mut self, cx: &mut Context<Self>) {
        if self.counter_setup.has_terminal() {
            self.follow_visit_terminal(Duration::ZERO, cx);
        }
    }

    fn follow_visit_terminal(&mut self, first: Duration, cx: &mut Context<Self>) {
        let session = self.svc.session.clone();
        let Some(panel) = self.visit_panel_mut() else {
            return;
        };
        let known = panel
            .terminal
            .charge
            .as_ref()
            .map(|charge| charge.checkout_id);
        let State::Ready(review) = &panel.state else {
            return;
        };
        let Some(receipt) = known.or_else(|| review.first_payable()) else {
            return;
        };
        let token = Arc::new(());
        panel.terminal.following = Some(token.clone());
        cx.spawn(async move |root, cx| {
            let mut pause = first;
            loop {
                if !pause.is_zero() {
                    cx.background_executor().timer(pause).await;
                }
                pause = LOOK_EVERY;
                let Ok(Some(transport)) = root.update(cx, |root, _| {
                    let current = Arc::ptr_eq(&session, &root.svc.session)
                        && root
                            .visit_panel_mut()
                            .is_some_and(|panel| panel.terminal.follows(&token));
                    root.svc.transport().filter(|_| current)
                }) else {
                    return;
                };
                let answer = cx
                    .background_executor()
                    .spawn(async move { transport.terminal_charge(receipt) })
                    .await;
                let keep = root.update(cx, |root, cx| {
                    let Some(panel) = root
                        .visit_panel_mut()
                        .filter(|panel| panel.terminal.follows(&token))
                    else {
                        return false;
                    };
                    match answer {
                        Ok(Some(charge)) if panel.concerns(&charge) => {
                            root.apply_visit_terminal(charge, cx);
                        }
                        Ok(_) => {}
                        Err(TransportError::Unauthorized | TransportError::Forbidden(_)) => {
                            panel.terminal.following = None;
                            return false;
                        }
                        // Offline for a moment: the device goes on, so keep looking.
                        Err(_) => {}
                    }
                    root.visit_panel_mut()
                        .is_some_and(|panel| panel.terminal.waiting())
                });
                if !matches!(keep, Ok(true)) {
                    return;
                }
            }
        })
        .detach();
    }

    pub(super) fn apply_visit_terminal(&mut self, charge: TerminalCharge, cx: &mut Context<Self>) {
        let Some(panel) = self.visit_panel_mut() else {
            return;
        };
        if charge.status == TerminalStatus::Approved {
            let amount = charge.amount_cents;
            self.svc.wake(Wake::Manual);
            // The balances have changed: show them again, below what has been collected.
            self.open_visit_payment(cx);
            if let Some(panel) = self.visit_panel_mut() {
                panel.terminal.collected = Some(amount);
            }
        } else {
            panel.terminal.charge = Some(charge);
        }
        cx.notify();
    }

    pub(super) fn send_visit_to_terminal(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        let choices = self.counter_setup.choices();
        let Overlay::Details(details) = &mut self.overlay else {
            return;
        };
        if !authorized(details) {
            return;
        }
        let anchor = details.id.clone();
        let Some(panel) = &mut details.visit_payment else {
            return;
        };
        let method = panel
            .choice(&choices)
            .filter(|choice| choice.terminal)
            .and_then(|choice| choice.id);
        let State::Ready(review) = &panel.state else {
            return;
        };
        let Some((method, reviewed)) = method.zip(review.review_token().map(str::to_owned)) else {
            return;
        };
        if panel.terminal.busy || panel.terminal.waiting() {
            return;
        }
        let ids = review
            .appointments
            .iter()
            .map(|part| part.appointment_id.to_string())
            .collect::<Vec<_>>();
        if has_pending_changes(&self.svc.store, &ids) {
            panel.state = State::Failed(Key::VisitPaymentSync);
            cx.notify();
            return;
        }
        let key = panel.terminal.key_for(method, &reviewed);
        panel.terminal.busy = true;
        panel.terminal.error = None;
        panel.terminal.charge = None;
        panel.terminal.collected = None;
        let locale = self.locale;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(
                    async move { transport.charge_visit_terminal(&anchor, method, &reviewed, key) },
                )
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let unconfirmed = root.t(Key::CheckoutTerminalUnconfirmed).to_owned();
                let Some(panel) = root.visit_panel_mut().filter(|panel| {
                    panel
                        .terminal
                        .unconfirmed
                        .as_ref()
                        .is_some_and(|(_, _, sent)| *sent == key)
                }) else {
                    return;
                };
                panel.terminal.busy = false;
                match result {
                    Ok(charge) => {
                        panel.terminal.unconfirmed = None;
                        let waiting = charge.status == TerminalStatus::Waiting;
                        root.apply_visit_terminal(charge, cx);
                        if waiting {
                            root.follow_visit_terminal(LOOK_EVERY, cx);
                        }
                    }
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        panel.terminal.unconfirmed = None;
                        panel.terminal.error =
                            Some(sob_core::server_text::reason(locale, &message));
                    }
                    Err(_) => {
                        // The device may already have it: look before offering to send again.
                        panel.terminal.error = Some(unconfirmed);
                        root.follow_visit_terminal(Duration::ZERO, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn settle_visit_terminal(&mut self, action: TerminalAction, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let locale = self.locale;
        let Some(panel) = self.visit_panel_mut().filter(|panel| !panel.terminal.busy) else {
            return;
        };
        let Some(charge) = panel.terminal.charge.clone() else {
            return;
        };
        panel.terminal.busy = true;
        panel.terminal.error = None;
        cx.notify();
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
                let Some(panel) = root.visit_panel_mut().filter(|panel| {
                    panel
                        .terminal
                        .charge
                        .as_ref()
                        .is_some_and(|charge| charge.id == id)
                }) else {
                    return;
                };
                panel.terminal.busy = false;
                match result {
                    Ok(charge) => root.apply_visit_terminal(charge, cx),
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        panel.terminal.error =
                            Some(sob_core::server_text::reason(locale, &message));
                        // It may have answered meanwhile.
                        root.follow_visit_terminal(Duration::ZERO, cx);
                    }
                    Err(_) => panel.terminal.error = Some(unconfirmed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_visit_collected(&self, panel: &Panel) -> Option<gpui::Div> {
        let amount = self.amount_label(i64::from(panel.terminal.collected?), "EUR");
        Some(
            div()
                .debug_selector(|| "visit-terminal-collected".to_owned())
                .text_color(theme::online())
                .font_weight(FontWeight::SEMIBOLD)
                .child(format!("{} · {amount}", self.t(Key::VisitPaymentRecorded))),
        )
    }

    /// The charge on the device, or how the last one ended.
    pub(super) fn render_visit_terminal(&self, panel: &Panel, cx: &mut Context<Self>) -> gpui::Div {
        let desk = &panel.terminal;
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when_some(desk.error.as_ref(), |view, error| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(error.clone()),
                )
            })
            .when_some(desk.charge.as_ref(), |view, charge| {
                if desk.waiting() {
                    view.child(self.terminal_waiting_view(
                        charge.amount_cents,
                        Self::settle_visit_terminal,
                        cx,
                    ))
                } else {
                    view.children(self.terminal_outcome_view(
                        charge,
                        true,
                        desk.busy,
                        Self::settle_visit_terminal,
                        cx,
                    ))
                }
            })
    }
}

impl Panel {
    /// An old, finished charge says nothing about this visit; one still open, or collected
    /// without reaching the receipts, does.
    fn concerns(&self, charge: &TerminalCharge) -> bool {
        self.terminal
            .charge
            .as_ref()
            .is_some_and(|known| known.id == charge.id)
            || (charge.visit_appointment_id.is_some()
                && matches!(
                    charge.status,
                    TerminalStatus::Waiting | TerminalStatus::Unrecorded
                ))
    }
}
