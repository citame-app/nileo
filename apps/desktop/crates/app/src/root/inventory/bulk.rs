//! "Vista de tabla y acciones en bloque" in Productos: pick products in the catalogue and apply
//! one change to all of them (online, audited by the server) or start a supplier order.
use super::*;
use sob_core::http::VAT_RATES;
use sob_core::http::product_bulk::{PRODUCT_BULK_MAX, ProductBulkChange};
use sob_core::inventory_classifications::ClassificationKind;
use sob_core::purchase_orders::RequestedProduct;
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Bulk {
    pub(super) selecting: bool,
    picked: BTreeMap<ProductId, Product>,
    menu: Option<Menu>,
    location: Option<Entity<TextField>>,
    confirm: Option<ProductBulkChange>,
    request: Option<Arc<()>>,
    notice: Option<Key>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Menu {
    Category,
    Tax,
    Location,
}

impl Bulk {
    pub(super) fn picked(&self, id: ProductId) -> bool {
        self.picked.contains_key(&id)
    }

    pub(super) fn busy(&self) -> bool {
        self.request.is_some()
    }
}

/// One order line per picked product: enough to reach the target stock, at least one unit.
fn order_lines(products: &[Product]) -> Vec<RequestedProduct> {
    products
        .iter()
        .map(|product| RequestedProduct {
            product_id: product.id,
            quantity: product
                .target_stock
                .map(|target| target.saturating_sub(product.stock_on_hand))
                .unwrap_or(0)
                .max(1),
            unit_cost_cents: product.cost_cents,
        })
        .collect()
}

fn bulk_desk(root: &mut Root) -> Option<&mut Bulk> {
    match &mut root.overlay {
        Overlay::Inventory(desk) => Some(&mut desk.bulk),
        _ => None,
    }
}

impl Root {
    fn toggle_bulk_selecting(&mut self, cx: &mut Context<Self>) {
        if let Some(bulk) = bulk_desk(self)
            && !bulk.busy()
        {
            let selecting = !bulk.selecting;
            *bulk = Bulk {
                selecting,
                ..Bulk::default()
            };
            cx.notify();
        }
    }

    fn pick_bulk_product(&mut self, product: Option<Product>, cx: &mut Context<Self>) {
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        if desk.bulk.busy() {
            return;
        }
        let bulk = &mut desk.bulk;
        bulk.confirm = None;
        bulk.notice = None;
        match product {
            Some(product) if bulk.picked.remove(&product.id).is_none() => {
                if bulk.picked.len() < PRODUCT_BULK_MAX {
                    bulk.picked.insert(product.id, product);
                } else {
                    bulk.notice = Some(Key::InventoryBulkTooMany);
                }
            }
            Some(_) => {}
            // The whole page, or nothing when every product on it is already picked.
            None => {
                let page = desk
                    .catalog
                    .as_ref()
                    .map(|page| page.products.clone())
                    .unwrap_or_default();
                if page
                    .iter()
                    .all(|product| bulk.picked.contains_key(&product.id))
                {
                    for product in &page {
                        bulk.picked.remove(&product.id);
                    }
                } else {
                    for product in page {
                        if bulk.picked.len() >= PRODUCT_BULK_MAX {
                            bulk.notice = Some(Key::InventoryBulkTooMany);
                            break;
                        }
                        bulk.picked.insert(product.id, product);
                    }
                }
            }
        }
        cx.notify();
    }

    fn open_bulk_menu(&mut self, menu: Option<Menu>, cx: &mut Context<Self>) {
        let Some(bulk) = bulk_desk(self) else {
            return;
        };
        bulk.menu = if bulk.menu == menu { None } else { menu };
        bulk.confirm = None;
        bulk.notice = None;
        if bulk.menu == Some(Menu::Location) && bulk.location.is_none() {
            bulk.location = Some(cx.new(|cx| TextField::new("", false, cx)));
        }
        cx.notify();
    }

    fn propose_bulk_change(&mut self, change: Option<ProductBulkChange>, cx: &mut Context<Self>) {
        if let Some(bulk) = bulk_desk(self) {
            bulk.confirm = change;
            bulk.notice = None;
            cx.notify();
        }
    }

    fn propose_bulk_location(&mut self, cx: &mut Context<Self>) {
        let Some(field) = bulk_desk(self).and_then(|bulk| bulk.location.clone()) else {
            return;
        };
        match ProductBulkChange::location(field.read(cx).text()) {
            Some(change) => self.propose_bulk_change(Some(change), cx),
            None => {
                if let Some(bulk) = bulk_desk(self) {
                    bulk.notice = Some(Key::InventoryBulkInvalidLocation);
                    cx.notify();
                }
            }
        }
    }

    fn order_bulk_products(&mut self, cx: &mut Context<Self>) {
        let Some(bulk) = bulk_desk(self) else {
            return;
        };
        let products: Vec<Product> = bulk.picked.values().cloned().collect();
        if products.is_empty() || bulk.busy() {
            return;
        }
        *bulk = Bulk::default();
        self.order_products(order_lines(&products), cx);
    }

    fn apply_bulk_change(&mut self, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.svc.status().connectivity == Connectivity::Online);
        let session = self.svc.session.clone();
        let Some(bulk) = bulk_desk(self) else {
            return;
        };
        let Some(change) = bulk.confirm.clone() else {
            return;
        };
        if bulk.busy() || bulk.picked.is_empty() {
            return;
        }
        let Some(transport) = transport else {
            bulk.notice = Some(Key::InventoryBulkOffline);
            cx.notify();
            return;
        };
        let ids: Vec<ProductId> = bulk.picked.keys().copied().collect();
        let token = Arc::new(());
        bulk.request = Some(token.clone());
        bulk.notice = None;
        cx.notify();
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.bulk_update_products(&ids, &change) })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let Overlay::Inventory(desk) = &mut root.overlay else {
                    return;
                };
                if !desk
                    .bulk
                    .request
                    .as_ref()
                    .is_some_and(|request| Arc::ptr_eq(request, &token))
                {
                    return;
                }
                desk.bulk.request = None;
                match result {
                    Ok(products) => {
                        if let Some(page) = &mut desk.catalog {
                            for listed in &mut page.products {
                                if let Some(updated) =
                                    products.iter().find(|product| product.id == listed.id)
                                {
                                    *listed = updated.clone();
                                }
                            }
                        }
                        desk.bulk = Bulk {
                            selecting: true,
                            notice: Some(Key::InventoryBulkSaved),
                            ..Bulk::default()
                        };
                        root.reload_inventory(cx);
                    }
                    Err(TransportError::Offline(_)) => {
                        desk.bulk.notice = Some(Key::InventoryBulkOffline)
                    }
                    Err(_) => desk.bulk.notice = Some(Key::InventoryBulkFailed),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_bulk_toggle(
        &self,
        desk: &Desk,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        if !self.svc.store.can_queue_product_edits() || desk.catalog.is_none() {
            return div().into_any_element();
        }
        self.button(
            "inventory-bulk-toggle",
            self.t(if desk.bulk.selecting {
                Key::InventoryBulkStop
            } else {
                Key::InventoryBulkSelect
            }),
            Kind::Ghost,
            cx.listener(|root, _, _, cx| root.toggle_bulk_selecting(cx)),
        )
        .into_any_element()
    }

    /// The table columns shown while picking products: price, VAT and location.
    pub(super) fn bulk_columns(&self, product: &Product) -> String {
        let mut columns = vec![
            self.amount_label(product.price_cents, &product.currency)
                .to_string(),
            format!(
                "{} {}",
                self.t(Key::InventoryTax),
                self.vat_text(product.tax_basis_points)
            ),
        ];
        if let Some(location) = &product.storage_location {
            columns.push(location.clone());
        }
        if !product.resellable {
            columns.push(self.t(Key::InventoryInternal).to_owned());
        }
        if !product.active {
            columns.push(self.t(Key::InventoryArchivedProduct).to_owned());
        }
        columns.join(" · ")
    }

    fn vat_text(&self, basis_points: u32) -> String {
        format!(
            "{}{}{:02} %",
            basis_points / 100,
            if self.locale == Locale::Es { ',' } else { '.' },
            basis_points % 100
        )
    }

    pub(super) fn render_bulk_checkbox(
        &self,
        desk: &Desk,
        product: &Product,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let listed = product.clone();
        self.checkbox(
            SharedString::from(format!("inventory-bulk-pick-{}", product.id)),
            "",
            desk.bulk.picked(product.id),
            cx.listener(move |root, _, _, cx| root.pick_bulk_product(Some(listed.clone()), cx)),
        )
    }

    pub(super) fn render_bulk_bar(&self, desk: &Desk, cx: &mut Context<Self>) -> gpui::Div {
        let bulk = &desk.bulk;
        if !bulk.selecting {
            return div();
        }
        let online = self.svc.status().connectivity == Connectivity::Online;
        let count = bulk.picked.len();
        let idle = !bulk.busy();
        let mut body = div()
            .flex()
            .flex_col()
            .gap_2()
            .p_2()
            .border_1()
            .border_color(theme::line())
            .rounded_md()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .child(format!("{}: {count}", self.t(Key::InventoryBulkSelected)))
                    .when(idle, |row| {
                        row.child(self.button(
                            "inventory-bulk-page",
                            self.t(Key::InventoryBulkSelectPage),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.pick_bulk_product(None, cx)),
                        ))
                        .when(count > 0, |row| {
                            row.child(self.button(
                                "inventory-bulk-clear",
                                self.t(Key::InventoryBulkClear),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| {
                                    if let Some(bulk) = bulk_desk(root) {
                                        bulk.picked.clear();
                                        bulk.confirm = None;
                                        bulk.notice = None;
                                        cx.notify();
                                    }
                                }),
                            ))
                        })
                    }),
            );
        if count > 0 && idle {
            let all_resellable = bulk.picked.values().all(|product| product.resellable);
            let all_active = bulk.picked.values().all(|product| product.active);
            body = body.child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(self.button(
                        "inventory-bulk-order",
                        self.t(Key::InventoryBulkOrder),
                        Kind::Primary,
                        cx.listener(|root, _, _, cx| root.order_bulk_products(cx)),
                    ))
                    .when(online, |row| {
                        row.child(self.button(
                            "inventory-bulk-resellable",
                            self.t(if all_resellable {
                                Key::InventoryBulkSellOff
                            } else {
                                Key::InventoryBulkSellOn
                            }),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.propose_bulk_change(
                                    Some(ProductBulkChange::Resellable {
                                        resellable: !all_resellable,
                                    }),
                                    cx,
                                )
                            }),
                        ))
                        .child(self.button(
                            "inventory-bulk-category",
                            self.t(Key::InventoryBulkCategory),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_bulk_menu(Some(Menu::Category), cx)
                            }),
                        ))
                        .child(self.button(
                            "inventory-bulk-tax",
                            self.t(Key::InventoryBulkTax),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_bulk_menu(Some(Menu::Tax), cx)),
                        ))
                        .child(self.button(
                            "inventory-bulk-location",
                            self.t(Key::InventoryBulkLocation),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                root.open_bulk_menu(Some(Menu::Location), cx)
                            }),
                        ))
                        .child(self.button(
                            "inventory-bulk-active",
                            self.t(if all_active {
                                Key::InventoryBulkArchive
                            } else {
                                Key::InventoryBulkRestore
                            }),
                            if all_active {
                                Kind::Danger
                            } else {
                                Kind::Ghost
                            },
                            cx.listener(move |root, _, _, cx| {
                                root.propose_bulk_change(
                                    Some(ProductBulkChange::Active {
                                        active: !all_active,
                                    }),
                                    cx,
                                )
                            }),
                        ))
                    }),
            );
            if online && bulk.confirm.is_none() {
                body = match bulk.menu {
                    Some(Menu::Category) => body.child(self.render_bulk_categories(cx)),
                    Some(Menu::Tax) => body.child(div().flex().flex_wrap().gap_1().children(
                        VAT_RATES.into_iter().map(|rate| {
                            self.chip(
                                ("inventory-bulk-vat", rate as usize),
                                self.vat_text(rate),
                                false,
                                cx.listener(move |root, _, _, cx| {
                                    root.propose_bulk_change(
                                        Some(ProductBulkChange::Tax {
                                            tax_basis_points: rate,
                                        }),
                                        cx,
                                    )
                                }),
                            )
                        }),
                    )),
                    Some(Menu::Location) => body.when_some(bulk.location.clone(), |body, field| {
                        body.child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(self.t(Key::InventoryBulkLocationHelp)),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(div().flex_1().child(field))
                                .child(self.button(
                                    "inventory-bulk-location-apply",
                                    self.t(Key::InventoryBulkApply),
                                    Kind::Primary,
                                    cx.listener(|root, _, _, cx| root.propose_bulk_location(cx)),
                                )),
                        )
                    }),
                    None => body,
                };
            }
            body = body.when(bulk.confirm.is_some(), |body| {
                body.child(self.t(Key::InventoryBulkConfirm)).child(
                    div()
                        .flex()
                        .gap_2()
                        .child(self.button(
                            "inventory-bulk-confirm",
                            self.t(Key::InventoryBulkApply),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.apply_bulk_change(cx)),
                        ))
                        .child(self.button(
                            "inventory-bulk-cancel",
                            self.t(Key::InventoryBulkCancel),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.propose_bulk_change(None, cx)),
                        )),
                )
            });
        }
        body.when(!idle, |body| {
            body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::InventoryLoading)),
            )
        })
        .when_some(bulk.notice, |body, key| {
            body.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(key)),
            )
        })
    }

    fn render_bulk_categories(&self, cx: &mut Context<Self>) -> Stateful<gpui::Div> {
        let categories = self
            .svc
            .store
            .displayed_inventory_classifications()
            .ok()
            .flatten()
            .map(|catalogue| catalogue.entries)
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| {
                entry.kind == ClassificationKind::Category
                    && entry.parent_id.is_none()
                    && entry.active
            });
        div()
            .id("inventory-bulk-categories")
            .max_h(px(108.))
            .overflow_y_scroll()
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .child(self.chip(
                        ("inventory-bulk-category-choice", 0usize),
                        self.t(Key::InventoryBulkNoCategory),
                        false,
                        cx.listener(|root, _, _, cx| {
                            root.propose_bulk_change(
                                Some(ProductBulkChange::Category { category_id: None }),
                                cx,
                            )
                        }),
                    ))
                    .children(categories.enumerate().map(|(index, entry)| {
                        let id = entry.id;
                        self.chip(
                            ("inventory-bulk-category-choice", index + 1),
                            entry.name,
                            false,
                            cx.listener(move |root, _, _, cx| {
                                root.propose_bulk_change(
                                    Some(ProductBulkChange::Category {
                                        category_id: Some(id),
                                    }),
                                    cx,
                                )
                            }),
                        )
                    })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplier_orders_reach_the_target_stock_and_never_ask_for_nothing() {
        let product = |target: Option<u32>, on_hand: u32| -> Product {
            serde_json::from_value(serde_json::json!({
                "id": uuid::Uuid::now_v7(),
                "name": "Synthetic product",
                "sku": "TEST",
                "stockOnHand": on_hand,
                "stockReserved": 0,
                "available": on_hand,
                "unitLabel": "unit",
                "priceCents": 1000,
                "costCents": 400,
                "targetStock": target,
                "currency": "EUR",
                "active": true,
                "version": 1
            }))
            .unwrap()
        };
        let lines = order_lines(&[product(Some(10), 3), product(Some(2), 5), product(None, 0)]);
        assert_eq!(
            lines.iter().map(|line| line.quantity).collect::<Vec<_>>(),
            [7, 1, 1]
        );
        assert!(lines.iter().all(|line| line.unit_cost_cents == Some(400)));
    }
}
