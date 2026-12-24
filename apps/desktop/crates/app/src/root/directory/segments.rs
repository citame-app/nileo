//! Server-side automatic groups, multi-select for campaigns and the client header figures.
use super::*;
use sob_core::http::client_segments::{Lifetime, Segment, SegmentCounts};
use std::collections::{BTreeSet, HashSet};

#[derive(Default)]
pub(in crate::root) struct Segments {
    pub(super) counts: Option<SegmentCounts>,
    /// The chosen group and, once loaded, the ids of its clients.
    pub(super) active: Option<(Segment, Option<HashSet<String>>)>,
    pub(super) offline: bool,
    pub(super) request: Option<Arc<()>>,
    pub(super) selecting: bool,
    pub(super) selected: BTreeSet<String>,
    /// Visits and lifetime revenue of the open client.
    pub(super) lifetime: Option<(String, Lifetime)>,
}

impl Segments {
    /// A group still loading shows nobody rather than everybody.
    pub(super) fn keeps(&self, id: &str) -> bool {
        match &self.active {
            None => true,
            Some((_, ids)) => ids.as_ref().is_some_and(|ids| ids.contains(id)),
        }
    }
}

pub(super) fn segment_key(segment: Segment) -> Key {
    match segment {
        Segment::New => Key::SegmentNew,
        Segment::Loyal => Key::SegmentLoyal,
        Segment::Birthday => Key::SegmentBirthday,
        Segment::Lapsed => Key::SegmentLapsed,
        Segment::NeverBooked => Key::SegmentNeverBooked,
        Segment::Today => Key::SegmentToday,
        Segment::GiftCard => Key::SegmentGiftCard,
        Segment::Pass => Key::SegmentPass,
        Segment::Blocked => Key::SegmentBlocked,
    }
}

/// Digits for `tel:` and wa.me links; `None` when nothing dialable is left.
pub(super) fn dialable(phone: &str) -> Option<String> {
    let digits: String = phone
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    let plain = digits.trim_start_matches('+');
    (plain.len() >= 6 && !plain.contains('+')).then_some(digits)
}

enum Fetched {
    Counts(SegmentCounts),
    Ids(Segment, Vec<String>),
    Lifetime(String, Lifetime),
}

impl Root {
    pub(super) fn segment_label(&self, segment: Segment, counts: Option<&SegmentCounts>) -> String {
        let days = counts.map_or(60, |counts| counts.lapsed_days).to_string();
        let name = i18n::fill(self.t(segment_key(segment)), &[("days", &days)]);
        match counts.and_then(|counts| counts.count(segment)) {
            Some(count) => format!("{name} · {count}"),
            None => name,
        }
    }

