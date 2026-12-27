//! Group bookings from the New appointment form: 2–8 people at the same start, each with their
//! own professional and the same services. The server books all of them or none, so this is an
//! online-only request rather than a queued mutation.
use super::*;
use sob_core::http::operations::{
    GROUP_BOOKING_MAX, GroupBooking, GroupBookingError, GroupClient, GroupGuest,
};
use sob_core::sync::TransportError;

pub(super) struct GroupDraft {
    /// The group id, also the idempotency key of the request.
    id: uuid::Uuid,
    guests: Vec<Guest>,
    busy: bool,
}

struct Guest {
    appointment: uuid::Uuid,
    name: Entity<TextField>,
    staff_id: Option<String>,
}

impl GroupDraft {
    pub(super) fn is_busy(&self) -> bool {
        self.busy
    }
}

/// A known client whose name matches exactly (ignoring case and spacing); an ambiguous or unknown
/// name books a new client.
pub(super) fn group_client(clients: &[(String, String)], name: &str) -> Option<GroupClient> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return None;
    }
    let key = name.to_lowercase();
    let mut matches = clients.iter().filter(|(_, known)| {
        known
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
            == key
    });
    match (matches.next(), matches.next()) {
        (Some((id, _)), None) => {
            id.parse()
                .ok()
                .map(GroupClient::ClientId)
                .or(Some(GroupClient::Client {
                    name,
                    anonymous: false,
                }))
        }
        _ => Some(GroupClient::Client {
            name,
            anonymous: false,
        }),
    }
}

impl Root {
    fn group_guest(&self, cx: &mut Context<Self>) -> Guest {
        let name = cx.new(|cx| TextField::new(self.t(Key::GroupPersonName), false, cx));
        cx.observe(&name, |_, _, cx| cx.notify()).detach();
        Guest {
            appointment: uuid::Uuid::now_v7(),
            name,
            staff_id: None,
        }
    }

    pub(super) fn toggle_group_booking(&mut self, cx: &mut Context<Self>) {
        let guest = self.group_guest(cx);
        let Overlay::New(form) = &mut self.overlay else {
            return;
        };
        if form.group.as_ref().is_some_and(GroupDraft::is_busy) {
            return;
        }
        form.group = match form.group {
            Some(_) => None,
            None => Some(GroupDraft {
                id: uuid::Uuid::now_v7(),
                guests: vec![guest],
                busy: false,
            }),
        };
        form.error = None;
        form.overbook = false;
        cx.notify();
    }

    fn add_group_guest(&mut self, cx: &mut Context<Self>) {
        let guest = self.group_guest(cx);
        if let Overlay::New(form) = &mut self.overlay
            && let Some(group) = &mut form.group
            && !group.busy
            && group.guests.len() + 1 < GROUP_BOOKING_MAX
        {
            group.guests.push(guest);
            cx.notify();
        }
    }

    fn remove_group_guest(&mut self, index: usize, cx: &mut Context<Self>) {
        if let Overlay::New(form) = &mut self.overlay
            && let Some(group) = &mut form.group
            && !group.busy
            && group.guests.len() > 1
            && index < group.guests.len()
        {
            group.guests.remove(index);
            cx.notify();
        }
    }

    fn pick_group_staff(&mut self, index: usize, id: String, cx: &mut Context<Self>) {
        if !self.can_edit_staff_calendar(&id) {
            return;
        }
        if let Overlay::New(form) = &mut self.overlay
            && let Some(group) = &mut form.group
            && let Some(guest) = group.guests.get_mut(index)
        {
            guest.staff_id = Some(id);
            cx.notify();
        }
    }

