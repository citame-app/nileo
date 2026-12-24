//! "Mostrador y recibos": the payment methods the counter offers. Enable, disable and rename the
//! built-in cash and card methods and add the salon's own (Bizum, transfer...) with their kind.
//! Online only, like the web settings: the server owns the list every receipt reads.
use super::*;
use sob_core::billing::counter::{CounterKind, CounterMethod, counter_method_name};
use uuid::Uuid;

const KINDS: [(CounterKind, Key); 3] = [
    (CounterKind::Cash, Key::CounterKindCash),
    (CounterKind::Card, Key::CounterKindCard),
    (CounterKind::Other, Key::CounterKindOther),
];

pub(super) struct CounterDesk {
    pub open: bool,
    /// Opened from Settings, so going back returns there.
    direct: bool,
    pub busy: bool,
    rows: Vec<MethodRow>,
    new_name: Option<Entity<TextField>>,
    new_kind: CounterKind,
    notice: Option<Key>,
    pub connections: payment_connections::Connections,
}

impl Default for CounterDesk {
    fn default() -> Self {
        Self {
            open: false,
            direct: false,
            busy: false,
            rows: Vec::new(),
            new_name: None,
            new_kind: CounterKind::Other,
            notice: None,
            connections: Default::default(),
        }
    }
}

struct MethodRow {
    method: CounterMethod,
    name: Entity<TextField>,
}

enum Change {
    Load,
    Create(String, CounterKind),
    Rename(Uuid, Option<String>),
    Toggle(Uuid, bool),
}

/// The translated name of a built-in method, used when the salon keeps the default.
fn builtin_key(builtin: Option<&str>) -> Option<Key> {
    match builtin {
        Some("cash") => Some(Key::PaymentCash),
        Some("external_card") => Some(Key::PaymentCard),
        _ => None,
    }
}

/// What a rename sends, as the web does: a built-in method typed back to its default name (or
/// left empty) restores the default. `None` means nothing to send.
fn rename_target(method: &CounterMethod, typed: &str, fallback: &str) -> Option<Option<String>> {
    let trimmed = typed.trim();
    let next = if method.builtin.is_some() && (trimmed.is_empty() || trimmed == fallback) {
        None
    } else {
        Some(counter_method_name(trimmed)?)
    };
    (next != method.name).then_some(next)
}

impl CounterDesk {
    pub fn dirty(&self, cx: &App) -> bool {
        self.new_name
            .as_ref()
            .is_some_and(|field| !field.read(cx).text().trim().is_empty())
            || self.connections.dirty(cx)
    }

    pub fn is_busy(&self) -> bool {
        self.busy || self.connections.busy
    }

    pub fn reset_request(&mut self) {
        self.busy = false;
        self.connections.busy = false;
    }
}

impl Root {
    /// The payment methods, their terminals and the payment notifications, straight from Settings.
    pub(in crate::root) fn open_counter_settings(&mut self, cx: &mut Context<Self>) {
        self.open_salon_configuration(cx);
        if let Overlay::SalonConfiguration(desk) = &mut self.overlay {
            desk.counter.direct = true;
            self.open_counter_methods(cx);
        }
    }

    pub(super) fn open_counter_methods(&mut self, cx: &mut Context<Self>) {
        let placeholder = self.t(Key::CounterMethodName);
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        desk.counter.open = true;
        if desk.counter.new_name.is_none() {
            let field = cx.new(|cx| TextField::new(placeholder, false, cx));
            cx.observe(&field, |_, _, cx| cx.notify()).detach();
            desk.counter.new_name = Some(field);
        }
        cx.notify();
        self.change_counter_methods(Change::Load, cx);
        self.open_payment_connections(cx);
    }

    pub(super) fn reload_counter_methods(&mut self, cx: &mut Context<Self>) {
        self.change_counter_methods(Change::Load, cx);
    }

    fn close_counter_methods(&mut self, cx: &mut Context<Self>) {
        if let Overlay::SalonConfiguration(desk) = &mut self.overlay
            && !desk.counter.is_busy()
            && !desk.counter.connections.has_secret()
        {
            let direct = desk.counter.direct;
            desk.counter = CounterDesk::default();
            if direct {
                self.close_salon_configuration(cx);
            }
            cx.notify();
        }
    }

