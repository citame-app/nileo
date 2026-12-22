//! The client's gift cards, packages, memberships and products, and "Añadir e invitar".
use super::*;
use sob_core::http::client_holdings::{BookingInvite, ClientHoldings, InviteChannel, InviteResult};

/// How long a new client may take to reach Cloud before its invitation is given up.
const INVITE_WAIT: Duration = Duration::from_secs(180);
const INVITE_POLL: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(in crate::root) struct Holdings {
    request: Option<Arc<()>>,
    pub(super) data: Option<(String, ClientHoldings)>,
    pub(super) failed: bool,
}

pub(in crate::root) struct InviteDraft {
    pub(super) enabled: bool,
    pub(super) channel: InviteChannel,
    pub(super) consent: bool,
    /// What happened to the last invitation, shown on the client list.
    pub(super) outcome: Option<Key>,
}

impl Default for InviteDraft {
    fn default() -> Self {
        Self {
            enabled: false,
            channel: InviteChannel::Optimized,
            consent: false,
            outcome: None,
        }
    }
}

pub(super) fn outcome_key(result: &InviteResult) -> Key {
    match (result.status.as_str(), result.reason.as_deref()) {
        ("queued", _) => Key::ClientInviteQueued,
        (_, Some("no_contact")) => Key::ClientInviteNoContact,
        (_, Some("not_configured")) => Key::ClientInviteNotConfigured,
        _ => Key::ClientInviteNoConsent,
    }
}

fn channel_key(channel: InviteChannel) -> Key {
    match channel {
        InviteChannel::Optimized => Key::ClientInviteOptimized,
        InviteChannel::Email => Key::Email,
        InviteChannel::Sms => Key::ClientInviteSms,
    }
}

impl Root {
    pub(super) fn load_client_holdings(&mut self, id: String, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        desk.holdings.data = None;
        let Some(transport) = transport else {
            desk.holdings.failed = true;
            return;
        };
        desk.holdings.failed = false;
        let request = Arc::new(());
        desk.holdings.request = Some(request.clone());
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let job_id = id.clone();
            let result = cx
                .background_executor()
                .spawn(async move { transport.client_holdings(&job_id) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Directory(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .holdings
                    .request
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &request))
                {
                    return;
                }
                desk.holdings.request = None;
                match result {
                    Ok(holdings) => desk.holdings.data = Some((id, holdings)),
                    Err(_) => desk.holdings.failed = true,
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Sends the booking link once the new client has reached Cloud.
    pub(super) fn queue_booking_invite(
        &mut self,
        client_id: String,
        name: String,
        email: String,
        phone: String,
        cx: &mut Context<Self>,
    ) {
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        let draft = std::mem::take(&mut desk.invite);
        if !draft.enabled {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            desk.invite.outcome = Some(Key::ClientInviteFailed);
            return;
        };
        let invite = BookingInvite {
            request_id: uuid::Uuid::now_v7(),
            channel: draft.channel,
            name: i18n::fill(self.t(Key::ClientInviteCampaign), &[("name", name.trim())]),
            subject: self.t(Key::MarketingInvitationSubject).to_owned(),
            body: self.t(Key::MarketingInvitationBody).to_owned(),
            consent: if draft.consent {
                draft.channel.consent(&email, &phone)
            } else {
                vec![]
            },
        };
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let started = Instant::now();
            loop {
                let synced = root.update(cx, |root, _| {
                    Arc::ptr_eq(&session, &root.svc.session)
                        .then(|| root.svc.store.client_is_synced(&client_id).unwrap_or(false))
                });
                match synced {
                    Ok(Some(true)) => break,
                    Ok(Some(false)) if started.elapsed() < INVITE_WAIT => {
                        cx.background_executor().timer(INVITE_POLL).await;
                    }
                    Ok(Some(false)) => {
                        let _ = root.update(cx, |root, cx| {
                            root.invite_finished(Key::ClientInviteFailed, cx)
                        });
                        return;
                    }
                    _ => return,
                }
            }
            let result = cx
                .background_executor()
                .spawn(async move { transport.invite_client(&client_id, &invite) })
                .await;
            let key = result.as_ref().map_or(Key::ClientInviteFailed, outcome_key);
            let _ = root.update(cx, |root, cx| {
                if Arc::ptr_eq(&session, &root.svc.session) {
                    root.invite_finished(key, cx);
                }
            });
        })
        .detach();
    }

    fn invite_finished(&mut self, key: Key, cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay {
            desk.invite.outcome = Some(key);
            cx.notify();
        }
    }

    fn edit_invite(&mut self, change: impl FnOnce(&mut InviteDraft), cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay {
            change(&mut desk.invite);
            cx.notify();
        }
    }

    /// "Añadir e invitar" on a new client: channel and, when the client agreed, their consent.
    pub(super) fn render_invite_choice(
        &self,
        desk: &Directory,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let draft = &desk.invite;
        let toggle = |id: &'static str,
                      on: bool,
                      label: Key,
                      action: Box<dyn Fn(&mut InviteDraft) + 'static>| {
            self.checkbox(
                id,
                self.t(label),
                on,
                cx.listener(move |root, _, _, cx| root.edit_invite(|draft| action(draft), cx)),
            )
        };
        div()
            .debug_selector(|| "directory-invite".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .rounded(crate::theme::radius_lg())
            .border_1()
            .border_color(theme::line())
            .child(toggle(
                "directory-invite-toggle",
                draft.enabled,
                Key::ClientInviteToggle,
                Box::new(|draft| draft.enabled = !draft.enabled),
            ))
            .when(draft.enabled, |body| {
                body.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .text_sm()
                        .child(self.t(Key::ClientInviteChannel))
                        .children(InviteChannel::ALL.into_iter().map(|channel| {
                            self.directory_button(
                                SharedString::from(format!("directory-invite-{channel:?}")),
                                self.t(channel_key(channel)),
                                if draft.channel == channel {
                                    Kind::Primary
                                } else {
                                    Kind::Ghost
                                },
                                cx.listener(move |root, _, _, cx| {
                                    root.edit_invite(|draft| draft.channel = channel, cx)
                                }),
                            )
                        })),
                )
                .child(toggle(
                    "directory-invite-consent",
                    draft.consent,
                    Key::ClientInviteConsent,
                    Box::new(|draft| draft.consent = !draft.consent),
                ))
                .child(self.label(Key::ClientInviteHelp))
            })
    }

