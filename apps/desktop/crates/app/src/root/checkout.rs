use super::*;
use sob_core::billing::counter::CounterChoice;
use sob_core::billing::{
    AppointmentCheckout, CheckoutFinalPrice, PaymentAttempt, PaymentAttention, ReceiptTender,
    normalize_gift_card_code, parse_reviewed_amount,
};
use sob_core::sync::TransportError;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use uuid::Uuid;

/// Whether prefilled amounts use a decimal comma (Spanish) rather than a point (English). Set once
/// from the interface language; the parser accepts both either way.
static DECIMAL_COMMA: AtomicBool = AtomicBool::new(false);

pub(super) fn use_decimal_comma(locale: Locale) {
    DECIMAL_COMMA.store(locale == Locale::Es, Ordering::Relaxed);
}

mod cloud;
mod invoices;
mod passes;
mod print;
mod receipt_actions;
mod reconciliation;
mod refunds;
mod rewards;
mod stock_return;
mod terminal;

pub(super) use receipt_actions::{choice_label, method_name};

enum DetailCheckoutSource {
    Start(Option<ExternalBalance>),
    Existing(Uuid),
    Deposit(Uuid),
}

pub(super) enum CheckoutReview {
    Loading(Arc<()>),
    Failed,
    Receipt(Box<ReceiptForm>),
}

impl CheckoutReview {
    pub(super) fn from_receipt(
        receipt: AppointmentCheckout,
        observed_revision: i64,
        cx: &mut Context<Root>,
    ) -> Self {
        // Reopened while a terminal was charging: pick its answer up again.
        let root = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = root.update(cx, |root, cx| root.look_up_terminal(cx));
        });
        let value = amount_entry(receipt.collectible_cents());
        let amount = cx.new(|cx| {
            let mut field = TextField::new("EUR", false, cx);
            field.set_text(&value, cx);
            field
        });
        let amount_changed = cx.observe(&amount, |_, _, cx| cx.notify());
        let gift_code = cx.new(|cx| TextField::new("SOB-…", true, cx));
        let gift_code_changed = cx.observe(&gift_code, |_, _, cx| cx.notify());
        let tendered = cx.new(|cx| TextField::new("", false, cx));
        let tendered_changed = cx.observe(&tendered, |_, _, cx| cx.notify());
        Self::Receipt(Box::new(ReceiptForm {
            tendered,
            _tendered_changed: tendered_changed,
            price_fields: ReceiptForm::price_fields(&receipt, cx),
            receipt: Arc::new(receipt),
            selected: None,
            request: None,
            pass_picker: None,
            refund: None,
            reward_editor: None,
            reconciliation: None,
            bank_outcome_changed: false,
            stock_return: None,
            stock_return_notice: None,
            confirming_void: false,
            amount,
            print_opening: None,
            counter: None,
            email: None,
            assign: None,
            cloud_opening: None,
            invoices: invoices::InvoiceDesk::default(),
            gift_code,
            _gift_code_changed: gift_code_changed,
            _amount_changed: amount_changed,
            busy: false,
            refreshing: false,
            observed_revision,
            error: None,
            terminal: Default::default(),
        }))
    }

    pub(super) fn show_error(&mut self, message: String) {
        if let Self::Receipt(form) = self {
            form.error = Some(message);
        }
    }

    pub(super) fn can_go_back(&self) -> bool {
        !matches!(self, Self::Receipt(form) if form.busy
            || form.request.is_some()
            || form.reward_editor.is_some()
            || form.refund.as_ref().is_some_and(|editor| editor.has_attempt()))
    }
}

pub(super) struct ReceiptForm {
    receipt: Arc<AppointmentCheckout>,
    selected: Option<ReceiptTender>,
    /// The counter method behind a cash, card or other selection.
    counter: Option<CounterChoice>,
    email: Option<receipt_actions::EmailEditor>,
    assign: Option<receipt_actions::AssignEditor>,
    request: Option<PaymentAttempt>,
    pass_picker: Option<passes::PassPicker>,
    amount: Entity<TextField>,
    print_opening: Option<Arc<()>>,
    cloud_opening: Option<Arc<()>>,
    invoices: invoices::InvoiceDesk,
    gift_code: Entity<TextField>,
    _gift_code_changed: Subscription,
    _amount_changed: Subscription,
    /// Cash the client handed over, only to show the change; it is never recorded.
    tendered: Entity<TextField>,
    _tendered_changed: Subscription,
    price_fields: Vec<PriceField>,
    refund: Option<refunds::RefundEditor>,
    reward_editor: Option<rewards::Editor>,
    reconciliation: Option<reconciliation::BankTransactionReview>,
    bank_outcome_changed: bool,
    stock_return: Option<stock_return::ReturnEditor>,
    stock_return_notice: Option<Key>,
    confirming_void: bool,
    busy: bool,
    refreshing: bool,
    observed_revision: i64,
    error: Option<String>,
    terminal: terminal::TerminalDesk,
}

struct PriceField {
    id: Uuid,
    editor: Entity<TextField>,
    _changed: Subscription,
}

fn tender_label(method: ReceiptTender) -> Key {
    match method {
        ReceiptTender::Cash => Key::CheckoutCash,
        ReceiptTender::ExternalCard => Key::CheckoutExternalCard,
        ReceiptTender::ExternalOther => Key::CheckoutOtherMethod,
        ReceiptTender::OnlineCard => Key::SalesBankCard,
        ReceiptTender::OnlineBizum => Key::SalesBizum,
        ReceiptTender::GiftCard => Key::SalesGiftCard,
        ReceiptTender::Package => Key::SalesPackage,
        ReceiptTender::Membership => Key::SalesMembership,
    }
}

impl Root {
    pub(super) fn can_open_appointment_checkout(&self, appointment: &Appointment) -> bool {
        let restricted_in_unpaid = matches!(&self.overlay, Overlay::Details(details)
            if matches!(details.return_to.as_ref(), Some(AppointmentReturn::Unpaid(desk))
                if desk.receipt_restricted_for(&appointment.id)));
        !restricted_in_unpaid
            && self.status.connectivity == Connectivity::Online
            && self
                .svc
                .current_session()
                .is_some_and(|session| matches!(session.role.as_str(), "owner" | "staff"))
            && appointment.status != AppointmentStatus::Cancelled
            && !appointment.externally_settled
            && (appointment.external_balance.is_some()
                || appointment.billing_review_reasons.is_empty())
            && !appointment.services.is_empty()
            && appointment
                .services
                .iter()
                .all(|line| line.currency == "EUR" && !line.source_unpriced)
    }

