//! The fiscal invoices of a settled receipt: listed, printed, and a full invoice on request.

use super::*;
use sob_core::http::fiscal::{CheckoutInvoices, FiscalField, FiscalInvoice, FiscalRecipient};
use sob_core::receipt_print::ReceiptPreview;

#[derive(Default)]
pub(super) struct InvoiceDesk {
    open: bool,
    /// The request whose answer is still awaited.
    request: Option<Arc<()>>,
    data: Option<CheckoutInvoices>,
    failed: bool,
    full: Option<RecipientForm>,
    notice: Option<String>,
    printing: bool,
}

struct RecipientForm {
    name: Entity<TextField>,
    tax_id: Entity<TextField>,
    address: Entity<TextField>,
}

impl RecipientForm {
    fn new(cx: &mut Context<Root>) -> Self {
        let mut field = || {
            let input = cx.new(|cx| TextField::new("", false, cx));
            cx.observe(&input, |_, _, cx| cx.notify()).detach();
            input
        };
        Self {
            name: field(),
            tax_id: field(),
            address: field(),
        }
    }

    fn recipient(&self, cx: &App) -> FiscalRecipient {
        FiscalRecipient {
            name: self.name.read(cx).text().to_owned(),
            tax_id: self.tax_id.read(cx).text().to_owned(),
            address: self.address.read(cx).text().to_owned(),
        }
    }
}

impl InvoiceDesk {
    pub(super) fn is_open(&self) -> bool {
        self.open
    }

    fn busy(&self) -> bool {
        self.request.is_some()
    }

    fn accept(&mut self, data: CheckoutInvoices) {
        self.failed = false;
        if !data.can_issue_full {
            self.full = None;
        }
        self.data = Some(data);
    }
}

enum Request {
    Load,
    Full(FiscalRecipient),
}

fn recipient_notice(field: FiscalField) -> Key {
    match field {
        FiscalField::TaxId => Key::FiscalTaxIdInvalid,
        FiscalField::Address => Key::FiscalFullAddressInvalid,
        _ => Key::FiscalFullNameInvalid,
    }
}

impl ReceiptForm {
    /// Only a receipt that has been settled can carry an invoice.
    fn can_show_invoices(&self) -> bool {
        self.receipt.status != "open" && self.is_idle()
    }
}

impl Root {
    fn receipt_invoices_mut(&mut self) -> Option<&mut InvoiceDesk> {
        match self.checkout_review_mut()? {
            CheckoutReview::Receipt(form) => Some(&mut form.invoices),
            _ => None,
        }
    }

    fn toggle_receipt_invoices(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.receipt_invoices_mut() else {
            return;
        };
        desk.open = !desk.open;
        desk.notice = None;
        let open = desk.open;
        cx.notify();
        if open {
            self.request_receipt_invoices(Request::Load, cx);
        }
    }

    fn issue_full_invoice(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.receipt_invoices_mut() else {
            return;
        };
        let Some(form) = &desk.full else {
            return;
        };
        match form.recipient(cx).normalized() {
            Ok(recipient) => self.request_receipt_invoices(Request::Full(recipient), cx),
            Err(field) => {
                let notice = self.t(recipient_notice(field)).to_owned();
                if let Some(desk) = self.receipt_invoices_mut() {
                    desk.notice = Some(notice);
                }
                cx.notify();
            }
        }
    }

