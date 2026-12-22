//! The theme picker: every theme as a tile with a miniature of the app in its colours. Arrows
//! move between tiles, Enter or a click applies one. The choice is saved to the account (the web
//! and the phone follow it), so changing it needs a connection.

use super::*;
use crate::theme::{Choice, Swatch};
use sob_core::sync::TransportError;

/// Tiles per row; up and down move by a row.
const COLUMNS: usize = 3;

pub(super) struct Picker {
    pub(super) cursor: usize,
    request: Option<Arc<()>>,
    error: Option<Key>,
}

impl Root {
    fn picker(&mut self) -> Option<&mut Picker> {
        match &mut self.overlay {
            Overlay::Themes(picker) => Some(picker),
            _ => None,
        }
    }

    fn theme_choices(&self) -> Vec<Choice> {
        theme::choices(self.locale == Locale::Es)
    }

    pub(super) fn open_theme_picker(&mut self, cx: &mut Context<Self>) {
        let active = theme::active().id.clone();
        let cursor = self
            .theme_choices()
            .iter()
            .position(|choice| choice.id == active)
            .unwrap_or(0);
        self.overlay = Overlay::Themes(Box::new(Picker {
            cursor,
            request: None,
            error: None,
        }));
        cx.notify();
    }

    pub(super) fn theme_picker_key(
        &mut self,
        event: &gpui::KeyDownEvent,
        cx: &mut Context<Self>,
    ) -> bool {
        let count = self.theme_choices().len();
        let Some(picker) = self.picker() else {
            return false;
        };
        let cursor = picker.cursor;
        let next = match event.keystroke.key.as_str() {
            "right" => (cursor + 1).min(count - 1),
            "left" => cursor.saturating_sub(1),
            "down" => (cursor + COLUMNS).min(count - 1),
            "up" => cursor.saturating_sub(COLUMNS),
            "home" => 0,
            "end" => count - 1,
            "enter" | "space" if !event.is_held => {
                self.apply_theme(cursor, cx);
                return true;
            }
            _ => return false,
        };
        picker.cursor = next;
        cx.notify();
        true
    }