    pub(super) fn open_appointment_checkout(&mut self, cx: &mut Context<Self>) {
        self.load_appointment_checkout(None, cx);
    }

    pub(super) fn load_appointment_checkout(
        &mut self,
        receipt: Option<Uuid>,
        cx: &mut Context<Self>,
    ) {
        let Overlay::Details(details) = &mut self.overlay else {
            return;
        };
        let id = details.id.clone();
        if details.checkout.is_some()
            || !self
                .svc
                .store
                .outbox(usize::MAX)
                .is_ok_and(|edits| edits.iter().all(|edit| edit.entity_id != id))
        {
            return;
        }
        let Ok(Some(appointment)) = self.svc.store.appointment(&id) else {
            return;
        };
        if !self.can_open_appointment_checkout(&appointment) {
            return;
        }
        let source = receipt.map_or(
            DetailCheckoutSource::Start(appointment.external_balance),
            DetailCheckoutSource::Existing,
        );
        self.load_details_checkout(id, source, cx);
    }

    pub(super) fn ready_deposit_receipt(&self) -> Option<Uuid> {
        let Overlay::Details(details) = &self.overlay else {
            return None;
        };
        if self.status.connectivity != Connectivity::Online || details.checkout.is_some() {
            return None;
        }
        if !matches!(
            details.annotations,
            Some(annotations::Annotations::Ready(_))
        ) {
            return None;
        }
        let appointment = calendar::effective_appointment(&self.svc.store, &details.id)
            .ok()
            .flatten();
        let protection = details.deposit_view(appointment.as_ref())?.private?;
        if protection.receipt_restricted {
            return None;
        }
        protection.checkout_id
    }

    pub(super) fn open_deposit_receipt(&mut self, cx: &mut Context<Self>) {
        if let Some(receipt) = self.ready_deposit_receipt()
            && let Overlay::Details(details) = &self.overlay
        {
            self.load_details_checkout(
                details.id.clone(),
                DetailCheckoutSource::Deposit(receipt),
                cx,
            );
        }
    }

    pub(super) fn open_visit_receipt(
        &mut self,
        appointment: Uuid,
        receipt: Uuid,
        cx: &mut Context<Self>,
    ) {
        self.load_details_checkout(
            appointment.to_string(),
            DetailCheckoutSource::Existing(receipt),
            cx,
        );
    }

