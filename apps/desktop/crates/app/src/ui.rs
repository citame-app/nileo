//! Shared visual building blocks: the bundled line icons and the hover tooltip.
//!
//! The icons are a small subset of Lucide (ISC licence, `assets/icons/LICENSE`), embedded in the
//! binary so the app draws them offline. Add one by copying its SVG into `assets/icons/` and
//! naming it in [`Icon`].
use std::borrow::Cow;

use gpui::{
    AnyView, App, AssetSource, IntoElement, ParentElement, Pixels, Render, Rgba, SharedString,
    Styled, Svg, Window, div, prelude::*, svg,
};

use crate::theme;

macro_rules! icons {
    ($($variant:ident => $file:literal,)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Icon {
            $($variant,)*
        }

        impl Icon {
            pub const ALL: &[Icon] = &[$(Icon::$variant,)*];

            pub fn path(self) -> &'static str {
                match self {
                    $(Icon::$variant => concat!("icons/", $file, ".svg"),)*
                }
            }

            fn bytes(path: &str) -> Option<&'static [u8]> {
                match path {
                    $(concat!("icons/", $file, ".svg") => Some(include_bytes!(concat!(
                        "../assets/icons/", $file, ".svg"
                    ))),)*
                    _ => None,
                }
            }
        }
    };
}

icons! {
    Agenda => "calendar-days",
    Calendar => "calendar",
    Clients => "users",
    Waitlist => "list-todo",
    Cash => "wallet",
    Inventory => "package",
    Reports => "chart-column",
    Shifts => "calendar-clock",
    Messages => "message-square",
    Clock => "clock",
    Camera => "camera",
    Star => "star",
    Bell => "bell",
    TimeOff => "calendar-off",
    External => "external-link",
    Keyboard => "keyboard",
    Sun => "sun",
    Moon => "moon",
    Palette => "palette",
    Server => "server",
    SignOut => "log-out",
    Plus => "plus",
    ChevronLeft => "chevron-left",
    ChevronRight => "chevron-right",
    Sync => "refresh-cw",
    Download => "download",
    Backups => "database-backup",
    Lock => "lock",
    Close => "x",
    Search => "search",
    Alert => "circle-alert",
    User => "user",
    Settings => "settings",
    Check => "check",
    Banknote => "banknote",
    CardTerminal => "card-terminal",
    CreditCard => "credit-card",
    Gift => "gift",
    Bank => "landmark",
    Mobile => "smartphone",
}

/// Serves the bundled icons to GPUI's `svg()` element.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        Ok(Icon::bytes(path).map(Cow::Borrowed))
    }

    fn list(&self, path: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(Icon::ALL
            .iter()
            .map(|icon| icon.path())
            .filter(|file| file.starts_with(path))
            .map(SharedString::from)
            .collect())
    }
}

/// A line icon at a given size, tinted with `color`.
pub fn icon(name: Icon, size: Pixels, color: Rgba) -> Svg {
    svg()
        .path(name.path())
        .flex_none()
        .size(size)
        .text_color(color)
}

/// A small dark label that follows the pointer over icon-only controls.
pub struct Tooltip(SharedString);

impl Tooltip {
    pub fn text(label: SharedString) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
        move |_, cx| cx.new(|_| Tooltip(label.clone())).into()
    }
}

impl Render for Tooltip {
    fn render(&mut self, _: &mut Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
        div().pl_2().pt_2().child(
            div()
                .px_2()
                .py_1()
                .rounded(theme::radius_sm())
                .bg(theme::rail())
                .text_color(theme::rail_fg())
                .text_xs()
                .font_family(theme::text_font())
                .shadow_md()
                .child(self.0.clone()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_ships_its_svg() {
        for icon in Icon::ALL {
            let bytes = Assets
                .load(icon.path())
                .unwrap()
                .unwrap_or_else(|| panic!("{icon:?}"));
            assert!(bytes.starts_with(b"<svg"), "{icon:?}");
        }
        assert!(Assets.load("icons/missing.svg").unwrap().is_none());
        assert_eq!(Assets.list("icons/").unwrap().len(), Icon::ALL.len());
    }
}
