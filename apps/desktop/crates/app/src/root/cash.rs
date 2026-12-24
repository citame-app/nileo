use super::*;
use sob_core::billing::{CashAdjustment, CashCommand, CashSession, parse_reviewed_amount};
use sob_core::sync::TransportError;
use std::sync::Arc;

pub(super) enum RegisterDesk {
    Loading(Arc<()>),
    Error(Key),
    Ready(Box<RegisterView>),
}

pub(super) struct RegisterView {
    session: Option<CashSession>,
    form: Option<RegisterForm>,
    observed_revision: i64,
}

#[derive(Clone, Copy)]
enum Action {
    Open,
    Close,
    Move(CashAdjustment),
}

impl Action {
    fn title(self) -> Key {
        match self {
            Self::Open => Key::CashOpen,
            Self::Close => Key::CashClose,
            Self::Move(CashAdjustment::Deposit) => Key::CashDeposit,
            Self::Move(CashAdjustment::Withdrawal) => Key::CashWithdrawal,
        }
    }

    fn amount_label(self) -> Key {
        match self {
            Self::Open => Key::CashOpening,
            Self::Close => Key::CashCounted,
            Self::Move(_) => Key::CashAmount,
        }
    }
}

struct RegisterForm {
    action: Action,
    amount: Entity<TextField>,
    reason: Option<Entity<TextField>>,
    command: Option<CashCommand>,
    saving: bool,
    error: Option<String>,
    _subscriptions: Vec<Subscription>,
}

impl RegisterForm {
    fn command(&self, session: Option<&CashSession>, cx: &App) -> Option<CashCommand> {
        if let Some(command) = &self.command {
            return Some(command.clone());
        }
        let cents = parse_reviewed_amount(self.amount.read(cx).text())?;
        match self.action {
            Action::Open => Some(CashCommand::open(cents)),
            Action::Close => Some(CashCommand::close(session?, cents)),
            Action::Move(kind) => {
                let session = session?;
                let reason = self.reason.as_ref()?.read(cx).text().trim();
                (cents > 0 && (3..=300).contains(&reason.encode_utf16().count()))
                    .then(|| CashCommand::adjust(session, kind, cents, reason.to_owned()))
            }
        }
    }
}

impl Root {
    pub(super) fn refresh_register_if_changed(&mut self, cx: &mut Context<Self>) {
        if matches!(&self.overlay, Overlay::Cash(RegisterDesk::Ready(view))
            if view.form.is_none() && self.svc.store.live_view_revision("commerce").ok()
                .is_some_and(|revision| revision != view.observed_revision))
        {
            self.load_register(cx);
        }
    }

