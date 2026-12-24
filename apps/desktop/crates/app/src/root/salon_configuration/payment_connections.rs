//! What the counter talks to: the card terminal or cash machine of a payment method, and the
//! addresses told about every payment and refund. Each one has a signing secret that the server
//! gives once, so it stays on screen until someone says it is saved.
use super::*;
use sob_core::billing::connections::{
    DeliveryStatus, HookChange, HookDelivery, HookEvent, HookTest, NewPaymentHook, PaymentHook,
    TerminalConnection, endpoint_host, endpoint_url,
};
use sob_core::sync::TransportError;
use uuid::Uuid;

/// What a request, its result or a secret belongs to on the screen.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Owner {
    Method(Uuid),
    Hook(Uuid),
    NewHook,
}

enum Request {
    Hooks,
    Terminal(Uuid),
    Connect {
        method: Uuid,
        url: String,
        rotate: bool,
    },
    Disconnect(Uuid),
    TestTerminal(Uuid),
    Create(NewPaymentHook),
    Change(Uuid, HookChange),
    Delete(Uuid),
    TestHook(Uuid),
    Retry(Uuid, Uuid),
}

impl Request {
    fn owner(&self) -> Owner {
        match self {
            Self::Hooks | Self::Create(_) => Owner::NewHook,
            Self::Terminal(id)
            | Self::Connect { method: id, .. }
            | Self::Disconnect(id)
            | Self::TestTerminal(id) => Owner::Method(*id),
            Self::Change(id, _) | Self::Delete(id) | Self::TestHook(id) | Self::Retry(id, _) => {
                Owner::Hook(*id)
            }
        }
    }
}

enum Answer {
    Hooks(Vec<PaymentHook>),
    Terminal(TerminalConnection),
    /// The connection was changed: the methods list shows it too.
    Connected(TerminalConnection),
    Test(HookTest),
    /// The hooks as they are now, with the secret of the one just created or renewed.
    Changed(Vec<PaymentHook>, Option<(Owner, String)>),
}

struct MethodPanel {
    method: Uuid,
    /// None until it is read.
    saved: Option<Option<String>>,
    url: Entity<TextField>,
}

struct Secret {
    owner: Owner,
    value: String,
    copied: bool,
}

struct Notice {
    owner: Owner,
    text: String,
    wrong: bool,
}

struct NewHook {
    name: Entity<TextField>,
    url: Entity<TextField>,
    events: Vec<HookEvent>,
}

#[derive(Default)]
pub(super) struct Connections {
    pub busy: bool,
    method: Option<MethodPanel>,
    hooks: Option<Vec<PaymentHook>>,
    open_hook: Option<Uuid>,
    new_hook: Option<NewHook>,
    /// What is about to be disconnected or deleted, once more.
    confirming: Option<Owner>,
    secret: Option<Secret>,
    notice: Option<Notice>,
}

impl Connections {
    /// A secret nobody has kept yet, or an address being typed.
    pub fn dirty(&self, cx: &App) -> bool {
        let typed = |field: &Entity<TextField>| !field.read(cx).text().trim().is_empty();
        self.secret.is_some()
            || self
                .new_hook
                .as_ref()
                .is_some_and(|hook| typed(&hook.name) || typed(&hook.url))
            || self.method.as_ref().is_some_and(|panel| {
                panel.saved.as_ref().is_some_and(|saved| {
                    panel.url.read(cx).text().trim() != saved.as_deref().unwrap_or_default()
                })
            })
    }

    pub fn has_secret(&self) -> bool {
        self.secret.is_some()
    }
}

fn event_label(event: HookEvent) -> Key {
    match event {
        HookEvent::Payment => Key::HookPayments,
        HookEvent::Refund => Key::HookRefunds,
    }
}

impl Root {
    fn connections_mut(&mut self) -> Option<&mut Connections> {
        match &mut self.overlay {
            Overlay::SalonConfiguration(desk) if desk.counter.open => {
                Some(&mut desk.counter.connections)
            }
            _ => None,
        }
    }

