//! Changing what an unpaid appointment receipt charges, in the same screen as a counter sale: the
//! booked services with an editable price, and the extras, discount and tip beside them.
use super::*;
use sob_core::billing::{AppointmentCheckout, CheckoutFinalPrice, CheckoutRevision};

pub(super) struct Revision {
    receipt: Arc<AppointmentCheckout>,
    booked: Vec<BookedLine>,
    /// Where the receipt was open, to go back to it.
    previous: Overlay,
    /// The change being confirmed: it keeps its key so a retry cannot apply it twice.
    pending: Option<CheckoutRevision>,
}

struct BookedLine {
    id: Uuid,
    service: Option<Uuid>,
    name: String,
    quantity: u32,
    charged: u32,
    minimum: u32,
    price_pending: bool,
    /// None when its price is not decided here, like a travel fee.
    price: Option<Entity<TextField>>,
}

impl BookedLine {
    fn cents(&self, cx: &App) -> Option<u32> {
        match &self.price {
            Some(field) => {
                parse_reviewed_amount(field.read(cx).text()).filter(|cents| *cents >= self.minimum)
            }
            None => Some(self.charged),
        }
    }
}

impl Revision {
    /// The booked services, for the extras that go with them.
    pub(super) fn services(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.booked.iter().filter_map(|line| line.service)
    }

    pub(super) fn pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(super) fn price_pending(&self) -> bool {
        self.booked.iter().any(|line| line.price_pending)
    }

    /// The booked services whose price changes; none while some price is not valid.
    fn changes(&self, cx: &App) -> Option<Vec<CheckoutFinalPrice>> {
        let mut changes = Vec::new();
        for line in &self.booked {
            let cents = line.cents(cx)?;
            if cents != line.charged {
                changes.push(CheckoutFinalPrice {
                    id: line.id,
                    unit_amount_cents: cents,
                });
            }
        }
        Some(changes)
    }

    pub(super) fn is_valid(&self, cx: &App) -> bool {
        self.changes(cx).is_some()
    }

    /// What the booked part comes to, once every price is set.
    pub(super) fn booked_total(&self, cx: &App) -> Option<i64> {
        if self.price_pending() {
            return None;
        }
        self.booked
            .iter()
            .map(|line| Some(i64::from(line.cents(cx)?) * i64::from(line.quantity)))
            .sum()
    }
}

impl SaleDesk {
    pub(in crate::root) fn is_revision(&self) -> bool {
        self.revision.is_some()
    }

    /// Leaves the change and gives back the screen where the receipt was open.
    pub(in crate::root) fn take_previous(&mut self) -> Option<Overlay> {
        self.revision.take().map(|revision| revision.previous)
    }

    fn build_revision(&self, cx: &App) -> Option<CheckoutRevision> {
        let (discount_cents, tip_cents) = self.adjustments(cx)?;
        Some(CheckoutRevision {
            booked: self.revision.as_ref()?.changes(cx)?,
            lines: self.items(),
            discount_cents,
            tip_cents,
            idempotency_key: Uuid::now_v7(),
        })
    }
}

impl Root {
    pub(in crate::root) fn open_revision(
        &mut self,
        receipt: Arc<AppointmentCheckout>,
        cx: &mut Context<Self>,
    ) {
        if !receipt.can_revise() {
            return;
        }
        let previous = std::mem::replace(&mut self.overlay, Overlay::None);
        self.open_walk_in(None, cx);
        let locale = self.locale;
        let entry = move |cents: u32| {
            i18n::amount_field(locale, &format!("{}.{:02}", cents / 100, cents % 100))
        };
        let staff: Vec<(Uuid, String)> = self
            .staff
            .iter()
            .filter_map(|member| Some((member.id.parse().ok()?, member.display_name.clone())))
            .collect();
        let all_sales = self.counter_setup.permissions.all_sales;
        let Overlay::WalkIn(sale) = &mut self.overlay else {
            return;
        };
        let mut booked = Vec::new();
        for line in &receipt.lines {
            if line.extra {
                let item = match (line.service_id, line.product_id) {
                    (Some(id), _) => CatalogItem::Service(id),
                    (_, Some(id)) => CatalogItem::Product(id),
                    _ => CatalogItem::Custom(line.unit_amount_cents),
                };
                sale.lines.push(Line {
                    item,
                    name: line.description.clone(),
                    quantity: line.quantity,
                    limit: 1000,
                    catalog_price: (!matches!(item, CatalogItem::Custom(_)))
                        .then_some(line.unit_amount_cents),
                    price_review: None,
                    staff: line
                        .staff_id
                        .filter(|id| Some(*id) != receipt.staff_id)
                        .and_then(|id| staff.iter().find(|(member, _)| *member == id).cloned()),
                });
                continue;
            }
            let price = line.can_reprice().then(|| {
                let field = cx.new(|cx| {
                    let mut field = TextField::new("EUR", false, cx);
                    field.set_text(&entry(line.unit_amount_cents), cx);
                    field
                });
                sale._changed
                    .push(cx.observe(&field, |_, _, cx| cx.notify()));
                field
            });
            booked.push(BookedLine {
                id: line.id,
                service: line.service_id,
                name: line.description.clone(),
                quantity: line.quantity,
                charged: line.unit_amount_cents,
                minimum: line.minimum_unit_amount_cents,
                price_pending: line.price_pending,
                price,
            });
        }
        for (field, cents) in [
            (&sale.discount, receipt.manual_discount_cents),
            (&sale.tip, receipt.tip_cents),
        ] {
            if cents > 0 {
                field.update(cx, |field, cx| field.set_text(&entry(cents), cx));
            }
        }
        sale.can_assign_staff = all_sales;
        sale.revision = Some(Revision {
            receipt,
            booked,
            previous,
            pending: None,
        });
        cx.notify();
    }