    /// Checks the form and sends every person in one request. The main client, professional,
    /// services and start come from the ordinary form fields.
    pub(super) fn book_group(&mut self, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let tz = self.tz;
        let clients = self.clients.clone();
        let no_client = self.t(Key::NoClient).to_owned();
        let Overlay::New(form) = &mut self.overlay else {
            return;
        };
        let Some(group) = &form.group else {
            return;
        };
        if group.busy {
            return;
        }
        let Some(transport) = transport else {
            form.error = Some(Key::GroupBookingOffline);
            cx.notify();
            return;
        };
        let fail = |form: &mut NewForm, key: Key, cx: &mut Context<Self>| {
            form.error = Some(key);
            form.overbook = false;
            cx.notify();
        };
        if form.recurrence.is_some() || !form.visit_parts.is_empty() || form.combination.is_some() {
            return fail(form, Key::GroupBookingUnsupported, cx);
        }
        let Some(staff_id) = form.staff_id.as_deref().and_then(|id| id.parse().ok()) else {
            return fail(form, Key::ErrPickStaff, cx);
        };
        let services: Option<Vec<uuid::Uuid>> =
            form.services.iter().map(|id| id.parse().ok()).collect();
        let Some(service_ids) = services.filter(|ids| !ids.is_empty()) else {
            return fail(form, Key::ErrPickService, cx);
        };
        let Some(starts_at) = salon_local_instant(tz, form.date, form.minutes) else {
            return fail(form, Key::ErrInvalidLocalStart, cx);
        };
        let main = match form.client_id.as_deref() {
            Some(id) => id.parse().ok().map(GroupClient::ClientId),
            None if form.no_client => Some(GroupClient::Client {
                name: no_client,
                anonymous: true,
            }),
            None => group_client(&[], form.new_client.read(cx).text()),
        };
        let Some(main) = main else {
            return fail(form, Key::ErrPickClient, cx);
        };
        let mut guests = vec![GroupGuest {
            id: uuid::Uuid::now_v7(),
            client: main,
            staff_id,
            service_ids: service_ids.clone(),
        }];
        for guest in &group.guests {
            let client = group_client(&clients, guest.name.read(cx).text());
            let staff = guest.staff_id.as_deref().and_then(|id| id.parse().ok());
            let (Some(client), Some(staff_id)) = (client, staff) else {
                return fail(form, Key::GroupGuestIncomplete, cx);
            };
            guests.push(GroupGuest {
                id: guest.appointment,
                client,
                staff_id,
                service_ids: service_ids.clone(),
            });
        }
        let request = GroupBooking {
            id: group.id,
            starts_at,
            guests,
            overbook: form.overbook,
        };
        if let Some(group) = &mut form.group {
            group.busy = true;
        }
        form.error = None;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.create_group_booking(&request) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::New(form) = &mut root.overlay else {
                    return;
                };
                if let Some(group) = &mut form.group {
                    group.busy = false;
                }
                match result {
                    Ok(_) => {
                        root.svc.wake(Wake::Manual);
                        root.finish_new_booking(starts_at, cx);
                    }
                    Err(error) => {
                        form.overbook = false;
                        form.error = Some(match error {
                            GroupBookingError::SlotTaken => Key::ConflictSlotTaken,
                            GroupBookingError::Transport(
                                TransportError::Forbidden(_) | TransportError::Unauthorized,
                            ) => Key::ConflictForbidden,
                            GroupBookingError::Transport(
                                TransportError::Offline(_) | TransportError::RateLimited(_),
                            ) => Key::GroupBookingOffline,
                            GroupBookingError::Transport(TransportError::BadRequest(_)) => {
                                Key::GroupBookingRejected
                            }
                            GroupBookingError::Transport(_) => Key::GroupBookingFailed,
                        });
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    /// The extra people of a group booking, below the ordinary fields.
    pub(super) fn render_group_guests(
        &self,
        form: &NewForm,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let group = form.group.as_ref()?;
        let staff: Vec<(String, String)> = self
            .staff
            .iter()
            .filter(|member| member.active && self.can_edit_staff_calendar(&member.id))
            .map(|member| (member.id.clone(), member.display_name.clone()))
            .collect();
        Some(
            div()
                .flex()
                .flex_col()
                .gap_2()
                .pt_3()
                .border_t_1()
                .border_color(theme::line())
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::GroupBooking)),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::GroupBookingHelp)),
                )
                .children(group.guests.iter().enumerate().map(|(index, guest)| {
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .p_2()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(
                                    i18n::fill(
                                        self.t(Key::GroupPersonLabel),
                                        &[("number", &(index + 2).to_string())],
                                    ),
                                ))
                                .when(group.guests.len() > 1 && !group.busy, |row| {
                                    row.child(self.button(
                                        ("group-remove", index),
                                        self.t(Key::GroupRemovePerson),
                                        Kind::Ghost,
                                        cx.listener(move |root, _, _, cx| {
                                            root.remove_group_guest(index, cx)
                                        }),
                                    ))
                                }),
                        )
                        .child(guest.name.clone())
                        .child(div().flex().flex_wrap().gap_1().children(
                            staff.iter().enumerate().map(|(position, (id, name))| {
                                let chosen = id.clone();
                                self.chip(
                                    ("group-staff", index * 1000 + position),
                                    name.clone(),
                                    guest.staff_id.as_deref() == Some(id.as_str()),
                                    cx.listener(move |root, _, _, cx| {
                                        root.pick_group_staff(index, chosen.clone(), cx)
                                    }),
                                )
                            }),
                        ))
                }))
                .when(
                    !group.busy && group.guests.len() + 1 < GROUP_BOOKING_MAX,
                    |view| {
                        view.child(self.button(
                            "group-add",
                            self.t(Key::GroupAddPerson),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.add_group_guest(cx)),
                        ))
                    },
                )
                .when(group.busy, |view| {
                    view.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::GroupBookingSaving)),
                    )
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guests_match_one_known_client_by_name() {
        let id = uuid::Uuid::now_v7();
        let clients = vec![
            (id.to_string(), "Ana  López".to_owned()),
            ("x".to_owned(), "Eva".to_owned()),
            ("y".to_owned(), "Eva".to_owned()),
        ];
        assert_eq!(
            group_client(&clients, " ana lópez "),
            Some(GroupClient::ClientId(id))
        );
        assert_eq!(
            group_client(&clients, "Eva"),
            Some(GroupClient::Client {
                name: "Eva".into(),
                anonymous: false,
            })
        );
        assert_eq!(
            group_client(&clients, "Luis"),
            Some(GroupClient::Client {
                name: "Luis".into(),
                anonymous: false,
            })
        );
        assert_eq!(group_client(&clients, "   "), None);
    }
}