    pub(super) fn open_payment_connections(&mut self, cx: &mut Context<Self>) {
        let (name, address) = (self.t(Key::HookNamePlaceholder), "https://");
        let Some(connections) = self.connections_mut() else {
            return;
        };
        if connections.new_hook.is_none() {
            let [name, url] = [name, address].map(|placeholder| {
                let field = cx.new(|cx| TextField::new(placeholder, false, cx));
                cx.observe(&field, |_, _, cx| cx.notify()).detach();
                field
            });
            connections.new_hook = Some(NewHook {
                name,
                url,
                events: HookEvent::ALL.to_vec(),
            });
        }
        self.request_connection(Request::Hooks, cx);
    }

    fn request_connection(&mut self, request: Request, cx: &mut Context<Self>) {
        if self.status.connectivity != Connectivity::Online {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        let instance = desk.instance.clone();
        let connections = &mut desk.counter.connections;
        if connections.busy {
            return;
        }
        let owner = request.owner();
        connections.busy = true;
        connections.notice = None;
        connections.confirming = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let changed = |secret| Ok(Answer::Changed(transport.payment_hooks()?, secret));
                    match request {
                        Request::Hooks => transport.payment_hooks().map(Answer::Hooks),
                        Request::Terminal(id) => {
                            transport.terminal_connection(id).map(Answer::Terminal)
                        }
                        Request::Connect {
                            method,
                            url,
                            rotate,
                        } => transport
                            .connect_terminal(method, &url, rotate)
                            .map(Answer::Connected),
                        Request::Disconnect(id) => {
                            transport.disconnect_terminal(id)?;
                            Ok(Answer::Connected(TerminalConnection {
                                url: None,
                                secret: None,
                            }))
                        }
                        Request::TestTerminal(id) => transport.test_terminal(id).map(Answer::Test),
                        Request::TestHook(id) => transport.test_payment_hook(id).map(Answer::Test),
                        // The secret is given once: a failed reload must not lose it.
                        Request::Create(hook) => {
                            let created = transport.create_payment_hook(&hook)?;
                            let secret = created.secret.clone().map(|value| (owner, value));
                            Ok(Answer::Changed(
                                transport.payment_hooks().unwrap_or_else(|_| vec![created]),
                                secret,
                            ))
                        }
                        Request::Change(id, change) => {
                            let updated = transport.update_payment_hook(id, change)?;
                            let secret = updated.secret.clone().map(|value| (owner, value));
                            Ok(Answer::Changed(
                                transport.payment_hooks().unwrap_or_else(|_| vec![updated]),
                                secret,
                            ))
                        }
                        Request::Delete(id) => {
                            transport.delete_payment_hook(id)?;
                            changed(None)
                        }
                        Request::Retry(id, delivery) => {
                            transport.retry_payment_hook(id, delivery)?;
                            changed(None)
                        }
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                if !matches!(&root.overlay, Overlay::SalonConfiguration(desk)
                    if Arc::ptr_eq(&desk.instance, &instance))
                {
                    return;
                }
                root.connection_answered(owner, result, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn connection_answered(
        &mut self,
        owner: Owner,
        result: Result<Answer, TransportError>,
        cx: &mut Context<Self>,
    ) {
        let notice = match &result {
            Ok(Answer::Test(test)) => Some((self.test_result(test), !test.ok)),
            Err(TransportError::BadRequest(message) | TransportError::Forbidden(message)) => {
                Some((sob_core::server_text::reason(self.locale, message), true))
            }
            Err(_) => Some((self.t(Key::ConnectionFailed).to_owned(), true)),
            Ok(_) => None,
        };
        let Some(connections) = self.connections_mut() else {
            return;
        };
        connections.busy = false;
        connections.notice = notice.map(|(text, wrong)| Notice { owner, text, wrong });
        let mut reload_methods = false;
        match result {
            Ok(Answer::Hooks(hooks)) => connections.hooks = Some(hooks),
            Ok(Answer::Terminal(connection)) | Ok(Answer::Connected(connection))
                if connections
                    .method
                    .as_ref()
                    .is_none_or(|panel| Owner::Method(panel.method) != owner) =>
            {
                // The panel was closed meanwhile; keep only a secret that cannot be read again.
                reload_methods = true;
                if let Some(value) = connection.secret {
                    connections.secret = Some(Secret {
                        owner,
                        value,
                        copied: false,
                    });
                }
            }
            Ok(Answer::Terminal(connection)) => {
                if let Some(panel) = &mut connections.method {
                    let url = connection.url.clone().unwrap_or_default();
                    panel.saved = Some(connection.url);
                    panel.url.update(cx, |field, cx| field.set_text(&url, cx));
                }
            }
            Ok(Answer::Connected(connection)) => {
                reload_methods = true;
                if let Some(panel) = &mut connections.method {
                    let url = connection.url.clone().unwrap_or_default();
                    panel.saved = Some(connection.url);
                    panel.url.update(cx, |field, cx| field.set_text(&url, cx));
                }
                if let Some(value) = connection.secret {
                    connections.secret = Some(Secret {
                        owner,
                        value,
                        copied: false,
                    });
                }
            }
            Ok(Answer::Changed(hooks, secret)) => {
                connections.hooks = Some(hooks);
                if let Some((owner, value)) = secret {
                    connections.secret = Some(Secret {
                        owner,
                        value,
                        copied: false,
                    });
                    if owner == Owner::NewHook
                        && let Some(form) = &mut connections.new_hook
                    {
                        for field in [&form.name, &form.url] {
                            field.update(cx, |field, cx| field.set_text("", cx));
                        }
                        form.events = HookEvent::ALL.to_vec();
                    }
                }
            }
            Ok(Answer::Test(_)) | Err(_) => {}
        }
        if reload_methods {
            self.reload_counter_methods(cx);
            self.refresh_counter_setup(cx);
        }
    }

    fn test_result(&self, test: &HookTest) -> String {
        let status = test.status.unwrap_or(if test.ok { 200 } else { 0 });
        let key = match test.error.as_deref() {
            _ if test.ok => Key::HookTestOk,
            Some("http") => Key::HookTestHttp,
            Some("timeout") => Key::HookTestTimeout,
            Some("not_public") => Key::HookTestNotPublic,
            _ => Key::HookTestUnreachable,
        };
        i18n::fill(self.t(key), &[("status", &status.to_string())])
    }

    fn toggle_terminal(&mut self, method: Uuid, cx: &mut Context<Self>) {
        let Some(connections) = self.connections_mut().filter(|state| !state.busy) else {
            return;
        };
        connections.confirming = None;
        connections.notice = None;
        if connections
            .method
            .take()
            .is_some_and(|panel| panel.method == method)
        {
            cx.notify();
            return;
        }
        let url = cx.new(|cx| TextField::new("https://", false, cx));
        cx.observe(&url, |_, _, cx| cx.notify()).detach();
        connections.method = Some(MethodPanel {
            method,
            saved: None,
            url,
        });
        self.request_connection(Request::Terminal(method), cx);
    }

    fn confirm_connection(&mut self, owner: Option<Owner>, cx: &mut Context<Self>) {
        if let Some(connections) = self.connections_mut() {
            connections.confirming = owner;
            cx.notify();
        }
    }

    fn connection_button(
        &self,
        id: String,
        label: Key,
        kind: Kind,
        request: impl Fn(&Self, &App) -> Option<Request> + 'static,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let selector = id.clone();
        self.button(
            SharedString::from(id),
            self.t(label),
            kind,
            cx.listener(move |root, _, _, cx| {
                if let Some(request) = request(root, cx) {
                    root.request_connection(request, cx);
                }
            }),
        )
        .debug_selector(move || selector.clone())
    }

    /// The result of the last request and the secret, next to what they belong to.
    fn render_connection_result(
        &self,
        connections: &Connections,
        owner: Owner,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when_some(
                connections
                    .notice
                    .as_ref()
                    .filter(|notice| notice.owner == owner),
                |view, notice| {
                    view.child(
                        div()
                            .debug_selector(|| "connection-notice".to_owned())
                            .text_sm()
                            .text_color(if notice.wrong {
                                theme::conflict_fg()
                            } else {
                                theme::online()
                            })
                            .child(notice.text.clone()),
                    )
                },
            )
            .when_some(
                connections
                    .secret
                    .as_ref()
                    .filter(|secret| secret.owner == owner),
                |view, secret| {
                    let value = secret.value.clone();
                    view.child(
                        div()
                            .debug_selector(|| "connection-secret".to_owned())
                            .flex()
                            .flex_col()
                            .gap_2()
                            .p_3()
                            .rounded(crate::theme::radius_md())
                            .bg(theme::accent_soft())
                            .child(
                                div()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(self.t(Key::HookSecret)),
                            )
                            .child(div().text_sm().child(self.t(Key::HookSecretHelp)))
                            .child(div().text_sm().child(secret.value.clone()))
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_2()
                                    .child(self.button(
                                        "connection-secret-copy",
                                        self.t(if secret.copied {
                                            Key::HookCopied
                                        } else {
                                            Key::HookCopy
                                        }),
                                        Kind::Primary,
                                        cx.listener(move |root, _, _, cx| {
                                            cx.write_to_clipboard(gpui::ClipboardItem::new_string(
                                                value.clone(),
                                            ));
                                            if let Some(secret) = root
                                                .connections_mut()
                                                .and_then(|state| state.secret.as_mut())
                                            {
                                                secret.copied = true;
                                            }
                                            cx.notify();
                                        }),
                                    ))
                                    .child(
                                        self.button(
                                            "connection-secret-saved",
                                            self.t(Key::HookSecretSaved),
                                            Kind::Ghost,
                                            cx.listener(|root, _, _, cx| {
                                                if let Some(connections) = root.connections_mut() {
                                                    connections.secret = None;
                                                }
                                                cx.notify();
                                            }),
                                        )
                                        .debug_selector(|| "connection-secret-saved".to_owned()),
                                    ),
                            ),
                    )
                },
            )
    }

    /// Asks once more before an address stops receiving anything.
    fn render_connection_confirm(
        &self,
        owner: Owner,
        (title, help, action): (String, Key, Key),
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(div().font_weight(FontWeight::SEMIBOLD).child(title))
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(help)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(self.connection_button(
                        "connection-confirm".to_owned(),
                        action,
                        Kind::Danger,
                        move |_, _| match owner {
                            Owner::Method(id) => Some(Request::Disconnect(id)),
                            Owner::Hook(id) => Some(Request::Delete(id)),
                            Owner::NewHook => None,
                        },
                        cx,
                    ))
                    .child(self.button(
                        "connection-keep",
                        self.t(Key::Cancel),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.confirm_connection(None, cx)),
                    )),
            )
    }

    /// Connects a payment method with the device that charges it.
    pub(super) fn render_terminal_connection(
        &self,
        connections: &Connections,
        method: Uuid,
        connected: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let owner = Owner::Method(method);
        let panel = connections
            .method
            .as_ref()
            .filter(|panel| panel.method == method);
        let toggle = self
            .button(
                SharedString::from(format!("terminal-{method}")),
                self.t(match (panel.is_some(), connected) {
                    (true, _) => Key::TerminalHide,
                    (false, true) => Key::TerminalConnected,
                    (false, false) => Key::TerminalOpen,
                }),
                Kind::Ghost,
                cx.listener(move |root, _, _, cx| root.toggle_terminal(method, cx)),
            )
            .debug_selector(|| "terminal-connection".to_owned());
        let view = div()
            .flex()
            .flex_col()
            .gap_2()
            .child(div().flex().child(toggle));
        let Some(panel) = panel else {
            return view.child(self.render_connection_result(connections, owner, cx));
        };
        let view = view.child(
            div()
                .text_sm()
                .text_color(theme::muted())
                .child(self.t(Key::TerminalHelp)),
        );
        let Some(saved) = &panel.saved else {
            return if connections.busy {
                view.child(self.t(Key::CloudWorkspacesLoading))
            } else {
                view.child(self.render_connection_result(connections, owner, cx))
            };
        };
        if connections.confirming == Some(owner) {
            return view.child(self.render_connection_confirm(
                owner,
                (
                    self.t(Key::TerminalDisconnectTitle).to_owned(),
                    Key::TerminalDisconnectHelp,
                    Key::TerminalDisconnect,
                ),
                cx,
            ));
        }
        let typed = panel.url.read(cx).text().trim().to_owned();
        let changed = typed != saved.as_deref().unwrap_or_default();
        let idle = !connections.busy && !connections.has_secret();
        view.child(self.label(Key::HookUrl))
            .child(panel.url.clone())
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::HookUrlHelp)),
            )
            .child(self.render_connection_result(connections, owner, cx))
            .when(connections.busy, |view| {
                view.child(self.t(Key::CheckoutRecording))
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when_some(
                        endpoint_url(&typed).filter(|_| changed && idle),
                        |row, url| {
                            row.child(self.connection_button(
                                "terminal-save".to_owned(),
                                if saved.is_some() {
                                    Key::TerminalSaveUrl
                                } else {
                                    Key::TerminalSave
                                },
                                Kind::Primary,
                                move |_, _| {
                                    Some(Request::Connect {
                                        method,
                                        url: url.clone(),
                                        rotate: false,
                                    })
                                },
                                cx,
                            ))
                        },
                    )
                    .when_some(saved.clone().filter(|_| !connections.busy), |row, url| {
                        row.child(self.connection_button(
                            "terminal-test".to_owned(),
                            Key::HookTest,
                            Kind::Ghost,
                            move |_, _| Some(Request::TestTerminal(method)),
                            cx,
                        ))
                        .when(idle, |row| {
                            row.child(self.connection_button(
                                "terminal-rotate".to_owned(),
                                Key::HookRotate,
                                Kind::Ghost,
                                move |_, _| {
                                    Some(Request::Connect {
                                        method,
                                        url: url.clone(),
                                        rotate: true,
                                    })
                                },
                                cx,
                            ))
                            .child(self.button(
                                "terminal-disconnect",
                                self.t(Key::TerminalDisconnect),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.confirm_connection(Some(owner), cx)
                                }),
                            ))
                        })
                    }),
            )
    }

    /// Addresses told about every confirmed payment and refund.
    pub(super) fn render_payment_hooks(
        &self,
        connections: &Connections,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let view = div()
            .debug_selector(|| "payment-hooks".to_owned())
            .flex()
            .flex_col()
            .gap_3()
            .pt_4()
            .border_t_1()
            .border_color(theme::line_soft())
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::HooksTitle)),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::HooksHelp)),
            );
        let Some(hooks) = &connections.hooks else {
            return if connections.busy {
                view.child(self.t(Key::CloudWorkspacesLoading))
            } else {
                view.child(self.render_connection_result(connections, Owner::NewHook, cx))
                    .child(div().flex().child(self.connection_button(
                        "hooks-reload".to_owned(),
                        Key::OfflinePaymentRetry,
                        Kind::Ghost,
                        |_, _| Some(Request::Hooks),
                        cx,
                    )))
            };
        };
        view.children(
            hooks
                .iter()
                .map(|hook| self.render_payment_hook(connections, hook, cx)),
        )
        .child(self.render_connection_result(connections, Owner::NewHook, cx))
        .when_some(
            connections
                .new_hook
                .as_ref()
                .filter(|_| !connections.has_secret()),
            |view, form| view.child(self.render_new_hook(connections, form, cx)),
        )
    }

    fn render_new_hook(
        &self,
        connections: &Connections,
        form: &NewHook,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let ready = NewPaymentHook::new(
            form.name.read(cx).text(),
            form.url.read(cx).text(),
            &form.events,
        );
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::HookAdd)),
            )
            .child(self.label(Key::HookName))
            .child(form.name.clone())
            .child(self.label(Key::HookUrl))
            .child(form.url.clone())
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::HookUrlHelp)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_4()
                    .children(HookEvent::ALL.map(|event| {
                        self.checkbox(
                            SharedString::from(format!("hook-new-{event:?}")),
                            self.t(event_label(event)),
                            form.events.contains(&event),
                            cx.listener(move |root, _, _, cx| {
                                if let Some(form) = root
                                    .connections_mut()
                                    .and_then(|state| state.new_hook.as_mut())
                                {
                                    if form.events.contains(&event) {
                                        form.events.retain(|chosen| *chosen != event);
                                    } else {
                                        form.events.push(event);
                                    }
                                    cx.notify();
                                }
                            }),
                        )
                    })),
            )
            .when_some(ready.filter(|_| !connections.busy), |view, hook| {
                view.child(div().flex().child(self.connection_button(
                    "hook-create".to_owned(),
                    Key::HookAdd,
                    Kind::Primary,
                    move |_, _| Some(Request::Create(hook.clone())),
                    cx,
                )))
            })
    }

    fn render_payment_hook(
        &self,
        connections: &Connections,
        hook: &PaymentHook,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let id = hook.id;
        let owner = Owner::Hook(id);
        let enabled = hook.enabled;
        let open = connections.open_hook == Some(id);
        let events = hook
            .events
            .iter()
            .map(|event| self.t(event_label(*event)))
            .collect::<Vec<_>>()
            .join(" · ");
        let card = div()
            .debug_selector(|| "payment-hook".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .rounded(crate::theme::radius_md())
            .border_1()
            .border_color(theme::line())
            .child(self.checkbox(
                SharedString::from(format!("hook-enabled-{id}")),
                hook.name.clone(),
                enabled,
                cx.listener(move |root, _, _, cx| {
                    root.request_connection(Request::Change(id, HookChange::Enable(!enabled)), cx)
                }),
            ))
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(format!("{} · {events}", endpoint_host(&hook.url))),
            )
            .child(self.render_connection_result(connections, owner, cx));
        if connections.confirming == Some(owner) {
            return card.child(self.render_connection_confirm(
                owner,
                (
                    i18n::fill(self.t(Key::HookDeleteTitle), &[("name", &hook.name)]),
                    Key::HookDeleteHelp,
                    Key::HookDelete,
                ),
                cx,
            ));
        }
        card.child(
            div()
                .flex()
                .flex_wrap()
                .gap_2()
                .when(!connections.busy, |row| {
                    row.child(self.connection_button(
                        format!("hook-test-{id}"),
                        Key::HookTest,
                        Kind::Ghost,
                        move |_, _| Some(Request::TestHook(id)),
                        cx,
                    ))
                })
                .child(self.button(
                    SharedString::from(format!("hook-more-{id}")),
                    self.t(if open { Key::HookLess } else { Key::HookMore }),
                    Kind::Ghost,
                    cx.listener(move |root, _, _, cx| {
                        if let Some(connections) = root.connections_mut() {
                            connections.open_hook =
                                (connections.open_hook != Some(id)).then_some(id);
                            cx.notify();
                        }
                    }),
                )),
        )
        .when(open, |card| {
            card.child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::MEDIUM)
                    .child(self.t(Key::HookDeliveries)),
            )
            .when(hook.deliveries.is_empty(), |card| {
                card.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::HookNoDeliveries)),
                )
            })
            .children(
                hook.deliveries
                    .iter()
                    .map(|delivery| self.render_delivery(id, delivery, connections.busy, cx)),
            )
            .when(!connections.busy && !connections.has_secret(), |card| {
                card.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(self.connection_button(
                            format!("hook-rotate-{id}"),
                            Key::HookRotate,
                            Kind::Ghost,
                            move |_, _| Some(Request::Change(id, HookChange::RotateSecret)),
                            cx,
                        ))
                        .child(self.button(
                            SharedString::from(format!("hook-delete-{id}")),
                            self.t(Key::HookDelete),
                            Kind::Danger,
                            cx.listener(move |root, _, _, cx| {
                                root.confirm_connection(Some(owner), cx)
                            }),
                        )),
                )
            })
        })
    }

    fn render_delivery(
        &self,
        hook: Uuid,
        delivery: &HookDelivery,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let state = self.t(match delivery.status {
            DeliveryStatus::Delivered => Key::HookDelivered,
            DeliveryStatus::Failed => Key::HookFailed,
            DeliveryStatus::Pending if delivery.attempts > 0 => Key::HookRetrying,
            DeliveryStatus::Pending => Key::HookPending,
        });
        let state = match delivery.response_status {
            Some(status) => format!("{state} ({status})"),
            None => state.to_owned(),
        };
        let id = delivery.id;
        div()
            .flex()
            .items_center()
            .justify_between()
            .gap_3()
            .py_1()
            .border_t_1()
            .border_color(theme::line_soft())
            .text_sm()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(format!("{} · {state}", self.t(event_label(delivery.event))))
                    .child(
                        div()
                            .text_color(theme::muted())
                            .child(self.date_time_label(delivery.created_at)),
                    ),
            )
            .when(delivery.can_retry() && !busy, |row| {
                row.child(self.connection_button(
                    format!("hook-retry-{id}"),
                    Key::OfflinePaymentRetry,
                    Kind::Ghost,
                    move |_, _| Some(Request::Retry(hook, id)),
                    cx,
                ))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[gpui::test]
    async fn the_secret_stays_until_someone_keeps_it(cx: &mut gpui::TestAppContext) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(1400.)));
        let method = Uuid::now_v7();
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            root.open_salon_configuration(cx);
            let Overlay::SalonConfiguration(desk) = &mut root.overlay else {
                panic!("the settings did not open")
            };
            desk.counter.open = true;
            root.open_payment_connections(cx);
            let connections = root.connections_mut().unwrap();
            connections.busy = false;
            let url = cx.new(|cx| TextField::new("https://", false, cx));
            connections.method = Some(MethodPanel {
                method,
                saved: Some(None),
                url,
            });
            root.connection_answered(
                Owner::Method(method),
                Ok(Answer::Connected(TerminalConnection {
                    url: Some("https://tpv.example/cobro".into()),
                    secret: Some("whsec_1".into()),
                })),
                cx,
            );
            let hook = serde_json::from_value(json!({
                "id": Uuid::now_v7(), "name": "Contabilidad", "url": "https://a.example/x",
                "events": ["payment.succeeded"], "enabled": true,
                "deliveries": [{"id": Uuid::now_v7(), "event": "payment.succeeded",
                    "status": "failed", "attempts": 3, "responseStatus": 500, "error": null,
                    "createdAt": "2026-03-02T10:00:00Z", "nextAttemptAt": null}]
            }))
            .unwrap();
            root.connection_answered(Owner::NewHook, Ok(Answer::Hooks(vec![hook])), cx);
            let connections = root.connections_mut().unwrap();
            assert!(connections.dirty(cx), "a secret nobody kept blocks closing");
            assert_eq!(
                connections.method.as_ref().unwrap().saved,
                Some(Some("https://tpv.example/cobro".into()))
            );
            root.connection_answered(
                Owner::NewHook,
                Ok(Answer::Test(HookTest {
                    ok: false,
                    status: Some(502),
                    error: Some("http".into()),
                })),
                cx,
            );
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("payment-hook").is_some());
        assert!(cx.debug_bounds("connection-notice").is_some());
        assert!(
            cx.debug_bounds("hook-create").is_none(),
            "a second secret would replace the one on screen"
        );
        root.update(cx, |root, cx| {
            let connections = root.connections_mut().unwrap();
            assert!(connections.notice.as_ref().unwrap().text.contains("502"));
            connections.secret = None;
            assert!(!connections.dirty(cx));
        });
    }
}