    fn request_receipt_invoices(&mut self, request: Request, cx: &mut Context<Self>) {
        if self.status.connectivity != Connectivity::Online {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        if form.invoices.busy() || !form.can_show_invoices() {
            return;
        }
        let checkout = form.receipt.id.clone();
        let ticket = Arc::new(());
        form.invoices.request = Some(ticket.clone());
        form.invoices.notice = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let full = matches!(request, Request::Full(_));
                    let answer = match &request {
                        Request::Load => transport.checkout_invoices(&checkout),
                        Request::Full(recipient) => {
                            transport.issue_full_invoice(&checkout, recipient)
                        }
                    };
                    (full, answer)
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let done = root.t(Key::FiscalFullDone).to_owned();
                let full_failed = root.t(Key::FiscalFullFailed).to_owned();
                let Some(desk) = root.receipt_invoices_mut() else {
                    return;
                };
                if !desk
                    .request
                    .as_ref()
                    .is_some_and(|pending| Arc::ptr_eq(pending, &ticket))
                {
                    return;
                }
                desk.request = None;
                match result {
                    (true, Ok(data)) => {
                        let issued = data
                            .invoices
                            .iter()
                            .rev()
                            .find(|invoice| invoice.kind.is_full())
                            .map(|invoice| invoice.number.clone());
                        desk.full = None;
                        desk.notice =
                            issued.map(|number| i18n::fill(&done, &[("number", &number)]));
                        desk.accept(data);
                    }
                    (true, Err(_)) => desk.notice = Some(full_failed),
                    (false, Ok(data)) => desk.accept(data),
                    (false, Err(_)) => desk.failed = true,
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn print_invoice(&mut self, invoice: FiscalInvoice, cx: &mut Context<Self>) {
        let locale = self.locale;
        let footer = self.counter_setup.footer().map(str::to_owned);
        let failure = self.t(Key::PrintReceiptFailed).to_owned();
        let Some(desk) = self.receipt_invoices_mut() else {
            return;
        };
        if desk.printing {
            return;
        }
        desk.printing = true;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let preview = cx
                .background_executor()
                .spawn(async move {
                    ReceiptPreview::invoice_with_footer(&invoice, locale, footer.as_deref())
                })
                .await;
            let preview = root
                .update(cx, |root, cx| {
                    let desk = root.receipt_invoices_mut()?;
                    match preview {
                        Ok(preview) => {
                            cx.open_url(&preview.url());
                            Some(preview)
                        }
                        Err(_) => {
                            desk.printing = false;
                            desk.notice = Some(failure.clone());
                            cx.notify();
                            None
                        }
                    }
                })
                .ok()
                .flatten();
            let Some(preview) = preview else { return };
            let delivered = cx
                .background_executor()
                .spawn(async move { preview.serve() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if let Some(desk) = root.receipt_invoices_mut() {
                    desk.printing = false;
                    if !delivered {
                        desk.notice = Some(failure);
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn render_invoice_row(
        &self,
        invoice: &FiscalInvoice,
        printing: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let id = format!("receipt-invoice-{}", invoice.number);
        let selector = id.clone();
        let mut details = self.amount_label(invoice.total_cents, "EUR");
        if let Some(recipient) = &invoice.recipient {
            details = format!("{details} · {} ({})", recipient.name, recipient.tax_id);
        }
        let printable = invoice.clone();
        div()
            .id(SharedString::from(id.clone()))
            .debug_selector(move || selector.clone())
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .p_2()
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(theme::line())
            .text_sm()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w(px(160.))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(format!(
                        "{} {}",
                        self.t(invoice.kind.label()),
                        invoice.number
                    )))
                    .child(div().text_color(theme::muted()).child(details))
                    .when_some(invoice.corrects.as_ref(), |row, number| {
                        row.child(div().text_color(theme::muted()).child(i18n::fill(
                            self.t(Key::FiscalCorrects),
                            &[("number", number)],
                        )))
                    })
                    .when_some(invoice.replaced_by.as_ref(), |row, number| {
                        row.child(div().text_color(theme::muted()).child(i18n::fill(
                            self.t(Key::FiscalReplacedBy),
                            &[("number", number)],
                        )))
                    }),
            )
            .when(!printing, |row| {
                row.child(self.button(
                    SharedString::from(format!("{id}-print")),
                    self.t(Key::FiscalPrint),
                    Kind::Ghost,
                    cx.listener(move |root, _, _, cx| root.print_invoice(printable.clone(), cx)),
                ))
            })
    }

    fn render_recipient_form(
        &self,
        form: &RecipientForm,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let field = |label: Key, input: &Entity<TextField>| {
            div()
                .flex()
                .flex_col()
                .gap_1()
                .child(div().text_sm().child(self.t(label)))
                .child(input.clone())
        };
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
                    .child(self.t(Key::FiscalFullHelp)),
            )
            .child(field(Key::FiscalFullName, &form.name))
            .child(field(Key::FiscalFullTaxId, &form.tax_id))
            .child(field(Key::FiscalFullAddress, &form.address))
            .when(!busy, |body| {
                body.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(
                            self.button(
                                "receipt-invoice-issue",
                                self.t(Key::FiscalFullIssue),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.issue_full_invoice(cx)),
                            )
                            .debug_selector(|| "receipt-invoice-issue".to_owned()),
                        )
                        .child(self.button(
                            "receipt-invoice-cancel",
                            self.t(Key::Cancel),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                if let Some(desk) = root.receipt_invoices_mut() {
                                    desk.full = None;
                                    desk.notice = None;
                                }
                                cx.notify();
                            }),
                        )),
                )
            })
    }

    pub(super) fn render_receipt_invoices(
        &self,
        form: &ReceiptForm,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let desk = &form.invoices;
        let toggle = div().child(
            self.button(
                "receipt-invoices",
                self.t(Key::FiscalShow),
                Kind::Ghost,
                cx.listener(|root, _, _, cx| root.toggle_receipt_invoices(cx)),
            )
            .debug_selector(|| "receipt-invoices".to_owned()),
        );
        if !desk.open || !online || !form.can_show_invoices() {
            return div().when(online && form.can_show_invoices(), |view| {
                view.child(toggle)
            });
        }
        let busy = desk.busy();
        let body = div().flex().flex_col().gap_2().child(toggle).when_some(
            desk.notice.as_ref(),
            |body, notice| {
                body.child(
                    div()
                        .id("receipt-invoice-notice")
                        .debug_selector(|| "receipt-invoice-notice".to_owned())
                        .text_sm()
                        .child(notice.clone()),
                )
            },
        );
        if desk.failed {
            return body.child(
                div()
                    .text_sm()
                    .text_color(theme::conflict_fg())
                    .child(self.t(Key::FiscalReceiptFailed)),
            );
        }
        let Some(data) = &desk.data else {
            return body.child(div().text_sm().child(self.t(Key::CheckoutLoading)));
        };
        if !data.enabled || (data.invoices.is_empty() && !data.pending && !data.can_issue_full) {
            return body.child(div().text_sm().child(self.t(Key::FiscalReceiptNone)));
        }
        body.when(data.pending, |body| {
            body.child(
                div()
                    .text_sm()
                    .text_color(theme::conflict_fg())
                    .child(self.t(Key::FiscalPending)),
            )
        })
        .children({
            let mut rows = Vec::with_capacity(data.invoices.len());
            for invoice in &data.invoices {
                rows.push(self.render_invoice_row(invoice, desk.printing, cx));
            }
            rows
        })
        .when(data.can_issue_full, |body| match &desk.full {
            Some(recipient) => body.child(self.render_recipient_form(recipient, busy, cx)),
            None if !busy => body.child(
                div().child(
                    self.button(
                        "receipt-invoice-full",
                        self.t(Key::FiscalFull),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            let form = RecipientForm::new(cx);
                            if let Some(desk) = root.receipt_invoices_mut() {
                                desk.full = Some(form);
                                desk.notice = None;
                            }
                            cx.notify();
                        }),
                    )
                    .debug_selector(|| "receipt-invoice-full".to_owned()),
                ),
            ),
            None => body,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn receipt(status: &str) -> AppointmentCheckout {
        serde_json::from_value(json!({
            "id": Uuid::now_v7(), "currency":"EUR", "status": status,
            "totalCents":2000, "paidCents":2000, "discountCents":0, "balanceCents":0, "payments":[]
        }))
        .unwrap()
    }

    fn invoices() -> CheckoutInvoices {
        serde_json::from_value(json!({
            "enabled": true, "pending": false, "canIssueFull": true,
            "invoices": [{
                "id": "0190c9c4-0000-7000-8000-000000000001", "kind": "F2", "number": "T2026-000051",
                "checkoutId": "0190c9c4-0000-7000-8000-000000000002", "refundId": null,
                "corrects": null, "replacedBy": null,
                "issuedAt": "2026-12-09T10:00:00.000Z", "issueDate": "2026-12-09",
                "issuer": {"name": "Salón", "taxId": "B12345674", "address": "Calle Mayor 1"},
                "recipient": null,
                "lines": [{"description": "Corte", "quantity": 1, "amountCents": 2000, "taxBasisPoints": 2100}],
                "breakdown": [{"taxBasisPoints": 2100, "baseCents": 1653, "taxCents": 347}],
                "totalCents": 2000, "taxCents": 347, "hash": "ABC",
                "qrUrl": "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674"
            }]
        }))
        .unwrap()
    }

    fn open_receipt<'a>(
        status: &str,
        cx: &'a mut gpui::TestAppContext,
    ) -> (
        tempfile::TempDir,
        Entity<Root>,
        &'a mut gpui::VisualTestContext,
    ) {
        let (dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(900.)));
        let status = status.to_owned();
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            root.overlay =
                Overlay::WalkInReceipt(CheckoutReview::from_receipt(receipt(&status), 0, cx));
            cx.notify();
        });
        (dir, root, cx)
    }

    fn desk(root: &mut Root) -> &mut InvoiceDesk {
        root.receipt_invoices_mut().expect("receipt")
    }

    #[gpui::test]
    async fn a_settled_receipt_lists_its_invoice_and_a_wrong_tax_id_never_leaves(
        cx: &mut gpui::TestAppContext,
    ) {
        let (_dir, root, cx) = open_receipt("paid", cx);
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-invoices").is_some());
        root.update(cx, |root, cx| {
            let desk = desk(root);
            desk.open = true;
            desk.accept(invoices());
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-invoice-T2026-000051").is_some());
        let full = cx
            .debug_bounds("receipt-invoice-full")
            .expect("full invoice button");
        cx.simulate_click(full.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            let form = desk(root).full.as_ref().expect("recipient form");
            let (name, tax_id, address) =
                (form.name.clone(), form.tax_id.clone(), form.address.clone());
            name.update(cx, |input, cx| input.set_text("Empresa SL", cx));
            tax_id.update(cx, |input, cx| input.set_text("12345678A", cx));
            address.update(cx, |input, cx| input.set_text("Gran Vía 2", cx));
        });
        cx.run_until_parked();
        // The receipt scrolls inside the modal; bring the form into view as a person would.
        let section = cx.debug_bounds("receipt-invoices").expect("invoices");
        cx.simulate_event(gpui::ScrollEvent {
            position: section.center(),
            delta: gpui::ScrollDelta::Pixels(gpui::point(px(0.), px(-2000.))),
            ..Default::default()
        });
        cx.run_until_parked();
        let issue = cx
            .debug_bounds("receipt-invoice-issue")
            .expect("issue button");
        cx.simulate_click(issue.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let invalid = root.t(Key::FiscalTaxIdInvalid).to_owned();
            let desk = desk(root);
            assert_eq!(desk.notice.as_deref(), Some(invalid.as_str()));
            assert!(!desk.busy());
            assert!(desk.full.is_some());
        });
    }

    #[gpui::test]
    async fn an_unpaid_receipt_or_no_connection_offers_no_invoices(cx: &mut gpui::TestAppContext) {
        let (_dir, root, cx) = open_receipt("open", cx);
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-invoices").is_none());
        root.update(cx, |root, cx| {
            root.overlay =
                Overlay::WalkInReceipt(CheckoutReview::from_receipt(receipt("paid"), 0, cx));
            root.status.connectivity = Connectivity::Offline;
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("receipt-invoices").is_none());
    }
}
