use super::*;
use sob_core::messages::{Author, LIVE_TOPIC, MessagePage, Threads};
use sob_core::sync::TransportError;

/// Client conversations on Desktop: read the inbox, open a thread and answer while online.
pub(super) struct Desk {
    instance: Arc<()>,
    reply: Entity<TextField>,
    _reply: Subscription,
    /// Key of the answer being sent, kept until it is stored so a retry is not duplicated.
    reply_key: String,
    page: u32,
    threads: Option<Threads>,
    selected: Option<String>,
    thread: Option<MessagePage>,
    busy: bool,
    error: Option<Key>,
    observed_revision: i64,
}

enum Action {
    Threads,
    Open(String),
    Reply(String, String),
}

enum Reply {
    Threads(Threads),
    Thread(Threads, MessagePage),
}

fn error_key(error: &TransportError) -> Key {
    match error {
        TransportError::Unauthorized | TransportError::Forbidden(_) => Key::MessagesDenied,
        TransportError::Offline(_) => Key::MessagesOffline,
        _ => Key::MessagesFailed,
    }
}

impl Root {
    pub(super) fn open_messages(&mut self, cx: &mut Context<Self>) {
        let reply = cx.new(|cx| TextField::new(self.t(Key::MessagesWrite), false, cx));
        let subscription = cx.subscribe(&reply, |root: &mut Root, _, event, cx| {
            if matches!(event, FieldEvent::Submit) {
                root.send_message_reply(cx);
            }
        });
        self.overlay = Overlay::Messages(Box::new(Desk {
            instance: Arc::new(()),
            reply,
            _reply: subscription,
            reply_key: uuid::Uuid::now_v7().to_string(),
            page: 1,
            threads: None,
            selected: None,
            thread: None,
            busy: false,
            error: None,
            observed_revision: 0,
        }));
        self.run_messages(Action::Threads, cx);
    }

    pub(super) fn refresh_messages(&mut self, reconnected: bool, cx: &mut Context<Self>) {
        let Overlay::Messages(desk) = &self.overlay else {
            return;
        };
        if desk.busy {
            return;
        }
        let changed = self
            .svc
            .store
            .live_view_revision(LIVE_TOPIC)
            .ok()
            .is_some_and(|revision| revision != desk.observed_revision);
        if reconnected || changed {
            let action = desk.selected.clone().map_or(Action::Threads, Action::Open);
            self.run_messages(action, cx);
        }
    }

    fn page_messages(&mut self, page: u32, cx: &mut Context<Self>) {
        if let Overlay::Messages(desk) = &mut self.overlay
            && !desk.busy
        {
            desk.page = page.max(1);
            self.run_messages(Action::Threads, cx);
        }
    }

    fn open_message_thread(&mut self, client_id: String, cx: &mut Context<Self>) {
        if let Overlay::Messages(desk) = &mut self.overlay {
            if desk.selected.as_deref() != Some(client_id.as_str()) {
                desk.thread = None;
                desk.reply_key = uuid::Uuid::now_v7().to_string();
            }
            desk.selected = Some(client_id.clone());
        }
        self.run_messages(Action::Open(client_id), cx);
    }

    fn send_message_reply(&mut self, cx: &mut Context<Self>) {
        let Overlay::Messages(desk) = &self.overlay else {
            return;
        };
        let body = desk.reply.read(cx).text().trim().to_owned();
        let Some(client_id) = desk.selected.clone() else {
            return;
        };
        if body.is_empty() || body.chars().count() > 2000 {
            return;
        }
        self.run_messages(Action::Reply(client_id, body), cx);
    }

