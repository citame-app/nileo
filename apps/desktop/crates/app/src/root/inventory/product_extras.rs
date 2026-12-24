//! Product purchase costs, the change history, the ± quick adjustment of the product list and
//! the shared wording of stock movements.

use super::*;
use sob_core::inventory::{
    ChangeValue, ProductChange, ProductHistory, ProductHistoryAction, ReasonCode, StockMovement,
};
use sob_core::warehouses::WarehouseAdjustment;

/// History of the product shown in the detail, loaded online on its own.
#[derive(Default)]
pub(super) struct History {
    pub(super) product: Option<ProductId>,
    pub(super) page: Option<ProductHistory>,
    request: Option<Arc<()>>,
    error: bool,
}

/// The ± popover of one product row.
pub(super) struct QuickAdjust {
    pub(super) product: Product,
    change: Entity<TextField>,
    reason: ReasonCode,
    note: Entity<TextField>,
    error: Option<Key>,
    _changed: Subscription,
}

pub(super) fn reason_label(code: ReasonCode) -> Key {
    match code {
        ReasonCode::Receipt => Key::InventoryReasonReceipt,
        ReasonCode::InternalUse => Key::InventoryReasonInternalUse,
        ReasonCode::Breakage => Key::InventoryReasonBreakage,
        ReasonCode::Expired => Key::InventoryReasonExpired,
        ReasonCode::Gift => Key::InventoryReasonGift,
        ReasonCode::CountCorrection => Key::InventoryReasonCountCorrection,
        ReasonCode::Other => Key::InventoryReasonOther,
    }
}

fn field_label(field: &str) -> Option<Key> {
    Some(match field {
        "name" => Key::InventoryFieldName,
        "sku" => Key::InventoryFieldSku,
        "barcode" => Key::InventoryFieldBarcode,
        "description" => Key::InventoryFieldDescription,
        "category" => Key::InventoryFieldCategory,
        "subcategory" => Key::InventoryFieldSubcategory,
        "brand" => Key::InventoryFieldBrand,
        "resellable" => Key::InventoryFieldResellable,
        "priceCents" => Key::InventoryFieldPrice,
        "costCents" => Key::InventoryFieldCost,
        "taxBasisPoints" => Key::InventoryFieldTax,
        "unitLabel" => Key::InventoryFieldUnit,
        "packageContent" => Key::InventoryFieldPackage,
        "storageLocation" => Key::InventoryFieldLocation,
        "lowStockThreshold" => Key::InventoryFieldThreshold,
        "targetStock" => Key::InventoryFieldTarget,
        "active" => Key::InventoryFieldActive,
        "classification" => Key::InventoryFieldClassification,
        _ => return None,
    })
}

/// Signed whole units typed in the ± field; a leading `+` is allowed.
pub(super) fn parse_change(text: &str) -> Option<i64> {
    let text = text.trim();
    let digits = text.strip_prefix('+').unwrap_or(text);
    digits.parse::<i64>().ok().filter(|change| *change != 0)
}

impl Root {
    /// The second line of a stock movement: typed reason, note, client and staff member.
    pub(super) fn stock_movement_detail(&self, movement: &StockMovement) -> String {
        let mut parts: Vec<String> = Vec::new();
        if let Some(code) = movement.reason_code {
            parts.push(self.t(reason_label(code)).to_owned());
        }
        if let Some(note) = movement.note() {
            parts.push(note.to_owned());
        }
        if let Some(name) = &movement.client_name {
            parts.push(name.clone());
        }
        if let Some(name) = &movement.staff_name {
            parts.push(name.clone());
        }
        parts.join(" · ")
    }

    pub(super) fn change_value_text(&self, field: &str, value: Option<&ChangeValue>) -> String {
        match value {
            None | Some(ChangeValue::Null) => "—".to_owned(),
            Some(ChangeValue::Bool(true)) => self.t(Key::InventoryYes).to_owned(),
            Some(ChangeValue::Bool(false)) => self.t(Key::InventoryNo).to_owned(),
            Some(ChangeValue::Number(number)) => match field {
                "priceCents" | "costCents" => self.amount_label(*number, "EUR"),
                "taxBasisPoints" => {
                    let points = number.unsigned_abs();
                    let decimals = points % 100;
                    let separator = if self.locale == Locale::Es { ',' } else { '.' };
                    if decimals == 0 {
                        format!("{} %", points / 100)
                    } else {
                        format!("{}{separator}{decimals:02} %", points / 100)
                    }
                }
                _ => number.to_string(),
            },
            Some(ChangeValue::Text(text)) => text.clone(),
        }
    }