    pub(super) fn submit_revision(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let Overlay::WalkIn(sale) = &mut self.overlay else {
            return;
        };
        if sale.submitting {
            return;
        }
        let built = sale.build_revision(cx);
        let Some(revision) = &mut sale.revision else {
            return;
        };
        let Some(change) = revision.pending.clone().or(built) else {
            return;
        };
        let key = change.idempotency_key;
        let receipt = revision.receipt.clone();
        revision.pending = Some(change.clone());
        sale.submitting = true;
        sale.error = None;
        let commerce = self
            .svc
            .store
            .live_view_revision("commerce")
            .unwrap_or_default();
        let session = self.svc.session.clone();
        let locale = self.locale;
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.revise_checkout(&receipt, &change) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) || root.svc.current_session().is_none()
                {
                    return;
                }
                let unconfirmed = root.t(Key::ReviseUnconfirmed);
                let Overlay::WalkIn(sale) = &mut root.overlay else {
                    return;
                };
                let Some(revision) = sale.revision.as_mut().filter(|revision| {
                    revision
                        .pending
                        .as_ref()
                        .is_some_and(|pending| pending.idempotency_key == key)
                }) else {
                    return;
                };
                sale.submitting = false;
                match result {
                    Ok(receipt) => {
                        root.leave_revision(cx);
                        if let Some(review) = root.checkout_review_mut() {
                            *review = checkout::CheckoutReview::from_receipt(receipt, commerce, cx);
                        }
                        root.svc.wake(Wake::Manual);
                    }
                    // A change that did go through is answered again by its key, so a refusal
                    // means nothing was changed.
                    Err(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    ) => {
                        revision.pending = None;
                        sale.error = Some(sob_core::server_text::reason(locale, &message));
                    }
                    Err(_) => sale.error = Some(unconfirmed.to_owned()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(in crate::root) fn leave_revision(&mut self, cx: &mut Context<Self>) {
        if let Overlay::WalkIn(sale) = &mut self.overlay
            && let Some(previous) = sale.take_previous()
        {
            self.overlay = previous;
            cx.notify();
        }
    }

    pub(super) fn render_booked(&self, revision: &Revision, cx: &mut Context<Self>) -> gpui::Div {
        let money = |cents: u32| self.amount_label(i64::from(cents), "EUR");
        let editable = !revision.pending();
        div()
            .debug_selector(|| "revise-booked".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_base()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::ReviseBooked)),
            )
            .children(revision.booked.iter().map(|line| {
                let name = if line.quantity > 1 {
                    format!("{} × {}", line.quantity, line.name)
                } else {
                    line.name.clone()
                };
                let low = line.price.as_ref().is_some_and(|field| {
                    parse_reviewed_amount(field.read(cx).text())
                        .is_some_and(|cents| cents < line.minimum)
                });
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_3()
                            .child(div().flex_1().min_w_0().child(name))
                            .child(match line.price.as_ref().filter(|_| editable) {
                                Some(field) => div().w(px(120.)).flex_none().child(field.clone()),
                                None if line.price_pending => div()
                                    .text_color(theme::muted())
                                    .child(self.t(Key::CheckoutFinalPrices)),
                                None => div().child(money(line.cents(cx).unwrap_or(line.charged))),
                            }),
                    )
                    .when(low, |view| {
                        view.child(div().text_sm().text_color(theme::conflict_fg()).child(
                            i18n::fill(
                                self.t(Key::RevisePriceMinimum),
                                &[("amount", &money(line.minimum))],
                            ),
                        ))
                    })
            }))
            .when(
                editable && revision.booked.iter().any(|line| line.price.is_some()),
                |view| {
                    view.child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(self.t(Key::RevisePriceHelp)),
                    )
                },
            )
            .when(revision.price_pending(), |view| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::RevisePending)),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn receipt(minimum: u32, extra: serde_json::Value) -> (AppointmentCheckout, Uuid) {
        let booked = Uuid::now_v7();
        let receipt = serde_json::from_value(json!({
            "id": Uuid::now_v7(), "appointmentId": Uuid::now_v7(), "currency": "EUR",
            "status": "open", "totalCents": 4500, "discountCents": 500,
            "manualDiscountCents": 500, "tipCents": 200, "paidCents": 0, "balanceCents": 4500,
            "lines": [
                {"id": booked, "kind": "service", "serviceId": Uuid::now_v7(),
                 "description": "Corte", "quantity": 1, "unitAmountCents": 3000,
                 "minimumUnitAmountCents": minimum},
                extra
            ],
            "payments": []
        }))
        .unwrap();
        (receipt, booked)
    }

    #[gpui::test]
    async fn an_unpaid_receipt_changes_booked_prices_and_keeps_its_extras(
        cx: &mut gpui::TestAppContext,
    ) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(860.)));
        let product = Uuid::now_v7();
        let (receipt, booked) = receipt(
            2000,
            json!({"id": Uuid::now_v7(), "kind": "product", "productId": product, "extra": true,
                "description": "Champú", "quantity": 1, "unitAmountCents": 1800}),
        );
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            root.status.connectivity = Connectivity::Online;
            root.overlay =
                Overlay::WalkInReceipt(checkout::CheckoutReview::from_receipt(receipt, 0, cx));
            cx.notify();
        });
        cx.run_until_parked();
        let open = cx.debug_bounds("revise-receipt").unwrap();
        cx.simulate_click(open.center(), Default::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("revise-booked").is_some());
        assert!(cx.debug_bounds("save-revision").is_some());

        root.update(cx, |root, cx| {
            let Overlay::WalkIn(sale) = &root.overlay else {
                panic!("the change did not open")
            };
            assert_eq!(sale.total(cx), Some(4500));
            let untouched = serde_json::to_value(sale.build_revision(cx).unwrap()).unwrap();
            assert!(untouched.get("booked").is_none());
            assert_eq!(untouched["discountCents"], 500);
            assert_eq!(untouched["tipCents"], 200);
            assert_eq!(untouched["lines"][0]["productId"], product.to_string());

            let price = sale.revision.as_ref().unwrap().booked[0]
                .price
                .clone()
                .unwrap();
            price.update(cx, |field, cx| field.set_text("19,99", cx));
            assert!(sale.build_revision(cx).is_none(), "below the minimum");
            price.update(cx, |field, cx| field.set_text("25", cx));
            assert_eq!(sale.total(cx), Some(4000));
            let changed = serde_json::to_value(sale.build_revision(cx).unwrap()).unwrap();
            assert_eq!(
                changed["booked"],
                json!([{"id": booked, "unitAmountCents": 2500}])
            );
            root.dismiss_overlay(cx);
            assert!(
                matches!(root.overlay, Overlay::WalkInReceipt(_)),
                "going back returns to the receipt"
            );
        });
    }

    #[gpui::test]
    async fn a_receipt_with_a_payment_cannot_be_changed(cx: &mut gpui::TestAppContext) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                let paid = serde_json::from_value(json!({
                    "id": Uuid::now_v7(), "appointmentId": Uuid::now_v7(), "currency": "EUR",
                    "status": "open", "totalCents": 3000, "discountCents": 0, "paidCents": 1000,
                    "balanceCents": 2000, "payments": [{"status": "succeeded"}]
                }))
                .unwrap();
                root.open_revision(Arc::new(paid), cx);
                assert!(!matches!(root.overlay, Overlay::WalkIn(_)));
            })
            .unwrap();
    }

    #[gpui::test]
    async fn a_percentage_and_an_extra_follow_the_booked_services(cx: &mut gpui::TestAppContext) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                let (receipt, _) = receipt(
                    0,
                    json!({"id": Uuid::now_v7(), "kind": "custom", "extra": true,
                        "description": "Peine", "quantity": 2, "unitAmountCents": 500}),
                );
                let base = receipt.lines[0].service_id.unwrap();
                root.open_revision(Arc::new(receipt), cx);
                let Overlay::WalkIn(sale) = &mut root.overlay else {
                    panic!("the change did not open")
                };
                // 30 € booked and 10 € of extras.
                sale.discount_percent = true;
                let discount = sale.discount.clone();
                for (typed, expected) in [
                    ("15", Some(600)),
                    ("12,5 %", Some(500)),
                    ("100", Some(4000)),
                    ("101", None),
                ] {
                    discount.update(cx, |field, cx| field.set_text(typed, cx));
                    assert_eq!(sale.discount_cents(cx), expected, "{typed}");
                }
                sale.discount_percent = false;
                discount.update(cx, |field, cx| field.set_text("40,01", cx));
                assert!(sale.build_revision(cx).is_none(), "more than the total");
                discount.update(cx, |field, cx| field.set_text("", cx));

                let (fits, other) = (Uuid::now_v7(), Uuid::now_v7());
                let addon = |allowed: Uuid| ServiceOption::Addon {
                    allowed_service_ids: [allowed.to_string()].into(),
                };
                sale.options = [(fits, addon(base)), (other, addon(Uuid::now_v7()))].into();
                sale.add(CatalogItem::Service(other), "Otro".into(), 10, Some(100));
                assert_eq!(sale.lines.len(), 1, "it goes with a service not booked");
                sale.add(CatalogItem::Service(fits), "Extra".into(), 10, Some(100));
                assert_eq!(sale.lines.len(), 2);
                assert!(sale.build_revision(cx).is_some());
            })
            .unwrap();
    }
}
