//! Local backups: list the snapshots on this computer, take one now, restore one.

use std::path::PathBuf;

use sob_core::store::backup::{self, BackupInfo, Recovery};

use super::*;

pub(super) struct Desk {
    items: Vec<(BackupInfo, Option<usize>)>,
    /// The snapshot whose restore button was pressed once and now asks for confirmation.
    armed: Option<PathBuf>,
    message: Option<String>,
    error: Option<String>,
}

impl Root {
    fn backup_desk(&self, message: Option<String>) -> Desk {
        Desk {
            items: self
                .svc
                .backups()
                .into_iter()
                .map(|info| {
                    let pending = backup::pending_changes(&info.path);
                    (info, pending)
                })
                .collect(),
            armed: None,
            message,
            error: None,
        }
    }

    pub(super) fn open_backups(&mut self, cx: &mut Context<Self>) {
        self.overlay = Overlay::Backups(Box::new(self.backup_desk(None)));
        cx.notify();
    }

    /// Explains a recovery made while opening the replica and shows the backups.
    pub(super) fn report_replica_recovery(&mut self, cx: &mut Context<Self>) {
        let Some(recovery) = self.svc.recovery.take() else {
            return;
        };
        let message = match recovery {
            Recovery::Restored(info) => i18n::fill(
                self.t(Key::BackupRecovered),
                &[("when", &self.backup_when(&info))],
            ),
            Recovery::StartedFresh => self.t(Key::BackupRecoveredFresh).to_owned(),
        };
        self.overlay = Overlay::Backups(Box::new(self.backup_desk(Some(message))));
        cx.notify();
    }

    fn backup_when(&self, info: &BackupInfo) -> String {
        let local = info.taken_at.with_timezone(&self.tz);
        format!(
            "{} {}",
            i18n::date_label(self.locale, local.date_naive()),
            self.hhmm(info.taken_at)
        )
    }

    fn create_backup_now(&mut self, cx: &mut Context<Self>) {
        let result = self.svc.store.create_backup(Utc::now());
        let mut desk = self.backup_desk(None);
        match result {
            Ok(_) => desk.message = Some(self.t(Key::BackupCreated).to_owned()),
            Err(error) => desk.error = Some(sob_core::server_text::local(self.locale, &error)),
        }
        self.overlay = Overlay::Backups(Box::new(desk));
        cx.notify();
    }

    fn restore_backup(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        let Overlay::Backups(desk) = &mut self.overlay else {
            return;
        };
        if desk.armed.as_ref() != Some(&path) {
            desk.armed = Some(path);
            desk.error = None;
            cx.notify();
            return;
        }
        let result = self.svc.restore_backup(&path);
        let mut desk = self.backup_desk(None);
        match result {
            Ok(report) => {
                desk.message = Some(i18n::fill(
                    self.t(Key::BackupRestored),
                    &[("n", &report.carried_changes.to_string())],
                ));
            }
            Err(error) => desk.error = Some(sob_core::server_text::local(self.locale, &error)),
        }
        self.overlay = Overlay::Backups(Box::new(desk));
        self.reload(cx);
        cx.notify();
    }

    pub(super) fn render_backups(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let rows = desk
            .items
            .iter()
            .enumerate()
            .map(|(index, (info, pending))| {
                let armed = desk.armed.as_ref() == Some(&info.path);
                let path = info.path.clone();
                let detail = match pending {
                    Some(0) | None => self.t(Key::BackupNoPending).to_owned(),
                    Some(n) => i18n::fill(self.t(Key::PendingCount), &[("n", &n.to_string())]),
                };
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .py_2()
                    .border_b_1()
                    .border_color(theme::line_soft())
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(self.backup_when(info)),
                            )
                            .child(div().text_xs().text_color(theme::muted()).child(format!(
                                "{detail} · {:.1} MB",
                                info.bytes as f64 / 1_000_000.0
                            ))),
                    )
                    .child(self.button(
                        ("restore-backup", index),
                        self.t(if armed {
                            Key::BackupRestoreConfirm
                        } else {
                            Key::BackupRestore
                        }),
                        if armed { Kind::Danger } else { Kind::Ghost },
                        cx.listener(move |this, _, _, cx| this.restore_backup(path.clone(), cx)),
                    ))
            });
        self.modal_with_height(
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(
                    div()
                        .flex()
                        .flex_none()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_lg()
                                .font_weight(FontWeight::BOLD)
                                .child(self.t(Key::Backups)),
                        )
                        .child(self.button(
                            "close-backups",
                            self.t(Key::Close),
                            Kind::Ghost,
                            cx.listener(|this, _, _, cx| this.dismiss_overlay(cx)),
                        )),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::BackupsHelp)),
                )
                .when_some(desk.message.clone(), |body, message| {
                    body.child(div().text_sm().text_color(theme::online()).child(message))
                })
                .when_some(desk.error.clone(), |body, error| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(error),
                    )
                })
                .when(desk.armed.is_some(), |body| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(Key::BackupRestoreWarning)),
                    )
                })
                .child(
                    div()
                        .id("backup-list")
                        .min_h_0()
                        .overflow_y_scroll()
                        .when(desk.items.is_empty(), |list| {
                            list.child(
                                div()
                                    .text_color(theme::muted())
                                    .child(self.t(Key::BackupsEmpty)),
                            )
                        })
                        .children(rows),
                )
                .child(div().flex().flex_none().justify_end().child(self.button(
                    "create-backup",
                    self.t(Key::BackupCreate),
                    Kind::Primary,
                    cx.listener(|this, _, _, cx| this.create_backup_now(cx)),
                ))),
            px(600.).min((viewport.width - px(24.)).max(px(0.))),
            px(640.).min((viewport.height - px(24.)).max(px(0.))),
            None,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::desk;
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn the_desk_backs_up_and_restores_without_losing_unsent_changes(cx: &mut TestAppContext) {
        let (_directory, config) = desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        // The sync worker takes the first snapshot on its first cycle, even without Cloud.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while root.read_with(cx, |root, _| root.svc.backups().is_empty()) {
            assert!(std::time::Instant::now() < deadline, "no automatic backup");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        root.update(cx, |root, cx| {
            root.open_backups(cx);
            root.create_backup_now(cx);
            let Overlay::Backups(desk) = &root.overlay else {
                panic!("expected the backups desk");
            };
            assert_eq!(desk.items.len(), 2);
            let snapshot = desk.items[0].0.path.clone();
            root.svc
                .store
                .enqueue("client.create", "later", serde_json::json!({"name": "Bea"}))
                .unwrap();

            // The first press only asks for confirmation.
            root.restore_backup(snapshot.clone(), cx);
            assert_eq!(root.svc.store.outbox_len().unwrap(), 1);
            let Overlay::Backups(desk) = &root.overlay else {
                panic!("expected the backups desk");
            };
            assert_eq!(desk.armed.as_ref(), Some(&snapshot));

            root.restore_backup(snapshot, cx);
            let Overlay::Backups(desk) = &root.overlay else {
                panic!("expected the backups desk");
            };
            assert_eq!(desk.error, None);
            assert!(desk.message.as_deref().is_some_and(|m| m.contains('1')));
            // The safety copy of the state before restoring is listed too.
            assert_eq!(desk.items.len(), 3);
            assert_eq!(root.svc.store.outbox_len().unwrap(), 1);
        });
    }
}
