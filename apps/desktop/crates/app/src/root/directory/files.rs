//! Private client photos, the client CSV export and the CSV import with its review, as on the
//! web. All of it is online: photos never enter the replica (docs/client-photos.md) and the server
//! reviews every imported row for duplicates before creating anything.
use super::super::inventory::image::{Preview, pick_inventory_image, tracked_image};
use super::*;
use sob_core::http::client_files::{
    CLIENT_CSV_MAX_BYTES, CLIENT_PHOTO_LIMIT, ClientPhotoUpload, ClientPhotos, ImportPreview,
    ImportResult, ImportStatus, photo_caption,
};
use sob_core::sync::TransportError;
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;

pub(in crate::root) struct PhotoDesk {
    identity: Arc<()>,
    client: Uuid,
    name: String,
    photos: Option<ClientPhotos>,
    images: HashMap<Uuid, Preview>,
    busy: bool,
    notice: Option<Key>,
    upload: Option<UploadForm>,
    confirm_delete: Option<Uuid>,
}

struct UploadForm {
    jpeg: Vec<u8>,
    preview: Preview,
    caption: Entity<TextField>,
    date: Entity<TextField>,
    permission: bool,
    /// Kept while the form is open so an uncertain upload can be retried safely.
    key: Uuid,
    _changed: [Subscription; 2],
}

impl UploadForm {
    fn upload(&self, cx: &App) -> Option<ClientPhotoUpload> {
        let caption = photo_caption(self.caption.read(cx).text())?;
        let date = self.date.read(cx).text().trim();
        let captured_on = if date.is_empty() {
            None
        } else {
            Some(bookings::parse_booking_date(date)?)
        };
        self.permission.then(|| ClientPhotoUpload {
            idempotency_key: self.key,
            caption,
            captured_on,
            jpeg: self.jpeg.clone(),
        })
    }
}

pub(in crate::root) struct ImportDesk {
    csv: Arc<str>,
    preview: ImportPreview,
    chosen: BTreeSet<u32>,
    key: Uuid,
    busy: bool,
    notice: Option<Key>,
    result: Option<ImportResult>,
}

impl ImportDesk {
    fn new(csv: Arc<str>, preview: ImportPreview) -> Self {
        Self {
            chosen: preview.default_rows().into_iter().collect(),
            csv,
            preview,
            key: Uuid::now_v7(),
            busy: false,
            notice: None,
            result: None,
        }
    }

    fn toggle(&mut self, row: u32) {
        if self.busy || self.result.is_some() || !self.preview.selectable(row) {
            return;
        }
        if !self.chosen.remove(&row) {
            self.chosen.insert(row);
        }
        // A different choice is a different import.
        self.key = Uuid::now_v7();
    }
}

enum PhotoJob {
    Load,
    Upload(ClientPhotoUpload),
    Delete(Uuid, u32),
}

impl Directory {
    pub(in crate::root) fn has_files_view(&self) -> bool {
        self.photos.is_some() || self.import.is_some()
    }
}

impl Root {
    pub(in crate::root) fn close_client_files(&mut self, cx: &mut Context<Self>) {
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        if let Some(photos) = &mut desk.photos {
            if photos.busy {
                return;
            }
            if photos.upload.take().is_some() || photos.confirm_delete.take().is_some() {
                photos.notice = None;
            } else {
                desk.photos = None;
            }
        } else if desk.import.as_ref().is_some_and(|import| !import.busy) {
            desk.import = None;
        }
        cx.notify();
    }

    fn open_client_photos(&mut self, client: &Client, cx: &mut Context<Self>) {
        let Ok(id) = Uuid::parse_str(&client.id) else {
            return;
        };
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        desk.photos = Some(PhotoDesk {
            identity: Arc::new(()),
            client: id,
            name: client.name.clone(),
            photos: None,
            images: HashMap::new(),
            busy: false,
            notice: None,
            upload: None,
            confirm_delete: None,
        });
        self.run_photo_job(PhotoJob::Load, cx);
    }