    pub(super) fn change_text(&self, change: &ProductChange) -> String {
        let label = field_label(&change.field).map_or(change.field.as_str(), |key| self.t(key));
        if change.before.is_none() && change.after.is_none() {
            return label.to_owned();
        }
        format!(
            "{label}: {} → {}",
            self.change_value_text(&change.field, change.before.as_ref()),
            self.change_value_text(&change.field, change.after.as_ref())
        )
    }

    pub(super) fn load_product_history(&mut self, id: ProductId, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.svc.status().connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        let staff = self
            .svc
            .store
            .staff_directory_revision()
            .unwrap_or_default();
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        let token = Arc::new(());
        desk.history = History {
            product: Some(id),
            page: None,
            request: Some(token.clone()),
            error: false,
        };
        cx.notify();
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.inventory_product_history(id, 1) })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let stale_access = root
                    .svc
                    .store
                    .staff_directory_revision()
                    .unwrap_or_default()
                    != staff;
                let Overlay::Inventory(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .history
                    .request
                    .as_ref()
                    .is_some_and(|request| Arc::ptr_eq(request, &token))
                {
                    return;
                }
                desk.history.request = None;
                match result {
                    // Cost changes may no longer be readable; read it again later.
                    Ok(page) if !stale_access => desk.history.page = Some(page),
                    _ => desk.history.error = true,
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_product_costing(&self, product: &Product) -> Option<gpui::Div> {
        let costing = product.costing.as_ref()?;
        let money = |cents: i64| self.amount_label(cents, &product.currency);
        Some(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .when_some(costing.last_cost_cents, |body, cents| {
                    let date = costing
                        .last_cost_at
                        .map(|at| at.with_timezone(&self.tz).format("%d/%m/%Y").to_string());
                    body.child(format!(
                        "{} · {}{}",
                        self.t(Key::InventoryLastCost),
                        money(cents),
                        date.map_or_else(String::new, |date| format!(" · {date}"))
                    ))
                })
                .when_some(costing.average_cost_cents, |body, cents| {
                    body.child(format!(
                        "{} · {}",
                        self.t(Key::InventoryAverageCost),
                        money(cents)
                    ))
                })
                .when_some(costing.stock_value_cents.as_ref(), |body, digits| {
                    body.child(format!(
                        "{} · {}",
                        self.t(Key::InventoryStockValue),
                        costing
                            .stock_value()
                            .map_or_else(|| format!("{digits} c"), money)
                    ))
                })
                .when_some(costing.unit_margin_cents, |body, cents| {
                    body.child(format!(
                        "{} · {}",
                        self.t(Key::InventoryUnitMargin),
                        money(cents)
                    ))
                }),
        )
    }

    pub(super) fn render_product_history(&self, desk: &Desk, product: &Product) -> gpui::Div {
        let history = &desk.history;
        let body = div().mt_3().flex().flex_col().gap_2().child(
            div()
                .font_weight(FontWeight::BOLD)
                .child(self.t(Key::InventoryProductHistory)),
        );
        if history.product != Some(product.id) || history.page.is_none() {
            let key = if history.request.is_some() {
                Key::InventoryLoading
            } else if history.error {
                Key::InventoryUnavailable
            } else {
                Key::InventoryProductHistoryOffline
            };
            return body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(key)),
            );
        }
        let Some(page) = &history.page else {
            return body;
        };
        body.when(page.entries.is_empty(), |body| {
            body.child(self.t(Key::InventoryProductHistoryEmpty))
        })
        .children(page.entries.iter().map(|entry| {
            div()
                .py_1()
                .border_b_1()
                .border_color(theme::line())
                .child(format!(
                    "{} · {} · {}",
                    entry.at.with_timezone(&self.tz).format("%d/%m/%Y %H:%M"),
                    entry
                        .actor_name
                        .as_deref()
                        .unwrap_or(self.t(Key::InventoryHistoryUnknownUser)),
                    self.t(match entry.action {
                        ProductHistoryAction::Created => Key::InventoryProductHistoryCreated,
                        ProductHistoryAction::Updated => Key::InventoryProductHistoryUpdated,
                    })
                ))
                .children(entry.changes.iter().map(|change| {
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.change_text(change))
                }))
        }))
    }

    pub(super) fn can_quick_adjust(&self, product: &Product) -> bool {
        product.can_manage && product.active && self.svc.store.can_queue_product_edits()
    }

    pub(super) fn open_quick_adjust(&mut self, product: Product, cx: &mut Context<Self>) {
        if !self.can_quick_adjust(&product) {
            return;
        }
        let change = cx.new(|cx| text_input("+1", "", cx));
        let changed = cx.observe(&change, |_, _, cx| cx.notify());
        let note = cx.new(|cx| TextField::new("", false, cx));
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        desk.quick = Some(QuickAdjust {
            product,
            change,
            reason: ReasonCode::Receipt,
            note,
            error: None,
            _changed: changed,
        });
        desk.error = None;
        cx.notify();
    }

    fn step_quick_adjust(&mut self, step: i64, cx: &mut Context<Self>) {
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        let Some(quick) = &mut desk.quick else { return };
        let current = parse_change(quick.change.read(cx).text()).unwrap_or(0);
        let mut next = current.saturating_add(step);
        if next == 0 {
            next = step;
        }
        // A delivery adds units and anything else takes them; keep the reason in step.
        if (next > 0) != (current > 0) {
            quick.reason = if next > 0 {
                ReasonCode::Receipt
            } else {
                ReasonCode::InternalUse
            };
        }
        let text = format!("{next:+}");
        quick
            .change
            .update(cx, |field, cx| field.set_text(&text, cx));
        quick.error = None;
        cx.notify();
    }

    fn save_quick_adjust(&mut self, cx: &mut Context<Self>) {
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        let Some(quick) = &mut desk.quick else { return };
        let Some(adjustment) = parse_change(quick.change.read(cx).text()).and_then(|change| {
            WarehouseAdjustment::quick(
                &quick.product,
                change,
                quick.reason,
                quick.note.read(cx).text(),
            )
        }) else {
            quick.error = Some(Key::InventoryQuickAdjustInvalid);
            cx.notify();
            return;
        };
        let product = quick.product.clone();
        match self.svc.store.queue_quick_adjustment(&product, adjustment) {
            Ok(()) => {
                if let Overlay::Inventory(desk) = &mut self.overlay {
                    desk.quick = None;
                    desk.error = Some(Key::InventoryQuickAdjustQueued);
                }
                self.svc.wake(Wake::Local);
            }
            Err(error) => {
                if let Overlay::Inventory(desk) = &mut self.overlay
                    && let Some(quick) = &mut desk.quick
                {
                    quick.error = Some(match error {
                        sob_core::error::CoreError::Invalid(_) => Key::InventoryQuickAdjustInvalid,
                        _ => Key::InventoryQuickAdjustChanged,
                    });
                }
            }
        }
        cx.notify();
    }

    pub(super) fn render_quick_adjust(
        &self,
        quick: &QuickAdjust,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let product = &quick.product;
        div()
            .flex()
            .flex_col()
            .gap_2()
            .p_2()
            .bg(theme::panel())
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::InventoryQuickAdjustTitle)),
            )
            .child(div().text_sm().text_color(theme::muted()).child(format!(
                "{} · {} {}",
                self.t(Key::InventoryAvailable),
                product.available,
                product.unit_label
            )))
            .child(self.label(Key::InventoryQuickAdjustChange))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(self.button(
                        "inventory-quick-minus",
                        "−",
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.step_quick_adjust(-1, cx)),
                    ))
                    .child(div().w(px(110.)).child(quick.change.clone()))
                    .child(self.button(
                        "inventory-quick-plus",
                        "+",
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.step_quick_adjust(1, cx)),
                    )),
            )
            .child(self.label(Key::InventoryQuickAdjustReason))
            .child(
                div().flex().flex_wrap().gap_2().children(
                    ReasonCode::ALL
                        .into_iter()
                        .enumerate()
                        .map(|(index, code)| {
                            self.chip(
                                ("inventory-quick-reason", index),
                                self.t(reason_label(code)),
                                code == quick.reason,
                                cx.listener(move |root, _, _, cx| {
                                    if let Overlay::Inventory(desk) = &mut root.overlay
                                        && let Some(quick) = &mut desk.quick
                                    {
                                        quick.reason = code;
                                        cx.notify();
                                    }
                                }),
                            )
                        }),
                ),
            )
            .child(self.label(Key::InventoryQuickAdjustNote))
            .child(quick.note.clone())
            .when_some(quick.error, |body, key| {
                body.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(key)),
                )
            })
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(self.button(
                        "inventory-quick-cancel",
                        self.t(Key::Cancel),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            if let Overlay::Inventory(desk) = &mut root.overlay {
                                desk.quick = None;
                                cx.notify();
                            }
                        }),
                    ))
                    .child(self.button(
                        "inventory-quick-save",
                        self.t(Key::InventoryStockSave),
                        Kind::Primary,
                        cx.listener(|root, _, _, cx| root.save_quick_adjust(cx)),
                    )),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quick_changes_are_signed_whole_units() {
        assert_eq!(parse_change("+3"), Some(3));
        assert_eq!(parse_change(" -2 "), Some(-2));
        assert_eq!(parse_change("0"), None);
        assert_eq!(parse_change("1,5"), None);
    }

    #[gpui::test]
    async fn the_list_queues_a_quick_adjustment_and_the_history_reads_formatted(
        cx: &mut gpui::TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                let generation = root.svc.store.verified_reviewed_generation().unwrap();
                root.svc
                    .store
                    .set_meta("inventory_write_access", &generation)
                    .unwrap();
                let product: Product = serde_json::from_value(serde_json::json!({
                    "id": uuid::Uuid::now_v7(), "name": "Quick stock", "sku": "QUICK",
                    "stockOnHand": 4, "stockReserved": 1, "available": 3, "unitLabel": "unit",
                    "priceCents": 1200, "currency": "EUR", "active": true, "version": 2,
                    "canManage": true,
                }))
                .unwrap();
                root.open_inventory(cx);
                root.open_quick_adjust(product.clone(), cx);
                root.step_quick_adjust(-1, cx);
                {
                    let Overlay::Inventory(desk) = &mut root.overlay else {
                        panic!("missing inventory")
                    };
                    let quick = desk.quick.as_mut().unwrap();
                    assert_eq!(quick.change.read(cx).text(), "-1");
                    assert_eq!(quick.reason, ReasonCode::InternalUse);
                    quick.reason = ReasonCode::Breakage;
                }
                root.save_quick_adjust(cx);
                let Overlay::Inventory(desk) = &root.overlay else {
                    panic!("missing inventory")
                };
                assert!(desk.quick.is_none());
                let queued: Vec<_> = root
                    .svc
                    .store
                    .pending_warehouse_changes()
                    .unwrap()
                    .into_iter()
                    .filter_map(|change| match change {
                        sob_core::warehouses::PendingWarehouseChange::Adjustment(row) => Some(row),
                        _ => None,
                    })
                    .collect();
                assert_eq!(queued.len(), 1);
                assert_eq!(queued[0].kind, sob_core::inventory::StockKind::Consume);
                assert_eq!(queued[0].reason_code, Some(ReasonCode::Breakage));
                assert_eq!((queued[0].quantity, queued[0].reviewed_on_hand), (1, 4));

                root.locale = Locale::Es;
                let change: ProductChange = serde_json::from_value(serde_json::json!({
                    "field": "priceCents", "before": 2420, "after": 2600
                }))
                .unwrap();
                assert_eq!(root.change_text(&change), "Precio: 24,20 € → 26,00 €");
                let tax: ProductChange = serde_json::from_value(serde_json::json!({
                    "field": "taxBasisPoints", "before": 1000, "after": 2150
                }))
                .unwrap();
                assert_eq!(root.change_text(&tax), "IVA: 10 % → 21,50 %");
                let flag: ProductChange = serde_json::from_value(serde_json::json!({
                    "field": "resellable", "before": true, "after": false
                }))
                .unwrap();
                assert_eq!(root.change_text(&flag), "A la venta: Sí → No");
                let cleared: ProductChange = serde_json::from_value(serde_json::json!({
                    "field": "barcode", "before": "8412", "after": null
                }))
                .unwrap();
                assert_eq!(root.change_text(&cleared), "Código de barras: 8412 → —");
                let legacy: ProductChange =
                    serde_json::from_value(serde_json::json!({ "field": "classification" }))
                        .unwrap();
                assert_eq!(root.change_text(&legacy), "Clasificación");
            })
            .unwrap();
    }
}