    fn fetch_segments(
        &mut self,
        job: impl FnOnce(
            &sob_core::http::HttpTransport,
        ) -> Result<Fetched, sob_core::sync::TransportError>
        + Send
        + 'static,
        cx: &mut Context<Self>,
    ) {
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        let Some(transport) = transport else {
            desk.segments.offline = true;
            cx.notify();
            return;
        };
        desk.segments.offline = false;
        let request = Arc::new(());
        desk.segments.request = Some(request.clone());
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { job(&transport) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Directory(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .segments
                    .request
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &request))
                {
                    return;
                }
                desk.segments.request = None;
                match result {
                    Ok(Fetched::Counts(counts)) => desk.segments.counts = Some(counts),
                    Ok(Fetched::Ids(segment, ids)) => {
                        if desk
                            .segments
                            .active
                            .as_ref()
                            .is_some_and(|(active, _)| *active == segment)
                        {
                            desk.segments.active = Some((segment, Some(ids.into_iter().collect())));
                        }
                    }
                    Ok(Fetched::Lifetime(id, lifetime)) => {
                        desk.segments.lifetime = Some((id, lifetime));
                    }
                    Err(_) => desk.segments.offline = true,
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn load_segment_counts(&mut self, cx: &mut Context<Self>) {
        self.fetch_segments(
            |transport| transport.client_segment_counts().map(Fetched::Counts),
            cx,
        );
    }

    pub(super) fn load_client_lifetime(&mut self, id: String, cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay {
            desk.segments.lifetime = None;
        }
        self.fetch_segments(
            move |transport| {
                transport
                    .client_lifetime(&id)
                    .map(|lifetime| Fetched::Lifetime(id, lifetime))
            },
            cx,
        );
    }

    pub(super) fn select_directory_segment(
        &mut self,
        segment: Option<Segment>,
        cx: &mut Context<Self>,
    ) {
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        desk.group_filter = None;
        desk.page = 0;
        desk.close_group_picker();
        desk.segments.active = segment.map(|segment| (segment, None));
        desk.search.update(cx, |field, cx| field.set_text("", cx));
        if let Some(segment) = segment {
            self.fetch_segments(
                move |transport| {
                    transport
                        .client_segment_ids(segment)
                        .map(|page| Fetched::Ids(segment, page.ids))
                },
                cx,
            );
        }
        cx.notify();
    }

    pub(super) fn toggle_directory_selection(
        &mut self,
        id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        match id {
            None => {
                desk.segments.selecting = !desk.segments.selecting;
                desk.segments.selected.clear();
            }
            Some(id) => {
                if !desk.segments.selected.remove(&id) {
                    desk.segments.selected.insert(id);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn select_directory_page(&mut self, ids: Vec<String>, cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay {
            desk.segments.selected.extend(ids);
            cx.notify();
        }
    }

    pub(super) fn message_directory_selection(&mut self, cx: &mut Context<Self>) {
        let Overlay::Directory(desk) = &self.overlay else {
            return;
        };
        let ids: Vec<String> = desk.segments.selected.iter().cloned().collect();
        self.compose_campaign_for(ids, cx);
    }

    /// Leaves the client list for a new appointment with this client already chosen.
    pub(super) fn book_directory_client(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.calendar_edits_allowed {
            return;
        }
        self.overlay = Overlay::None;
        self.open_new(window, cx);
        let known = self.clients.iter().any(|(client, _)| *client == id);
        if let Overlay::New(form) = &mut self.overlay
            && known
        {
            form.client_id = Some(id);
        }
        cx.notify();
    }

    pub(super) fn client_quick_actions(
        &self,
        client: &Client,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let id = client.id.clone();
        let phone = client.phone.as_deref().and_then(dialable);
        let lifetime = match &self.overlay {
            Overlay::Directory(desk) => desk
                .segments
                .lifetime
                .as_ref()
                .filter(|(owner, _)| *owner == client.id)
                .map(|(_, lifetime)| lifetime.clone()),
            _ => None,
        };
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when_some(lifetime, |body, lifetime| {
                body.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_3()
                        .text_sm()
                        .debug_selector(|| "directory-lifetime".to_owned())
                        .child(i18n::fill(
                            self.t(Key::ClientLifetimeVisits),
                            &[("visits", &lifetime.visits.to_string())],
                        ))
                        .when_some(lifetime.net_cents, |row, cents| {
                            row.child(i18n::fill(
                                self.t(Key::ClientLifetimeRevenue),
                                &[("net", &i18n::amount_label(self.locale, cents, "EUR"))],
                            ))
                        }),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(self.calendar_edits_allowed, |row| {
                        row.child(
                            self.directory_button(
                                "directory-new-appointment",
                                self.t(Key::ClientNewAppointment),
                                Kind::Primary,
                                cx.listener(move |root, _, window, cx| {
                                    root.book_directory_client(id.clone(), window, cx)
                                }),
                            )
                            .debug_selector(|| "directory-new-appointment".to_owned()),
                        )
                    })
                    .when_some(phone, |row, phone| {
                        let tel = format!("tel:{phone}");
                        let whatsapp = format!("https://wa.me/{}", phone.trim_start_matches('+'));
                        row.child(self.directory_button(
                            "directory-call",
                            self.t(Key::ClientCall),
                            Kind::Ghost,
                            move |_, _, cx| cx.open_url(&tel),
                        ))
                        .child(self.directory_button(
                            "directory-whatsapp",
                            self.t(Key::ClientWhatsApp),
                            Kind::Ghost,
                            move |_, _, cx| cx.open_url(&whatsapp),
                        ))
                    }),
            )
    }

    pub(super) fn render_segment_choices(
        &self,
        desk: &Directory,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let counts = desk.segments.counts.as_ref();
        let active = desk.segments.active.as_ref().map(|(segment, _)| *segment);
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::SegmentsTitle)),
            )
            .when(desk.segments.offline, |body| {
                body.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::SegmentsOffline)),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .children(Segment::ALL.into_iter().map(|segment| {
                        self.directory_button(
                            SharedString::from(format!("directory-segment-{}", segment.as_str())),
                            self.segment_label(segment, counts),
                            if active == Some(segment) {
                                Kind::Primary
                            } else {
                                Kind::Ghost
                            },
                            cx.listener(move |root, _, _, cx| {
                                root.select_directory_segment(Some(segment), cx)
                            }),
                        )
                    })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phones_become_dialable_links() {
        assert_eq!(dialable("+34 600 11 22 33"), Some("+34600112233".into()));
        assert_eq!(dialable("600-112-233"), Some("600112233".into()));
        assert_eq!(dialable("12"), None);
        assert_eq!(dialable("34+600112233"), None);
    }

    #[test]
    fn a_loading_group_hides_clients_until_its_ids_arrive() {
        let mut segments = Segments::default();
        assert!(segments.keeps("a"));
        segments.active = Some((Segment::Loyal, None));
        assert!(!segments.keeps("a"));
        segments.active = Some((Segment::Loyal, Some(HashSet::from(["b".to_owned()]))));
        assert!(!segments.keeps("a"));
        assert!(segments.keeps("b"));
    }
}