    fn load_details_checkout(
        &mut self,
        id: String,
        source: DetailCheckoutSource,
        cx: &mut Context<Self>,
    ) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let observed_revision = self
            .svc
            .store
            .live_view_revision("commerce")
            .unwrap_or_default();
        let token = Arc::new(());
        let session = self.svc.session.clone();
        self.refresh_counter_setup(cx);
        if let Overlay::Details(details) = &mut self.overlay {
            details.checkout = Some(CheckoutReview::Loading(token.clone()));
            details.checkout_access = Some(DetailsCheckoutAccess {
                scope: self.time_off_scope.clone(),
                deposit: matches!(source, DetailCheckoutSource::Deposit(_)),
            });
        }
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx.background_executor()
                .spawn(async move {
                    match source {
                        DetailCheckoutSource::Existing(receipt_id) | DetailCheckoutSource::Deposit(receipt_id) => {
                            let receipt = transport.open_saved_checkout(receipt_id)?;
                            if receipt.appointment_id.as_deref() != Some(id.as_str()) {
                                return Err(sob_core::sync::TransportError::Server("Unexpected appointment on receipt".into()));
                            }
                            Ok(receipt)
                        }
                        DetailCheckoutSource::Start(balance) => transport.open_appointment_checkout(&id, balance),
                    }
                })
                .await;
            let _ = this.update(cx, |this, cx| {
                if !Arc::ptr_eq(&session, &this.svc.session) || this.svc.current_session().is_none() {
                    return;
                }
                let Overlay::Details(details) = &mut this.overlay else { return };
                if !matches!(&details.checkout, Some(CheckoutReview::Loading(current)) if Arc::ptr_eq(current, &token)) {
                    return;
                }
                details.checkout = Some(match result {
                    Ok(receipt) => CheckoutReview::from_receipt(receipt, observed_revision, cx),
                    Err(_) => CheckoutReview::Failed,
                });
                cx.notify();
            });
        }).detach();
    }

    pub(super) fn refresh_checkout_if_changed(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let revision = self
            .svc
            .store
            .live_view_revision("commerce")
            .unwrap_or_default();
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        if form.busy
            || form.refreshing
            || form.stock_return.is_some()
            || form.request.is_some()
            || form
                .reward_editor
                .as_ref()
                .is_some_and(rewards::Editor::uncertain)
            || form
                .refund
                .as_ref()
                .is_some_and(|editor| editor.has_attempt())
            || form.observed_revision == revision
        {
            return;
        }
        form.refreshing = true;
        form.observed_revision = revision;
        let previous = form.receipt.clone();
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let receipt = previous.clone();
            let result = cx
                .background_executor()
                .spawn(async move { transport.refresh_checkout(&receipt) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                    return;
                };
                if !Arc::ptr_eq(&form.receipt, &previous) {
                    return;
                }
                form.refreshing = false;
                match result {
                    Ok(receipt) => {
                        // Follow the new balance only while the operator kept the suggestion.
                        let suggested = previous.collectible_cents();
                        if parse_reviewed_amount(form.amount.read(cx).text()) == Some(suggested) {
                            form.amount.update(cx, |field, cx| {
                                field.set_text(&amount_entry(receipt.collectible_cents()), cx)
                            });
                        }
                        form.replace_receipt(receipt, cx);
                        form.error = None;
                        if let Some(review) = &mut form.reconciliation {
                            review.needs_refresh = false;
                        }
                    }
                    Err(_) if form.reconciliation.is_some() => {
                        if let Some(review) = &mut form.reconciliation {
                            review.needs_refresh = true;
                        }
                    }
                    Err(_) => {
                        // Avoid collecting against a balance we could not verify.
                        if let Some(review) = root.checkout_review_mut() {
                            *review = CheckoutReview::Failed;
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn record_checkout_payment(
        &mut self,
        pass_attempt: Option<PaymentAttempt>,
        cx: &mut Context<Self>,
    ) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let generation = self.svc.store.verified_reviewed_generation().ok();
        let review_bank = self.t(Key::CheckoutBankReviewAgain).to_owned();
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        let collectible = form.receipt.collectible_cents();
        if form.busy
            || form.refreshing
            || form.refund.is_some()
            || form.reconciliation.is_some()
            || form.stock_return.is_some()
            || form.confirming_void
            || form.reward_editor.is_some()
            || form.terminal.waiting()
            || collectible == 0
        {
            return;
        }
        if form.request.is_none() {
            form.request = if let Some(attempt) = pass_attempt {
                form.pass_picker = None;
                Some(attempt)
            } else {
                let Some((selected, amount)) = form.selected.zip(form.reviewed_amount(cx)) else {
                    return;
                };
                if selected.is_bank() {
                    generation.as_deref().and_then(|generation| {
                        PaymentAttempt::for_bank(selected, amount, &form.receipt, generation)
                    })
                } else if selected == ReceiptTender::GiftCard {
                    PaymentAttempt::with_gift_card(amount, form.gift_code.read(cx).text())
                } else if let Some(choice) = form
                    .counter
                    .as_ref()
                    .filter(|choice| choice.tender == selected)
                {
                    Some(PaymentAttempt::for_counter(choice, amount))
                } else {
                    Some(PaymentAttempt::new(selected, amount))
                }
            };
        }
        let Some(request) = form.request.clone() else {
            if form.selected.is_some_and(ReceiptTender::is_bank) {
                form.error = Some(review_bank);
                cx.notify();
            }
            return;
        };
        if !request.bank_review_is_current(&form.receipt, generation.as_deref()) {
            form.request = None;
            form.error = Some(review_bank);
            cx.notify();
            return;
        }
        form.busy = true;
        form.error = None;
        let receipt = form.receipt.clone();
        let session = self.svc.session.clone();
        cx.notify();

        let submitted = request.clone();
        let locale = self.locale;
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    transport.record_checkout_payment_with_handoff(&receipt, &submitted)
                })
                .await;
            let _ = this.update(cx, |this, cx| {
                if !Arc::ptr_eq(&session, &this.svc.session) || this.svc.current_session().is_none()
                {
                    return;
                }
                if result.is_ok() {
                    this.svc.wake(Wake::Manual);
                }
                let fallback = this.t(Key::CheckoutNotConfirmed);
                let bank_review = this.t(Key::CheckoutBankReviewAgain);
                let Some(CheckoutReview::Receipt(form)) = this.checkout_review_mut() else {
                    return;
                };
                if form.request.as_ref() != Some(&request) {
                    return;
                }
                form.busy = false;
                let mut open_bank = None;
                match result {
                    Ok((receipt, handoff)) => {
                        open_bank = handoff;
                        form.amount.update(cx, |field, cx| {
                            field.set_text(&amount_entry(receipt.collectible_cents()), cx);
                        });
                        form.replace_receipt(receipt, cx);
                        form.selected = None;
                        form.request = None;
                        form.gift_code
                            .update(cx, |field, cx| field.set_text("", cx));
                    }
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        form.request = None;
                        form.error = Some(sob_core::server_text::reason(locale, &message));
                    }
                    Err(TransportError::ReplicaGenerationChanged) if request.tender().is_bank() => {
                        form.request = None;
                        form.error = Some(bank_review.into());
                    }
                    Err(_) => form.error = Some(fallback.to_owned()),
                }
                if let Some(payment) = open_bank {
                    this.open_cloud_receipt_for(Some(payment), cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn finalize_checkout_prices(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        if form.busy
            || form.refreshing
            || form.request.is_some()
            || form.refund.is_some()
            || form.stock_return.is_some()
            || form.confirming_void
            || form.reward_editor.is_some()
        {
            return;
        }
        let Some(prices) = form.reviewed_prices(cx) else {
            return;
        };
        let previous = form.receipt.clone();
        let receipt = previous.clone();
        form.busy = true;
        form.error = None;
        cx.notify();
        let locale = self.locale;
        cx.spawn(async move |root, cx| {
            let (result, refreshed) = cx
                .background_executor()
                .spawn(async move {
                    let result = transport.finalize_checkout_prices(&receipt, &prices);
                    let refreshed = if result.is_err() {
                        transport.refresh_checkout(&receipt).ok()
                    } else {
                        None
                    };
                    (result, refreshed)
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) || root.svc.current_session().is_none()
                {
                    return;
                }
                if result.is_ok() {
                    root.svc.wake(Wake::Manual);
                }
                let fallback = root.t(Key::CheckoutPricesNotConfirmed);
                let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                    return;
                };
                if !Arc::ptr_eq(&form.receipt, &previous) {
                    return;
                }
                form.busy = false;
                match result {
                    Ok(receipt) => {
                        form.amount.update(cx, |field, cx| {
                            field.set_text(&amount_entry(receipt.collectible_cents()), cx);
                        });
                        form.replace_receipt(receipt, cx);
                        form.selected = None;
                    }
                    Err(error) => {
                        let Some(receipt) = refreshed else {
                            if let Some(review) = root.checkout_review_mut() {
                                *review = CheckoutReview::Failed;
                            }
                            cx.notify();
                            return;
                        };
                        form.amount.update(cx, |field, cx| {
                            field.set_text(&amount_entry(receipt.collectible_cents()), cx);
                        });
                        form.replace_receipt(receipt, cx);
                        form.selected = None;
                        form.error = Some(match error {
                            TransportError::BadRequest(message) => {
                                sob_core::server_text::reason(locale, &message)
                            }
                            _ => fallback.to_owned(),
                        });
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn checkout_review_mut(&mut self) -> Option<&mut CheckoutReview> {
        Self::checkout_review_in(&mut self.overlay)
    }

    fn checkout_review_in(overlay: &mut Overlay) -> Option<&mut CheckoutReview> {
        match overlay {
            Overlay::Details(details) => details.checkout.as_mut(),
            Overlay::WalkInReceipt(review) => Some(review),
            Overlay::GiftCards(desk) => desk.receipt.as_mut(),
            _ => overlay.sales_history_mut()?.receipt.as_mut(),
        }
    }

    pub(super) fn render_checkout(
        &self,
        review: &CheckoutReview,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let history = self.overlay.sales_history().is_some();
        let deposit_receipt = matches!(&self.overlay, Overlay::Details(details)
            if details.checkout_access.as_ref().is_some_and(|access| access.deposit));
        let body = div().flex().flex_col().gap_3().child(
            div()
                .text_lg()
                .font_weight(FontWeight::BOLD)
                .child(self.t(if deposit_receipt {
                    Key::DepositReceipt
                } else if history
                    || matches!(
                        self.overlay,
                        Overlay::WalkInReceipt(_) | Overlay::GiftCards(_)
                    )
                {
                    Key::SaleCreateReceipt
                } else {
                    Key::OpenAppointmentCheckout
                })),
        );
        let body = match review {
            _ if deposit_receipt && self.status.connectivity != Connectivity::Online => body.child(
                div()
                    .debug_selector(|| "deposit-receipt-offline".to_owned())
                    .child(self.t(Key::DepositReceiptOffline)),
            ),
            CheckoutReview::Loading(_) => body.child(self.t(Key::CheckoutLoading)),
            CheckoutReview::Failed => body.child(self.t(Key::CheckoutUnavailable)),
            CheckoutReview::Receipt(form) if form.reward_editor.is_some() => {
                body.child(self.render_reward_editor(form, cx))
            }
            CheckoutReview::Receipt(form) => {
                let receipt = &form.receipt;
                let due = self.amount_label(i64::from(receipt.balance_cents), &receipt.currency);
                let collectible = receipt.collectible_cents();
                let money = |cents: i64| self.amount_label(cents, &receipt.currency);
                let body = body
                    .children(
                        (receipt.status == "open")
                            .then(|| receipt.client())
                            .flatten()
                            .and_then(|client| {
                                self.render_care_warning(
                                    &client.to_string(),
                                    "checkout-care-warning",
                                )
                            }),
                    )
                    .child(self.render_receipt_lines(form, cx))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(amount_row(
                                self.t(Key::CheckoutTotal),
                                money(i64::from(receipt.total_cents)),
                            ))
                            .when_some(receipt.external_balance, |view, balance| {
                                view.child(amount_row(
                                    self.t(Key::CheckoutBooksyPaid),
                                    money(i64::from(balance.paid_in_booksy_cents)),
                                ))
                            })
                            .when(receipt.paid_cents > 0, |view| {
                                view.child(amount_row(
                                    self.t(Key::CheckoutPaidInCitame),
                                    money(receipt.paid_cents as i64),
                                ))
                            })
                            .when(receipt.discount_cents > 0, |view| {
                                view.child(amount_row(
                                    self.t(Key::CheckoutDiscount),
                                    money(i64::from(receipt.discount_cents)),
                                ))
                            })
                            .child(
                                amount_row(self.t(Key::CheckoutDue), due)
                                    .text_lg()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(theme::text()),
                            ),
                    )
                    .when(receipt.overpaid_cents > 0, |view| {
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(format!(
                                    "{} · {}",
                                    self.t(Key::CheckoutOverpaid),
                                    self.amount_label(
                                        receipt.overpaid_cents.min(i64::MAX as u64) as i64,
                                        &receipt.currency
                                    )
                                )),
                        )
                    })
                    .when_some(receipt.payment_attention(), |view, attention| {
                        let key = match attention {
                            PaymentAttention::Pending => Key::CheckoutPaymentPending,
                            PaymentAttention::Reconciliation => Key::CheckoutPaymentReview,
                        };
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(key)),
                        )
                    })
                    .when_some(form.error.as_ref(), |view, message| {
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(message.clone()),
                        )
                        .when(
                            *message
                                == sob_core::server_text::reason(
                                    self.locale,
                                    sob_core::server_text::REGISTER_CLOSED,
                                ),
                            |view| {
                                view.child(
                                    self.button(
                                        "checkout-open-register",
                                        self.t(Key::CashOpen),
                                        Kind::Ghost,
                                        cx.listener(|this, _, _, cx| this.load_register(cx)),
                                    )
                                    .self_start(),
                                )
                            },
                        )
                    });
                let body = body.when(form.bank_outcome_changed, |view| {
                    view.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(Key::CheckoutBankOutcomeChanged)),
                    )
                });
                let body = body
                    .child(self.render_checkout_reward(form, cx))
                    .child(self.render_bank_transaction_review(form, cx));
                let reviewing_prices = form.refund.is_none()
                    && form.reconciliation.is_none()
                    && form.stock_return.is_none()
                    && !form.confirming_void
                    && receipt.can_review_prices()
                    && self.status.connectivity == Connectivity::Online
                    && !form.busy
                    && !form.refreshing
                    && !form.terminal.waiting()
                    && form.request.is_none();
                let body = body.when(reviewing_prices, |view| {
                    let fields = form.price_fields.iter().filter_map(|field| {
                        let line = receipt.lines.iter().find(|line| line.id == field.id)?;
                        Some(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .text_sm()
                                .child(line.description.clone())
                                .when(line.minimum_unit_amount_cents > 0, |view| {
                                    view.child(format!(
                                        "{}: {}",
                                        self.t(Key::CheckoutPriceMinimum),
                                        money(i64::from(line.minimum_unit_amount_cents))
                                    ))
                                })
                                .child(field.editor.clone()),
                        )
                    });
                    view.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(self.t(Key::CheckoutFinalPrices))
                            .children(fields)
                            .map(|view| {
                                if form.reviewed_prices(cx).is_some() {
                                    view.child(self.button(
                                        "checkout-final-prices",
                                        self.t(Key::CheckoutSetFinalPrices),
                                        Kind::Primary,
                                        cx.listener(|this, _, _, cx| {
                                            this.finalize_checkout_prices(cx)
                                        }),
                                    ))
                                } else {
                                    view.child(
                                        div().text_sm().child(self.t(Key::CheckoutPricesInvalid)),
                                    )
                                }
                            }),
                    )
                });
                let actions = self.render_receipt_actions(form, cx);
                let body = body.children(self.render_terminal_outcome(form, cx));
                let body = if form.refund.is_some()
                    || form.reconciliation.is_some()
                    || form.stock_return.is_some()
                    || form.confirming_void
                {
                    body
                } else if receipt.status == "paid" {
                    body.child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::online())
                            .child(self.t(Key::ReceiptPaid)),
                    )
                } else if self.status.connectivity != Connectivity::Online {
                    body.child(self.t(Key::CheckoutOffline))
                } else if form.refreshing {
                    body.child(self.t(Key::CheckoutLoading))
                } else if form.busy {
                    body.child(self.t(Key::CheckoutRecording))
                } else if form.terminal.waiting() {
                    body.child(self.render_terminal_waiting(form, cx))
                } else if collectible == 0 {
                    body.when(!reviewing_prices, |view| {
                        view.child(self.t(if form.receipt.status == "refunded" {
                            Key::ReceiptRefunded
                        } else {
                            Key::CheckoutCannotCollect
                        }))
                    })
                } else {
                    let reviewed = form.reviewed_amount(cx);
                    let needs_gift_code =
                        form.request.is_none() && form.selected == Some(ReceiptTender::GiftCard);
                    let valid_tender = !needs_gift_code
                        || normalize_gift_card_code(form.gift_code.read(cx).text()).is_some();
                    let selected = form
                        .request
                        .as_ref()
                        .map(PaymentAttempt::tender)
                        .or(form.selected);
                    body.when(collectible < receipt.balance_cents, |view| {
                        view.child(format!(
                            "{}: {}",
                            self.t(Key::CheckoutPayableNow),
                            money(i64::from(collectible))
                        ))
                    })
                    .when(form.request.is_none(), |view| {
                        let view = view
                            .child(
                                div()
                                    .text_sm()
                                    .child(self.t(Key::CheckoutAmount))
                                    .child(form.amount.clone()),
                            )
                            .child(self.render_split(collectible, reviewed, cx));
                        let counter_chips =
                            self.counter_setup.choices().into_iter().enumerate().map(
                                |(index, choice)| {
                                    let id: SharedString = match (choice.id, choice.tender) {
                                        (None, ReceiptTender::Cash) => "checkout-cash".into(),
                                        (None, _) => "checkout-card".into(),
                                        (Some(_), _) => format!("checkout-counter-{index}").into(),
                                    };
                                    let label = method_name(self, &choice);
                                    let selected = form.counter.as_ref() == Some(&choice)
                                        && form.selected == Some(choice.tender);
                                    let selector = id.to_string();
                                    self.method_tile(
                                        id,
                                        (choice.tender, choice.terminal),
                                        label,
                                        selected,
                                        cx.listener(move |this, _, _, cx| {
                                            if let Some(CheckoutReview::Receipt(form)) =
                                                this.checkout_review_mut()
                                                && form.request.is_none()
                                            {
                                                form.selected = Some(choice.tender);
                                                form.counter = Some(choice.clone());
                                                form.error = None;
                                                form.gift_code
                                                    .update(cx, |field, cx| field.set_text("", cx));
                                                cx.notify();
                                            }
                                        }),
                                    )
                                    .debug_selector(move || selector.clone())
                                },
                            );
                        view.child(self.label(Key::CheckoutMethod)).child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .children(counter_chips)
                                .children(
                                    [
                                        (ReceiptTender::OnlineCard, "checkout-online-card"),
                                        (ReceiptTender::OnlineBizum, "checkout-bizum"),
                                        (ReceiptTender::GiftCard, "checkout-gift"),
                                    ]
                                    .into_iter()
                                    .filter(|(tender, _)| match tender {
                                        ReceiptTender::GiftCard => receipt.allows_gift_card(),
                                        tender if tender.is_bank() => {
                                            receipt.bank_generation(*tender).is_some()
                                        }
                                        _ => true,
                                    })
                                    .map(|(tender, id)| {
                                        self.method_tile(
                                            id,
                                            (tender, false),
                                            self.t(tender_label(tender)),
                                            form.selected == Some(tender),
                                            cx.listener(move |this, _, _, cx| {
                                                if let Some(CheckoutReview::Receipt(form)) =
                                                    this.checkout_review_mut()
                                                    && form.request.is_none()
                                                {
                                                    form.selected = Some(tender);
                                                    form.counter = None;
                                                    form.error = None;
                                                    if tender != ReceiptTender::GiftCard {
                                                        form.gift_code.update(cx, |field, cx| {
                                                            field.set_text("", cx)
                                                        });
                                                    }
                                                    cx.notify();
                                                }
                                            }),
                                        )
                                    }),
                                ),
                        )
                    })
                    .when(
                        form.request.is_none()
                            && form.selected == Some(ReceiptTender::Cash)
                            && form.connected_terminal().is_none(),
                        |view| {
                            let tendered = parse_reviewed_amount(form.tendered.read(cx).text());
                            let change = tendered
                                .zip(reviewed)
                                .map(|(given, charged)| i64::from(given) - i64::from(charged));
                            view.child(self.label(Key::CheckoutTendered))
                                .child(form.tendered.clone())
                                .when_some(change, |view, change| {
                                    view.child(if change >= 0 {
                                        div()
                                            .debug_selector(|| "checkout-change".to_owned())
                                            .text_lg()
                                            .font_weight(FontWeight::BOLD)
                                            .child(i18n::fill(
                                                self.t(Key::CheckoutChange),
                                                &[("amount", &money(change))],
                                            ))
                                    } else {
                                        div()
                                            .text_sm()
                                            .text_color(theme::conflict_fg())
                                            .child(self.t(Key::CheckoutTenderedShort))
                                    })
                                })
                        },
                    )
                    .when(needs_gift_code, |view| {
                        view.child(self.label(Key::CheckoutGiftCode))
                            .child(form.gift_code.clone())
                            .when(
                                !valid_tender && !form.gift_code.read(cx).text().is_empty(),
                                |view| {
                                    view.child(
                                        div().text_sm().child(self.t(Key::CheckoutGiftCodeInvalid)),
                                    )
                                },
                            )
                    })
                    .when(form.request.is_none() && receipt.allows_pass(), |view| {
                        view.child(self.render_pass_picker(form, cx))
                    })
                    .when(reviewed.is_none(), |view| {
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(Key::CheckoutAmountInvalid)),
                        )
                    })
                    .when_some(
                        reviewed.filter(|_| form.connected_terminal().is_some()),
                        |view, amount| {
                            view.child(self.render_terminal_send(&money(i64::from(amount)), cx))
                        },
                    )
                    .when_some(
                        selected.zip(
                            reviewed
                                .filter(|_| valid_tender && form.connected_terminal().is_none()),
                        ),
                        |view, (method, amount)| {
                            view.child(self.button(
                                "checkout-confirm",
                                format!(
                                    "{} · {} · {}",
                                    self.t(if method.is_bank() {
                                        Key::CheckoutPrepareBank
                                    } else {
                                        Key::ConfirmCheckoutPayment
                                    }),
                                    form.counter
                                        .as_ref()
                                        .filter(|choice| {
                                            choice.tender == method
                                                && form.request.as_ref().is_none_or(|request| {
                                                    request.counter_method() == choice.id
                                                })
                                        })
                                        .map_or_else(
                                            || self.t(tender_label(method)).to_owned(),
                                            |choice| choice_label(self, choice)
                                        ),
                                    money(i64::from(amount))
                                ),
                                Kind::Primary,
                                cx.listener(|this, _, _, cx| {
                                    this.record_checkout_payment(None, cx)
                                }),
                            ))
                        },
                    )
                };
                body.child(actions)
            }
        };
        let scrollable = div().id("checkout-keyboard").tab_group().child(
            div()
                .id("checkout-content")
                .min_h_0()
                .max_h((self.modal_viewport.height - px(132.)).clamp(px(200.), px(620.)))
                .overflow_y_scroll()
                .child(body),
        );
        // An open refund has its own way back.
        let refunding = matches!(review, CheckoutReview::Receipt(form) if form.refund.is_some());
        self.modal(
            div().child(scrollable.when(review.can_go_back() && !refunding, |view| {
                view.child(
                    div()
                        .flex()
                        .justify_end()
                        .pt_3()
                        .child(self.checkout_keyboard_button(
                            "back-from-checkout",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|this, _, _, cx| this.dismiss_overlay(cx)),
                        )),
                )
            })),
        )
    }

    /// What is charged, who is credited with it and the booked price when it was changed.
    fn render_receipt_lines(&self, form: &ReceiptForm, cx: &mut Context<Self>) -> gpui::Div {
        let receipt = &form.receipt;
        let money = |cents: u32| self.amount_label(i64::from(cents), &receipt.currency);
        div()
            .flex()
            .flex_col()
            .gap_2()
            .children(receipt.lines.iter().map(|line| {
                let professional = line
                    .staff_id
                    .or(receipt.staff_id)
                    .map(|id| id.to_string())
                    .and_then(|id| self.staff.iter().find(|member| member.id == id))
                    .map(|member| member.display_name.clone())
                    .or_else(|| {
                        self.can_assign_line(form, line)
                            .then(|| self.t(Key::AssignmentUnassigned).to_owned())
                    });
                let before = line.adjusted_from_cents.map(|cents| {
                    i18n::fill(
                        self.t(Key::CheckoutPriceBefore),
                        &[("amount", &money(cents))],
                    )
                });
                let detail = [professional, before]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" · ");
                let row = div()
                    .debug_selector(|| "receipt-line".to_owned())
                    .flex()
                    .justify_between()
                    .gap_4()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(if line.quantity == 1 {
                                line.description.clone()
                            } else {
                                format!("{} × {}", line.quantity, line.description)
                            })
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_2()
                                    .when(!detail.is_empty(), |view| {
                                        view.child(
                                            div()
                                                .text_sm()
                                                .text_color(theme::muted())
                                                .child(detail),
                                        )
                                    })
                                    .when(self.can_assign_line(form, line), |view| {
                                        view.child(self.render_line_change(form, line.id, cx))
                                    }),
                            ),
                    )
                    .when(!line.price_pending, |row| {
                        row.child(div().flex_none().child(self.amount_label(
                            i64::from(line.unit_amount_cents) * i64::from(line.quantity),
                            &receipt.currency,
                        )))
                    });
                div().child(row).children(
                    self.can_assign_line(form, line)
                        .then(|| self.render_line_picker(form, line, cx))
                        .flatten(),
                )
            }))
    }

    /// Equal parts of the balance, each to charge with its own method or to another person.
    fn render_split(
        &self,
        collectible: u32,
        entered: Option<u32>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        // The first part takes the odd cent, so the last one is never the larger.
        let chips = (1..=4_u32)
            .map(|count| (count, collectible.div_ceil(count)))
            .filter(|(count, part)| *count == 1 || *part < collectible)
            .map(|(count, part)| {
                self.chip(
                    ("checkout-split", count as usize),
                    if count == 1 {
                        self.t(Key::CheckoutSplitAll).to_owned()
                    } else {
                        format!("1/{count}")
                    },
                    entered == Some(part),
                    cx.listener(move |root, _, _, cx| {
                        if let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut()
                            && form.request.is_none()
                        {
                            form.amount.update(cx, |field, cx| {
                                field.set_text(&amount_entry(part), cx);
                            });
                            cx.notify();
                        }
                    }),
                )
                .debug_selector(move || format!("checkout-split-{count}"))
            });
        let rest = entered
            .filter(|cents| *cents > 0)
            .map(|cents| collectible.saturating_sub(cents))
            .filter(|rest| *rest > 0);
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::CheckoutSplit)),
                    )
                    .children(chips),
            )
            .when_some(rest, |view, rest| {
                view.child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
                    self.t(Key::CheckoutSplitRest),
                    &[("amount", &self.amount_label(i64::from(rest), "EUR"))],
                )))
            })
    }

    /// What can be done with the receipt besides charging it: quiet buttons on
    /// one line, with whatever is being edited opened at full width below.
    fn render_receipt_actions(&self, form: &ReceiptForm, cx: &mut Context<Self>) -> gpui::Div {
        let (mut row, mut open) = (Vec::new(), Vec::new());
        let mut place = |view: gpui::Div, wide: bool| {
            if wide { &mut open } else { &mut row }.push(view);
        };
        if self.status.connectivity == Connectivity::Online
            && form.is_idle()
            && !form.refreshing
            && form.receipt.can_revise()
        {
            place(
                div().child(
                    self.button(
                        "revise-receipt",
                        self.t(Key::ReviseReceipt),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            if let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut()
                                && form.is_idle()
                            {
                                let receipt = form.receipt.clone();
                                root.open_revision(receipt, cx);
                            }
                        }),
                    )
                    .debug_selector(|| "revise-receipt".to_owned()),
                ),
                false,
            );
        }
        if form.can_print() {
            place(self.render_print_receipt(form, cx), false);
        }
        if self.status.connectivity == Connectivity::Online && form.can_open_in_cloud() {
            place(self.render_cloud_receipt(form, cx), false);
        }
        place(self.render_receipt_email(form, cx), form.email.is_some());
        place(
            self.render_receipt_invoices(form, cx),
            form.invoices.is_open(),
        );
        if form.reconciliation.is_none() {
            place(self.render_void_receipt(form, cx), form.confirming_void);
            place(self.render_refunds(form, cx), true);
            place(self.render_stock_returns(form, cx), true);
        }
        div()
            .flex()
            .flex_col()
            .gap_3()
            .pt_3()
            .border_t_1()
            .border_color(theme::line_soft())
            .child(div().flex().flex_wrap().gap_2().children(row))
            .children(open)
    }
}