    fn apply_theme(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(id) = self
            .theme_choices()
            .get(index)
            .map(|choice| choice.id.to_owned())
        else {
            return;
        };
        let offline = self.status.connectivity == Connectivity::Offline
            || self.svc.status().connectivity == Connectivity::Offline;
        let transport = self.svc.transport();
        let session = self.svc.session.clone();
        let Some(picker) = self.picker() else {
            return;
        };
        picker.cursor = index;
        if picker.request.is_some() || theme::active().id == id {
            cx.notify();
            return;
        }
        let Some(transport) = transport.filter(|_| !offline) else {
            picker.error = Some(Key::ThemesOffline);
            cx.notify();
            return;
        };
        let token = Arc::new(());
        picker.request = Some(token.clone());
        picker.error = None;
        cx.notify();
        cx.spawn(async move |view, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.save_appearance(&id) })
                .await;
            let _ = view.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(picker) = root.picker() else {
                    return;
                };
                if !picker
                    .request
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &token))
                {
                    return;
                }
                picker.request = None;
                match result {
                    Ok(saved) => {
                        // The replica keeps it too, so it applies offline and on the next launch.
                        let _ = root.svc.store.set_meta(sob_core::sync::THEME_META, &saved);
                        theme::set_theme(&saved);
                    }
                    Err(TransportError::Offline(_)) => picker.error = Some(Key::ThemesOffline),
                    Err(_) => picker.error = Some(Key::ThemesFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_miniature(&self, swatch: &Swatch) -> gpui::Div {
        let corner = px(4.);
        let bar = |width: f32, color| div().h(px(5.)).w(px(width)).rounded_full().bg(color);
        div()
            .flex_1()
            .h(px(72.))
            .flex()
            .bg(swatch.bg)
            .child(
                div()
                    .w(px(16.))
                    .h_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.))
                    .pt(px(8.))
                    .bg(swatch.rail)
                    .child(div().size(px(6.)).rounded_full().bg(swatch.rail_fg))
                    .child(bar(10., swatch.rail_active)),
            )
            .child(
                div().flex_1().p(px(6.)).child(
                    div()
                        .h_full()
                        .flex()
                        .flex_col()
                        .justify_between()
                        .p(px(6.))
                        .rounded(corner)
                        .border_1()
                        .border_color(swatch.border)
                        .bg(swatch.surface)
                        .child(bar(48., swatch.fg))
                        .child(bar(34., swatch.fg_muted))
                        .child(
                            div()
                                .flex()
                                .gap(px(4.))
                                .child(
                                    div()
                                        .h(px(10.))
                                        .w(px(26.))
                                        .rounded(corner)
                                        .bg(swatch.accent),
                                )
                                .child(
                                    div()
                                        .h(px(10.))
                                        .w(px(18.))
                                        .rounded(corner)
                                        .bg(swatch.accent_soft),
                                ),
                        ),
                ),
            )
    }

    pub(super) fn render_theme_picker(
        &self,
        picker: &Picker,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let active = theme::active().id.as_str();
        let width = (viewport.width - px(32.)).clamp(px(320.), px(760.));
        let height = (viewport.height - px(32.)).clamp(px(240.), px(720.));
        let tiles = self
            .theme_choices()
            .into_iter()
            .enumerate()
            .map(|(index, choice)| {
                let current = choice.id == active;
                let focused = index == picker.cursor;
                let selector = format!("theme-{}", choice.id);
                div()
                    .id(("theme-tile", index))
                    .debug_selector(move || selector.clone())
                    .w(px(228.))
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_2()
                    .rounded(theme::radius_lg())
                    .border_2()
                    .border_color(if current {
                        theme::accent()
                    } else {
                        theme::line()
                    })
                    .when(focused, |tile| tile.bg(theme::accent_soft()))
                    .cursor_pointer()
                    .hover(|tile| tile.bg(theme::accent_soft()))
                    .on_click(cx.listener(move |root, _, _, cx| root.apply_theme(index, cx)))
                    .child(
                        div()
                            .flex()
                            .gap(px(1.))
                            .overflow_hidden()
                            .rounded(theme::radius_md())
                            .border_1()
                            .border_color(theme::line())
                            .children(
                                choice
                                    .swatches
                                    .iter()
                                    .map(|swatch| self.render_miniature(swatch)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px_1()
                            .child(
                                div()
                                    .font_family(choice.display_font)
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(choice.name),
                            )
                            .when(current, |row| {
                                row.child(crate::ui::icon(
                                    crate::ui::Icon::Check,
                                    px(16.),
                                    theme::accent(),
                                ))
                            }),
                    )
            });
        let body = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_lg()
                            .font_weight(FontWeight::BOLD)
                            .child(self.t(Key::Themes)),
                    )
                    .child(self.button(
                        "themes-close",
                        self.t(Key::Close),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
                    )),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ThemesHint)),
            )
            .when(theme::can_toggle(), |body| {
                let dark = theme::is_dark();
                body.child(
                    div()
                        .flex()
                        .gap_2()
                        .child(self.button(
                            "themes-light",
                            self.t(Key::ThemeLight),
                            if dark { Kind::Ghost } else { Kind::Primary },
                            cx.listener(|root, _, _, cx| root.set_theme(false, cx)),
                        ))
                        .child(self.button(
                            "themes-dark",
                            self.t(Key::ThemeDark),
                            if dark { Kind::Primary } else { Kind::Ghost },
                            cx.listener(|root, _, _, cx| root.set_theme(true, cx)),
                        )),
                )
            })
            .when(picker.request.is_some(), |body| {
                body.child(div().text_sm().child(self.t(Key::ThemesSaving)))
            })
            .when_some(picker.error, |body, error| {
                body.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(error)),
                )
            })
            .child(
                div()
                    .id("themes-grid")
                    .overflow_y_scroll()
                    .min_h_0()
                    .flex()
                    .flex_wrap()
                    .gap_3()
                    .children(tiles),
            );
        self.modal_with_height(body, width, height, Some(cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn arrows_move_between_themes_and_offline_says_why_nothing_changed(
        cx: &mut TestAppContext,
    ) {
        let (_dir, config) = super::super::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(800.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Offline;
            root.open_theme_picker(cx);
        });
        cx.run_until_parked();
        for id in ["citame", "oceano", "bosque", "medianoche"] {
            assert!(
                cx.debug_bounds(Box::leak(format!("theme-{id}").into_boxed_str()))
                    .is_some(),
                "{id}"
            );
        }
        cx.simulate_keystrokes("right down");
        root.update(cx, |root, _| {
            let Overlay::Themes(picker) = &root.overlay else {
                panic!("the picker closed");
            };
            assert_eq!(picker.cursor, 1 + COLUMNS);
        });
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let Overlay::Themes(picker) = &root.overlay else {
                panic!("the picker closed");
            };
            assert_eq!(picker.error, Some(Key::ThemesOffline));
            assert_eq!(theme::active().id, theme::DEFAULT_ID);
        });
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        root.update(cx, |root, _| assert!(matches!(root.overlay, Overlay::None)));
    }
}
