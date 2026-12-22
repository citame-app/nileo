use super::*;
use sob_core::auth::BrowserWorkspace;

pub(super) struct CloudDesk {
    areas: Option<Vec<BrowserWorkspace>>,
    loading: Option<Arc<()>>,
    opening: Option<Arc<()>>,
    error: Option<Key>,
}

fn workspace_label(area: BrowserWorkspace) -> Option<Key> {
    Some(match area {
        BrowserWorkspace::Clients => Key::ClientDirectory,
        BrowserWorkspace::Services => Key::SaleServices,
        BrowserWorkspace::Staff => Key::Staff,
        BrowserWorkspace::Resources => Key::CloudResources,
        BrowserWorkspace::Sales => Key::WalkInSale,
        BrowserWorkspace::Transactions => Key::SalesHistory,
        BrowserWorkspace::Inventory => Key::Inventory,
        BrowserWorkspace::Benefits => Key::CloudBenefits,
        BrowserWorkspace::Reports => Key::Reports,
        BrowserWorkspace::Commissions => Key::CloudCommissions,
        BrowserWorkspace::Marketing => Key::CloudMarketing,
        BrowserWorkspace::Reputation => Key::Reputation,
        BrowserWorkspace::IntakeForms => Key::FormAdmin,
        BrowserWorkspace::Settings => Key::CloudSettings,
        BrowserWorkspace::Whatsapp => return None,
        BrowserWorkspace::Waitlist => Key::Waitlist,
        BrowserWorkspace::Unknown => return None,
    })
}

impl Root {
    pub(super) fn open_web_management(&mut self, cx: &mut Context<Self>) {
        self.overlay = Overlay::Cloud(CloudDesk {
            areas: None,
            loading: None,
            opening: None,
            error: None,
        });
        cx.notify();
        if self.status.connectivity == Connectivity::Online {
            self.load_web_workspaces(cx);
        }
    }

