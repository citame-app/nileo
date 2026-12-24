//! Online bookings the salon confirms by hand ("Confirmar manualmente las reservas online").
//! The inbox lists them first, with Aceptar and Rechazar; a rejection can carry a message for
//! the person who booked.

use super::*;
use sob_core::model::{PendingApproval, PendingApprovals};

pub(in crate::root) struct Approvals {
    list: Option<PendingApprovals>,
    /// Shown only while the server lets this account decide (403 hides the section).
    allowed: bool,
    loading: bool,
    /// The booking whose decision is in flight.
    deciding: Option<String>,
    /// The booking whose rejection message is open.
    rejecting: Option<String>,
    message: Entity<TextField>,
    error: Option<Key>,
    request: Option<Arc<()>>,
}

impl Approvals {
    pub(in crate::root) fn new(locale: Locale, cx: &mut Context<Root>) -> Self {
        Self {
            list: None,
            allowed: true,
            loading: false,
            deciding: None,
            rejecting: None,
            message: cx
                .new(|cx| TextField::new(i18n::t(locale, Key::ApprovalRejectMessage), false, cx)),
            error: None,
            request: None,
        }
    }
}

/// The local date and time of a pending booking, as the list shows it.
fn when_label(locale: Locale, tz: Tz, entry: &PendingApproval) -> String {
    let local = entry.starts_at.with_timezone(&tz);
    format!(
        "{} · {}",
        i18n::date_label(locale, local.date_naive()),
        local.format("%H:%M")
    )
}