    fn run_photo_job(&mut self, job: PhotoJob, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let renderer = cx.svg_renderer();
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        let Some(panel) = &mut desk.photos else {
            return;
        };
        let Some(transport) = transport else {
            panel.notice = Some(Key::ClientPhotosOffline);
            cx.notify();
            return;
        };
        if panel.busy {
            return;
        }
        panel.busy = true;
        panel.notice = None;
        let client = panel.client;
        let identity = panel.identity.clone();
        let known: Vec<Uuid> = panel.images.keys().copied().collect();
        let uploading = matches!(job, PhotoJob::Upload(_));
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    match job {
                        PhotoJob::Load => Ok(()),
                        PhotoJob::Upload(upload) => {
                            transport.upload_client_photo(client, &upload).map(drop)
                        }
                        PhotoJob::Delete(photo, version) => {
                            transport.delete_client_photo(client, photo, version)
                        }
                    }?;
                    let photos = transport.client_photos(&client.to_string())?;
                    // Thumbnails: only the photos not shown yet; a failed one stays blank.
                    let images: Vec<_> = photos
                        .photos
                        .iter()
                        .filter(|photo| !known.contains(&photo.id))
                        .filter_map(|photo| {
                            let bytes = transport.client_photo_image(client, photo.id).ok()?;
                            let image = gpui::Image::from_bytes(gpui::ImageFormat::Jpeg, bytes)
                                .to_image_data(renderer.clone())
                                .ok()?;
                            Some((photo.id, image))
                        })
                        .collect();
                    Ok::<_, TransportError>((photos, images))
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let images = result
                    .as_ref()
                    .map(|(_, images)| images.clone())
                    .unwrap_or_default();
                let previews: Vec<_> = images
                    .into_iter()
                    .map(|(id, image)| (id, tracked_image(image, cx)))
                    .collect();
                let Overlay::Directory(desk) = &mut root.overlay else {
                    return;
                };
                let Some(panel) = desk
                    .photos
                    .as_mut()
                    .filter(|panel| Arc::ptr_eq(&panel.identity, &identity))
                else {
                    return;
                };
                panel.busy = false;
                match result {
                    Ok((photos, _)) => {
                        panel
                            .images
                            .retain(|id, _| photos.photos.iter().any(|p| p.id == *id));
                        panel.images.extend(previews);
                        panel.photos = Some(photos);
                        panel.confirm_delete = None;
                        if uploading {
                            panel.upload = None;
                            panel.notice = Some(Key::ClientPhotoSaved);
                        }
                    }
                    Err(TransportError::Forbidden(_)) => {
                        panel.notice = Some(Key::ClientFilesForbidden);
                    }
                    Err(TransportError::BadRequest(_)) if uploading => {
                        panel.notice = Some(Key::ClientPhotoRejected);
                    }
                    // A 409 or 404: someone else changed or removed the photo meanwhile.
                    Err(TransportError::BadRequest(_)) => {
                        panel.notice = Some(Key::ClientPhotoConflict);
                    }
                    // The upload key stays in the open form, so retrying cannot store it twice.
                    Err(_) => panel.notice = Some(Key::ClientPhotosFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn choose_client_photo(&mut self, cx: &mut Context<Self>) {
        let pick = pick_inventory_image(cx, self.t(Key::ClientPhotoChoose).into());
        let caption_hint = self.t(Key::ClientPhotoCaption);
        let date_hint = self.t(Key::BookingSearchDateHint);
        cx.spawn(async move |root, cx| {
            let picked = pick.await;
            let _ = root.update(cx, |root, cx| {
                let prepared = match picked {
                    Ok(Some(prepared)) => Some(prepared),
                    Ok(None) => None,
                    Err(key) => {
                        if let Overlay::Directory(desk) = &mut root.overlay
                            && let Some(panel) = &mut desk.photos
                        {
                            panel.notice = Some(key);
                        }
                        None
                    }
                };
                let Some((jpeg, image)) = prepared else {
                    cx.notify();
                    return;
                };
                let preview = tracked_image(image, cx);
                let caption = cx.new(|cx| TextField::new(caption_hint, false, cx));
                let date = cx.new(|cx| TextField::new(date_hint, false, cx));
                let changed = [
                    cx.observe(&caption, |_, _, cx| cx.notify()),
                    cx.observe(&date, |_, _, cx| cx.notify()),
                ];
                if let Overlay::Directory(desk) = &mut root.overlay
                    && let Some(panel) = &mut desk.photos
                    && !panel.busy
                {
                    // A new file needs a new permission confirmation and a new upload.
                    panel.upload = Some(UploadForm {
                        jpeg,
                        preview,
                        caption,
                        date,
                        permission: false,
                        key: Uuid::now_v7(),
                        _changed: changed,
                    });
                    panel.notice = None;
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_client_photos(&self, panel: &PhotoDesk, cx: &mut Context<Self>) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let idle = online && !panel.busy;
        let can_edit = panel.photos.as_ref().is_some_and(|photos| photos.can_edit);
        let count = panel
            .photos
            .as_ref()
            .map_or(0, |photos| photos.photos.len());
        let body = div()
            .id("client-photos")
            .debug_selector(|| "client-photos".to_owned())
            .max_h(px(560.))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::ClientPhotos)),
            )
            .child(panel.name.clone())
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::ClientPhotosHelp)),
            )
            .when(panel.busy, |body| body.child(self.t(Key::CheckoutLoading)))
            .when_some(panel.notice, |body, key| {
                body.child(div().text_sm().child(self.t(key)))
            });
        if let Some(form) = &panel.upload {
            let ready = idle && form.upload(cx).is_some();
            return self.modal(
                div().child(
                    body.child(
                        gpui::img(form.preview.read(cx).clone())
                            .max_w(px(320.))
                            .max_h(px(240.))
                            .object_fit(gpui::ObjectFit::Contain),
                    )
                    .child(self.directory_field(Key::ClientPhotoCaption, form.caption.clone()))
                    .child(self.directory_field(Key::ClientPhotoTaken, form.date.clone()))
                    .child(self.chip(
                        "client-photo-permission",
                        self.t(Key::ClientPhotoPermission),
                        form.permission,
                        cx.listener(|root, _, _, cx| {
                            if let Overlay::Directory(desk) = &mut root.overlay
                                && let Some(form) = desk
                                    .photos
                                    .as_mut()
                                    .filter(|panel| !panel.busy)
                                    .and_then(|panel| panel.upload.as_mut())
                            {
                                form.permission = !form.permission;
                                cx.notify();
                            }
                        }),
                    ))
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .justify_end()
                            .child(self.directory_button(
                                "client-photo-cancel",
                                self.t(Key::Cancel),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.close_client_files(cx)),
                            ))
                            .when(ready, |row| {
                                row.child(self.directory_button(
                                    "client-photo-upload",
                                    self.t(Key::ClientPhotoUpload),
                                    Kind::Primary,
                                    cx.listener(|root, _, _, cx| {
                                        let upload = match &root.overlay {
                                            Overlay::Directory(desk) => desk
                                                .photos
                                                .as_ref()
                                                .and_then(|panel| panel.upload.as_ref())
                                                .and_then(|form| form.upload(cx)),
                                            _ => None,
                                        };
                                        if let Some(upload) = upload {
                                            root.run_photo_job(PhotoJob::Upload(upload), cx);
                                        }
                                    }),
                                ))
                            }),
                    ),
                ),
            );
        }
        let photos = panel
            .photos
            .iter()
            .flat_map(|photos| photos.photos.iter())
            .map(|photo| {
                let id = photo.id;
                let version = photo.version;
                let confirming = panel.confirm_delete == Some(id);
                let caption = match photo.captured_on {
                    Some(date) => format!(
                        "{} · {}",
                        i18n::date_label(self.locale, date),
                        photo.caption
                    ),
                    None => photo.caption.clone(),
                };
                div()
                    .flex()
                    .gap_3()
                    .items_center()
                    .p_2()
                    .border_1()
                    .border_color(theme::line_soft())
                    .rounded(theme::radius_md())
                    .child(match panel.images.get(&id) {
                        Some(preview) => div().child(
                            gpui::img(preview.read(cx).clone())
                                .size(px(96.))
                                .rounded(theme::radius_md())
                                .object_fit(gpui::ObjectFit::Cover),
                        ),
                        None => div()
                            .size(px(96.))
                            .rounded(theme::radius_md())
                            .border_1()
                            .border_color(theme::line()),
                    })
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .min_w_0()
                            .flex_1()
                            .child(div().text_sm().child(caption))
                            .when(can_edit && idle, |column| {
                                column.child(if confirming {
                                    div()
                                        .flex()
                                        .flex_wrap()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_sm()
                                                .child(self.t(Key::ClientPhotoDeleteConfirm)),
                                        )
                                        .child(self.directory_button(
                                            SharedString::from(format!("client-photo-erase-{id}")),
                                            self.t(Key::ClientPhotoDelete),
                                            Kind::Danger,
                                            cx.listener(move |root, _, _, cx| {
                                                root.run_photo_job(
                                                    PhotoJob::Delete(id, version),
                                                    cx,
                                                )
                                            }),
                                        ))
                                        .child(self.directory_button(
                                            SharedString::from(format!("client-photo-keep-{id}")),
                                            self.t(Key::Cancel),
                                            Kind::Ghost,
                                            cx.listener(|root, _, _, cx| {
                                                root.close_client_files(cx)
                                            }),
                                        ))
                                } else {
                                    div().child(self.directory_button(
                                        SharedString::from(format!("client-photo-delete-{id}")),
                                        self.t(Key::ClientPhotoDelete),
                                        Kind::Ghost,
                                        cx.listener(move |root, _, _, cx| {
                                            if let Overlay::Directory(desk) = &mut root.overlay
                                                && let Some(panel) = &mut desk.photos
                                            {
                                                panel.confirm_delete = Some(id);
                                                cx.notify();
                                            }
                                        }),
                                    ))
                                })
                            }),
                    )
            })
            .collect::<Vec<_>>();
        self.modal(
            div().child(
                body.when(panel.photos.is_some() && photos.is_empty(), |body| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::ClientPhotosEmpty)),
                    )
                })
                .children(photos)
                .when(
                    panel.photos.is_some() && can_edit && count >= CLIENT_PHOTO_LIMIT,
                    |body| body.child(div().text_sm().child(self.t(Key::ClientPhotosFull))),
                )
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .justify_end()
                        .child(self.directory_button(
                            "client-photos-back",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.close_client_files(cx)),
                        ))
                        .when(panel.photos.is_none() && idle, |row| {
                            row.child(self.directory_button(
                                "client-photos-reload",
                                self.t(Key::FormReload),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| {
                                    root.run_photo_job(PhotoJob::Load, cx)
                                }),
                            ))
                        })
                        .when(idle && can_edit && count < CLIENT_PHOTO_LIMIT, |row| {
                            row.child(
                                self.directory_button(
                                    "client-photo-add",
                                    self.t(Key::ClientPhotoAdd),
                                    Kind::Primary,
                                    cx.listener(|root, _, _, cx| root.choose_client_photo(cx)),
                                )
                                .debug_selector(|| "client-photo-add".to_owned()),
                            )
                        }),
                ),
            ),
        )
    }

    /// The button in the client record that opens the private photos.
    pub(super) fn client_photos_button(
        &self,
        client: &Client,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let client = client.clone();
        self.directory_button(
            "directory-photos",
            self.t(Key::ClientPhotos),
            Kind::Ghost,
            cx.listener(move |root, _, _, cx| root.open_client_photos(&client, cx)),
        )
        .debug_selector(|| "directory-photos".to_owned())
    }

    // ------------------------------------------------------------------ CSV export and import

    fn set_files_notice(&mut self, notice: Option<Key>, busy: bool, cx: &mut Context<Self>) {
        if let Overlay::Directory(desk) = &mut self.overlay {
            desk.files_notice = notice;
            desk.files_busy = busy;
            cx.notify();
        }
    }

    pub(super) fn export_directory_csv(&mut self, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let Some(transport) = self.svc.transport().filter(|_| online) else {
            return;
        };
        let Overlay::Directory(desk) = &self.overlay else {
            return;
        };
        if desk.files_busy {
            return;
        }
        let search = desk.search.read(cx).text().trim().to_owned();
        self.set_files_notice(None, true, cx);
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let export = cx
                .background_executor()
                .spawn(async move { transport.export_clients(&search) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let csv = match export {
                    Ok(export) => export.csv,
                    Err(TransportError::Forbidden(_)) => {
                        root.set_files_notice(Some(Key::ClientFilesForbidden), false, cx);
                        return;
                    }
                    Err(_) => {
                        root.set_files_notice(Some(Key::ReportExportFailed), false, cx);
                        return;
                    }
                };
                root.set_files_notice(None, false, cx);
                let filename = format!(
                    "clientes-{}.csv",
                    root.calendar_now.with_timezone(&root.tz).format("%Y-%m-%d")
                );
                super::super::prompt_csv_export(
                    &filename,
                    |root| matches!(root.overlay, Overlay::Directory(_)),
                    move |file| {
                        use std::io::Write as _;
                        file.write_all(csv.as_bytes())
                    },
                    |root, notice, cx| root.set_files_notice(notice, false, cx),
                    cx,
                );
            });
        })
        .detach();
    }

    pub(super) fn import_directory_csv(&mut self, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let Some(transport) = self.svc.transport().filter(|_| online) else {
            return;
        };
        if matches!(&self.overlay, Overlay::Directory(desk) if desk.files_busy) {
            return;
        }
        let picker = cx.prompt_for_paths(gpui::PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(self.t(Key::ClientImportChoose).into()),
        });
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let Ok(Ok(Some(paths))) = picker.await else {
                return;
            };
            let Some(path) = paths.into_iter().next() else {
                return;
            };
            let _ = root.update(cx, |root, cx| root.set_files_notice(None, true, cx));
            let result = cx
                .background_executor()
                .spawn(async move {
                    let csv = read_csv(&path).ok_or(None)?;
                    let preview = transport.preview_client_import(&csv).map_err(Some)?;
                    Ok::<_, Option<TransportError>>((Arc::<str>::from(csv), preview))
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                match result {
                    Ok((csv, preview)) => {
                        if let Overlay::Directory(desk) = &mut root.overlay {
                            desk.import = Some(ImportDesk::new(csv, preview));
                        }
                        root.set_files_notice(None, false, cx);
                    }
                    Err(None) => root.set_files_notice(Some(Key::ClientImportBadFile), false, cx),
                    Err(Some(TransportError::Forbidden(_))) => {
                        root.set_files_notice(Some(Key::ClientFilesForbidden), false, cx)
                    }
                    Err(Some(TransportError::BadRequest(_))) => {
                        root.set_files_notice(Some(Key::ClientImportBadFile), false, cx)
                    }
                    Err(Some(_)) => root.set_files_notice(Some(Key::ClientImportFailed), false, cx),
                }
            });
        })
        .detach();
    }

    fn confirm_directory_import(&mut self, cx: &mut Context<Self>) {
        let online = self.status.connectivity == Connectivity::Online;
        let transport = self.svc.transport().filter(|_| online);
        let Overlay::Directory(desk) = &mut self.overlay else {
            return;
        };
        let Some(import) = &mut desk.import else {
            return;
        };
        let Some(transport) = transport else {
            import.notice = Some(Key::ClientPhotosOffline);
            cx.notify();
            return;
        };
        if import.busy || import.result.is_some() || import.chosen.is_empty() {
            return;
        }
        import.busy = true;
        import.notice = None;
        let csv = import.csv.clone();
        let preview = import.preview.clone();
        let rows: Vec<u32> = import.chosen.iter().copied().collect();
        let key = import.key;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.import_clients(&csv, &preview, &rows, key) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Directory(desk) = &mut root.overlay else {
                    return;
                };
                let Some(import) = desk.import.as_mut().filter(|import| import.key == key) else {
                    return;
                };
                import.busy = false;
                match result {
                    Ok(result) => {
                        import.result = Some(result);
                        root.svc.wake(Wake::Manual);
                    }
                    // The reviewed file changed on the server: preview it again.
                    Err(TransportError::BadRequest(_)) => {
                        import.notice = Some(Key::ClientImportStale)
                    }
                    Err(_) => import.notice = Some(Key::ClientImportFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_client_import(&self, import: &ImportDesk, cx: &mut Context<Self>) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let counts = import.preview.counts;
        let summary = i18n::fill(
            self.t(Key::ClientImportCounts),
            &[
                ("create", &counts.create.to_string()),
                (
                    "duplicate",
                    &(counts.duplicate + counts.ambiguous).to_string(),
                ),
                ("invalid", &counts.invalid.to_string()),
            ],
        );
        let done = import.result.is_some();
        let rows = import.preview.rows.iter().map(|row| {
            let number = row.row;
            let chosen = import.chosen.contains(&number);
            let status = match row.status {
                ImportStatus::Create => Key::ClientImportNew,
                ImportStatus::Duplicate => Key::ClientImportDuplicate,
                ImportStatus::Ambiguous => Key::ClientImportAmbiguous,
                ImportStatus::Invalid => Key::ClientImportInvalid,
            };
            let contact = row
                .phone
                .iter()
                .chain(row.email.iter())
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(" · ");
            let matches = row
                .matches
                .iter()
                .map(|candidate| candidate.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            div()
                .flex()
                .items_center()
                .gap_2()
                .p_1()
                .border_b_1()
                .border_color(theme::line_soft())
                .child(if row.status == ImportStatus::Invalid || done {
                    div().w(px(28.)).child(if chosen { "✓" } else { "" })
                } else {
                    div().child(self.chip(
                        SharedString::from(format!("client-import-row-{number}")),
                        if chosen { "✓" } else { " " },
                        chosen,
                        cx.listener(move |root, _, _, cx| {
                            if let Overlay::Directory(desk) = &mut root.overlay
                                && let Some(import) = &mut desk.import
                            {
                                import.toggle(number);
                                cx.notify();
                            }
                        }),
                    ))
                })
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .min_w_0()
                        .flex_1()
                        .child(format!("{number}. {}", row.name))
                        .when(!contact.is_empty(), |column| {
                            column.child(div().text_sm().text_color(theme::muted()).child(contact))
                        })
                        .when(!matches.is_empty(), |column| {
                            column.child(div().text_sm().child(i18n::fill(
                                self.t(Key::ClientImportMatches),
                                &[("names", &matches)],
                            )))
                        })
                        .when_some(row.duplicate_row, |column, other| {
                            column.child(div().text_sm().child(i18n::fill(
                                self.t(Key::ClientImportRepeated),
                                &[("row", &other.to_string())],
                            )))
                        }),
                )
                .child(div().text_sm().child(self.t(status)))
        });
        self.modal(
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(
                    div()
                        .text_lg()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::ClientImport)),
                )
                .child(div().text_sm().child(summary))
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::ClientImportHelp)),
                )
                .when(import.busy, |body| body.child(self.t(Key::CheckoutLoading)))
                .when_some(import.notice, |body, key| {
                    body.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(key)),
                    )
                })
                .when_some(import.result.as_ref(), |body, result| {
                    body.child(i18n::fill(
                        self.t(Key::ClientImportDone),
                        &[
                            ("created", &result.created.to_string()),
                            ("skipped", &result.skipped.to_string()),
                        ],
                    ))
                })
                .child(
                    div()
                        .id("client-import-rows")
                        .max_h(px(360.))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .children(rows),
                )
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .justify_end()
                        .when(!import.busy, |row| {
                            row.child(self.directory_button(
                                "client-import-close",
                                self.t(if done { Key::Close } else { Key::Cancel }),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.close_client_files(cx)),
                            ))
                        })
                        .when(
                            online && !import.busy && !done && !import.chosen.is_empty(),
                            |row| {
                                row.child(
                                    self.directory_button(
                                        "client-import-confirm",
                                        i18n::fill(
                                            self.t(Key::ClientImportConfirm),
                                            &[("count", &import.chosen.len().to_string())],
                                        ),
                                        Kind::Primary,
                                        cx.listener(|root, _, _, cx| {
                                            root.confirm_directory_import(cx)
                                        }),
                                    )
                                    .debug_selector(|| "client-import-confirm".to_owned()),
                                )
                            },
                        ),
                ),
        )
    }

    /// The photos or the import review, when one of them is open.
    pub(super) fn render_directory_files(
        &self,
        desk: &Directory,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        if let Some(panel) = &desk.photos {
            return Some(self.render_client_photos(panel, cx));
        }
        desk.import
            .as_ref()
            .map(|import| self.render_client_import(import, cx))
    }
}

