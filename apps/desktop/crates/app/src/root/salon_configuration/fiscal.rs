//! Ajustes › Facturas: the salon's invoicing details and series, and the invoice register.
//! Everything is read and saved online; the server numbers and issues every invoice.
use super::*;
use zeroize::Zeroizing;

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
mod keychain;

use sob_core::http::fiscal::{
    FiscalEnvironment, FiscalField, FiscalInvoicePage, FiscalSettings, FiscalSettingsDraft,
};

#[derive(Default)]
pub(super) struct FiscalDesk {
    pub open: bool,
    pub busy: bool,
    has_store: bool,
    file_import: bool,
    settings: Option<FiscalSettings>,
    /// Only for whoever manages the settings.
    form: Option<Form>,
    register: Option<FiscalInvoicePage>,
    register_denied: bool,
    notice: Option<Key>,
}

struct Form {
    base: FiscalSettingsDraft,
    enabled: bool,
    environment: FiscalEnvironment,
    password: Entity<TextField>,
    legal_name: Entity<TextField>,
    tax_id: Entity<TextField>,
    address: Entity<TextField>,
    simplified: Entity<TextField>,
    full: Entity<TextField>,
    rectifying: Entity<TextField>,
}

impl Form {
    fn new(settings: &FiscalSettings, cx: &mut Context<Root>) -> Self {
        let base = FiscalSettingsDraft::from_settings(settings);
        let field = |value: &str, cx: &mut Context<Root>| {
            let input = cx.new(|cx| {
                let mut input = TextField::new("", false, cx);
                input.set_text(value, cx);
                input
            });
            cx.observe(&input, |_, _, cx| cx.notify()).detach();
            input
        };
        Self {
            password: cx.new(|cx| TextField::new("", true, cx)),
            enabled: base.enabled,
            environment: base.environment,
            legal_name: field(&base.legal_name, cx),
            tax_id: field(&base.tax_id, cx),
            address: field(&base.address, cx),
            simplified: field(&base.simplified_series, cx),
            full: field(&base.full_series, cx),
            rectifying: field(&base.rectifying_series, cx),
            base,
        }
    }

    fn draft(&self, cx: &App) -> FiscalSettingsDraft {
        let text = |input: &Entity<TextField>| input.read(cx).text().to_owned();
        FiscalSettingsDraft {
            enabled: self.enabled,
            legal_name: text(&self.legal_name),
            tax_id: text(&self.tax_id),
            address: text(&self.address),
            simplified_series: text(&self.simplified),
            full_series: text(&self.full),
            rectifying_series: text(&self.rectifying),
            environment: self.environment,
        }
    }
}

fn store_available() -> bool {
    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    {
        keychain::available()
    }
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        false
    }
}

impl FiscalDesk {
    pub fn dirty(&self, cx: &App) -> bool {
        self.form
            .as_ref()
            .is_some_and(|form| form.draft(cx) != form.base)
    }

    pub fn reset_request(&mut self) {
        self.busy = false;
    }

    fn accept_settings(&mut self, settings: FiscalSettings, cx: &mut Context<Root>) {
        // A draft being typed survives a reload; a clean form follows the server.
        let keep = self.dirty(cx);
        if !keep {
            self.form = settings.can_manage.then(|| Form::new(&settings, cx));
        } else if let Some(form) = &mut self.form {
            form.base = FiscalSettingsDraft::from_settings(&settings);
        }
        self.settings = Some(settings);
    }

    fn accept_register(&mut self, page: FiscalInvoicePage) {
        self.register_denied = false;
        self.register = Some(page);
    }
}

enum Request {
    Load,
    Save(FiscalSettingsDraft),
    Page(u32),
}

fn field_notice(field: FiscalField) -> Key {
    match field {
        FiscalField::LegalName => Key::FiscalLegalNameInvalid,
        FiscalField::TaxId => Key::FiscalTaxIdInvalid,
        FiscalField::Address => Key::FiscalAddressInvalid,
        FiscalField::Series => Key::FiscalSeriesInvalid,
        FiscalField::SeriesRepeated => Key::FiscalSeriesRepeated,
    }
}

