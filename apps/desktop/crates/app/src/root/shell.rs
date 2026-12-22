//! The application frame around the calendar: the navigation rail on the left, the page header
//! with the sync status and the main actions, and the calendar's own toolbar.
//!
//! The rail keeps every workspace one click away without the two rows of equal buttons the
//! header used to wrap into; icon-only entries name themselves in a tooltip.
use gpui::prelude::*;
use gpui::{
    App, ClickEvent, ElementId, FontWeight, Pixels, SharedString, Stateful, Window, div, px,
};
use sob_core::i18n::{self, Key};
use sob_core::runner::Connectivity;

use super::{CalendarMode, Kind, Overlay, Root};
use crate::theme;
use crate::ui::{self, Icon, Tooltip};

/// Width of the navigation rail, taken from the calendar's horizontal space.
pub(super) const RAIL_WIDTH: Pixels = px(68.);
/// Inset of the calendar card from the window edges.
pub(super) const PAGE_GUTTER: Pixels = px(20.);

/// Which rail entry an open overlay belongs to, so the rail shows where the person is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Section {
    Agenda,
    Clients,
    Waitlist,
    Cash,
    Inventory,
    Reports,
    Shifts,
    Messages,
    TimeClock,
    Portraits,
    Reputation,
    Inbox,
    TimeOff,
}

/// Nileo's own mark, for the sign-in card and a rail whose salon has no logo.
pub(super) fn product_mark() -> std::sync::Arc<gpui::Image> {
    static MARK: std::sync::LazyLock<std::sync::Arc<gpui::Image>> =
        std::sync::LazyLock::new(|| {
            std::sync::Arc::new(gpui::Image::from_bytes(
                gpui::ImageFormat::Png,
                include_bytes!("../../../../../web/public/icon-192.png").to_vec(),
            ))
        });
    MARK.clone()
}

impl Root {
    /// Rail workspaces open as a full page beside the rail rather than as a floating dialog.
    pub(super) fn is_workspace_page(&self) -> bool {
        matches!(
            self.overlay,
            Overlay::Directory(_)
                | Overlay::Waitlist(_)
                | Overlay::Cash(_)
                | Overlay::Inventory(_)
                | Overlay::Reports(_)
                | Overlay::Commissions(_)
                | Overlay::TeamShifts(_)
                | Overlay::Messages(_)
                | Overlay::TimeClock(_)
                | Overlay::StaffPortraits(_)
                | Overlay::Reviews(_)
                | Overlay::ReviewModeration(_)
                | Overlay::Inbox(_)
                | Overlay::Blocks
                | Overlay::Plans(_)
        )
    }

    pub(super) fn current_section(&self) -> Section {
        match &self.overlay {
            Overlay::Directory(_) => Section::Clients,
            Overlay::Waitlist(_) => Section::Waitlist,
            Overlay::Cash(_)
            | Overlay::WalkIn(_)
            | Overlay::WalkInReceipt(_)
            | Overlay::SalesHistory(_)
            | Overlay::Unpaid(_)
            | Overlay::GiftCards(_)
            | Overlay::Plans(_) => Section::Cash,
            Overlay::Inventory(_) => Section::Inventory,
            Overlay::Reports(_) | Overlay::Commissions(_) => Section::Reports,
            Overlay::TeamShifts(_) => Section::Shifts,
            Overlay::Messages(_) => Section::Messages,
            Overlay::TimeClock(_) => Section::TimeClock,
            Overlay::StaffPortraits(_) => Section::Portraits,
            Overlay::Reviews(_) | Overlay::ReviewModeration(_) => Section::Reputation,
            Overlay::Inbox(_) => Section::Inbox,
            Overlay::Blocks => Section::TimeOff,
            _ => Section::Agenda,
        }
    }