    pub(super) fn render_client_holdings(&self, desk: &Directory, client_id: &str) -> gpui::Div {
        let heading = |key| {
            div()
                .text_sm()
                .font_weight(FontWeight::SEMIBOLD)
                .child(self.t(key))
        };
        let muted = |text: String| div().text_sm().text_color(theme::muted()).child(text);
        let money = |cents: i64| i18n::amount_label(self.locale, cents, "EUR");
        let date = |at: DateTime<Utc>| {
            i18n::date_label(self.locale, at.with_timezone(&self.tz).date_naive())
        };
        let body = div()
            .debug_selector(|| "directory-holdings".to_owned())
            .flex()
            .flex_col()
            .gap_2();
        let Some((_, holdings)) = desk
            .holdings
            .data
            .as_ref()
            .filter(|(owner, _)| owner == client_id)
        else {
            return body.child(muted(
                self.t(if desk.holdings.failed {
                    Key::ClientHoldingsOffline
                } else {
                    Key::CheckoutLoading
                })
                .to_owned(),
            ));
        };
        body.child(heading(Key::ClientHoldingsGiftCards))
            .when(holdings.gift_cards.is_empty(), |d| {
                d.child(muted(self.t(Key::ClientHoldingsNoGiftCards).to_owned()))
            })
            .children(holdings.gift_cards.iter().map(|card| {
                let mut parts = vec![
                    self.t(if card.bought_by(client_id) {
                        Key::ClientHoldingsBought
                    } else {
                        Key::ClientHoldingsReceived
                    })
                    .to_owned(),
                    i18n::fill(
                        self.t(Key::ClientHoldingsValue),
                        &[("amount", &money(i64::from(card.amount_cents)))],
                    ),
                ];
                if let Some(at) = card.expires_at {
                    parts.push(i18n::fill(
                        self.t(Key::ClientHoldingsUntil),
                        &[("date", &date(at))],
                    ));
                }
                div()
                    .flex()
                    .justify_between()
                    .gap_3()
                    .text_sm()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(format!(
                                "{} ·{}",
                                if card.label.is_empty() {
                                    self.t(Key::ClientHoldingsGiftCard)
                                } else {
                                    card.label.as_str()
                                },
                                card.code_last4
                            ))
                            .child(muted(parts.join(" · "))),
                    )
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(money(i64::from(card.available_cents))),
                    )
            }))
            .child(heading(Key::ClientHoldingsPasses))
            .when(holdings.passes.is_empty(), |d| {
                d.child(muted(self.t(Key::ClientHoldingsNoPasses).to_owned()))
            })
            .children(holdings.passes.iter().map(|pass| {
                let mut parts = vec![
                    self.t(if pass.kind == "membership" {
                        Key::ClientHoldingsMembership
                    } else {
                        Key::ClientHoldingsPackage
                    })
                    .to_owned(),
                ];
                if let Some(left) = pass.uses_left() {
                    parts.push(i18n::fill(
                        self.t(Key::ClientHoldingsUsesLeft),
                        &[
                            ("left", &left.to_string()),
                            ("total", &pass.included_uses.to_string()),
                        ],
                    ));
                }
                if let Some(at) = pass.current_end() {
                    parts.push(i18n::fill(
                        self.t(Key::ClientHoldingsUntil),
                        &[("date", &date(at))],
                    ));
                }
                if pass.status != "active" {
                    parts.push(self.t(Key::ClientHoldingsInactive).to_owned());
                }
                // A pass with visits per service shows what remains for each of them.
                let lines = pass.line_uses();
                let per_service = (lines.len() > 1).then(|| {
                    lines
                        .iter()
                        .map(|line| {
                            let names = line
                                .service_ids
                                .iter()
                                .filter_map(|id| {
                                    let id = id.to_string();
                                    self.services
                                        .iter()
                                        .find(|service| service.id.eq_ignore_ascii_case(&id))
                                        .map(|service| service.name.clone())
                                })
                                .collect::<Vec<_>>();
                            let names = if names.is_empty() {
                                self.t(Key::ClientHoldingsOtherServices).to_owned()
                            } else {
                                names.join(", ")
                            };
                            i18n::fill(
                                self.t(Key::ClientHoldingsLineUses),
                                &[
                                    ("services", &names),
                                    ("left", &line.available_uses.to_string()),
                                    ("total", &line.uses.to_string()),
                                ],
                            )
                        })
                        .collect::<Vec<_>>()
                });
                div()
                    .flex()
                    .flex_col()
                    .text_sm()
                    .child(pass.name.clone())
                    .child(muted(parts.join(" · ")))
                    .children(per_service.into_iter().flatten().map(muted))
            }))
            .child(heading(Key::ClientHoldingsProducts))
            .when(holdings.products.is_empty(), |d| {
                d.child(muted(self.t(Key::ClientHoldingsNoProducts).to_owned()))
            })
            .children(holdings.products.iter().map(|product| {
                div()
                    .flex()
                    .justify_between()
                    .gap_3()
                    .text_sm()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(product.name.clone())
                            .child(muted(i18n::fill(
                                self.t(Key::ClientHoldingsProductLine),
                                &[
                                    ("count", &product.quantity.to_string()),
                                    ("date", &date(product.last_bought_at)),
                                ],
                            ))),
                    )
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(money(product.total_cents)),
                    )
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_answers_become_messages() {
        let result = |status: &str, reason: Option<&str>| InviteResult {
            status: status.into(),
            reason: reason.map(Into::into),
        };
        assert_eq!(
            outcome_key(&result("queued", None)),
            Key::ClientInviteQueued
        );
        assert_eq!(
            outcome_key(&result("skipped", Some("no_contact"))),
            Key::ClientInviteNoContact
        );
        assert_eq!(
            outcome_key(&result("skipped", Some("not_configured"))),
            Key::ClientInviteNotConfigured
        );
        assert_eq!(
            outcome_key(&result("skipped", Some("no_consent"))),
            Key::ClientInviteNoConsent
        );
    }
}