    fn change_counter_methods(&mut self, change: Change, cx: &mut Context<Self>) {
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
        let panel = &mut desk.counter;
        if !panel.open || panel.busy {
            return;
        }
        let writing = !matches!(change, Change::Load);
        panel.busy = true;
        panel.notice = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    match change {
                        Change::Load => Ok(()),
                        Change::Create(name, kind) => {
                            transport.create_counter_method(&name, kind).map(drop)
                        }
                        Change::Rename(id, name) => transport
                            .update_counter_method(id, Some(name.as_deref()), None)
                            .map(drop),
                        Change::Toggle(id, enabled) => transport
                            .update_counter_method(id, None, Some(enabled))
                            .map(drop),
                    }
                    .and_then(|()| transport.counter_methods())
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let placeholder = root.t(Key::CounterMethodName);
                let fallbacks: Vec<_> = [Key::PaymentCash, Key::PaymentCard]
                    .map(|key| root.t(key))
                    .to_vec();
                let Overlay::SalonConfiguration(desk) = &mut root.overlay else {
                    return;
                };
                if !Arc::ptr_eq(&desk.instance, &instance) {
                    return;
                }
                let panel = &mut desk.counter;
                panel.busy = false;
                match result {
                    Ok(methods) => {
                        panel.rows = methods
                            .into_iter()
                            .map(|method| {
                                let fallback = match method.builtin.as_deref() {
                                    Some("cash") => fallbacks[0],
                                    Some("external_card") => fallbacks[1],
                                    _ => "",
                                };
                                let text = method.name.clone().unwrap_or(fallback.to_owned());
                                let name = cx.new(|cx| {
                                    let mut field = TextField::new(placeholder, false, cx);
                                    field.set_text(&text, cx);
                                    field
                                });
                                cx.observe(&name, |_, _, cx| cx.notify()).detach();
                                MethodRow { method, name }
                            })
                            .collect();
                        if writing {
                            panel.notice = Some(Key::CounterMethodsSaved);
                            if let Some(field) = &panel.new_name {
                                field.update(cx, |field, cx| field.set_text("", cx));
                            }
                        }
                        if writing {
                            root.refresh_counter_setup(cx);
                        }
                    }
                    Err(_) => {
                        panel.notice = Some(if writing {
                            Key::CounterMethodsFailed
                        } else {
                            Key::CounterMethodsLoadFailed
                        });
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_counter_methods(
        &self,
        panel: &CounterDesk,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let idle = online && !panel.busy;
        let new_name = panel
            .new_name
            .as_ref()
            .and_then(|field| counter_method_name(field.read(cx).text()));
        let new_kind = panel.new_kind;
        let rows = panel.rows.iter().map(|row| {
            let method = &row.method;
            let id = method.id;
            let fallback = builtin_key(method.builtin.as_deref()).map_or("", |key| self.t(key));
            let kind = KINDS
                .iter()
                .find(|(kind, _)| *kind == method.kind)
                .map_or(Key::CounterKindOther, |(_, key)| *key);
            let rename = rename_target(method, row.name.read(cx).text(), fallback);
            let enabled = method.enabled;
            div()
                .flex()
                .flex_col()
                .gap_2()
                .p_3()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::line())
                .child(div().text_sm().text_color(theme::muted()).child(format!(
                    "{} · {}",
                    self.t(Key::CounterMethodKind),
                    self.t(kind)
                )))
                .child(row.name.clone())
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(self.chip(
                            SharedString::from(format!("counter-method-enabled-{id}")),
                            self.t(if enabled {
                                Key::CounterMethodEnabled
                            } else {
                                Key::CounterMethodDisabled
                            }),
                            enabled,
                            cx.listener(move |root, _, _, cx| {
                                root.change_counter_methods(Change::Toggle(id, !enabled), cx)
                            }),
                        ))
                        .when_some(rename.filter(|_| idle), |view, name| {
                            view.child(self.button(
                                SharedString::from(format!("counter-method-rename-{id}")),
                                self.t(Key::CounterMethodRename),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.change_counter_methods(
                                        Change::Rename(id, name.clone()),
                                        cx,
                                    )
                                }),
                            ))
                        }),
                )
                .child(self.render_terminal_connection(&panel.connections, id, method.terminal, cx))
        });
        div()
            .p_1()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::CounterMethodsTitle)),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::CounterMethodsHelp)),
            )
            .when(!online, |body| body.child(self.t(Key::NumberingOffline)))
            .when(panel.busy, |body| {
                body.child(self.t(Key::CloudWorkspacesLoading))
            })
            .when_some(panel.notice, |body, notice| body.child(self.t(notice)))
            .children(rows)
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::CounterMethodAdd)),
            )
            .when_some(panel.new_name.clone(), |body, field| body.child(field))
            .child(self.label(Key::CounterMethodKind))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .children(KINDS.iter().enumerate().map(|(index, (kind, label))| {
                        let kind = *kind;
                        self.chip(
                            ("counter-method-kind", index),
                            self.t(*label),
                            kind == new_kind,
                            cx.listener(move |root, _, _, cx| {
                                if let Overlay::SalonConfiguration(desk) = &mut root.overlay {
                                    desk.counter.new_kind = kind;
                                    cx.notify();
                                }
                            }),
                        )
                    })),
            )
            .child(div().flex().flex_wrap().gap_2().when_some(
                new_name.filter(|_| idle),
                |view, name| {
                    view.child(self.button(
                        "counter-method-create",
                        self.t(Key::CounterMethodAdd),
                        Kind::Primary,
                        cx.listener(move |root, _, _, cx| {
                            root.change_counter_methods(Change::Create(name.clone(), new_kind), cx)
                        }),
                    ))
                },
            ))
            .child(self.render_payment_hooks(&panel.connections, cx))
            .child(div().flex().when(
                !panel.is_busy() && !panel.connections.has_secret(),
                |view| {
                    view.child(self.button(
                        "counter-methods-close",
                        self.t(Key::Back),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.close_counter_methods(cx)),
                    ))
                },
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn method(builtin: Option<&str>, name: Option<&str>) -> CounterMethod {
        serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(), "builtin": builtin, "name": name,
            "kind": "cash", "enabled": true, "position": 0
        }))
        .unwrap()
    }

    #[test]
    fn renames_restore_built_in_names_and_skip_unchanged_ones() {
        let cash = method(Some("cash"), None);
        assert_eq!(rename_target(&cash, "Efectivo", "Efectivo"), None);
        assert_eq!(rename_target(&cash, "  ", "Efectivo"), None);
        assert_eq!(
            rename_target(&cash, " Caja ", "Efectivo"),
            Some(Some("Caja".to_owned()))
        );
        let renamed = method(Some("cash"), Some("Caja"));
        assert_eq!(rename_target(&renamed, "Efectivo", "Efectivo"), Some(None));
        let bizum = method(None, Some("Bizum"));
        assert_eq!(rename_target(&bizum, "", ""), None);
        assert_eq!(
            rename_target(&bizum, "Bizum empresa", ""),
            Some(Some("Bizum empresa".to_owned()))
        );
    }
}
