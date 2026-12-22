//! The date and the time of an appointment as two text fields, kept in step with the buttons that
//! nudge the same start.
use super::*;
use sob_core::dates;

/// A day and the minutes into it, in the centre's time.
pub(super) type WallStart = (NaiveDate, i64);

pub(super) struct StartFields {
    pub date: Entity<TextField>,
    pub time: Entity<TextField>,
    /// The start both fields last matched; anything else rewrites them on the next frame.
    shown: Option<WallStart>,
    pub invalid: bool,
    _typing: [Subscription; 2],
}

impl StartFields {
    /// `typed` runs in the root after every keystroke in either field.
    pub fn new(
        placeholder: &'static str,
        typed: fn(&mut Root, &mut Context<Root>),
        cx: &mut Context<Root>,
    ) -> Self {
        let date = cx.new(|cx| TextField::new(placeholder, false, cx));
        let time = cx.new(|cx| TextField::new("HH:MM", false, cx));
        let typing = [&date, &time].map(|field| {
            cx.subscribe(field, move |root, _, event, cx| {
                if matches!(event, FieldEvent::Changed) {
                    typed(root, cx);
                }
            })
        });
        Self {
            date,
            time,
            shown: None,
            invalid: false,
            _typing: typing,
        }
    }

    /// The start as typed, or nothing while either field is unfinished.
    pub fn read(&mut self, cx: &App) -> Option<WallStart> {
        let typed = dates::parse_day(self.date.read(cx).text())
            .zip(dates::parse_clock(self.time.read(cx).text()));
        self.invalid = typed.is_none();
        if typed.is_some() {
            self.shown = typed;
        }
        typed
    }

    /// Makes the next frame rewrite both fields, also over an unfinished edit.
    pub fn reset(&mut self) {
        self.shown = None;
    }

    pub fn show(&mut self, locale: i18n::Locale, start: WallStart, cx: &mut Context<Root>) {
        if self.shown == Some(start) {
            return;
        }
        self.shown = Some(start);
        self.invalid = false;
        let day = dates::day(locale, start.0);
        let time = format!("{:02}:{:02}", start.1 / 60, start.1 % 60);
        self.date.update(cx, |field, cx| field.set_text(&day, cx));
        self.time.update(cx, |field, cx| field.set_text(&time, cx));
    }
}

impl Root {
    /// Type the date and the time, or nudge them with the buttons beside each.
    pub(super) fn render_start_fields(
        &self,
        prefix: &'static str,
        fields: &StartFields,
        date: NaiveDate,
        nudge: fn(&mut Root, i64, &mut Context<Root>),
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let step = |suffix: &'static str, label: Key, minutes: i64, cx: &mut Context<Self>| {
            self.button(
                SharedString::from(format!("{prefix}-{suffix}")),
                self.t(label),
                Kind::Ghost,
                cx.listener(move |this, _, _, cx| nudge(this, minutes, cx)),
            )
            .px_2()
        };
        let line = || div().flex().flex_wrap().items_center().gap_2();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                line()
                    .child(div().w(px(120.)).child(fields.date.clone()))
                    .child(step("d-", Key::MovePrevDay, -1440, cx))
                    .child(step("d+", Key::MoveNextDay, 1440, cx))
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(i18n::date_label(self.locale, date)),
                    ),
            )
            .child(
                line()
                    .child(div().w(px(120.)).child(fields.time.clone()))
                    .child(step("h-", Key::MoveHourEarlier, -60, cx))
                    .child(step("m-", Key::MoveEarlier, -15, cx))
                    .child(step("m+", Key::MoveLater, 15, cx))
                    .child(step("h+", Key::MoveHourLater, 60, cx)),
            )
            .when(fields.invalid, |start| {
                start.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(Key::NewStartInvalid)),
                )
            })
    }
}