/// A receipt figure: what it is on the left, the amount in the right column.
fn amount_row(label: &str, amount: String) -> gpui::Div {
    div()
        .flex()
        .justify_between()
        .gap_4()
        .text_color(theme::muted())
        .child(label.to_owned())
        .child(amount)
}

impl ReceiptForm {
    fn can_print(&self) -> bool {
        self.is_idle() && !self.refreshing
    }

    fn is_idle(&self) -> bool {
        !self.busy
            && self.request.is_none()
            && self.refund.is_none()
            && self.reward_editor.is_none()
            && self.reconciliation.is_none()
            && self.stock_return.is_none()
            && !self.confirming_void
            && !self.terminal.waiting()
    }

    fn price_fields(receipt: &AppointmentCheckout, cx: &mut Context<Root>) -> Vec<PriceField> {
        receipt
            .lines
            .iter()
            .filter(|line| line.price_pending)
            .map(|line| {
                let editor = cx.new(|cx| TextField::new("EUR", false, cx));
                let changed = cx.observe(&editor, |_, _, cx| cx.notify());
                PriceField {
                    id: line.id,
                    editor,
                    _changed: changed,
                }
            })
            .collect()
    }

    fn replace_receipt(&mut self, receipt: AppointmentCheckout, cx: &mut Context<Root>) {
        if let Some(editor) = &mut self.reward_editor
            && !editor.reconcile_receipt(&self.receipt, &receipt)
        {
            self.reward_editor = None;
        }
        if let Some(editor) = &mut self.refund {
            editor.receipt_changed(receipt.refund_review_generation.as_deref());
        }
        if self.receipt.pricing_version != receipt.pricing_version {
            self.price_fields = Self::price_fields(&receipt, cx);
        }
        self.receipt = Arc::new(receipt);
        self.pass_picker = None;
        if let Some(review) = &self.reconciliation
            && !review.remains_eligible(&self.receipt)
        {
            self.reconciliation = None;
        }
    }

