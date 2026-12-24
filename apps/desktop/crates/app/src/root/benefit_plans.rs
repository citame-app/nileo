//! Packages (bonos) and memberships on sale: the list, and the form that creates or edits one.
//! Online only; passes already sold keep the terms they were sold with.

use super::*;
use sob_core::http::benefit_plans::{BenefitPlan, PlanDraft, PlanKind, PlanProblem, PlanTerms};
use sob_core::sync::TransportError;
use uuid::Uuid;

pub(super) struct Desk {
    plans: Option<Vec<BenefitPlan>>,
    editor: Option<Editor>,
    request: Option<Arc<()>>,
    error: Option<Key>,
    notice: Option<Key>,
}

struct Editor {
    id: Option<Uuid>,
    version: u32,
    kind: PlanKind,
    idempotency_key: Uuid,
    name: Entity<TextField>,
    description: Entity<TextField>,
    price: Entity<TextField>,
    uses: Entity<TextField>,
    tax: Entity<TextField>,
    days: Entity<TextField>,
    months: Entity<TextField>,
    discount: Entity<TextField>,
    note: Entity<TextField>,
    search: Entity<TextField>,
    lines: Vec<(String, Entity<TextField>)>,
    unlimited: bool,
    active: bool,
    per_service: bool,
    services: Vec<String>,
    problem: Option<PlanProblem>,
    _changed: Vec<Subscription>,
}

fn problem_key(problem: PlanProblem) -> Key {
    match problem {
        PlanProblem::Name => Key::PlansNameRequired,
        PlanProblem::Price => Key::PlansPriceInvalid,
        PlanProblem::Uses => Key::PlansUsesInvalid,
        PlanProblem::Tax => Key::PlansTaxInvalid,
        PlanProblem::Services => Key::PlansServicesRequired,
        PlanProblem::Days => Key::PlansDaysInvalid,
        PlanProblem::Months => Key::PlansMonthsInvalid,
        PlanProblem::Discount => Key::PlansDiscountInvalid,
        PlanProblem::EmptyMembership => Key::PlansMembershipEmpty,
    }
}

fn failure(error: &TransportError) -> Key {
    match error {
        TransportError::Forbidden(_) | TransportError::Unauthorized => Key::PlansRestricted,
        TransportError::Offline(_) => Key::PlansOffline,
        TransportError::BadRequest(_) => Key::PlansRejected,
        _ => Key::PlansFailed,
    }
}

fn field(text: &str, cx: &mut Context<Root>) -> Entity<TextField> {
    cx.new(|cx| {
        let mut field = TextField::new("", false, cx);
        field.set_text(text, cx);
        field
    })
}

impl Editor {
    fn new(plan: Option<&BenefitPlan>, kind: PlanKind, cx: &mut Context<Root>) -> Self {
        let draft = PlanDraft::new(plan);
        let lines = draft
            .service_ids
            .iter()
            .map(|id| (id.clone(), field(draft.line_text(id), cx)))
            .collect::<Vec<_>>();
        let editor = Self {
            id: plan.map(|plan| plan.id),
            version: plan.map_or(0, |plan| plan.version),
            kind: plan.map_or(kind, |plan| plan.kind),
            idempotency_key: Uuid::now_v7(),
            name: field(&draft.name, cx),
            description: field(&draft.description, cx),
            price: field(&draft.price, cx),
            uses: field(&draft.uses, cx),
            tax: field(&draft.tax, cx),
            days: field(&draft.days, cx),
            months: field(&draft.months, cx),
            discount: field(&draft.discount, cx),
            note: field(&draft.note, cx),
            search: field("", cx),
            lines,
            unlimited: draft.unlimited,
            active: draft.active,
            per_service: draft.per_service,
            services: draft.service_ids,
            problem: None,
            _changed: Vec::new(),
        };
        let mut editor = editor;
        editor._changed = editor
            .fields()
            .into_iter()
            .map(|field| cx.observe(&field, |_, _, cx| cx.notify()))
            .collect();
        editor
    }

    fn fields(&self) -> Vec<Entity<TextField>> {
        let mut fields = vec![
            self.name.clone(),
            self.description.clone(),
            self.price.clone(),
            self.uses.clone(),
            self.tax.clone(),
            self.days.clone(),
            self.months.clone(),
            self.discount.clone(),
            self.note.clone(),
            self.search.clone(),
        ];
        fields.extend(self.lines.iter().map(|(_, field)| field.clone()));
        fields
    }

