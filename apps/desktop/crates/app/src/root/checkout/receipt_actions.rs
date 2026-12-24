//! Counter setup (payment methods, tips, footer), the receipt email and who each line
//! is credited to. All online:
//! the server decides the recipient, the rate limit and who may reassign a line.
use super::*;
use sob_core::billing::CheckoutPriceLine;
use sob_core::billing::counter::{CounterChoice, CounterSetup, LineAttribution, receipt_email};

pub(super) struct EmailEditor {
    field: Entity<TextField>,
    _changed: Subscription,
    busy: bool,
    sent: Option<String>,
    failed: Option<Key>,
}

pub(super) struct AssignEditor {
    line: Uuid,
    busy: bool,
    failed: bool,
}

/// One glance per payment method: its kind first, then what its name says.
fn method_icon(tender: ReceiptTender, label: &str, terminal: bool) -> ui::Icon {
    let label = label.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| label.contains(word));
    if says(&["bizum", "móvil", "movil", "mobile"]) {
        return ui::Icon::Mobile;
    }
    match tender {
        ReceiptTender::Cash => ui::Icon::Banknote,
        ReceiptTender::ExternalCard if terminal => ui::Icon::CardTerminal,
        ReceiptTender::ExternalCard | ReceiptTender::OnlineCard => ui::Icon::CreditCard,
        ReceiptTender::GiftCard => ui::Icon::Gift,
        _ if says(&["transfer", "banc", "bank"]) => ui::Icon::Bank,
        _ => ui::Icon::Cash,
    }
}

/// The short name of a counter method, to choose it.
pub(in crate::root) fn method_name(root: &Root, choice: &CounterChoice) -> String {
    let fallback = match choice.tender {
        ReceiptTender::Cash => Key::PaymentCash,
        ReceiptTender::ExternalCard => Key::PaymentCard,
        tender => tender_label(tender),
    };
    choice
        .name
        .clone()
        .unwrap_or_else(|| root.t(fallback).to_owned())
}

/// What is recorded with a counter payment choice.
pub(in crate::root) fn choice_label(root: &Root, choice: &CounterChoice) -> String {
    // "Received on the terminal" would be wrong before the connected device has charged it.
    let fallback = match (choice.terminal, choice.tender) {
        (true, ReceiptTender::Cash) => Key::PaymentCash,
        (true, ReceiptTender::ExternalCard) => Key::PaymentCard,
        _ => tender_label(choice.tender),
    };
    choice
        .name
        .clone()
        .unwrap_or_else(|| root.t(fallback).to_owned())
}

impl Root {
    /// A payment method to choose: its icon and name in one tile, all of them the same size.
    pub(in crate::root) fn method_tile(
        &self,
        id: impl Into<ElementId>,
        (tender, terminal): (ReceiptTender, bool),
        label: impl Into<SharedString>,
        selected: bool,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let label = label.into();
        let icon = method_icon(tender, &label, terminal);
        let (background, foreground, border) = if selected {
            (
                theme::accent_soft(),
                theme::accent_soft_fg(),
                theme::accent(),
            )
        } else {
            (theme::panel(), theme::text(), theme::line())
        };
        div()
            .id(id)
            .role(gpui::Role::RadioButton)
            .aria_label(label.clone())
            .aria_toggled(if selected {
                gpui::Toggled::True
            } else {
                gpui::Toggled::False
            })
            .tab_index(0)
            .w(px(123.))
            .min_h(px(72.))
            .p_3()
            .flex()
            .flex_col()
            .justify_between()
            .gap_2()
            .rounded(theme::radius_md())
            .border_1()
            .border_color(border)
            .bg(background)
            .text_color(foreground)
            .text_sm()
            .when(selected, |tile| tile.font_weight(FontWeight::MEDIUM))
            .cursor_pointer()
            .hover(|style| style.bg(theme::accent_soft()))
            .on_click(on_click)
            .child(ui::icon(
                icon,
                px(18.),
                if selected { foreground } else { theme::muted() },
            ))
            .child(label)
    }