impl Root {
    pub(in crate::root) fn open_fiscal(&mut self, cx: &mut Context<Self>) {
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        desk.fiscal.open = true;
        cx.notify();
        self.request_fiscal(Request::Load, cx);
    }

    pub(super) fn refresh_fiscal(&mut self, reconnected: bool, cx: &mut Context<Self>) {
        let Overlay::SalonConfiguration(desk) = &self.overlay else {
            return;
        };
        if reconnected && desk.fiscal.open && !desk.fiscal.busy {
            self.request_fiscal(Request::Load, cx);
        }
    }

    fn toggle_certificate_file(&mut self, cx: &mut Context<Self>) {
        if let Overlay::SalonConfiguration(desk) = &mut self.overlay {
            let panel = &mut desk.fiscal;
            panel.file_import = !panel.file_import;
            panel.notice = None;
            if let Some(form) = &panel.form {
                form.password.update(cx, |field, cx| field.set_text("", cx));
            }
            cx.notify();
        }
    }

    fn pick_certificate(&mut self, from_keychain: bool, cx: &mut Context<Self>) {
        if self.status.connectivity != Connectivity::Online {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        let instance = desk.instance.clone();
        let panel = &mut desk.fiscal;
        if panel.busy {
            return;
        }
        let (Some(form), Some(settings)) = (&panel.form, &panel.settings) else {
            return;
        };
        let expected = settings.certificate.as_ref().map(|c| c.fingerprint.clone());
        #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
        let spanish = self.locale == Locale::Es;
        let password = Zeroizing::new(form.password.read(cx).text().to_owned());
        form.password.update(cx, |field, cx| field.set_text("", cx));
        panel.busy = true;
        panel.notice = None;
        let picker = (!from_keychain).then(|| {
            cx.prompt_for_paths(gpui::PathPromptOptions {
                files: true,
                directories: false,
                multiple: false,
                prompt: Some(
                    self.t(if expected.is_some() {
                        Key::FiscalReplace
                    } else {
                        Key::FiscalImportCert
                    })
                    .into(),
                ),
            })
        });
        cx.notify();
        cx.spawn(async move |root, cx| {
            let selected = match picker {
                Some(picker) => Some(picker.await),
                None => None,
            };
            let result = cx
                .background_executor()
                .spawn(async move {
                    use std::io::Read;
                    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
                    if from_keychain {
                        let destination = transport.keychain_destination().ok_or(())?;
                        let Some(bundle) =
                            keychain::choose(&destination, spanish, expected.is_some())?
                        else {
                            return Ok(None);
                        };
                        return transport
                            .import_fiscal_certificate(
                                &bundle.bytes,
                                bundle.password()?,
                                expected.as_deref(),
                            )
                            .map(Some)
                            .map_err(|_| ());
                    }
                    let Some(path) = selected
                        .ok_or(())?
                        .map_err(|_| ())?
                        .map_err(|_| ())?
                        .and_then(|v| v.into_iter().next())
                    else {
                        return Ok(None);
                    };
                    if !path.extension().is_some_and(|ext| {
                        ext.eq_ignore_ascii_case("p12") || ext.eq_ignore_ascii_case("pfx")
                    }) {
                        return Err(());
                    }
                    let file = std::fs::File::open(path).map_err(|_| ())?;
                    if !file.metadata().map_err(|_| ())?.is_file() {
                        return Err(());
                    }
                    let mut bytes = Zeroizing::new(Vec::new());
                    file.take(262145).read_to_end(&mut bytes).map_err(|_| ())?;
                    if bytes.is_empty() || bytes.len() > 262144 {
                        return Err(());
                    }
                    transport
                        .import_fiscal_certificate(&bytes, &password, expected.as_deref())
                        .map(Some)
                        .map_err(|_| ())
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let Overlay::SalonConfiguration(desk) = &mut root.overlay else {
                    return;
                };
                if !Arc::ptr_eq(&desk.instance, &instance) {
                    return;
                }
                let panel = &mut desk.fiscal;
                panel.busy = false;
                panel.notice = match result {
                    Ok(Some(cert)) => {
                        panel.file_import = false;
                        if let Some(settings) = &mut panel.settings {
                            settings.certificate = Some(cert);
                        }
                        Some(Key::FiscalCertSaved)
                    }
                    Ok(None) => None,
                    Err(()) if from_keychain && cfg!(target_os = "linux") => {
                        Some(Key::FiscalNssError)
                    }
                    Err(()) if from_keychain => Some(Key::FiscalKeychainError),
                    Err(()) => Some(Key::FiscalCertError),
                };
                cx.notify();
            });
        })
        .detach();
    }

    fn save_fiscal(&mut self, cx: &mut Context<Self>) {
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        let Some(form) = &desk.fiscal.form else {
            return;
        };
        match form.draft(cx).normalized() {
            Ok(draft) => self.request_fiscal(Request::Save(draft), cx),
            Err(field) => {
                desk.fiscal.notice = Some(field_notice(field));
                cx.notify();
            }
        }
    }

    fn request_fiscal(&mut self, request: Request, cx: &mut Context<Self>) {
        if self.status.connectivity != Connectivity::Online {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Overlay::SalonConfiguration(desk) = &mut self.overlay else {
            return;
        };
        let instance = desk.instance.clone();
        let panel = &mut desk.fiscal;
        if !panel.open || panel.busy {
            return;
        }
        panel.busy = true;
        panel.notice = None;
        let page = panel.register.as_ref().map_or(1, |page| page.page);
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result =
                cx.background_executor()
                    .spawn(async move {
                        let settings = match &request {
                            Request::Save(draft) => Some(transport.update_fiscal_settings(draft)),
                            Request::Load => Some(transport.fiscal_settings()),
                            Request::Page(_) => None,
                        };
                        let register = match &request {
                            Request::Page(page) => transport.fiscal_invoices(*page),
                            _ => transport.fiscal_invoices(page),
                        };
                        let has_store = settings.as_ref().map(|settings| {
                            settings.as_ref().is_ok_and(|s| {
                                s.can_manage && s.certificate_external == Some(false)
                            }) && transport.keychain_destination().is_some()
                                && store_available()
                        });
                        (request, settings, register, has_store)
                    })
                    .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let Overlay::SalonConfiguration(desk) = &mut root.overlay else {
                    return;
                };
                if !Arc::ptr_eq(&desk.instance, &instance) {
                    return;
                }
                let (request, settings, register, has_store) = result;
                if let Some(available) = has_store {
                    desk.fiscal.has_store = available;
                }
                let panel = &mut desk.fiscal;
                panel.busy = false;
                let saving = matches!(request, Request::Save(_));
                match settings {
                    Some(Ok(settings)) => {
                        if saving {
                            // The saved values are the new baseline.
                            panel.form = None;
                            panel.notice = Some(Key::FiscalSaved);
                        }
                        panel.accept_settings(settings, cx);
                    }
                    Some(Err(_)) => {
                        panel.notice = Some(if saving {
                            Key::FiscalSaveFailed
                        } else {
                            Key::FiscalLoadFailed
                        });
                    }
                    None => {}
                }
                match register {
                    Ok(page) => panel.accept_register(page),
                    Err(_) => {
                        panel.register = None;
                        panel.register_denied = true;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_fiscal_field(
        &self,
        id: &'static str,
        label: Key,
        input: &Entity<TextField>,
    ) -> impl IntoElement {
        div()
            .id(id)
            .debug_selector(move || id.to_owned())
            .flex()
            .flex_col()
            .gap_1()
            .child(div().text_sm().child(self.t(label)))
            .child(input.clone())
    }

    fn render_fiscal_value(&self, id: &'static str, label: Key, value: &str) -> impl IntoElement {
        div()
            .id(id)
            .debug_selector(move || id.to_owned())
            .flex()
            .gap_2()
            .text_sm()
            .child(div().text_color(theme::muted()).child(self.t(label)))
            .child(if value.is_empty() {
                "—".to_owned()
            } else {
                value.to_owned()
            })
    }

    fn render_fiscal_form(
        &self,
        panel: &FiscalDesk,
        form: &Form,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let locked_tax_id = panel
            .settings
            .as_ref()
            .is_some_and(|settings| settings.invoices_issued > 0);
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                self.chip(
                    "fiscal-enabled",
                    self.t(Key::FiscalEnabled),
                    form.enabled,
                    cx.listener(|root, _, _, cx| {
                        if let Overlay::SalonConfiguration(desk) = &mut root.overlay
                            && let Some(form) = &mut desk.fiscal.form
                        {
                            form.enabled = !form.enabled;
                        }
                        cx.notify();
                    }),
                )
                .debug_selector(|| "fiscal-enabled".to_owned()),
            )
            .child(self.render_fiscal_field(
                "fiscal-legal-name",
                Key::FiscalLegalName,
                &form.legal_name,
            ))
            .child(self.render_fiscal_field("fiscal-tax-id", Key::FiscalTaxId, &form.tax_id))
            .when(locked_tax_id, |body| {
                body.child(
                    div()
                        .text_xs()
                        .text_color(theme::muted())
                        .child(self.t(Key::FiscalTaxIdLocked)),
                )
            })
            .child(self.render_fiscal_field("fiscal-address", Key::FiscalAddress, &form.address))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_3()
                    .child(div().w(px(160.)).child(self.render_fiscal_field(
                        "fiscal-simplified",
                        Key::FiscalSimplifiedSeries,
                        &form.simplified,
                    )))
                    .child(div().w(px(160.)).child(self.render_fiscal_field(
                        "fiscal-full",
                        Key::FiscalFullSeries,
                        &form.full,
                    )))
                    .child(div().w(px(160.)).child(self.render_fiscal_field(
                        "fiscal-rectifying",
                        Key::FiscalRectifyingSeries,
                        &form.rectifying,
                    ))),
            )
            .child(div().text_sm().child(self.t(Key::FiscalEnvironment)))
            .child(
                div().flex().flex_wrap().gap_2().children(
                    [
                        (
                            FiscalEnvironment::Test,
                            Key::FiscalEnvironmentTest,
                            "fiscal-env-test",
                        ),
                        (
                            FiscalEnvironment::Production,
                            Key::FiscalEnvironmentProduction,
                            "fiscal-env-production",
                        ),
                    ]
                    .map(|(environment, label, id)| {
                        self.chip(
                            id,
                            self.t(label),
                            form.environment == environment,
                            cx.listener(move |root, _, _, cx| {
                                if let Overlay::SalonConfiguration(desk) = &mut root.overlay
                                    && let Some(form) = &mut desk.fiscal.form
                                {
                                    form.environment = environment;
                                }
                                cx.notify();
                            }),
                        )
                    }),
                ),
            )
            .when_some(
                panel
                    .settings
                    .as_ref()
                    .filter(|s| s.certificate_external.is_some()),
                |body, s| {
                    body.when(s.certificate_external == Some(true), |body| {
                        body.child(div().text_sm().child(self.t(Key::FiscalExternal)))
                    })
                    .when_some(s.certificate.as_ref(), |body, cert| {
                        body.child(self.render_fiscal_value(
                            "certificate-expiry",
                            Key::FiscalExpires,
                            &format!(
                                        "{} · {}",
                                        cert.expires.get(..10).unwrap_or_default(),
                                        cert.fingerprint
                                            .get(cert.fingerprint.len().saturating_sub(17)..)
                                            .unwrap_or_default()
                                    ),
                        ))
                    })
                    .when(
                        online && !panel.busy && s.certificate_external == Some(false),
                        |body| {
                            if !panel.file_import {
                                let body = body.when(panel.has_store, |body| {
                                    body.child(self.button(
                                        "certificate-keychain",
                                        self.t(if cfg!(windows) {
                                            Key::FiscalWindows
                                        } else if cfg!(target_os = "linux") {
                                            Key::FiscalNss
                                        } else {
                                            Key::FiscalKeychain
                                        }),
                                        Kind::Ghost,
                                        cx.listener(|root, _, _, cx| {
                                            root.pick_certificate(true, cx)
                                        }),
                                    ))
                                });
                                let origin = self.svc.config.network_origin();
                                let body = body.when(origin.starts_with("https://"), |body| {
                                    body.child(self.button(
                                        "certificate-transfer",
                                        self.t(Key::FiscalTransfer),
                                        Kind::Ghost,
                                        move |_, _, cx| {
                                            cx.open_url(&format!(
                                                "{origin}/certificate-transfer.html#transfer"
                                            ))
                                        },
                                    ))
                                });
                                return body.child(self.button(
                                    "certificate-file",
                                    self.t(Key::FiscalFile),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.toggle_certificate_file(cx)),
                                ));
                            }
                            body.child(div().text_sm().child(self.t(Key::FiscalCertHint)))
                                .child(self.render_fiscal_field(
                                    "certificate-password",
                                    Key::FiscalPassword,
                                    &form.password,
                                ))
                                .child(self.button(
                                    "certificate-import",
                                    self.t(if s.certificate.is_some() {
                                        Key::FiscalReplace
                                    } else {
                                        Key::FiscalImportCert
                                    }),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.pick_certificate(false, cx)),
                                ))
                                .child(self.button(
                                    "certificate-cancel",
                                    self.t(Key::Cancel),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.toggle_certificate_file(cx)),
                                ))
                        },
                    )
                },
            )
            .when(online && !panel.busy && panel.dirty(cx), |body| {
                body.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(
                            self.button(
                                "fiscal-save",
                                self.t(Key::SalonSave),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.save_fiscal(cx)),
                            )
                            .debug_selector(|| "fiscal-save".to_owned()),
                        )
                        .child(self.button(
                            "fiscal-discard",
                            self.t(Key::Cancel),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                if let Overlay::SalonConfiguration(desk) = &mut root.overlay {
                                    let panel = &mut desk.fiscal;
                                    panel.form = None;
                                    panel.notice = None;
                                    if let Some(settings) = panel.settings.clone() {
                                        panel.accept_settings(settings, cx);
                                    }
                                }
                                cx.notify();
                            }),
                        )),
                )
            })
    }

    fn render_fiscal_register(&self, panel: &FiscalDesk, cx: &mut Context<Self>) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let body = div().flex().flex_col().gap_2().pt_3().child(
            div()
                .text_lg()
                .font_weight(FontWeight::SEMIBOLD)
                .child(self.t(Key::FiscalRegister)),
        );
        if panel.register_denied {
            return body.child(self.t(Key::FiscalRegisterDenied));
        }
        let Some(page) = &panel.register else {
            return body;
        };
        let current = page.page;
        let last = page.pages();
        body.child(
            div()
                .text_sm()
                .text_color(if page.chain_valid {
                    theme::muted()
                } else {
                    theme::conflict_fg()
                })
                .child(self.t(if page.chain_valid {
                    Key::FiscalChainValid
                } else {
                    Key::FiscalChainBroken
                })),
        )
        .when(page.invoices.is_empty(), |body| {
            body.child(self.t(Key::FiscalRegisterEmpty))
        })
        .children(page.invoices.iter().map(|invoice| {
            let id = format!("fiscal-invoice-{}", invoice.number);
            let selector = id.clone();
            let recipient = invoice
                .recipient
                .as_ref()
                .map(|party| format!(" · {}", party.name))
                .unwrap_or_default();
            div()
                .id(SharedString::from(id))
                .debug_selector(move || selector.clone())
                .flex()
                .flex_wrap()
                .gap_2()
                .p_2()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::line())
                .text_sm()
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(invoice.number.clone()),
                )
                .child(self.t(invoice.kind.label()).to_owned())
                .child(invoice.issue_date.clone())
                .child(self.amount_label(invoice.total_cents, "EUR"))
                .child(recipient)
                .when_some(invoice.corrects.as_ref(), |row, corrects| {
                    row.child(div().text_color(theme::muted()).child(i18n::fill(
                        self.t(Key::FiscalCorrects),
                        &[("number", corrects)],
                    )))
                })
        }))
        .when(last > 1, |body| {
            body.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .when(online && !panel.busy && current > 1, |row| {
                        row.child(self.button(
                            "fiscal-previous",
                            self.t(Key::MarketingPreviousPage),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.request_fiscal(Request::Page(current - 1), cx)
                            }),
                        ))
                    })
                    .child(format!("{current} / {last}"))
                    .when(online && !panel.busy && current < last, |row| {
                        row.child(self.button(
                            "fiscal-next",
                            self.t(Key::MarketingNextPage),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.request_fiscal(Request::Page(current + 1), cx)
                            }),
                        ))
                    }),
            )
        })
    }

    pub(super) fn render_fiscal(&self, panel: &FiscalDesk, cx: &mut Context<Self>) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        div()
            .p_1()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::FiscalTitle)),
            )
            .child(div().text_sm().child(self.t(Key::FiscalIntro)))
            .when(!online, |body| body.child(self.t(Key::FiscalOffline)))
            .when(panel.busy, |body| {
                body.child(self.t(Key::CloudWorkspacesLoading))
            })
            .when_some(panel.notice, |body, notice| {
                body.child(
                    div()
                        .id("fiscal-notice")
                        .debug_selector(|| "fiscal-notice".to_owned())
                        .text_sm()
                        .child(self.t(notice)),
                )
            })
            .when_some(panel.settings.as_ref(), |body, settings| {
                let body = match &panel.form {
                    Some(form) => body.child(self.render_fiscal_form(panel, form, cx)),
                    None => body
                        .child(self.t(if settings.enabled {
                            Key::FiscalOn
                        } else {
                            Key::FiscalOff
                        }))
                        .child(self.render_fiscal_value(
                            "fiscal-legal-name",
                            Key::FiscalLegalName,
                            &settings.legal_name,
                        ))
                        .child(self.render_fiscal_value(
                            "fiscal-tax-id",
                            Key::FiscalTaxId,
                            &settings.tax_id,
                        ))
                        .child(self.render_fiscal_value(
                            "fiscal-address",
                            Key::FiscalAddress,
                            &settings.address,
                        ))
                        .child(self.render_fiscal_value(
                            "fiscal-series",
                            Key::FiscalSeries,
                            &format!(
                                "{} · {} · {}",
                                settings.simplified_series,
                                settings.full_series,
                                settings.rectifying_series
                            ),
                        )),
                };
                body.child(div().text_xs().text_color(theme::muted()).child(i18n::fill(
                    self.t(Key::FiscalIssued),
                    &[("n", &settings.invoices_issued.to_string())],
                )))
                .child(
                    div()
                        .text_xs()
                        .text_color(theme::muted())
                        .child(self.t(Key::FiscalSubmissionOff)),
                )
            })
            .child(self.render_fiscal_register(panel, cx))
            .child(
                div()
                    .flex()
                    .gap_2()
                    .when(online && !panel.busy, |row| {
                        row.child(self.button(
                            "fiscal-reload",
                            self.t(Key::FormReload),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.request_fiscal(Request::Load, cx)),
                        ))
                    })
                    .child(self.button(
                        "fiscal-back",
                        self.t(Key::Close),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            if let Overlay::SalonConfiguration(desk) = &mut root.overlay {
                                if desk.fiscal.dirty(cx) {
                                    desk.confirm_close = true;
                                } else {
                                    desk.fiscal.open = false;
                                }
                            }
                            cx.notify();
                        }),
                    )),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;

    fn settings(can_manage: bool) -> FiscalSettings {
        serde_json::from_value(serde_json::json!({
            "enabled": true, "legalName": "Salón Ejemplo SL", "taxId": "B12345674",
            "address": "Calle Mayor 1", "simplifiedSeries": "T", "fullSeries": "F",
            "rectifyingSeries": "R", "environment": "test", "enabledAt": null,
            "submission": "off", "invoicesIssued": 1, "canManage": can_manage,
        }))
        .unwrap()
    }

    fn register() -> FiscalInvoicePage {
        serde_json::from_value(serde_json::json!({
            "page": 1, "pageSize": 50, "total": 1, "chainValid": true,
            "invoices": [{
                "id": "0198f5a0-7b1c-7000-8000-000000000501", "kind": "F2",
                "number": "T2026-000051", "checkoutId": "0198f5a0-7b1c-7000-8000-000000000502",
                "refundId": null, "corrects": null, "replacedBy": null,
                "issuedAt": "2026-12-09T10:00:00.000Z", "issueDate": "2026-12-09",
                "issuer": {"name": "Salón", "taxId": "B12345674", "address": "Calle 1"},
                "recipient": null, "lines": [], "breakdown": [], "totalCents": 2500,
                "taxCents": 434, "hash": "AB", "qrUrl": "https://example.test/qr",
            }],
        }))
        .unwrap()
    }

    fn open(cx: &mut TestAppContext) -> (Entity<Root>, &mut gpui::VisualTestContext) {
        let (_dir, config) = super::super::super::tests::desk();
        std::mem::forget(_dir);
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1100.), px(900.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Offline;
            root.open_salon_configuration(cx);
            root.open_fiscal(cx);
        });
        cx.run_until_parked();
        (root, cx)
    }

    fn panel(root: &mut Root) -> &mut FiscalDesk {
        let Overlay::SalonConfiguration(desk) = &mut root.overlay else {
            panic!("Expected settings");
        };
        &mut desk.fiscal
    }

    #[gpui::test]
    async fn the_owner_edits_the_invoicing_details_and_a_wrong_tax_id_never_leaves(
        cx: &mut TestAppContext,
    ) {
        let (root, cx) = open(cx);
        root.update(cx, |root, cx| {
            panel(root).accept_settings(settings(true), cx);
            panel(root).accept_register(register());
            root.status.connectivity = Connectivity::Online;
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("fiscal-invoice-T2026-000051").is_some());
        assert!(
            cx.debug_bounds("fiscal-save").is_none(),
            "nothing changed yet"
        );
        root.update(cx, |root, cx| {
            let form = panel(root).form.as_ref().expect("editable form");
            assert_eq!(form.tax_id.read(cx).text(), "B12345674");
            form.tax_id
                .update(cx, |field, cx| field.set_text("B12345675", cx));
        });
        cx.run_until_parked();
        let save = cx.debug_bounds("fiscal-save").expect("save after a change");
        cx.simulate_click(save.center(), Default::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            let panel = panel(root);
            assert!(!panel.busy, "an invalid tax id is not sent");
            assert_eq!(panel.notice, Some(Key::FiscalTaxIdInvalid));
            assert!(panel.dirty(cx));
        });
    }

    #[gpui::test]
    async fn sales_staff_read_the_details_without_changing_them(cx: &mut TestAppContext) {
        let (root, cx) = open(cx);
        root.update(cx, |root, cx| {
            panel(root).accept_settings(settings(false), cx);
            root.status.connectivity = Connectivity::Online;
            cx.notify();
        });
        cx.run_until_parked();
        root.update(cx, |root, _| assert!(panel(root).form.is_none()));
        assert!(cx.debug_bounds("fiscal-tax-id").is_some());
        assert!(cx.debug_bounds("fiscal-save").is_none());
    }
}