    /// One rail entry: an icon in a rounded square, highlighted when its workspace is open,
    /// with an optional count in the corner.
    pub(super) fn rail_item(
        &self,
        id: impl Into<ElementId>,
        icon: Icon,
        label: impl Into<SharedString>,
        section: Option<Section>,
        count: Option<usize>,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        let active = section.is_some_and(|section| section == self.current_section());
        let label = label.into();
        div()
            .id(id)
            .role(gpui::Role::Button)
            .aria_label(label.clone())
            .relative()
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .size(px(40.))
            .rounded(theme::radius_md())
            .border_1()
            .border_color(gpui::transparent_black())
            .cursor_pointer()
            .when(active, |item| item.bg(theme::accent()))
            .when(!active, |item| item.hover(|s| s.bg(theme::rail_active())))
            .focus(|s| s.border_color(theme::rail_fg()))
            .tooltip(Tooltip::text(label))
            .on_click(on_click)
            .child(ui::icon(
                icon,
                px(20.),
                if active {
                    theme::on_accent()
                } else {
                    theme::rail_fg()
                },
            ))
            .when_some(count.filter(|count| *count > 0), |item, count| {
                item.child(
                    div()
                        .absolute()
                        .top(px(2.))
                        .right(px(2.))
                        .min_w(px(18.))
                        .h(px(18.))
                        .px(px(4.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_full()
                        .border_2()
                        .border_color(theme::rail())
                        .bg(theme::accent_soft())
                        .text_color(theme::accent_soft_fg())
                        .text_size(px(10.))
                        .font_weight(FontWeight::BOLD)
                        .child(if count > 99 {
                            "99+".to_owned()
                        } else {
                            count.to_string()
                        }),
                )
            })
    }

    pub(super) fn render_rail(&self, cx: &mut Context<Self>) -> Stateful<gpui::Div> {
        let top = div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(2.))
            .child(
                div()
                    .id("rail-centre")
                    .debug_selector(|| "rail-centre".to_owned())
                    .when(!self.svc.config.api_url_locked, |cell| {
                        cell.cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| this.toggle_centre_menu(cx)))
                    })
                    .size(px(38.))
                    .mb_3()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(theme::radius_lg())
                    .bg(theme::accent())
                    .text_color(theme::on_accent())
                    .font_family(theme::display_font())
                    .font_weight(FontWeight::BOLD)
                    .text_xl()
                    .map(|cell| match &self.app_logo.image {
                        Some((_, logo)) => cell.overflow_hidden().bg(theme::panel()).child(
                            gpui::img(logo.clone())
                                .size_full()
                                .object_fit(gpui::ObjectFit::Contain)
                                .debug_selector(|| "rail-salon-logo".to_owned()),
                        ),
                        None => cell
                            .overflow_hidden()
                            .child(gpui::img(product_mark()).size_full()),
                    }),
            )
            .child(
                self.rail_item(
                    "command-palette",
                    Icon::Search,
                    self.t(Key::PaletteOpen),
                    None,
                    None,
                    cx.listener(|this, _, _, cx| this.toggle_command_palette(cx)),
                )
                .accessibility_id("rail-search")
                .debug_selector(|| "rail-search".to_owned()),
            )
            .child(
                self.rail_item(
                    "rail-agenda",
                    Icon::Agenda,
                    self.t(Key::Agenda),
                    Some(Section::Agenda),
                    None,
                    // From the calendar it jumps to today; from any other section it goes back to
                    // the calendar, like every rail entry opens its section from anywhere.
                    cx.listener(|this, _, _, cx| {
                        if matches!(this.overlay, Overlay::None) {
                            this.today(cx);
                        } else {
                            this.overlay = Overlay::None;
                            cx.notify();
                        }
                    }),
                )
                .accessibility_id("rail-agenda")
                .debug_selector(|| "rail-agenda".to_owned()),
            )
            .when(self.directory_enabled(), |d| {
                d.child(self.rail_item(
                    "directory",
                    Icon::Clients,
                    self.t(Key::ClientDirectory),
                    Some(Section::Clients),
                    None,
                    cx.listener(|this, _, _, cx| this.open_directory(cx)),
                ))
            })
            .when(self.can_view_waitlist(), |d| {
                d.child(self.waitlist_button(cx))
            })
            .child(self.rail_item(
                "cash-register",
                Icon::Cash,
                self.t(Key::CashRegister),
                Some(Section::Cash),
                None,
                cx.listener(|this, _, _, cx| this.load_register(cx)),
            ))
            .child(self.rail_item(
                "inventory",
                Icon::Inventory,
                self.t(Key::Inventory),
                Some(Section::Inventory),
                None,
                cx.listener(|this, _, _, cx| this.open_inventory(cx)),
            ))
            .child(self.rail_item(
                "reports",
                Icon::Reports,
                self.t(Key::Reports),
                Some(Section::Reports),
                None,
                cx.listener(|this, _, _, cx| this.open_reports(cx)),
            ))
            .child(
                self.rail_item(
                    "team-shifts",
                    Icon::Shifts,
                    self.t(Key::TeamShifts),
                    Some(Section::Shifts),
                    None,
                    cx.listener(|this, _, _, cx| this.open_team_shifts(cx)),
                )
                .accessibility_id("team-shifts")
                .debug_selector(|| "team-shifts".to_owned()),
            )
            .child(self.rail_item(
                "time-clock",
                Icon::Clock,
                self.t(Key::TimeClock),
                Some(Section::TimeClock),
                None,
                cx.listener(|this, _, _, cx| this.open_time_clock(cx)),
            ))
            .child(self.rail_item(
                "list-time-off",
                Icon::TimeOff,
                self.t(Key::TimeOffList),
                Some(Section::TimeOff),
                None,
                cx.listener(|this, _, _, cx| {
                    this.overlay = Overlay::Blocks;
                    cx.notify();
                }),
            ))
            .child(div().w(px(24.)).h(px(1.)).my_1().bg(theme::rail_active()))
            .child(self.rail_item(
                "messages",
                Icon::Messages,
                self.t(Key::Messages),
                Some(Section::Messages),
                None,
                cx.listener(|this, _, _, cx| this.open_messages(cx)),
            ))
            .child(self.inbox_toolbar_button(cx))
            .child(self.rail_item(
                "review-requests",
                Icon::Star,
                self.t(Key::Reputation),
                Some(Section::Reputation),
                None,
                cx.listener(|this, _, _, cx| this.open_review_requests(cx)),
            ))
            .child(self.rail_item(
                "staff-portraits",
                Icon::Camera,
                self.t(Key::StaffPortraits),
                Some(Section::Portraits),
                None,
                cx.listener(|this, _, _, cx| this.open_staff_portraits(cx)),
            ));

