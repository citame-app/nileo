//! The centre selector: the centres this device has opened and the ones linked to this centre.
//! Each centre keeps its own session, replica and pending changes, so switching never loses work.

use super::*;
use crate::config::KnownCentre;
use sob_core::http::chain::LinkedCentre;
use sob_core::sync::TransportError;
use url::Url;

#[derive(Default)]
pub(super) struct CentreMenu {
    known: Vec<KnownCentre>,
    /// `None` until the linked centres are read, or when this account cannot read them.
    linked: Option<Vec<LinkedCentre>>,
    loading: bool,
    linked_failed: bool,
    error: Option<Key>,
}

/// One row of the selector: where it leads and whether a saved session opens it at once.
struct Entry {
    url: String,
    name: String,
    has_session: bool,
    unreachable: bool,
}

impl CentreMenu {
    fn entries(&self, current: Option<&str>) -> Vec<Entry> {
        let mut entries: Vec<Entry> = self
            .known
            .iter()
            .filter(|centre| Some(centre.url.as_str()) != current)
            .map(|centre| Entry {
                url: centre.url.clone(),
                name: centre.name.clone(),
                has_session: centre.has_session,
                unreachable: false,
            })
            .collect();
        for centre in self.linked.iter().flatten() {
            let Some(url) = crate::config::server_origin(&centre.url) else {
                continue;
            };
            if Some(url.as_str()) == current {
                continue;
            }
            let unreachable = centre.last_error.is_some();
            match entries.iter_mut().find(|entry| entry.url == url) {
                // The chain knows the centre's current name.
                Some(entry) => {
                    entry.name = centre.name.clone();
                    entry.unreachable = unreachable;
                }
                None => entries.push(Entry {
                    url,
                    name: centre.name.clone(),
                    has_session: false,
                    unreachable,
                }),
            }
        }
        entries
    }
}

