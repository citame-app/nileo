use super::*;
use sob_core::desk::{DeskOperators, PinAttempts};

/// How often the list of people who can unlock is refreshed while online.
const REFRESH_EVERY: Duration = Duration::from_secs(5 * 60);

/// Front-desk mode: after the idle minutes the app locks, and whoever types their PIN works
/// under their own name. Their staff id goes on every request and on every queued change, so
/// the server records who created an appointment or moved stock even when it syncs later.
pub(super) struct DeskLock {
    config: Option<DeskOperators>,
    /// Staff id and name of whoever unlocked the desk.
    operator: Option<(String, String)>,
    pub(super) active_at: Instant,
    pin: String,
    attempts: PinAttempts,
    error: Option<Key>,
    refreshed_at: Option<Instant>,
    refreshing: bool,
}

impl Default for DeskLock {
    fn default() -> Self {
        Self {
            config: None,
            operator: None,
            active_at: Instant::now(),
            pin: String::new(),
            attempts: PinAttempts::default(),
            error: None,
            refreshed_at: None,
            refreshing: false,
        }
    }
}

impl DeskLock {
    fn active(&self) -> bool {
        self.config.as_ref().is_some_and(DeskOperators::active)
    }

    pub(super) fn locked(&self) -> bool {
        self.active() && self.operator.is_none()
    }
}

impl Root {
    /// A fresh session starts locked when the mode is on, using the list cached on this device.
    pub(super) fn load_desk(&mut self) {
        self.desk = DeskLock {
            config: self.svc.store.desk_operators().ok().flatten(),
            ..DeskLock::default()
        };
        self.svc.set_desk_operator(None);
    }

    /// Any click, key or pointer movement counts as somebody still at the desk.
    pub(super) fn touch_desk(&mut self) {
        self.desk.active_at = Instant::now();
    }

    pub(super) fn lock_desk(&mut self, cx: &mut Context<Self>) {
        self.desk.operator = None;
        self.desk.pin.clear();
        self.desk.error = None;
        self.svc.set_desk_operator(None);
        cx.notify();
    }

    pub(super) fn tick_desk(&mut self, cx: &mut Context<Self>) {
        let now = Instant::now();
        if self.desk.operator.is_some()
            && self
                .desk
                .config
                .as_ref()
                .is_some_and(|config| now.duration_since(self.desk.active_at) >= config.idle())
        {
            self.lock_desk(cx);
        }
        if self.desk.locked() && self.desk.attempts.wait(now).is_some() {
            // The countdown on the lock screen moves.
            cx.notify();
        }
        let due = self
            .desk
            .refreshed_at
            .is_none_or(|at| now.duration_since(at) >= REFRESH_EVERY);
        if due && !self.desk.refreshing {
            self.refresh_desk(cx);
        }
    }