    fn draft(&self, cx: &App) -> PlanDraft {
        let text = |field: &Entity<TextField>| field.read(cx).text().to_owned();
        PlanDraft {
            kind: self.kind,
            name: text(&self.name),
            description: text(&self.description),
            price: text(&self.price),
            uses: text(&self.uses),
            tax: text(&self.tax),
            days: text(&self.days),
            months: text(&self.months),
            discount: text(&self.discount),
            unlimited: self.unlimited,
            service_ids: self.services.clone(),
            active: self.active,
            per_service: self.per_service,
            line_uses: self
                .lines
                .iter()
                .map(|(id, field)| (id.clone(), text(field)))
                .collect(),
            note: text(&self.note),
        }
    }
}

impl Root {
    fn plans_desk(&mut self) -> Option<&mut Desk> {
        match &mut self.overlay {
            Overlay::Plans(desk) => Some(desk),
            _ => None,
        }
    }

    pub(super) fn open_benefit_plans(&mut self, cx: &mut Context<Self>) {
        if !self.can_create_catalogue_item() {
            return;
        }
        self.overlay = Overlay::Plans(Box::new(Desk {
            plans: None,
            editor: None,
            request: None,
            error: None,
            notice: None,
        }));
        self.load_benefit_plans(cx);
        cx.notify();
    }

    /// Closes the form first, then the page.
    pub(super) fn dismiss_benefit_plans(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.plans_desk() else {
            return;
        };
        if desk.request.is_some() && desk.editor.is_some() {
            return;
        }
        if desk.editor.take().is_none() {
            self.overlay = Overlay::None;
        }
        cx.notify();
    }