/// Reads a CSV the import accepts: UTF-8, at most 400 KB.
fn read_csv(path: &std::path::Path) -> Option<String> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(CLIENT_CSV_MAX_BYTES as u64 + 4)
        .read_to_end(&mut bytes)
        .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    sob_core::http::client_files::import_csv(&text).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview() -> ImportPreview {
        serde_json::from_value(serde_json::json!({
            "reviewHash": "b".repeat(64),
            "rows": [
                {"row": 2, "name": "Ana", "email": null, "phone": "600000000", "status": "create",
                 "issues": [], "matches": [], "duplicateRow": null},
                {"row": 3, "name": "Ana", "email": null, "phone": "600000000", "status": "duplicate",
                 "issues": [], "matches": [], "duplicateRow": 2},
                {"row": 4, "name": "", "email": null, "phone": null, "status": "invalid",
                 "issues": ["name"], "matches": [], "duplicateRow": null}
            ],
            "counts": {"create": 1, "duplicate": 1, "invalid": 1, "ambiguous": 0}
        }))
        .unwrap()
    }

    #[test]
    fn import_review_starts_with_new_rows_and_renews_the_key_on_change() {
        let mut import = ImportDesk::new(Arc::from("name\nAna"), preview());
        assert_eq!(import.chosen.iter().copied().collect::<Vec<_>>(), vec![2]);
        let key = import.key;
        import.toggle(4);
        assert!(
            !import.chosen.contains(&4),
            "invalid rows are never imported"
        );
        assert_eq!(import.key, key);
        import.toggle(3);
        assert!(import.chosen.contains(&3));
        assert_ne!(import.key, key);
        import.busy = true;
        import.toggle(2);
        assert!(import.chosen.contains(&2));
    }
}