    pub(super) fn load_register(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            self.overlay = Overlay::Cash(RegisterDesk::Error(Key::CashOffline));
            cx.notify();
            return;
        };
        let request = Arc::new(());
        let auth = self.svc.session.clone();
        let observed_revision = self
            .svc
            .store
            .live_view_revision("commerce")
            .unwrap_or_default();
        self.overlay = Overlay::Cash(RegisterDesk::Loading(request.clone()));
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx.background_executor()
                .spawn(async move { transport.current_cash_session() }).await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&auth, &root.svc.session)
                    || !matches!(&root.overlay, Overlay::Cash(RegisterDesk::Loading(current)) if Arc::ptr_eq(current, &request)) {
                    return;
                }
                root.overlay = Overlay::Cash(match result {
                    Ok(session) => RegisterDesk::Ready(Box::new(RegisterView { session, form: None, observed_revision })),
                    Err(TransportError::Forbidden(_) | TransportError::Unauthorized) =>
                        RegisterDesk::Error(Key::CashRestricted),
                    Err(TransportError::Offline(_)) => RegisterDesk::Error(Key::CashOffline),
                    Err(_) => RegisterDesk::Error(Key::CashUnavailable),
                });
                cx.notify();
            });
        }).detach();
    }

    fn choose_cash_action(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(&self.overlay, Overlay::Cash(RegisterDesk::Ready(view)) if view.form.is_none())
        {
            return;
        }
        let amount_placeholder = self.t(Key::CashAmountPlaceholder);
        let reason_placeholder = self.t(Key::CashReasonPlaceholder);
        let amount = cx.new(|cx| TextField::new(amount_placeholder, false, cx));
        let reason = matches!(action, Action::Move(_))
            .then(|| cx.new(|cx| TextField::new(reason_placeholder, false, cx)));
        // Typing the amount and pressing Return confirms, as at any till; edits clear the error.
        let on_field =
            |root: &mut Root, _: Entity<TextField>, event: &FieldEvent, cx: &mut Context<Root>| {
                match event {
                    FieldEvent::Submit => root.confirm_cash_action(cx),
                    FieldEvent::Changed => {
                        if let Overlay::Cash(RegisterDesk::Ready(view)) = &mut root.overlay
                            && let Some(form) = &mut view.form
                            && form.error.is_some()
                            && form.command.is_none()
                        {
                            form.error = None;
                        }
                        cx.notify();
                    }
                    _ => {}
                }
            };
        let mut subscriptions = vec![cx.subscribe(&amount, on_field)];
        if let Some(reason) = &reason {
            subscriptions.push(cx.subscribe(reason, on_field));
        }
        amount.read(cx).handle().focus(window, cx);
        let Overlay::Cash(RegisterDesk::Ready(view)) = &mut self.overlay else {
            return;
        };
        view.form = Some(RegisterForm {
            action,
            amount,
            reason,
            command: None,
            saving: false,
            error: None,
            _subscriptions: subscriptions,
        });
        cx.notify();
    }

    fn confirm_cash_action(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let invalid = self.t(Key::CashInvalid);
        let Overlay::Cash(RegisterDesk::Ready(view)) = &mut self.overlay else {
            return;
        };
        let Some(form) = &mut view.form else { return };
        if form.saving {
            return;
        }
        let Some(command) = form.command(view.session.as_ref(), cx) else {
            form.error = Some(invalid.to_owned());
            cx.notify();
            return;
        };
        form.command = Some(command.clone());
        form.saving = true;
        form.error = None;
        let sent = command.clone();
        let auth = self.svc.session.clone();
        cx.notify();

        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.update_cash_session(&sent) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&auth, &root.svc.session) {
                    return;
                }
                let fallback = root.t(Key::CashUnconfirmed);
                let restricted = root.t(Key::CashRestricted);
                let locale = root.locale;
                let Overlay::Cash(RegisterDesk::Ready(view)) = &mut root.overlay else {
                    return;
                };
                let Some(form) = &mut view.form else { return };
                if form.command.as_ref() != Some(&command) {
                    return;
                }
                match result {
                    Ok(session) => {
                        view.session = Some(session);
                        view.form = None;
                    }
                    Err(error) => {
                        form.saving = false;
                        form.error = Some(match error {
                            TransportError::Forbidden(_) | TransportError::Unauthorized => {
                                restricted.to_owned()
                            }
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

    pub(super) fn render_cash_register(
        &self,
        desk: &RegisterDesk,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let saving = matches!(desk, RegisterDesk::Ready(view) if view.form.as_ref().is_some_and(|form| form.saving));
        let actions = div().when(!saving, |view| {
            view.when(
                online && !matches!(desk, RegisterDesk::Loading(_)),
                |view| {
                    view.child(self.button(
                        "cash-reload",
                        self.t(Key::CashRefresh),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.load_register(cx)),
                    ))
                },
            )
            .child(self.button(
                "close-cash-desk",
                self.t(Key::Back),
                Kind::Ghost,
                cx.listener(|root, _, _, cx| {
                    root.overlay = Overlay::None;
                    cx.notify();
                }),
            ))
        });
        let body = div().child(self.page_header(self.t(Key::CashRegister), actions));
        let editing = matches!(desk, RegisterDesk::Ready(view) if view.form.is_some());
        // The register's shortcuts sit in one row, the new sale first.
        let body = body.when(!editing, |body| {
            body.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .when(online, |row| {
                        row.child(self.icon_text_button(
                            "walk-in-sale",
                            crate::ui::Icon::Plus,
                            self.t(Key::WalkInSale),
                            Kind::Primary,
                            cx.listener(|root, _, window, cx| root.open_walk_in(Some(window), cx)),
                        ))
                    })
                    .child(
                        self.button(
                            "cash-unpaid",
                            self.t(Key::DueAppointments),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_unpaid(cx)),
                        )
                        .debug_selector(|| "cash-unpaid".to_owned()),
                    )
                    .when(online, |row| {
                        row.child(self.button(
                            "cash-sales-history",
                            self.t(Key::SalesHistory),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_sales_history(cx)),
                        ))
                    })
                    .child(self.button(
                        "cash-gift-cards",
                        self.t(Key::GiftCards),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.open_gift_cards(cx)),
                    ))
                    .when(online && self.can_create_catalogue_item(), |row| {
                        row.child(self.button(
                            "cash-benefit-plans",
                            self.t(Key::PlansTitle),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_benefit_plans(cx)),
                        ))
                    })
                    .when(online, |row| {
                        row.child(self.button(
                            "cash-drawers",
                            self.t(Key::OpsDrawers),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_operations(super::operations::Tab::Drawers, cx)
                            }),
                        ))
                        .child(self.button(
                            "cash-internal-use",
                            self.t(Key::OpsInternalUse),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_operations(super::operations::Tab::InternalUse, cx)
                            }),
                        ))
                        .child(self.button(
                            "cash-payouts",
                            self.t(Key::OpsPayouts),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_operations(super::operations::Tab::Payouts, cx)
                            }),
                        ))
                    }),
            )
        });
        let body = match desk {
            RegisterDesk::Loading(_) => body.child(self.t(Key::CashLoading)),
            RegisterDesk::Error(key) => body.child(self.t(*key)),
            RegisterDesk::Ready(view) => {
                let open = view
                    .session
                    .as_ref()
                    .is_some_and(|session| session.closed_at.is_none());
                let body = match &view.session {
                    Some(session) => body.child(self.render_cash_summary(session)),
                    None if view.form.is_some() => body,
                    None => body.child(
                        self.empty_state(crate::ui::Icon::Cash, self.t(Key::CashNoSession))
                            .pb_0(),
                    ),
                };
                if let Some(form) = &view.form {
                    body.child(self.render_cash_form(form, view.session.as_ref(), online, cx))
                } else if !online {
                    body.child(self.t(Key::CashOffline))
                } else {
                    let actions: &[(Action, &str)] = if open {
                        &[
                            (Action::Move(CashAdjustment::Deposit), "cash-deposit"),
                            (Action::Move(CashAdjustment::Withdrawal), "cash-withdrawal"),
                            (Action::Close, "cash-close"),
                        ]
                    } else {
                        &[(Action::Open, "cash-open")]
                    };
                    body.child(
                        div()
                            .flex()
                            .flex_wrap()
                            .when(view.session.is_none(), |row| row.justify_center())
                            .gap_2()
                            .children(actions.iter().map(|&(action, id)| {
                                self.button(
                                    id,
                                    self.t(action.title()),
                                    if open { Kind::Ghost } else { Kind::Primary },
                                    cx.listener(move |root, _, window, cx| {
                                        root.choose_cash_action(action, window, cx)
                                    }),
                                )
                            })),
                    )
                }
            }
        };
        self.modal(body)
    }

    fn render_cash_summary(&self, session: &CashSession) -> gpui::Div {
        let money = |cents: i64| self.amount_label(cents, "EUR");
        let figure = |key, value: String| {
            div()
                .flex()
                .flex_col()
                .gap_1()
                .min_w(px(132.))
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(key)),
                )
                .child(
                    div()
                        .text_lg()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(value),
                )
        };
        let mut about = vec![format!(
            "{}: {}",
            self.t(Key::CashOpened),
            self.date_time_label(session.opened_at)
        )];
        if let Some(at) = session.closed_at {
            about.push(format!(
                "{}: {}",
                self.t(Key::CashClosed),
                self.date_time_label(at)
            ));
        }
        if let Some(name) = session.name.as_deref() {
            about.push(format!("{}: {name}", self.t(Key::CashDrawerName)));
        }
        if let Some(name) = session.staff_name.as_deref() {
            about.push(format!("{}: {name}", self.t(Key::CashDrawerStaff)));
        }
        if session.reopen_count > 0 {
            about.push(format!(
                "{}: {}",
                self.t(Key::CashReopened),
                session.reopen_count
            ));
        }
        div()
            .flex()
            .flex_col()
            .gap_4()
            .pt_2()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_x_8()
                    .gap_y_3()
                    .child(figure(Key::CashExpected, money(session.expected_cents)))
                    .child(figure(
                        Key::CashOpening,
                        money(i64::from(session.opening_cents)),
                    ))
                    .when_some(session.counted_cents, |view, cents| {
                        view.child(figure(Key::CashCounted, money(i64::from(cents))))
                    })
                    .when_some(session.difference_cents, |view, cents| {
                        view.child(figure(Key::CashDifference, money(cents)))
                    }),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(about.join(" · ")),
            )
            .when(!session.movements.is_empty(), |view| {
                view.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(self.t(Key::CashMovements)),
                        )
                        .child(
                            div()
                                .id("cash-movements")
                                .max_h(self.list_height(495.) - px(340.))
                                .overflow_y_scroll()
                                .children(session.movements.iter().rev().map(|row| {
                                    let label = match row.kind.as_str() {
                                        "deposit" => self.t(Key::CashDeposit),
                                        "withdrawal" => self.t(Key::CashWithdrawal),
                                        "sale" => self.t(Key::CashSale),
                                        "refund" => self.t(Key::CashRefund),
                                        _ => row.kind.as_str(),
                                    };
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_4()
                                        .min_h(px(36.))
                                        .py_1()
                                        .border_t_1()
                                        .border_color(theme::line_soft())
                                        .text_sm()
                                        .child(
                                            div()
                                                .flex_none()
                                                .w(px(148.))
                                                .text_color(theme::muted())
                                                .child(self.date_time_label(row.created_at)),
                                        )
                                        .child(
                                            div().flex_1().min_w_0().child(label.to_owned()).when(
                                                // A charge says no more than its label.
                                                row.kind != "sale" && !row.reason.trim().is_empty(),
                                                |cell| {
                                                    cell.child(
                                                        div()
                                                            .text_color(theme::muted())
                                                            .child(row.reason.clone()),
                                                    )
                                                },
                                            ),
                                        )
                                        .child(
                                            div()
                                                .flex_none()
                                                .font_weight(FontWeight::MEDIUM)
                                                .child(money(row.amount_cents)),
                                        )
                                })),
                        ),
                )
            })
    }

    fn render_cash_form(
        &self,
        form: &RegisterForm,
        session: Option<&CashSession>,
        online: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let typed = parse_reviewed_amount(form.amount.read(cx).text());
        // While counting the drawer, show at once whether cash is over or short.
        let difference = session
            .filter(|_| matches!(form.action, Action::Close))
            .zip(typed)
            .map(|(session, counted)| i64::from(counted) - session.expected_cents);
        let difference_label = difference.map(|cents| match cents.signum() {
            0 => (self.t(Key::CashBalanced).to_owned(), theme::online()),
            1 => (
                i18n::fill(
                    self.t(Key::CashOver),
                    &[("amount", &self.amount_label(cents, "EUR"))],
                ),
                theme::warn(),
            ),
            _ => (
                i18n::fill(
                    self.t(Key::CashShort),
                    &[("amount", &self.amount_label(-cents, "EUR"))],
                ),
                theme::conflict_fg(),
            ),
        });
        div()
            .flex()
            .flex_col()
            .gap_2()
            .max_w(px(440.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(form.action.title())),
            )
            .when(form.command.is_none(), |view| {
                view.child(self.t(form.action.amount_label()))
                    .child(form.amount.clone())
                    .when_some(form.reason.clone(), |view, reason| {
                        view.child(self.t(Key::CashReason)).child(reason)
                    })
            })
            .when(form.command.is_some(), |view| {
                view.child(format!(
                    "{}: {}",
                    self.t(form.action.amount_label()),
                    typed.map_or_else(
                        || form.amount.read(cx).text().trim().to_owned(),
                        |cents| self.amount_label(i64::from(cents), "EUR"),
                    )
                ))
            })
            // Its line is there before the count is typed, so the buttons never move.
            .when(matches!(form.action, Action::Close), |view| {
                view.child(
                    div()
                        .min_h(px(24.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .when_some(difference_label, |line, (label, color)| {
                            line.text_color(color).child(label)
                        }),
                )
            })
            .when_some(form.error.clone(), |view, error| {
                view.child(div().text_color(theme::conflict_fg()).child(error))
            })
            .when(form.saving, |view| view.child(self.t(Key::CashPending)))
            .when(!online && !form.saving, |view| {
                view.child(self.t(Key::CashOffline))
            })
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap_2()
                    .pt_2()
                    .when(form.command.is_none(), |row| {
                        row.child(self.button(
                            "cancel-cash-action",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                if let Overlay::Cash(RegisterDesk::Ready(view)) = &mut root.overlay
                                {
                                    view.form = None;
                                    cx.notify();
                                }
                            }),
                        ))
                    })
                    .when(online && !form.saving, |row| {
                        row.child(self.button(
                            "confirm-cash-action",
                            self.t(form.action.title()),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.confirm_cash_action(cx)),
                        ))
                    }),
            )
    }
}