        let bottom = div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(2.))
            .when(self.cloud_calendar_url().is_some(), |d| {
                d.child(self.rail_item(
                    "open-cloud-management",
                    Icon::External,
                    self.t(Key::CloudManagement),
                    None,
                    None,
                    cx.listener(|this, _, _, cx| this.open_web_management(cx)),
                ))
            })
            .child(
                self.rail_item(
                    "calendar-shortcuts",
                    Icon::Keyboard,
                    self.t(Key::CalendarShortcuts),
                    None,
                    None,
                    cx.listener(|this, _, window, cx| this.open_calendar_shortcuts(window, cx)),
                )
                .when(matches!(self.overlay, Overlay::None), |item| {
                    item.tab_index(0)
                }),
            )
            .child(self.rail_item(
                "rail-themes",
                Icon::Palette,
                self.t(Key::Themes),
                None,
                None,
                cx.listener(|this, _, _, cx| this.open_theme_picker(cx)),
            ))
            .when(!self.svc.config.api_url_locked, |d| {
                d.child(self.rail_item(
                    "change-server",
                    Icon::Server,
                    self.t(Key::ServerUrl),
                    None,
                    None,
                    cx.listener(|this, _, window, cx| this.open_server_editor(window, cx)),
                ))
            })
            .child(
                self.rail_item(
                    "sign-out",
                    Icon::SignOut,
                    self.t(if self.disconnecting {
                        Key::DeviceDisconnecting
                    } else {
                        Key::SignOut
                    }),
                    None,
                    None,
                    cx.listener(|this, _, _, cx| {
                        if !this.disconnecting {
                            this.sign_out_armed = !this.sign_out_armed;
                            cx.notify();
                        }
                    }),
                )
                .accessibility_id("sign-out")
                .debug_selector(|| "sign-out".to_owned())
                .when(self.sign_out_armed, |item| item.bg(theme::rail_active())),
            );

        div()
            .id("navigation-rail")
            .flex()
            .flex_col()
            .flex_none()
            .items_center()
            .justify_between()
            .w(RAIL_WIDTH)
            .h_full()
            .py_3()
            .bg(theme::rail())
            .overflow_y_scroll()
            .child(top)
            .child(bottom.mt_4())
    }

    /// The confirmation for signing out, beside the rail's sign-out entry.
    pub(super) fn render_account_popover(&self, cx: &mut Context<Self>) -> Option<gpui::Div> {
        if !self.sign_out_armed && !self.disconnect_failed {
            return None;
        }
        Some(
            div()
                .absolute()
                .bottom(px(12.))
                .left(RAIL_WIDTH + px(8.))
                .w(px(300.))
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
                        .flex()
                        .items_center()
                        .gap_2()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(ui::icon(Icon::SignOut, px(18.), theme::muted()))
                        .child(self.t(Key::SignOut)),
                )
                .when(self.disconnect_failed, |d| {
                    d.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(Key::DeviceDisconnectFailed)),
                    )
                })
                .when(self.sign_out_armed && self.summary.pending > 0, |d| {
                    d.child(
                        div()
                            .p_3()
                            .rounded(theme::radius_md())
                            .bg(theme::pending_bg())
                            .text_sm()
                            .text_color(theme::pending_fg())
                            .child(i18n::fill(
                                self.t(Key::SignOutPending),
                                &[("n", &self.summary.pending.to_string())],
                            )),
                    )
                })
                .when(self.sign_out_armed, |d| {
                    d.child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(
                                self.button(
                                    "cancel-sign-out",
                                    self.t(Key::Cancel),
                                    Kind::Ghost,
                                    cx.listener(|this, _, _, cx| {
                                        this.sign_out_armed = false;
                                        cx.notify();
                                    }),
                                )
                                .accessibility_id("cancel-sign-out")
                                .debug_selector(|| "cancel-sign-out".to_owned()),
                            )
                            .child(
                                self.button(
                                    "confirm-sign-out",
                                    self.t(Key::SignOutConfirm),
                                    Kind::Danger,
                                    cx.listener(|this, _, _, cx| this.request_sign_out(cx)),
                                )
                                .accessibility_id("confirm-sign-out")
                                .debug_selector(|| "confirm-sign-out".to_owned()),
                            ),
                    )
                }),
        )
    }

    /// Connection, last sync and the review queue, as one rounded pill.
    fn status_pill(&self, cx: &mut Context<Self>) -> gpui::Div {
        let s = &self.status;
        let (dot, label) = match s.connectivity {
            Connectivity::Online => (theme::online(), Key::Online),
            Connectivity::Offline => (theme::offline(), Key::Offline),
            Connectivity::Connecting => (theme::warn(), Key::Connecting),
            Connectivity::AuthRequired => (theme::conflict_fg(), Key::SessionExpired),
        };
        let detail = if s.syncing {
            self.t(Key::Syncing).to_owned()
        } else if let Some(wait) = s
            .retry_in
            .filter(|_| s.connectivity == Connectivity::Offline)
        {
            i18n::fill(
                self.t(Key::RetryIn),
                &[("n", &wait.as_secs().max(1).to_string())],
            )
        } else if let Some(at) = s.last_sync_at {
            i18n::fill(self.t(Key::LastSync), &[("time", &self.hhmm(at))])
        } else {
            self.t(Key::NeverSynced).to_owned()
        };
        let pending = self.summary.pending;
        let conflicts = self.summary.conflicts;
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .h(px(34.))
                    .pl_3()
                    .pr_1()
                    .rounded_full()
                    .border_1()
                    .border_color(theme::line())
                    .bg(theme::panel())
                    .child(
                        div()
                            .size(px(8.))
                            .rounded_full()
                            .bg(dot)
                            .border_2()
                            .border_color(theme::alpha(dot, 0.3)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .child(self.t(label)),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(theme::muted())
                            .child(SharedString::from(detail)),
                    )
                    .child(if pending > 0 {
                        self.badge(
                            &i18n::fill(self.t(Key::PendingCount), &[("n", &pending.to_string())]),
                            theme::pending_fg(),
                            theme::pending_bg(),
                        )
                    } else {
                        self.badge(self.t(Key::AllSynced), theme::online(), theme::success_bg())
                    })
                    .child(
                        div()
                            .id("sync-now")
                            .size(px(26.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .cursor_pointer()
                            .hover(|s| s.bg(theme::line_soft()))
                            .tooltip(Tooltip::text(self.t(Key::SyncNow).into()))
                            .on_click(cx.listener(|this, _, _, cx| this.sync_calendar(cx)))
                            .child(ui::icon(Icon::Sync, px(15.), theme::muted())),
                    ),
            )
            .when(conflicts > 0, |d| {
                d.child(
                    div()
                        .id("conflict-badge")
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.overlay = Overlay::Conflicts {
                                editing: None,
                                error: None,
                            };
                            cx.notify();
                        }))
                        .child(
                            self.badge(
                                &i18n::fill(
                                    self.t(Key::ConflictCount),
                                    &[("n", &conflicts.to_string())],
                                ),
                                theme::conflict_fg(),
                                theme::conflict_bg(),
                            )
                            .h(px(30.))
                            .gap_1()
                            .pl_2()
                            .child(ui::icon(
                                Icon::Alert,
                                px(14.),
                                theme::conflict_fg(),
                            )),
                        ),
                )
            })
            .children(self.offline_payments_badge(cx))
    }

    /// The page title with the sync status and the actions used all day.
    pub(super) fn render_header(&self, cx: &mut Context<Self>) -> gpui::Div {
        div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap_3()
            .min_h(px(64.))
            .px(PAGE_GUTTER + px(4.))
            .py_2()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .mr_4()
                    .child(
                        div()
                            .text_2xl()
                            .font_family(theme::display_font())
                            .font_weight(FontWeight::BOLD)
                            .line_height(px(32.))
                            .child(self.t(Key::Agenda)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::AgendaSubtitle)),
                    ),
            )
            .child(div().flex_1())
            .children(self.render_desk_operator(cx))
            .child(self.status_pill(cx))
            .child(self.icon_button(
                "open-backups",
                Icon::Backups,
                self.t(Key::Backups),
                cx.listener(|this, _, _, cx| this.open_backups(cx)),
            ))
            .when(
                self.staff
                    .iter()
                    .any(|staff| staff.active && self.can_manage_block(staff)),
                |d| {
                    d.child(self.icon_text_button(
                        "new-time-off",
                        Icon::Lock,
                        self.t(Key::BlockTime),
                        Kind::Ghost,
                        cx.listener(|this, _, _, cx| this.open_block(None, this.date, cx)),
                    ))
                },
            )
            .when(self.calendar_edits_allowed, |header| {
                header.child(
                    self.icon_text_button(
                        "new",
                        Icon::Plus,
                        self.t(Key::NewAppointment),
                        Kind::Primary,
                        cx.listener(|this, _, window, cx| this.open_new(window, cx)),
                    )
                    .accessibility_id("new-appointment")
                    .h(px(38.))
                    .px_4()
                    .font_weight(FontWeight::SEMIBOLD),
                )
            })
    }

    /// A segmented control: mutually exclusive options in one rounded track.
    pub(super) fn segmented(&self) -> gpui::Div {
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(2.))
            .p(px(3.))
            .rounded(theme::radius_md() + px(3.))
            .bg(theme::line_soft())
    }

    pub(super) fn segment(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        selected: bool,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Stateful<gpui::Div> {
        div()
            .id(id)
            .h(px(28.))
            .px_3()
            .flex()
            .items_center()
            .rounded(theme::radius_md())
            .text_sm()
            .cursor_pointer()
            .when(selected, |item| {
                item.bg(theme::panel())
                    .text_color(theme::text())
                    .font_weight(FontWeight::SEMIBOLD)
                    .shadow_sm()
            })
            .when(!selected, |item| {
                item.text_color(theme::muted())
                    .font_weight(FontWeight::MEDIUM)
                    .hover(|s| s.text_color(theme::text()))
            })
            .on_click(on_click)
            .child(label.into())
    }

    /// Today, previous and next, the date picker and the view switch, above the calendar card.
    pub(super) fn render_calendar_toolbar(&self, cx: &mut Context<Self>) -> gpui::Div {
        let modes = self.segmented().children(
            CalendarMode::ALL
                .into_iter()
                .filter(|mode| {
                    *mode != CalendarMode::Resources || self.can_view_resource_calendar()
                })
                .map(|mode| {
                    self.segment(
                        mode.button_id(),
                        self.t(mode.label()),
                        self.calendar_mode == mode,
                        cx.listener(move |this, _, _, cx| this.set_calendar_mode(mode, cx)),
                    )
                }),
        );
        div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap_2()
            .px(PAGE_GUTTER)
            .pb_2()
            .child(self.button(
                "today",
                self.t(Key::Today),
                Kind::Ghost,
                cx.listener(|this, _, _, cx| this.today(cx)),
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .child(self.icon_button(
                        "prev",
                        Icon::ChevronLeft,
                        self.t(Key::CalendarPreviousPeriod),
                        cx.listener(|this, _, _, cx| this.shift_day(-1, cx)),
                    ))
                    .child(self.icon_button(
                        "next",
                        Icon::ChevronRight,
                        self.t(Key::CalendarNextPeriod),
                        cx.listener(|this, _, _, cx| this.shift_day(1, cx)),
                    )),
            )
            .child(self.calendar_date_button(cx))
            .children(
                self.can_view_waitlist()
                    .then(|| self.waitlist_header_button(cx)),
            )
            .child(div().flex_1())
            .child(self.render_agenda_toolbar_buttons(cx))
            .child(modes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::root::tests::desk;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn a_rail_workspace_replaces_the_calendar_and_keeps_the_rail(cx: &mut TestAppContext) {
        let (_directory, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(800.)));
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-scroll").is_some());

        root.update(cx, |root, cx| {
            root.overlay = Overlay::Blocks;
            cx.notify();
        });
        cx.run_until_parked();
        root.update(cx, |root, _| {
            assert!(root.is_workspace_page());
            assert!(root.current_section() == Section::TimeOff);
        });
        assert!(cx.debug_bounds("calendar-scroll").is_none());
        let rail_entry = cx.debug_bounds("team-shifts").expect("the rail stays");
        assert!(rail_entry.right() <= RAIL_WIDTH);

        root.update(cx, |root, cx| {
            root.overlay = Overlay::None;
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("calendar-scroll").is_some());
    }
}