    fn load_web_workspaces(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let Overlay::Cloud(desk) = &mut self.overlay else {
            return;
        };
        if desk.loading.is_some() || desk.opening.is_some() {
            return;
        }
        let request = Arc::new(());
        desk.loading = Some(request.clone());
        desk.error = None;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let response = cx
                .background_executor()
                .spawn(async move { transport.browser_workspaces() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::Cloud(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .loading
                    .as_ref()
                    .is_some_and(|pending| Arc::ptr_eq(pending, &request))
                {
                    return;
                }
                desk.loading = None;
                match response {
                    Ok(areas) => desk.areas = Some(areas),
                    Err(_) => desk.error = Some(Key::CloudWorkspacesUnavailable),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn open_web_workspace(
        &mut self,
        area: Option<BrowserWorkspace>,
        cx: &mut Context<Self>,
    ) {
        let Some(session) = self.svc.current_session() else {
            return;
        };
        let Some(calendar) = self.cloud_calendar_url() else {
            return;
        };
        let Overlay::Cloud(desk) = &mut self.overlay else {
            return;
        };
        if desk.opening.is_some() || self.status.connectivity != Connectivity::Online {
            return;
        }
        let request = Arc::new(());
        desk.opening = Some(request.clone());
        desk.error = None;
        let auth = self.svc.auth.clone();
        let session_handle = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let handoff = cx
                .background_executor()
                .spawn(async move {
                    match area {
                        Some(area) => auth.begin_browser_workspace(&session, area),
                        None => auth.begin_browser_calendar(&session, &calendar),
                    }
                    .ok()
                    .flatten()
                })
                .await;
            let should_open = root
                .update(cx, |root, cx| {
                    if !Arc::ptr_eq(&session_handle, &root.svc.session)
                        || root.svc.current_session().is_none()
                    {
                        return false;
                    }
                    let Overlay::Cloud(desk) = &mut root.overlay else {
                        return false;
                    };
                    if !desk
                        .opening
                        .as_ref()
                        .is_some_and(|pending| Arc::ptr_eq(pending, &request))
                    {
                        return false;
                    }
                    desk.opening = None;
                    if let Some(local) = &handoff {
                        root.overlay = Overlay::None;
                        cx.open_url(&local.url());
                        cx.notify();
                        true
                    } else {
                        if area.is_some() {
                            desk.areas = None;
                        }
                        desk.error = Some(Key::OpenCloudCalendarError);
                        cx.notify();
                        false
                    }
                })
                .unwrap_or(false);
            if should_open && let Some(handoff) = handoff {
                cx.background_executor()
                    .spawn(async move { handoff.serve() })
                    .await;
            }
        })
        .detach();
    }

    pub(super) fn render_web_management(
        &self,
        desk: &CloudDesk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let has = |wanted: fn(&BrowserWorkspace) -> bool| {
            desk.areas
                .as_ref()
                .is_some_and(|areas| areas.iter().any(wanted))
        };
        let catalogue = self.can_create_catalogue_item();
        let configure = self.can_configure_salon();
        let reachable = online && desk.opening.is_none();
        let mut services = Vec::new();
        if catalogue || has(|area| matches!(area, BrowserWorkspace::Services)) {
            services.push(self.settings_entry(
                "native-service-catalog",
                Key::CatalogTitle,
                Root::open_service_catalog,
                cx,
            ));
        }
        if configure {
            services.push(self.settings_entry(
                "service-assignments",
                Key::ServiceAssignments,
                |root, cx| root.open_service_assignments(None, cx),
                cx,
            ));
        }
        if catalogue {
            services.push(self.settings_entry(
                "native-combinations",
                Key::CombinationManagement,
                |root, cx| root.open_combinations(None, cx),
                cx,
            ));
            services.push(self.settings_entry(
                "native-resource-pools",
                Key::PoolManagement,
                |root, cx| root.open_resource_pools(None, cx),
                cx,
            ));
            services.push(self.settings_entry(
                "native-service-resources",
                Key::ResourceRequirements,
                Root::open_resource_requirements,
                cx,
            ));
        }
        let mut salon = Vec::new();
        let mut messaging = Vec::new();
        if configure {
            salon.push(self.settings_entry(
                "salon-configuration",
                Key::SalonConfiguration,
                Root::open_salon_configuration,
                cx,
            ));
            salon.push(self.settings_entry(
                "counter-settings",
                Key::CounterSettings,
                Root::open_counter_settings,
                cx,
            ));
            salon.push(self.settings_entry(
                "booking-policy",
                Key::BookingPolicy,
                Root::open_booking_policy,
                cx,
            ));
            salon.push(self.settings_entry(
                "staff-access",
                Key::StaffAccess,
                Root::open_staff_access,
                cx,
            ));
            salon.push(self.settings_entry(
                "find-account-roles",
                Key::AccountsFind,
                Root::open_account_roles,
                cx,
            ));
            messaging.push(self.settings_entry(
                "whatsapp-desk",
                Key::CloudWhatsapp,
                Root::open_whatsapp_desk,
                cx,
            ));
            messaging.push(self.settings_entry(
                "email-delivery",
                Key::EmailDelivery,
                Root::open_email_delivery,
                cx,
            ));
        }
        let mut clientele = Vec::new();
        if reachable && has(|area| matches!(area, BrowserWorkspace::Marketing)) {
            clientele.push(self.settings_entry(
                "manage-marketing",
                Key::CloudMarketing,
                Root::open_marketing,
                cx,
            ));
        }
        if reachable && has(|area| matches!(area, BrowserWorkspace::Sales)) {
            clientele.push(
                self.settings_entry("manage-loyalty", Key::LoyaltyTitle, Root::open_loyalty, cx)
                    .debug_selector(|| "manage-loyalty".to_owned()),
            );
        }
        if reachable && has(|area| matches!(area, BrowserWorkspace::IntakeForms)) {
            clientele.push(self.settings_entry(
                "manage-intake-forms",
                Key::FormAdmin,
                Root::open_intake_forms,
                cx,
            ));
        }
        let groups = [
            (Key::SettingsSalon, salon),
            (Key::SettingsCatalogue, services),
            (Key::SettingsClientele, clientele),
            (Key::SettingsMessaging, messaging),
        ]
        .into_iter()
        .filter(|(_, entries)| !entries.is_empty())
        .map(|(title, entries)| {
            div()
                .flex()
                .flex_col()
                .gap_2()
                .child(self.settings_heading(title))
                .child(div().flex().flex_wrap().gap_2().children(entries))
        });
        let browser = reachable.then(|| {
            div()
                .flex()
                .flex_col()
                .gap_2()
                .child(self.settings_heading(Key::SettingsBrowser))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(self.icon_text_button(
                            "cloud-calendar",
                            crate::ui::Icon::External,
                            self.t(Key::OpenCloudCalendar),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_web_workspace(None, cx)),
                        ))
                        .children(desk.areas.iter().flatten().enumerate().filter_map(
                            |(index, area)| {
                                let area = *area;
                                // These two open here, in the groups above.
                                if matches!(
                                    area,
                                    BrowserWorkspace::IntakeForms | BrowserWorkspace::Marketing
                                ) {
                                    return None;
                                }
                                let key = workspace_label(area)?;
                                Some(self.button(
                                    ("cloud-workspace", index),
                                    self.t(key),
                                    Kind::Ghost,
                                    cx.listener(move |root, _, _, cx| {
                                        root.open_web_workspace(Some(area), cx)
                                    }),
                                ))
                            },
                        ))
                        .when(desk.areas.is_none() && desk.loading.is_none(), |list| {
                            list.child(self.button(
                                "cloud-reload",
                                self.t(Key::CloudReloadWorkspaces),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| root.load_web_workspaces(cx)),
                            ))
                        }),
                )
        });
        let body = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(self.page_header(
                self.t(Key::CloudManagement),
                div().child(self.button(
                    "close-cloud-workspaces",
                    self.t(Key::Close),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
                )),
            ))
            .when(!online, |view| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CloudWorkspacesOffline)),
                )
            })
            .when(
                online && (desk.loading.is_some() || desk.opening.is_some()),
                |view| {
                    view.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::CloudWorkspacesLoading)),
                    )
                },
            )
            .when_some(desk.error, |view, key| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(key)),
                )
            })
            .child(
                div()
                    .id("cloud-workspace-list")
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_6()
                            .pt_2()
                            .children(groups)
                            .children(browser),
                    ),
            );
        self.modal_with_height(
            body,
            (viewport.width - px(32.)).max(px(220.)).min(px(620.)),
            (viewport.height - px(24.)).max(px(180.)),
            None,
        )
    }

    fn settings_heading(&self, title: Key) -> gpui::Div {
        div()
            .text_sm()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(theme::muted())
            .child(self.t(title))
    }

    /// One settings area: its name, with a chevron that says it opens a screen.
    fn settings_entry(
        &self,
        id: &'static str,
        label: Key,
        open: fn(&mut Root, &mut Context<Root>),
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        div()
            .id(id)
            .role(gpui::Role::Button)
            .aria_label(SharedString::from(self.t(label)))
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .w(px(272.))
            .h(px(44.))
            .px_3()
            .rounded(theme::radius_md())
            .border_1()
            .border_color(theme::line())
            .cursor_pointer()
            .hover(|row| row.bg(theme::line_soft()))
            .child(div().min_w_0().truncate().child(self.t(label)))
            .child(crate::ui::icon(
                crate::ui::Icon::ChevronRight,
                px(16.),
                theme::muted(),
            ))
            .on_click(cx.listener(move |root, _, _, cx| {
                open(root, cx);
                root.return_to_settings =
                    !matches!(root.overlay, Overlay::None | Overlay::Cloud(_));
            }))
    }

    /// Back to Ajustes when a screen opened from it closes, however it closes.
    pub(super) fn follow_settings_return(&mut self, cx: &mut Context<Self>) {
        if !self.return_to_settings {
            return;
        }
        match self.overlay {
            Overlay::SalonConfiguration(_)
            | Overlay::EmailDelivery(_)
            | Overlay::Marketing(_)
            | Overlay::Loyalty(_)
            | Overlay::Whatsapp(_)
            | Overlay::BookingPolicy(_)
            | Overlay::IntakeForms(_)
            | Overlay::StaffAccess(_)
            | Overlay::AccountRoles(_)
            | Overlay::ServiceAssignments(_)
            | Overlay::ServiceCatalog(_)
            | Overlay::ResourceRequirements(_)
            | Overlay::ResourcePools(_)
            | Overlay::Combinations(_) => {}
            Overlay::None if matches!(self.screen, Screen::Main) => {
                self.return_to_settings = false;
                self.open_web_management(cx);
            }
            _ => self.return_to_settings = false,
        }
    }
}