impl Root {
    pub(super) fn refresh_approvals(&mut self, cx: &mut Context<Self>) {
        let Overlay::Inbox(inbox) = &mut self.overlay else {
            return;
        };
        let approvals = &mut inbox.approvals;
        if !approvals.allowed || approvals.request.is_some() {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let request = Arc::new(());
        approvals.request = Some(request.clone());
        approvals.loading = approvals.list.is_none();
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.pending_approvals() })
                .await;
            let _ = this.update(cx, |this, cx| {
                if !Arc::ptr_eq(&session, &this.svc.session) {
                    return;
                }
                let Overlay::Inbox(inbox) = &mut this.overlay else {
                    return;
                };
                let approvals = &mut inbox.approvals;
                if !approvals
                    .request
                    .as_ref()
                    .is_some_and(|pending| Arc::ptr_eq(pending, &request))
                {
                    return;
                }
                approvals.request = None;
                approvals.loading = false;
                match result {
                    Ok(list) => {
                        approvals.error = None;
                        approvals.list = Some(list);
                    }
                    Err(TransportError::Unauthorized | TransportError::Forbidden(_)) => {
                        approvals.allowed = false;
                        approvals.list = None;
                    }
                    Err(_) => approvals.error = Some(Key::ApprovalLoadFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn open_approval_rejection(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        let Overlay::Inbox(inbox) = &mut self.overlay else {
            return;
        };
        inbox.approvals.rejecting = id;
        inbox
            .approvals
            .message
            .update(cx, |field, cx| field.clear(cx));
        cx.notify();
    }

    fn decide_approval(&mut self, id: String, version: i64, accept: bool, cx: &mut Context<Self>) {
        let Overlay::Inbox(inbox) = &mut self.overlay else {
            return;
        };
        let approvals = &mut inbox.approvals;
        if approvals.deciding.is_some() {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            approvals.error = Some(Key::ApprovalDecisionFailed);
            cx.notify();
            return;
        };
        let message = (!accept)
            .then(|| approvals.message.read(cx).text().trim().to_owned())
            .filter(|message| !message.is_empty());
        approvals.deciding = Some(id.clone());
        approvals.error = None;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    transport.decide_approval(&id, version, accept, message.as_deref())
                })
                .await;
            let _ = this.update(cx, |this, cx| {
                if !Arc::ptr_eq(&session, &this.svc.session) {
                    return;
                }
                if let Overlay::Inbox(inbox) = &mut this.overlay {
                    let approvals = &mut inbox.approvals;
                    approvals.deciding = None;
                    match result {
                        Ok(()) => {
                            approvals.rejecting = None;
                            approvals.message.update(cx, |field, cx| field.clear(cx));
                        }
                        Err(_) => approvals.error = Some(Key::ApprovalDecisionFailed),
                    }
                }
                // The calendar shows the decision as soon as the next sync lands.
                this.svc.wake(Wake::Manual);
                this.refresh_approvals(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_approvals(
        &self,
        approvals: &Approvals,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let entries = approvals
            .list
            .as_ref()
            .map_or(&[][..], |list| list.entries.as_slice());
        let section = div().flex().flex_col().gap_2();
        if !approvals.allowed || (entries.is_empty() && approvals.error.is_none()) {
            return section.when(approvals.loading, |d| {
                d.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::InboxLoading)),
                )
            });
        }
        let online = self.status.connectivity == Connectivity::Online;
        let idle = approvals.deciding.is_none() && online;
        section
            .debug_selector(|| "pending-approvals".to_string())
            .p_3()
            .rounded_md()
            .border_1()
            .border_color(theme::line())
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(i18n::fill(
                        self.t(Key::ApprovalTitle),
                        &[("count", &entries.len().to_string())],
                    )),
            )
            .when_some(approvals.error, |d, key| {
                d.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(key)),
                )
            })
            .children(entries.iter().map(|entry| {
                let id = entry.id.clone();
                let version = entry.version;
                let rejecting = approvals.rejecting.as_deref() == Some(entry.id.as_str());
                let services = entry.service_names.join(", ");
                let who = entry.client_name.clone().unwrap_or_default();
                let staff = entry.staff_name.clone().unwrap_or_default();
                let expires = entry.expires_at.map(|at| {
                    let local = at.with_timezone(&self.tz);
                    i18n::fill(
                        self.t(Key::ApprovalExpires),
                        &[(
                            "time",
                            &format!(
                                "{} {}",
                                i18n::date_label(self.locale, local.date_naive()),
                                local.format("%H:%M")
                            ),
                        )],
                    )
                });
                let (accept_id, reject_id, confirm_id, back_id) =
                    (id.clone(), id.clone(), id.clone(), id.clone());
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .pt_2()
                    .border_t_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!(
                                "{who} · {}",
                                when_label(self.locale, self.tz, entry)
                            )),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(format!("{services} · {staff}")),
                    )
                    .when_some(entry.customer_comment.clone(), |d, comment| {
                        d.child(div().text_sm().child(format!("“{comment}”")))
                    })
                    .when_some(expires, |d, expires| {
                        d.child(div().text_xs().text_color(theme::muted()).child(expires))
                    })
                    .when(rejecting, |d| {
                        d.child(approvals.message.clone()).child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::ApprovalRejectHelp)),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .when(!rejecting, |row| {
                                row.child(self.button(
                                    SharedString::from(format!("approval-accept-{id}")),
                                    self.t(Key::ApprovalAccept),
                                    if idle { Kind::Primary } else { Kind::Ghost },
                                    cx.listener(move |this, _, _, cx| {
                                        if idle {
                                            this.decide_approval(
                                                accept_id.clone(),
                                                version,
                                                true,
                                                cx,
                                            )
                                        }
                                    }),
                                ))
                                .child(self.button(
                                    SharedString::from(format!("approval-reject-{id}")),
                                    self.t(Key::ApprovalReject),
                                    Kind::Ghost,
                                    cx.listener(move |this, _, _, cx| {
                                        if idle {
                                            this.open_approval_rejection(
                                                Some(reject_id.clone()),
                                                cx,
                                            )
                                        }
                                    }),
                                ))
                            })
                            .when(rejecting, |row| {
                                row.child(self.button(
                                    SharedString::from(format!("approval-reject-confirm-{id}")),
                                    self.t(Key::ApprovalRejectConfirm),
                                    Kind::Danger,
                                    cx.listener(move |this, _, _, cx| {
                                        if idle {
                                            this.decide_approval(
                                                confirm_id.clone(),
                                                version,
                                                false,
                                                cx,
                                            )
                                        }
                                    }),
                                ))
                                .child(self.button(
                                    SharedString::from(format!("approval-reject-back-{back_id}")),
                                    self.t(Key::Back),
                                    Kind::Ghost,
                                    cx.listener(|this, _, _, cx| {
                                        this.open_approval_rejection(None, cx)
                                    }),
                                ))
                            }),
                    )
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_bookings_show_their_local_start() {
        let entry: PendingApproval = serde_json::from_value(serde_json::json!({
            "id": "0190a1b2-0000-7000-8000-000000000001",
            "version": 1,
            "staffId": "0190a1b2-0000-7000-8000-000000000002",
            "staffName": "Alex",
            "clientId": "0190a1b2-0000-7000-8000-000000000003",
            "clientName": "Sam",
            "startsAt": "2026-03-09T13:00:00Z",
            "endsAt": "2026-03-09T14:00:00Z",
            "serviceNames": ["Corte"],
            "customerComment": null,
            "expiresAt": null,
            "createdAt": "2026-03-08T10:00:00Z"
        }))
        .unwrap();
        let label = when_label(Locale::Es, chrono_tz::Europe::Madrid, &entry);
        assert!(label.ends_with("14:00"), "{label}");
    }
}