    fn load_benefit_plans(&mut self, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let session = self.svc.session.clone();
        let Some(desk) = self.plans_desk() else {
            return;
        };
        let Some(transport) = transport else {
            desk.error = Some(Key::PlansOffline);
            cx.notify();
            return;
        };
        let token = Arc::new(());
        desk.request = Some(token.clone());
        cx.spawn(async move |root, cx| {
            let loaded = cx
                .background_executor()
                .spawn(async move { transport.benefit_plans() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(desk) = root.plans_desk().filter(|desk| {
                    desk.request
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &token))
                }) else {
                    return;
                };
                desk.request = None;
                match loaded {
                    Ok(mut plans) => {
                        plans.sort_by(|a, b| {
                            b.active
                                .cmp(&a.active)
                                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                        });
                        desk.plans = Some(plans);
                    }
                    Err(error) => desk.error = Some(failure(&error)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn edit_benefit_plan(&mut self, id: Option<Uuid>, kind: PlanKind, cx: &mut Context<Self>) {
        let Some(desk) = self.plans_desk().filter(|desk| desk.request.is_none()) else {
            return;
        };
        let plan = id.and_then(|id| desk.plans.as_ref()?.iter().find(|plan| plan.id == id));
        if id.is_some() && plan.is_none() {
            return;
        }
        let plan = plan.cloned();
        let editor = Editor::new(plan.as_ref(), kind, cx);
        if let Some(desk) = self.plans_desk() {
            desk.editor = Some(editor);
            desk.error = None;
            desk.notice = None;
        }
        cx.notify();
    }

    fn toggle_plan_service(&mut self, id: String, cx: &mut Context<Self>) {
        let line = field("1", cx);
        let observed = cx.observe(&line, |_, _, cx| cx.notify());
        let Some(editor) = self.plans_desk().and_then(|desk| desk.editor.as_mut()) else {
            return;
        };
        if let Some(index) = editor.services.iter().position(|chosen| *chosen == id) {
            editor.services.remove(index);
            editor.lines.retain(|(service, _)| *service != id);
        } else {
            editor.services.push(id.clone());
            if !editor.lines.iter().any(|(service, _)| *service == id) {
                editor.lines.push((id, line));
                editor._changed.push(observed);
            }
        }
        editor.problem = None;
        cx.notify();
    }

    fn update_plan_editor(&mut self, change: impl FnOnce(&mut Editor), cx: &mut Context<Self>) {
        if let Some(editor) = self.plans_desk().and_then(|desk| desk.editor.as_mut()) {
            change(editor);
            editor.problem = None;
            cx.notify();
        }
    }

    fn save_benefit_plan(&mut self, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let session = self.svc.session.clone();
        let Some(desk) = self.plans_desk().filter(|desk| desk.request.is_none()) else {
            return;
        };
        let Some(editor) = &mut desk.editor else {
            return;
        };
        let terms: PlanTerms = match editor.draft(cx).terms() {
            Ok(terms) => terms,
            Err(problem) => {
                editor.problem = Some(problem);
                cx.notify();
                return;
            }
        };
        let Some(transport) = transport else {
            desk.error = Some(Key::PlansOffline);
            cx.notify();
            return;
        };
        let (id, version, kind, key) = (
            editor.id,
            editor.version,
            editor.kind,
            editor.idempotency_key,
        );
        let token = Arc::new(());
        desk.request = Some(token.clone());
        desk.error = None;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let saved = cx
                .background_executor()
                .spawn(async move {
                    match id {
                        Some(id) => transport.update_benefit_plan(id, &terms, version),
                        None => transport.create_benefit_plan(kind, &terms, key),
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(desk) = root.plans_desk().filter(|desk| {
                    desk.request
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &token))
                }) else {
                    return;
                };
                desk.request = None;
                match saved {
                    Ok(plan) => {
                        if let Some(plans) = &mut desk.plans {
                            plans.retain(|existing| existing.id != plan.id);
                            plans.push(plan);
                        }
                        desk.editor = None;
                        desk.notice = Some(Key::PlansSaved);
                        root.load_benefit_plans(cx);
                    }
                    Err(error) => {
                        let rejected = matches!(error, TransportError::BadRequest(_));
                        desk.error = Some(failure(&error));
                        if rejected {
                            // The plan may have changed meanwhile: show the current version.
                            root.load_benefit_plans(cx);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn plan_summary(&self, plan: &BenefitPlan) -> String {
        let mut parts = vec![
            self.t(match plan.kind {
                PlanKind::Package => Key::PlansPackage,
                PlanKind::Membership => Key::PlansMembership,
            })
            .to_owned(),
            self.amount_label(i64::from(plan.price_cents), "EUR"),
        ];
        if plan.discount_basis_points >= 10000 {
            parts.push(self.t(Key::PlansUnlimitedShort).to_owned());
        } else {
            if plan.included_uses > 0 {
                parts.push(i18n::fill(
                    self.t(Key::PlansVisits),
                    &[("n", &plan.included_uses.to_string())],
                ));
            }
            if plan.discount_basis_points > 0 {
                let percent = if plan.discount_basis_points.is_multiple_of(100) {
                    (plan.discount_basis_points / 100).to_string()
                } else {
                    format!(
                        "{},{:02}",
                        plan.discount_basis_points / 100,
                        plan.discount_basis_points % 100
                    )
                };
                parts.push(i18n::fill(self.t(Key::PlansPercentOff), &[("n", &percent)]));
            }
        }
        match plan.kind {
            PlanKind::Package => parts.push(plan.validity_days.map_or_else(
                || self.t(Key::PlansNoExpiry).to_owned(),
                |days| i18n::fill(self.t(Key::PlansValidDays), &[("n", &days.to_string())]),
            )),
            PlanKind::Membership => parts.push(i18n::fill(
                self.t(Key::PlansEvery),
                &[("n", &plan.period_months.unwrap_or(1).to_string())],
            )),
        }
        parts.join(" · ")
    }

    fn render_plan_list(&self, desk: &Desk, cx: &mut Context<Self>) -> gpui::Div {
        let Some(plans) = &desk.plans else {
            return div()
                .text_color(theme::muted())
                .child(self.t(if desk.request.is_some() {
                    Key::PlansLoading
                } else {
                    Key::PlansFailed
                }));
        };
        if plans.is_empty() {
            return self.empty_state(crate::ui::Icon::Star, self.t(Key::PlansEmpty));
        }
        div()
            .flex()
            .flex_col()
            .gap_2()
            .children(plans.iter().enumerate().map(|(index, plan)| {
                let id = plan.id;
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .p_3()
                    .rounded(theme::radius_md())
                    .border_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .min_w_0()
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .child(
                                        div()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child(plan.name.clone()),
                                    )
                                    .when(!plan.active, |row| {
                                        row.child(
                                            div()
                                                .text_sm()
                                                .text_color(theme::muted())
                                                .child(self.t(Key::PlansOffSale)),
                                        )
                                    }),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .text_color(theme::muted())
                                    .child(self.plan_summary(plan)),
                            ),
                    )
                    .child(
                        self.button(
                            ("plan-edit", index),
                            self.t(Key::PlansEdit),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.edit_benefit_plan(Some(id), PlanKind::Package, cx)
                            }),
                        )
                        .debug_selector(move || format!("plan-edit-{index}")),
                    )
            }))
    }

    fn render_plan_editor(
        &self,
        desk: &Desk,
        editor: &Editor,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let saving = desk.request.is_some();
        let package = editor.kind == PlanKind::Package;
        let services: Vec<(String, String)> = self
            .svc
            .store
            .services()
            .unwrap_or_default()
            .into_iter()
            .filter(|service| service.active || editor.services.contains(&service.id))
            .map(|service| (service.id, service.name))
            .collect();
        let name_of = |id: &str| {
            services
                .iter()
                .find(|(service, _)| service == id)
                .map_or_else(|| id.to_owned(), |(_, name)| name.clone())
        };
        let term = calendar::fold_search(editor.search.read(cx).text().trim());
        let toggle = |id: &'static str, label: Key, on: bool, change: fn(&mut Editor)| {
            self.chip(
                id,
                self.t(label),
                on,
                cx.listener(move |root, _, _, cx| root.update_plan_editor(change, cx)),
            )
        };
        let labelled = |label: Key, field: &Entity<TextField>| {
            div()
                .flex()
                .flex_col()
                .gap_1()
                .child(self.label(label))
                .child(field.clone())
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(div().font_weight(FontWeight::BOLD).child(self.t(
                match (editor.id, editor.kind) {
                    (Some(_), _) => Key::PlansEditTitle,
                    (None, PlanKind::Package) => Key::PlansNewPackage,
                    (None, PlanKind::Membership) => Key::PlansNewMembership,
                },
            )))
            .child(labelled(Key::PlansName, &editor.name))
            .child(labelled(Key::PlansDescription, &editor.description))
            .child(labelled(
                if package {
                    Key::PlansPrice
                } else {
                    Key::PlansPeriodPrice
                },
                &editor.price,
            ))
            .when(!package, |form| {
                form.child(labelled(Key::PlansMonths, &editor.months))
                    .child(toggle(
                        "plan-unlimited",
                        Key::PlansUnlimited,
                        editor.unlimited,
                        |editor| editor.unlimited = !editor.unlimited,
                    ))
                    .when(!editor.unlimited, |form| {
                        form.child(labelled(Key::PlansPeriodUses, &editor.uses))
                            .child(labelled(Key::PlansDiscount, &editor.discount))
                    })
            })
            .when(package, |form| {
                form.child(toggle(
                    "plan-per-service",
                    Key::PlansPerService,
                    editor.per_service,
                    |editor| editor.per_service = !editor.per_service,
                ))
                .when(!editor.per_service, |form| {
                    form.child(labelled(Key::PlansUses, &editor.uses))
                })
                .child(labelled(Key::PlansDays, &editor.days))
            })
            .child(labelled(Key::PlansTax, &editor.tax))
            .child(self.label(Key::PlansServices))
            .child(div().flex().flex_wrap().gap_2().children(
                editor.services.iter().enumerate().map(|(index, id)| {
                    let service = id.clone();
                    self.chip(
                        ("plan-chosen", index),
                        name_of(id),
                        true,
                        cx.listener(move |root, _, _, cx| {
                            root.toggle_plan_service(service.clone(), cx)
                        }),
                    )
                }),
            ))
            .child(editor.search.clone())
            .child(
                div().flex().flex_wrap().gap_2().children(
                    services
                        .iter()
                        .filter(|(id, name)| {
                            !editor.services.contains(id)
                                && (term.is_empty() || calendar::fold_search(name).contains(&term))
                        })
                        .take(24)
                        .enumerate()
                        .map(|(index, (id, name))| {
                            let service = id.clone();
                            self.chip(
                                ("plan-service", index),
                                name.clone(),
                                false,
                                cx.listener(move |root, _, _, cx| {
                                    root.toggle_plan_service(service.clone(), cx)
                                }),
                            )
                            .debug_selector({
                                let id = id.clone();
                                move || format!("plan-service-{id}")
                            })
                        }),
                ),
            )
            .when(package && editor.per_service, |form| {
                form.children(
                    editor
                        .lines
                        .iter()
                        .filter(|(id, _)| editor.services.contains(id))
                        .map(|(id, field)| {
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(theme::muted())
                                        .child(i18n::fill(
                                            self.t(Key::PlansServiceUses),
                                            &[("service", &name_of(id))],
                                        )),
                                )
                                .child(field.clone())
                        }),
                )
            })
            .child(labelled(Key::PlansNote, &editor.note))
            .child(toggle(
                "plan-active",
                Key::PlansOnSale,
                editor.active,
                |editor| editor.active = !editor.active,
            ))
            .when(!editor.active, |form| {
                form.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::PlansOnSaleHelp)),
                )
            })
            .when_some(editor.problem, |form, problem| {
                form.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(problem_key(problem))),
                )
            })
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap_2()
                    .child(self.button(
                        "plan-back",
                        self.t(Key::Back),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.dismiss_benefit_plans(cx)),
                    ))
                    .child(
                        self.button(
                            "plan-save",
                            self.t(if saving {
                                Key::PlansSaving
                            } else {
                                Key::PlansSave
                            }),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.save_benefit_plan(cx)),
                        )
                        .debug_selector(|| "plan-save".to_owned()),
                    ),
            )
    }

    pub(super) fn render_benefit_plans(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .child(self.page_title(self.t(Key::PlansTitle)))
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::PlansHelp)),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(
                        online && desk.editor.is_none() && desk.plans.is_some(),
                        |row| {
                            row.child(
                                self.button(
                                    "plan-new-package",
                                    self.t(Key::PlansNewPackage),
                                    Kind::Primary,
                                    cx.listener(|root, _, _, cx| {
                                        root.edit_benefit_plan(None, PlanKind::Package, cx)
                                    }),
                                )
                                .debug_selector(|| "plan-new-package".to_owned()),
                            )
                            .child(self.button(
                                "plan-new-membership",
                                self.t(Key::PlansNewMembership),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| {
                                    root.edit_benefit_plan(None, PlanKind::Membership, cx)
                                }),
                            ))
                        },
                    )
                    .child(self.button(
                        "plans-close",
                        self.t(Key::Close),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            if let Some(desk) = root.plans_desk() {
                                desk.editor = None;
                            }
                            root.dismiss_benefit_plans(cx);
                        }),
                    )),
            );
        let body = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(header)
            .when_some(desk.notice, |view, notice| {
                view.child(div().text_sm().child(self.t(notice)))
            })
            .when_some(desk.error, |view, error| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(error)),
                )
            })
            .map(|view| match &desk.editor {
                Some(editor) => view.child(self.render_plan_editor(desk, editor, cx)),
                None => view.child(self.render_plan_list(desk, cx)),
            });
        let width = (viewport.width - px(32.)).clamp(px(260.), px(720.));
        let height = (viewport.height - px(32.)).max(px(180.));
        let (width, height) = self.page_size_or((width, height));
        self.modal_with_height(
            div().child(
                div()
                    .id("benefit-plans-panel")
                    .overflow_y_scroll()
                    .max_h((height - px(40.)).max(px(140.)))
                    .child(body),
            ),
            width,
            height,
            Some(cx),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::*;
    use super::*;
    use gpui::TestAppContext;

    #[gpui::test]
    async fn a_new_package_is_checked_before_it_is_sent(cx: &mut TestAppContext) {
        let (_dir, win) = open(cx);
        win.update(cx, |root, _, cx| {
            root.svc.stop_sync();
            root.open_benefit_plans(cx);
            let desk = root.plans_desk().expect("owners edit the catalogue");
            assert_eq!(desk.error, Some(Key::PlansOffline));
            desk.plans = Some(Vec::new());
            desk.error = None;
            root.edit_benefit_plan(None, PlanKind::Package, cx);
            root.save_benefit_plan(cx);
            let editor = root.plans_desk().unwrap().editor.as_ref().unwrap();
            assert_eq!(editor.problem, Some(PlanProblem::Name));

            let (name, price) = (editor.name.clone(), editor.price.clone());
            name.update(cx, |field, cx| field.set_text("Bono 5 cortes", cx));
            price.update(cx, |field, cx| field.set_text("100", cx));
            root.save_benefit_plan(cx);
            assert_eq!(
                root.plans_desk().unwrap().editor.as_ref().unwrap().problem,
                Some(PlanProblem::Services)
            );
            root.toggle_plan_service(CUT.into(), cx);
            root.toggle_plan_service(NAILS.into(), cx);
            root.update_plan_editor(|editor| editor.per_service = true, cx);
            let editor = root.plans_desk().unwrap().editor.as_ref().unwrap();
            let terms = editor.draft(cx).terms().unwrap();
            assert_eq!(terms.included_uses, 2);
            assert_eq!(terms.lines.len(), 2);

            root.save_benefit_plan(cx);
            let desk = root.plans_desk().unwrap();
            assert_eq!(desk.error, Some(Key::PlansOffline));
            assert!(desk.editor.is_some() && desk.request.is_none());

            root.dismiss_overlay(cx);
            assert!(root.plans_desk().is_some_and(|desk| desk.editor.is_none()));
            root.dismiss_overlay(cx);
            assert!(matches!(root.overlay, Overlay::None));
        })
        .unwrap();
    }
}