    fn reviewed_prices(&self, cx: &App) -> Option<Vec<CheckoutFinalPrice>> {
        if !self.receipt.can_review_prices() || self.price_fields.is_empty() {
            return None;
        }
        self.price_fields
            .iter()
            .map(|field| {
                let line = self
                    .receipt
                    .lines
                    .iter()
                    .find(|l| l.id == field.id && l.price_pending)?;
                let cents = parse_reviewed_amount(field.editor.read(cx).text())
                    .filter(|price| *price >= line.minimum_unit_amount_cents)?;
                Some(CheckoutFinalPrice {
                    id: field.id,
                    unit_amount_cents: cents,
                })
            })
            .collect()
    }

    fn reviewed_amount(&self, cx: &App) -> Option<u32> {
        self.request
            .as_ref()
            .map(PaymentAttempt::amount_cents)
            .or_else(|| parse_reviewed_amount(self.amount.read(cx).text()))
            .filter(|amount| *amount > 0 && *amount <= self.receipt.collectible_cents())
    }
}

fn amount_entry(cents: u32) -> String {
    let separator = if DECIMAL_COMMA.load(Ordering::Relaxed) {
        ','
    } else {
        '.'
    };
    format!("{}{separator}{:02}", cents / 100, cents % 100)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;
    use serde_json::json;

    #[gpui::test]
    async fn cash_shows_the_change_without_changing_the_amount_charged(cx: &mut TestAppContext) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(800.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            let receipt = serde_json::from_value::<AppointmentCheckout>(json!({
                "id": Uuid::now_v7(), "currency": "EUR", "status": "open",
                "totalCents": 3750, "paidCents": 0, "discountCents": 0, "balanceCents": 3750,
                "payments": []
            }))
            .unwrap();
            root.overlay = Overlay::WalkInReceipt(CheckoutReview::from_receipt(receipt, 0, cx));
            let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                panic!("missing receipt")
            };
            form.selected = Some(ReceiptTender::Cash);
            form.tendered
                .update(cx, |field, cx| field.set_text("50 €", cx));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-change").is_some());
        root.update(cx, |root, cx| {
            let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                panic!("missing receipt")
            };
            assert_eq!(form.reviewed_amount(cx), Some(3750));
            form.tendered
                .update(cx, |field, cx| field.set_text("20", cx));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-change").is_none());
    }

    #[gpui::test]
    async fn the_counter_offers_the_salon_methods_and_names_the_chosen_one(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(800.)));
        let bizum = Uuid::now_v7();
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            root.apply_counter_setup(
                serde_json::from_value(json!({
                    "permissions": {"manageCommissions": true},
                    "tipsEnabled": false,
                    "counterMethods": [
                        {"id": Uuid::now_v7(), "builtin": "cash", "name": null, "kind": "cash",
                         "enabled": true},
                        {"id": Uuid::now_v7(), "builtin": "external_card", "name": null,
                         "kind": "card", "enabled": false},
                        {"id": bizum, "builtin": null, "name": "Bizum del salón",
                         "kind": "other", "enabled": true}
                    ]
                }))
                .unwrap(),
                cx,
            );
            let receipt = serde_json::from_value::<AppointmentCheckout>(json!({
                "id": Uuid::now_v7(), "currency": "EUR", "status": "open",
                "totalCents": 2000, "paidCents": 0, "discountCents": 0, "balanceCents": 2000,
                "lines": [{"id": Uuid::now_v7(), "kind": "service",
                    "description": "Corte", "quantity": 1,
                    "unitAmountCents": 2000}],
                "payments": []
            }))
            .unwrap();
            root.overlay = Overlay::WalkInReceipt(CheckoutReview::from_receipt(receipt, 0, cx));
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("checkout-card").is_none());
        assert!(cx.debug_bounds("checkout-counter-0").is_some());
        assert!(cx.debug_bounds("checkout-counter-2").is_none());
        assert!(cx.debug_bounds("receipt-line-picker").is_none());
        let change = cx.debug_bounds("receipt-line-staff").unwrap();
        cx.simulate_click(change.center(), Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-line-picker").is_some());
        let change = cx.debug_bounds("receipt-line-staff").unwrap();
        cx.simulate_click(change.center(), Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-email").is_some());
        assert!(cx.debug_bounds("receipt-line").is_some());
        assert!(cx.debug_bounds("revise-receipt").is_none());
        let third = cx.debug_bounds("checkout-split-3").unwrap();
        cx.simulate_click(third.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                panic!("missing receipt")
            };
            assert_eq!(form.reviewed_amount(cx), Some(667));
        });
        let other = cx.debug_bounds("checkout-counter-1").unwrap();
        cx.simulate_click(other.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                panic!("missing receipt")
            };
            assert_eq!(form.selected, Some(ReceiptTender::ExternalOther));
            let choice = form.counter.clone().unwrap();
            assert_eq!(choice.id, Some(bizum));
            let attempt = PaymentAttempt::for_counter(&choice, form.reviewed_amount(cx).unwrap());
            assert_eq!(attempt.counter_method(), Some(bizum));
        });
    }

    #[gpui::test]
    async fn a_final_price_requires_a_reviewed_amount_at_or_above_the_minimum(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |_, _, cx| {
                let receipt = serde_json::from_value(json!({
                    "id": "checkout", "appointmentId": "visit", "currency": "EUR", "status": "open",
                    "totalCents": 3000, "discountCents": 0, "paidCents": 0, "balanceCents": 3000,
                    "pricingVersion": 1, "payments": [],
                    "lines": [{
                        "id": "01a1d81f-2231-75bd-ba65-bc41f42803e9", "description": "Treatment",
                        "quantity": 1, "unitAmountCents": 3000, "minimumUnitAmountCents": 3000, "pricePending": true
                    }]
                }))
                .unwrap();
                let amount = cx.new(|cx| TextField::new("EUR", false, cx));
                let amount_changed = cx.observe(&amount, |_, _, cx| cx.notify());
                let gift_code = cx.new(|cx| TextField::new("SOB-…", true, cx));
                let gift_code_changed = cx.observe(&gift_code, |_, _, cx| cx.notify());
                let tendered = cx.new(|cx| TextField::new("", false, cx));
                let tendered_changed = cx.observe(&tendered, |_, _, cx| cx.notify());
                let form = ReceiptForm {
                    tendered,
                    _tendered_changed: tendered_changed,
                    price_fields: ReceiptForm::price_fields(&receipt, cx),
                    receipt: Arc::new(receipt),
                    selected: None,
                    request: None,
                    pass_picker: None,
                    refund: None,
                    reward_editor: None,
                    reconciliation: None,
                    bank_outcome_changed: false,
                    stock_return: None,
                    stock_return_notice: None,
                    confirming_void: false,
                    amount,
                    print_opening: None,
                    counter: None,
                    email: None,
                    assign: None,
                    cloud_opening: None,
                    invoices: invoices::InvoiceDesk::default(),
                    gift_code,
                    _gift_code_changed: gift_code_changed,
                    _amount_changed: amount_changed,
                    busy: false,
                    refreshing: false,
                    observed_revision: 0,
                    error: None,
                    terminal: Default::default(),
                };
                let editor = &form.price_fields[0].editor;
                assert!(form.reviewed_prices(cx).is_none());
                editor.update(cx, |field, cx| field.set_text("29,99", cx));
                assert!(form.reviewed_prices(cx).is_none());
                editor.update(cx, |field, cx| field.set_text("30,00", cx));
                assert_eq!(form.reviewed_prices(cx).unwrap()[0].unit_amount_cents, 3000);
            })
            .unwrap();
    }

    #[gpui::test]
    async fn a_receipt_amount_respects_the_deposit_limit_and_is_frozen_for_retry(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |_, _, cx| {
                let receipt = serde_json::from_value(json!({
                    "id": "checkout", "appointmentId": "visit", "currency": "EUR", "status": "open",
                    "totalCents": 9000, "discountCents": 1000, "paidCents": 1000,
                    "balanceCents": 8000, "payableCents": 1500, "payments": [],
                }))
                .unwrap();
                let amount = cx.new(|cx| TextField::new("EUR", false, cx));
                let amount_changed = cx.observe(&amount, |_, _, cx| cx.notify());
                let gift_code = cx.new(|cx| TextField::new("SOB-…", true, cx));
                let gift_code_changed = cx.observe(&gift_code, |_, _, cx| cx.notify());
                let tendered = cx.new(|cx| TextField::new("", false, cx));
                let tendered_changed = cx.observe(&tendered, |_, _, cx| cx.notify());
                let mut form = ReceiptForm {
                    tendered,
                    _tendered_changed: tendered_changed,
                    receipt: Arc::new(receipt),
                    price_fields: Vec::new(),
                    selected: Some(ReceiptTender::Cash),
                    request: None,
                    pass_picker: None,
                    refund: None,
                    reward_editor: None,
                    reconciliation: None,
                    bank_outcome_changed: false,
                    stock_return: None,
                    stock_return_notice: None,
                    confirming_void: false,
                    amount,
                    print_opening: None,
                    counter: None,
                    email: None,
                    assign: None,
                    cloud_opening: None,
                    invoices: invoices::InvoiceDesk::default(),
                    gift_code,
                    _gift_code_changed: gift_code_changed,
                    _amount_changed: amount_changed,
                    busy: false,
                    refreshing: false,
                    observed_revision: 0,
                    error: None,
                    terminal: Default::default(),
                };
                form.amount
                    .update(cx, |field, cx| field.set_text("15,01", cx));
                assert_eq!(form.reviewed_amount(cx), None);
                form.amount
                    .update(cx, |field, cx| field.set_text("12,50", cx));
                assert_eq!(form.reviewed_amount(cx), Some(1250));
                form.request = Some(PaymentAttempt::new(ReceiptTender::Cash, 1250));
                form.amount.update(cx, |field, cx| field.set_text("15", cx));
                assert_eq!(form.reviewed_amount(cx), Some(1250));
            })
            .unwrap();
    }
}