    /// Reloads the methods, tips switch and footer the salon set; the last known setup stays in
    /// use while offline.
    pub(in crate::root) fn refresh_counter_setup(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let setup = cx
                .background_executor()
                .spawn(async move { transport.counter_setup() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                if let Ok(setup) = setup {
                    root.apply_counter_setup(setup, cx);
                }
            });
        })
        .detach();
    }

    pub(in crate::root) fn apply_counter_setup(
        &mut self,
        setup: CounterSetup,
        cx: &mut Context<Self>,
    ) {
        if *self.counter_setup != setup {
            let choices = setup.choices();
            self.counter_setup = Arc::new(setup);
            if let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut()
                && form.request.is_none()
                && form
                    .counter
                    .as_ref()
                    .is_some_and(|choice| !choices.contains(choice))
            {
                form.counter = None;
                form.selected = None;
            }
            self.look_up_terminal(cx);
            cx.notify();
        }
    }

    fn open_receipt_email(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let placeholder = self.t(Key::ReceiptEmailAddress);
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        let Ok(id) = form.receipt.id.parse::<Uuid>() else {
            return;
        };
        let field = cx.new(|cx| TextField::new(placeholder, false, cx));
        let changed = cx.observe(&field, |_, _, cx| cx.notify());
        form.email = Some(EmailEditor {
            field: field.clone(),
            _changed: changed,
            busy: false,
            sent: None,
            failed: None,
        });
        cx.notify();
        cx.spawn(async move |root, cx| {
            let recipient = cx
                .background_executor()
                .spawn(async move { transport.receipt_recipient(id) })
                .await;
            let _ = root.update(cx, |_, cx| {
                if let Ok(Some(email)) = recipient {
                    field.update(cx, |field, cx| {
                        if field.text().is_empty() {
                            field.set_text(&email, cx);
                        }
                    });
                }
            });
        })
        .detach();
    }

    fn send_receipt_email(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        let Ok(id) = form.receipt.id.parse::<Uuid>() else {
            return;
        };
        let Some(editor) = form.email.as_mut().filter(|editor| !editor.busy) else {
            return;
        };
        let Some(address) = receipt_email(editor.field.read(cx).text()) else {
            editor.failed = Some(Key::ReceiptEmailInvalid);
            cx.notify();
            return;
        };
        editor.busy = true;
        editor.failed = None;
        editor.sent = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.email_receipt(id, &address) })
                .await;
            let _ = root.update(cx, |root, cx| {
                let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                    return;
                };
                if form.receipt.id.parse::<Uuid>().ok() != Some(id) {
                    return;
                }
                if let Some(editor) = form.email.as_mut() {
                    editor.busy = false;
                    match result {
                        Ok(email) => editor.sent = Some(email),
                        Err(_) => editor.failed = Some(Key::ReceiptEmailFailed),
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_receipt_email(
        &self,
        form: &ReceiptForm,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        if form.receipt.status == "void" || !online || !form.is_idle() {
            return div();
        }
        let Some(editor) = &form.email else {
            return div().child(
                self.button(
                    "receipt-email",
                    self.t(Key::ReceiptEmail),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.open_receipt_email(cx)),
                )
                .debug_selector(|| "receipt-email".to_owned()),
            );
        };
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(self.label(Key::ReceiptEmailAddress))
            .child(editor.field.clone())
            .when_some(editor.failed, |view, key| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(key)),
                )
            })
            .when_some(editor.sent.as_ref(), |view, email| {
                view.child(
                    div()
                        .debug_selector(|| "receipt-email-sent".to_owned())
                        .text_sm()
                        .child(i18n::fill(
                            self.t(Key::ReceiptEmailSent),
                            &[("email", email)],
                        )),
                )
            })
            .child(if editor.busy {
                div().child(self.t(Key::CheckoutLoading))
            } else {
                div().child(self.button(
                    "receipt-email-send",
                    self.t(Key::ReceiptEmailSend),
                    Kind::Primary,
                    cx.listener(|root, _, _, cx| root.send_receipt_email(cx)),
                ))
            })
    }

    /// Whether the professional of this line can be corrected here.
    pub(super) fn can_assign_line(&self, form: &ReceiptForm, line: &CheckoutPriceLine) -> bool {
        self.counter_setup.permissions.manage_commissions
            && form.receipt.status != "void"
            && self.status.connectivity == Connectivity::Online
            && form.is_idle()
            && !form.refreshing
            && matches!(line.kind.as_str(), "service" | "product" | "custom")
    }

    fn toggle_assign_line(&mut self, line: Uuid, cx: &mut Context<Self>) {
        if let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut()
            && !form.assign.as_ref().is_some_and(|editor| editor.busy)
        {
            form.assign = if form.assign.as_ref().is_some_and(|open| open.line == line) {
                None
            } else {
                Some(AssignEditor {
                    line,
                    busy: false,
                    failed: false,
                })
            };
            cx.notify();
        }
    }

    /// Credits the line to that professional at once; amounts and the invoice stay as they are.
    fn assign_line(&mut self, line: Uuid, staff: Uuid, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let Some(CheckoutReview::Receipt(form)) = self.checkout_review_mut() else {
            return;
        };
        let receipt = form.receipt.clone();
        let Some(editor) = form
            .assign
            .as_mut()
            .filter(|editor| !editor.busy && editor.line == line)
        else {
            return;
        };
        editor.busy = true;
        editor.failed = false;
        cx.notify();
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let reviewed = receipt.clone();
            let change = [LineAttribution {
                id: line,
                staff_id: staff,
            }];
            let result = cx
                .background_executor()
                .spawn(async move { transport.reassign_checkout_lines(&receipt, &change) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(CheckoutReview::Receipt(form)) = root.checkout_review_mut() else {
                    return;
                };
                if !Arc::ptr_eq(&form.receipt, &reviewed) {
                    return;
                }
                match result {
                    Ok(updated) => {
                        form.receipt = Arc::new(updated);
                        form.assign = None;
                    }
                    Err(_) => {
                        if let Some(editor) = form.assign.as_mut() {
                            editor.busy = false;
                            editor.failed = true;
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_line_change(
        &self,
        form: &ReceiptForm,
        line: Uuid,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let open = form.assign.as_ref().is_some_and(|open| open.line == line);
        div()
            .id(SharedString::from(format!("receipt-line-staff-{line}")))
            .role(gpui::Role::Button)
            .tab_index(0)
            .debug_selector(|| "receipt-line-staff".to_owned())
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme::accent_text())
            .cursor_pointer()
            .hover(|style| style.underline())
            .child(self.t(if open {
                Key::Close
            } else {
                Key::ReceiptLineChangeStaff
            }))
            .on_click(cx.listener(move |root, _, _, cx| root.toggle_assign_line(line, cx)))
    }

    pub(super) fn render_line_picker(
        &self,
        form: &ReceiptForm,
        line: &CheckoutPriceLine,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let editor = form.assign.as_ref().filter(|open| open.line == line.id)?;
        let line_id = line.id;
        let current = line.staff_id.or(form.receipt.staff_id);
        let people = self
            .staff
            .iter()
            .filter(|member| member.active)
            .filter_map(|member| Some((member.id.parse::<Uuid>().ok()?, &member.display_name)));
        Some(
            div()
                .debug_selector(|| "receipt-line-picker".to_owned())
                .flex()
                .flex_col()
                .gap_2()
                .pt_2()
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .children(people.map(|(id, name)| {
                            self.chip(
                                SharedString::from(format!("assign-{line_id}-{id}")),
                                name.clone(),
                                current == Some(id),
                                cx.listener(move |root, _, _, cx| {
                                    root.assign_line(line_id, id, cx)
                                }),
                            )
                        })),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(if editor.failed {
                            theme::conflict_fg()
                        } else {
                            theme::muted()
                        })
                        .child(self.t(if editor.busy {
                            Key::CheckoutRecording
                        } else if editor.failed {
                            Key::AssignSaleFailed
                        } else {
                            Key::AssignSaleHelp
                        })),
                ),
        )
    }
}