impl Root {
    fn current_centre_name(&self) -> String {
        self.svc
            .store
            .salon_settings()
            .ok()
            .flatten()
            .map(|salon| salon.name)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| {
                Url::parse(&self.svc.config.api_url)
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_owned))
                    .unwrap_or_default()
            })
    }

    /// Keeps the device's list of centres current; a failure only costs the shortcut.
    pub(super) fn remember_current_centre(&self) {
        let _ = self.svc.config.remember_centre(&self.current_centre_name());
    }

    pub(super) fn toggle_centre_menu(&mut self, cx: &mut Context<Self>) {
        if self.centre_menu.take().is_some() || self.svc.config.api_url_locked {
            cx.notify();
            return;
        }
        self.sign_out_armed = false;
        self.remember_current_centre();
        self.centre_menu = Some(CentreMenu {
            known: self.svc.config.known_centres(),
            ..Default::default()
        });
        cx.notify();
        self.load_linked_centres(cx);
    }

    fn load_linked_centres(&mut self, cx: &mut Context<Self>) {
        let owner = self
            .svc
            .current_session()
            .is_some_and(|session| session.role == "owner");
        if !owner || self.status.connectivity != Connectivity::Online {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let Some(menu) = &mut self.centre_menu else {
            return;
        };
        menu.loading = true;
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.linked_centres() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                if let Some(menu) = &mut root.centre_menu {
                    menu.loading = false;
                    match result {
                        Ok(centres) => menu.linked = Some(centres),
                        // Without the chain the selector still lists this device's centres.
                        Err(TransportError::Forbidden(_)) => {}
                        Err(_) => menu.linked_failed = true,
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn switch_centre(&mut self, url: String, cx: &mut Context<Self>) {
        if self.svc.config.api_url_locked || self.disconnecting {
            return;
        }
        self.remember_current_centre();
        match self.switch_server(url, cx) {
            Ok(()) => self.centre_menu = None,
            Err(key) => {
                if let Some(menu) = &mut self.centre_menu {
                    menu.error = Some(key);
                }
            }
        }
        cx.notify();
    }

    fn render_centre_entry(&self, index: usize, entry: Entry, cx: &mut Context<Self>) -> gpui::Div {
        let id = format!("centre-{index}");
        let selector = id.clone();
        let url = entry.url.clone();
        let host = Url::parse(&entry.url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| entry.url.clone());
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .child(div().font_weight(FontWeight::SEMIBOLD).truncate().child(
                        if entry.name.is_empty() {
                            host.clone()
                        } else {
                            entry.name
                        },
                    ))
                    .child(div().text_xs().text_color(theme::muted()).truncate().child(
                        if entry.unreachable {
                            format!("{host} · {}", self.t(Key::CentresUnreachable))
                        } else {
                            host
                        },
                    )),
            )
            .child(
                self.button(
                    SharedString::from(id),
                    self.t(if entry.has_session {
                        Key::CentresOpen
                    } else {
                        Key::CentresSignIn
                    }),
                    Kind::Ghost,
                    cx.listener(move |root, _, _, cx| root.switch_centre(url.clone(), cx)),
                )
                .debug_selector(move || selector.clone()),
            )
    }

    /// The selector, beside the salon logo at the top of the rail.
    pub(super) fn render_centre_menu(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Stateful<gpui::Div>> {
        let menu = self.centre_menu.as_ref()?;
        let current = crate::config::server_origin(&self.svc.config.api_url);
        let entries = menu.entries(current.as_deref());
        let mut list = div().flex().flex_col().gap_2();
        if entries.is_empty() && !menu.loading {
            list = list.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::CentresNone)),
            );
        }
        for (index, entry) in entries.into_iter().enumerate() {
            list = list.child(self.render_centre_entry(index, entry, cx));
        }
        Some(
            div()
                .id("centre-menu")
                .debug_selector(|| "centre-menu".to_owned())
                .absolute()
                .top(px(12.))
                .left(self.rail_width() + px(8.))
                .w(px(320.))
                .max_h(px(520.))
                .overflow_y_scroll()
                .p_4()
                .flex()
                .flex_col()
                .gap_3()
                .rounded(theme::radius_lg())
                .border_1()
                .border_color(theme::line())
                .bg(theme::panel())
                .shadow_lg()
                .occlude()
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::CentresTitle)),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(self.current_centre_name()),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::CentresCurrent)),
                        ),
                )
                .when(self.summary.pending > 0, |menu| {
                    menu.child(
                        div()
                            .p_3()
                            .rounded(theme::radius_md())
                            .bg(theme::pending_bg())
                            .text_sm()
                            .text_color(theme::pending_fg())
                            .child(i18n::fill(
                                self.t(Key::CentresPending),
                                &[("n", &self.summary.pending.to_string())],
                            )),
                    )
                })
                .child(list)
                .when(menu.loading, |body| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::CentresLoading)),
                    )
                })
                .when(menu.linked_failed, |body| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(Key::CentresLinkedFailed)),
                    )
                })
                .when_some(menu.error, |body, error| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(error)),
                    )
                })
                .child(
                    div()
                        .text_xs()
                        .text_color(theme::muted())
                        .child(self.t(Key::CentresHelp)),
                ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sob_core::auth::{FileTokenStore, Session};

    fn session_at(config: &crate::config::Config, url: &str) {
        let mut other = config.clone();
        other.api_url = url.into();
        FileTokenStore::new(other.session_path())
            .save(&Session {
                cookie: "better-auth.session_token=y".into(),
                oauth: None,
                user_id: "u2".into(),
                name: "Owner".into(),
                email: "o@x.test".into(),
                role: "owner".into(),
            })
            .unwrap();
        other.remember_centre("Centro Dos").unwrap();
    }

    #[gpui::test]
    async fn the_owner_switches_to_another_centre_and_back_without_signing_in_again(
        cx: &mut gpui::TestAppContext,
    ) {
        let (dir, config) = super::super::tests::desk();
        let home = crate::config::server_origin(&config.api_url).unwrap();
        session_at(&config, "http://127.0.0.2:9");
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(800.)));
        root.update(cx, |root, _| root.svc.stop_sync());
        cx.run_until_parked();

        let logo = cx
            .debug_bounds("rail-centre")
            .expect("salon logo opens the selector");
        cx.simulate_click(logo.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        assert!(cx.debug_bounds("centre-menu").is_some());
        root.update(cx, |root, _| {
            let menu = root.centre_menu.as_ref().unwrap();
            let entries = menu.entries(Some(&home));
            assert_eq!(entries.len(), 1, "this centre is not offered again");
            assert_eq!(entries[0].name, "Centro Dos");
            assert!(entries[0].has_session);
        });
        let other = cx.debug_bounds("centre-0").expect("the other centre");
        cx.simulate_click(other.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            root.svc.stop_sync();
            assert_eq!(root.svc.config.api_url, "http://127.0.0.2:9");
            assert!(
                matches!(root.screen, Screen::Main),
                "the saved session opens it"
            );
            assert!(root.centre_menu.is_none());
        });

        // Back home: the first centre was remembered with its session.
        root.update(cx, |root, cx| root.toggle_centre_menu(cx));
        cx.run_until_parked();
        let back = cx.debug_bounds("centre-0").expect("the first centre");
        cx.simulate_click(back.center(), gpui::Modifiers::none());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            root.svc.stop_sync();
            assert_eq!(root.svc.config.api_url, home);
            assert!(matches!(root.screen, Screen::Main));
        });
        drop(dir);
    }

    #[test]
    fn a_linked_centre_without_a_session_asks_to_sign_in_and_this_centre_is_left_out() {
        let menu = CentreMenu {
            known: vec![KnownCentre {
                url: "https://dos.example".into(),
                name: "Old name".into(),
                has_session: true,
            }],
            linked: Some(
                serde_json::from_value(serde_json::json!([
                    {"id": "a", "name": "Centro Dos", "url": "https://dos.example/", "address": null, "lastError": null},
                    {"id": "b", "name": "Centro Tres", "url": "https://tres.example", "address": null, "lastError": "unreachable"},
                    {"id": "c", "name": "Aquí", "url": "https://uno.example", "address": null, "lastError": null}
                ]))
                .unwrap(),
            ),
            ..Default::default()
        };
        let entries = menu.entries(Some("https://uno.example"));
        let summary: Vec<_> = entries
            .iter()
            .map(|entry| (entry.name.as_str(), entry.has_session, entry.unreachable))
            .collect();
        assert_eq!(
            summary,
            vec![("Centro Dos", true, false), ("Centro Tres", false, true)]
        );
    }
}