    fn refresh_desk(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        self.desk.refreshing = true;
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.desk_operators() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                root.desk.refreshing = false;
                match result {
                    Ok(config) => {
                        root.desk.refreshed_at = Some(Instant::now());
                        root.apply_desk_config(config, cx);
                    }
                    // Offline or refused: try again on a later tick, keep what is cached.
                    Err(_) => {
                        root.desk.refreshed_at =
                            Some(Instant::now() - REFRESH_EVERY + Duration::from_secs(30));
                    }
                }
            });
        })
        .detach();
    }

    fn apply_desk_config(&mut self, config: DeskOperators, cx: &mut Context<Self>) {
        if let Err(error) = self.svc.store.cache_desk_operators(&config) {
            eprintln!("could not cache the front-desk team: {error}");
        }
        let still_here = self.desk.operator.as_ref().is_some_and(|(id, _)| {
            config
                .operators
                .iter()
                .any(|operator| &operator.staff_id == id)
        });
        let was_active = self.desk.active();
        self.desk.config = Some(config);
        if !self.desk.active() {
            if self.desk.operator.is_some() {
                self.desk.operator = None;
                self.svc.set_desk_operator(None);
            }
        } else if !was_active || !still_here {
            // Just turned on, or whoever is working lost their PIN: ask again.
            self.lock_desk(cx);
        }
        cx.notify();
    }

    /// Keys typed while locked go to the PIN and nowhere else.
    pub(super) fn desk_key(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        if !self.desk.locked() {
            return false;
        }
        match key {
            "backspace" => {
                self.desk.pin.pop();
                cx.notify();
            }
            digit if digit.len() == 1 && digit.bytes().all(|b| b.is_ascii_digit()) => {
                self.type_desk_digit(digit, cx)
            }
            _ => {}
        }
        true
    }

    fn type_desk_digit(&mut self, digit: &str, cx: &mut Context<Self>) {
        if self.desk.pin.len() < 4 {
            self.desk.pin.push_str(digit);
            self.desk.error = None;
        }
        if self.desk.pin.len() == 4 {
            self.try_desk_pin();
        }
        cx.notify();
    }

    fn try_desk_pin(&mut self) {
        let now = Instant::now();
        let pin = std::mem::take(&mut self.desk.pin);
        if self.desk.attempts.wait(now).is_some() {
            return;
        }
        let found = self
            .desk
            .config
            .as_ref()
            .and_then(|config| config.identify(&pin))
            .map(|operator| (operator.staff_id.clone(), operator.display_name.clone()));
        self.desk.attempts.record(found.is_some(), now);
        match found {
            Some((id, name)) => {
                self.svc.set_desk_operator(Some(&id));
                self.desk.operator = Some((id, name));
                self.desk.error = None;
                self.desk.active_at = now;
            }
            None => self.desk.error = Some(Key::DeskWrongPin),
        }
    }

    pub(super) fn render_desk_lock(&self, cx: &mut Context<Self>) -> gpui::Div {
        let minutes = self
            .desk
            .config
            .as_ref()
            .map_or(sob_core::desk::DEFAULT_IDLE_MINUTES, |c| c.idle_minutes);
        let message = match self.desk.attempts.wait(Instant::now()) {
            Some(wait) => Some(i18n::fill(
                self.t(Key::DeskWait),
                &[("seconds", &wait.as_secs().max(1).to_string())],
            )),
            None => self.desk.error.map(|key| self.t(key).to_owned()),
        };
        let blocked = self.desk.attempts.wait(Instant::now()).is_some();
        let dots = (0..4).map(|index| {
            let filled = index < self.desk.pin.len();
            div()
                .size(px(16.))
                .rounded_full()
                .border_2()
                .border_color(theme::text())
                .when(filled, |dot| dot.bg(theme::text()))
        });
        let keys = [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "erase",
        ];
        let keypad = div()
            .grid()
            .grid_cols(3)
            .gap_2()
            .w(px(264.))
            .children(keys.into_iter().map(|key| {
                if key.is_empty() {
                    return div();
                }
                let label = if key == "erase" { "⌫" } else { key };
                let frame = self
                    .button_frame(
                        SharedString::from(format!("desk-key-{key}")),
                        Kind::Ghost,
                        cx.listener(move |this, _, _, cx| {
                            if blocked {
                                return;
                            }
                            this.touch_desk();
                            this.desk_key(if key == "erase" { "backspace" } else { key }, cx);
                        }),
                    )
                    .h(px(56.))
                    .text_xl()
                    .debug_selector(move || format!("desk-key-{key}"))
                    .child(label);
                div().child(frame)
            }));
        div()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .p_4()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap_4()
                    .max_w(px(360.))
                    .child(
                        div()
                            .text_2xl()
                            .font_family(theme::display_font())
                            .font_weight(FontWeight::BOLD)
                            .child(self.t(Key::DeskLockTitle)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .text_center()
                            .child(i18n::fill(
                                self.t(Key::DeskLockLead),
                                &[("minutes", &minutes.to_string())],
                            )),
                    )
                    .child(div().flex().gap_4().py_2().children(dots))
                    .child(
                        div()
                            .min_h(px(20.))
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .children(message),
                    )
                    .child(keypad)
                    .child(self.button(
                        "desk-sign-out",
                        self.t(Key::SignOut),
                        Kind::Quiet,
                        cx.listener(|this, _, _, cx| this.request_sign_out(cx)),
                    )),
            )
    }

    /// Who is working, next to the sync status, with a button to lock straight away.
    pub(super) fn render_desk_operator(&self, cx: &mut Context<Self>) -> Option<gpui::Div> {
        let (_, name) = self.desk.operator.as_ref().filter(|_| self.desk.active())?;
        Some(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .text_sm()
                        .child(i18n::fill(self.t(Key::DeskActing), &[("name", name)])),
                )
                .child(
                    self.icon_text_button(
                        "desk-lock-now",
                        ui::Icon::Lock,
                        self.t(Key::DeskLockNow),
                        Kind::Ghost,
                        cx.listener(|this, _, _, cx| this.lock_desk(cx)),
                    )
                    .debug_selector(|| "desk-lock-now".to_owned()),
                ),
        )
    }
}