    fn run_messages(&mut self, action: Action, cx: &mut Context<Self>) {
        let Overlay::Messages(desk) = &mut self.overlay else {
            return;
        };
        if desk.busy {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            desk.error = Some(Key::MessagesOffline);
            cx.notify();
            return;
        };
        desk.observed_revision = self
            .svc
            .store
            .live_view_revision(LIVE_TOPIC)
            .unwrap_or_default();
        let instance = desk.instance.clone();
        let session = self.svc.session.clone();
        let page = desk.page;
        let key = desk.reply_key.clone();
        let replying = matches!(action, Action::Reply(..));
        desk.busy = true;
        desk.error = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let thread = match action {
                        Action::Threads => None,
                        Action::Open(id) => Some(transport.read_messages(&id)?),
                        Action::Reply(id, body) => {
                            transport.reply_message(&id, &body, &key)?;
                            Some(transport.read_messages(&id)?)
                        }
                    };
                    let threads = transport.message_threads(page)?;
                    Ok::<_, TransportError>(match thread {
                        Some(thread) => Reply::Thread(threads, thread),
                        None => Reply::Threads(threads),
                    })
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Messages(desk) = &mut root.overlay else {
                    return;
                };
                if !Arc::ptr_eq(&instance, &desk.instance) {
                    return;
                }
                desk.busy = false;
                match result {
                    Ok(Reply::Threads(threads)) => {
                        desk.page = threads.page;
                        desk.threads = Some(threads);
                    }
                    Ok(Reply::Thread(threads, thread)) => {
                        if replying {
                            desk.reply.update(cx, |field, cx| field.clear(cx));
                            desk.reply_key = uuid::Uuid::now_v7().to_string();
                        }
                        desk.page = threads.page;
                        desk.threads = Some(threads);
                        desk.thread = Some(thread);
                    }
                    Err(error) => desk.error = Some(error_key(&error)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_messages(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let width = (viewport.width - px(32.)).clamp(px(280.), px(960.));
        let height = (viewport.height - px(32.)).clamp(px(240.), px(780.));
        let (width, height) = self.page_size_or((width, height));
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .child(self.t(Key::Messages)),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .when(online, |row| {
                        row.child(self.button(
                            "messages-usage",
                            self.t(Key::OpsUsage),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_operations(super::operations::Tab::Usage, cx)
                            }),
                        ))
                    })
                    .child(self.button(
                        "messages-close",
                        self.t(Key::Close),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
                    )),
            );
        let mut list = div()
            .id("message-threads")
            .debug_selector(|| "message-threads".into())
            .overflow_y_scroll()
            .min_h_0()
            .w(px(300.))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap_2();
        if let Some(threads) = desk.threads.as_ref() {
            if threads.threads.is_empty() {
                list = list.child(div().text_sm().child(self.t(Key::MessagesNoThreads)));
            }
            for (index, thread) in threads.threads.iter().enumerate() {
                let id = thread.client_id.clone();
                let selected = desk.selected.as_deref() == Some(id.as_str());
                let mut title = thread.client_name.clone();
                if thread.unread > 0 {
                    title.push_str(&format!(" ({})", thread.unread));
                }
                let preview = if thread.last_author == Author::Staff {
                    format!("{}: {}", self.t(Key::MessagesSalon), thread.preview)
                } else {
                    thread.preview.clone()
                };
                list = list.child(
                    div()
                        .id(("message-thread", index))
                        .p_2()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(if selected {
                            theme::accent()
                        } else {
                            theme::line()
                        })
                        .cursor_pointer()
                        .on_click(cx.listener(move |root, _, _, cx| {
                            root.open_message_thread(id.clone(), cx)
                        }))
                        .child(
                            div()
                                .text_sm()
                                .when(thread.unread > 0, |row| {
                                    row.font_weight(FontWeight::SEMIBOLD)
                                })
                                .child(title),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .truncate()
                                .child(preview),
                        ),
                );
            }
            let pages = threads.total.div_ceil(u64::from(threads.page_size.max(1)));
            if pages > 1 {
                let page = threads.page;
                list = list.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .when(page > 1, |row| {
                            row.child(self.button(
                                "messages-prev",
                                self.t(Key::InboxPrevious),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.page_messages(page - 1, cx)),
                            ))
                        })
                        .child(div().text_sm().child(format!("{page} / {pages}")))
                        .when(u64::from(page) < pages, |row| {
                            row.child(self.button(
                                "messages-next",
                                self.t(Key::InboxNext),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.page_messages(page + 1, cx)),
                            ))
                        }),
                );
            }
        } else if desk.busy {
            list = list.child(div().text_sm().child(self.t(Key::ReportLoading)));
        }
        let conversation = self.render_message_thread(desk, online, cx);
        let mut body = div().flex().flex_col().gap_3().child(header);
        if let Some(error) = desk.error {
            body = body.child(
                div()
                    .text_sm()
                    .text_color(theme::conflict_fg())
                    .child(self.t(error)),
            );
        }
        body = body.child(
            div()
                .flex()
                .gap_3()
                .min_h_0()
                .flex_1()
                .child(list)
                .child(conversation),
        );
        self.modal_with_height(body, width, height, Some(cx))
    }

    fn render_message_thread(
        &self,
        desk: &Desk,
        online: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let pane = div().flex_1().min_w_0().flex().flex_col().gap_2();
        let Some(page) = desk.thread.as_ref() else {
            // With no conversation at all the list already says so.
            if desk.threads.as_ref().is_some_and(|list| list.total == 0) {
                return pane;
            }
            return pane.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::MessagesChoose)),
            );
        };
        let tz = self.tz;
        let messages = div()
            .id("message-conversation")
            .debug_selector(|| "message-conversation".into())
            .overflow_y_scroll()
            .min_h_0()
            .flex_1()
            .flex()
            .flex_col()
            .gap_2()
            .children(page.messages.iter().map(|message| {
                let mine = message.author == Author::Staff;
                let who = match message.author {
                    Author::Staff => message
                        .staff_name
                        .clone()
                        .unwrap_or_else(|| self.t(Key::MessagesSalon).to_owned()),
                    Author::Client => self.t(Key::MessagesClient).to_owned(),
                };
                let at = message.created_at.with_timezone(&tz);
                div().flex().when(mine, |row| row.justify_end()).child(
                    div()
                        .max_w(px(460.))
                        .p_2()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .when(mine, |bubble| bubble.bg(theme::bg()))
                        .child(div().text_xs().text_color(theme::muted()).child(format!(
                            "{who} · {} {:02}:{:02}",
                            i18n::date_label(self.locale, at.date_naive()),
                            at.hour(),
                            at.minute()
                        )))
                        .child(div().text_sm().child(message.body.clone())),
                )
            }));
        pane.child(messages).child(
            div()
                .flex()
                .items_end()
                .gap_2()
                .child(div().flex_1().min_w_0().child(desk.reply.clone()))
                .when(online && !desk.busy, |row| {
                    row.child(self.button(
                        "messages-send",
                        self.t(Key::MessagesSend),
                        Kind::Primary,
                        cx.listener(|root, _, _, cx| root.send_message_reply(cx)),
                    ))
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn lists_threads_and_shows_an_open_conversation(cx: &mut TestAppContext) {
        let (_dir, config) = super::super::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1000.), px(800.)));
        root.update(cx, |root, cx| {
            root.open_messages(cx);
            let Overlay::Messages(desk) = &mut root.overlay else {
                panic!("missing messages");
            };
            desk.busy = false;
            desk.error = None;
            desk.threads = Some(
                serde_json::from_value(serde_json::json!({
                    "threads": [{
                        "clientId": "0198f5a0-7b1c-7000-8000-000000000301",
                        "clientName": "Lucía", "lastAuthor": "client", "preview": "Hola",
                        "lastAt": "2026-12-05T10:00:00.000Z", "unread": 1
                    }],
                    "total": 1, "page": 1, "pageSize": 25, "unreadThreads": 1
                }))
                .unwrap(),
            );
            desk.selected = Some("0198f5a0-7b1c-7000-8000-000000000301".into());
            desk.thread = Some(
                serde_json::from_value(serde_json::json!({
                    "messages": [{
                        "id": "m", "author": "client", "staffName": null, "body": "Hola",
                        "createdAt": "2026-12-05T10:00:00.000Z"
                    }],
                    "hasEarlier": false, "unread": 0
                }))
                .unwrap(),
            );
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("message-threads").is_some());
        assert!(cx.debug_bounds("message-conversation").is_some());
    }
}
