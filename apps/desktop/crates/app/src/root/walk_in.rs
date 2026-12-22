use super::*;
use sob_core::billing::{
    CatalogPriceReview, SaleCatalogKind, SaleItem, WalkInSale, WalkInSaleError,
    parse_reviewed_amount,
};
use sob_core::inventory::{ProductPage, ProductQuery};
use sob_core::model::{CatalogPrice, ServiceOption};
use sob_core::sync::TransportError;
use std::collections::BTreeMap;
use uuid::Uuid;

mod revise;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CatalogTab {
    Services,
    Products,
    Clients,
    Staff,
    Custom,
}

#[derive(Clone, Copy)]
enum CatalogItem {
    Service(Uuid),
    Product(Uuid),
    Custom(u32),
}

struct Line {
    item: CatalogItem,
    name: String,
    quantity: u32,
    limit: u32,
    catalog_price: Option<u32>,
    price_review: Option<CatalogPriceReview>,
    /// Professional credited with this line; none credits the sale's seller.
    staff: Option<(Uuid, String)>,
}

pub(super) struct SaleDesk {
    tab: CatalogTab,
    search: Entity<TextField>,
    discount: Entity<TextField>,
    /// The discount is a percentage of what is charged instead of an amount.
    discount_percent: bool,
    /// What each catalogue variant and extra goes with, to refuse an extra on its own.
    options: BTreeMap<Uuid, ServiceOption>,
    tip: Entity<TextField>,
    description: Entity<TextField>,
    amount: Entity<TextField>,
    sale_price: Entity<TextField>,
    price_reason: Entity<TextField>,
    price_line: Option<usize>,
    price_base: Option<u32>,
    price_reload: Option<Arc<()>>,
    _changed: Vec<Subscription>,
    lines: Vec<Line>,
    client: Option<(Uuid, String)>,
    staff: Option<(Uuid, String)>,
    use_client_discount: bool,
    can_assign_staff: bool,
    /// The cart line whose professional picker is open.
    staff_line: Option<usize>,
    /// Off when the salon turned tips off: the field is hidden and the tip is zero.
    tips_enabled: bool,
    access_request: Arc<()>,
    products: Option<ProductPage>,
    product_query: ProductQuery,
    loading_products: Option<Arc<()>>,
    product_error: bool,
    pending: Option<WalkInSale>,
    /// Set when this changes the receipt of an appointment instead of creating one.
    revision: Option<revise::Revision>,
    submitting: bool,
    error: Option<String>,
}

impl SaleDesk {
    pub(super) fn can_dismiss(&self) -> bool {
        !self.frozen()
    }

    /// A request was sent and its content cannot change until it is answered.
    fn frozen(&self) -> bool {
        self.pending.is_some()
            || self
                .revision
                .as_ref()
                .is_some_and(revise::Revision::pending)
    }

    fn adjustments(&self, cx: &App) -> Option<(u32, u32)> {
        let nothing_to_charge = match &self.revision {
            Some(revision) => !revision.is_valid(cx),
            None => self.lines.is_empty(),
        };
        if nothing_to_charge || self.price_line.is_some() || !self.extras_fit() {
            return None;
        }
        let amount = |value: &Entity<TextField>| {
            let text = value.read(cx).text().trim();
            if text.is_empty() {
                Some(0)
            } else {
                parse_reviewed_amount(text)
            }
        };
        let discount = if self.use_client_discount || !self.allows_discount() {
            0
        } else {
            self.discount_cents(cx)?
        };
        let tip = if self.tips_enabled {
            amount(&self.tip)?
        } else {
            0
        };
        Some((discount, tip))
    }

    /// What the lines come to before discount and tip, once every price is known here.
    fn subtotal(&self, cx: &App) -> Option<i64> {
        let lines: Option<i64> = self
            .lines
            .iter()
            .map(|line| {
                let unit = line
                    .price_review
                    .as_ref()
                    .map(|review| review.unit_amount_cents)
                    .or(line.unit_price())?;
                Some(i64::from(unit) * i64::from(line.quantity))
            })
            .sum();
        let booked = match &self.revision {
            Some(revision) => revision.booked_total(cx)?,
            None => 0,
        };
        Some(booked + lines?)
    }

    /// The discount as typed, in cents; none when it is not valid or is more than the sale.
    fn discount_cents(&self, cx: &App) -> Option<u32> {
        let text = self.discount.read(cx).text().trim();
        if text.is_empty() {
            return Some(0);
        }
        let subtotal = self.subtotal(cx);
        let cents = if self.discount_percent {
            let typed = parse_reviewed_amount(text.trim_end_matches(['%', ' ', '\u{a0}']))?;
            // `15` reads as 1500 hundredths of a percent.
            if typed > 10_000 {
                return None;
            }
            u32::try_from((subtotal? * i64::from(typed) + 5_000) / 10_000).ok()?
        } else {
            parse_reviewed_amount(text)?
        };
        subtotal
            .is_none_or(|subtotal| i64::from(cents) <= subtotal)
            .then_some(cents)
    }

    /// The services of the ticket, booked or added now.
    fn ticket_services(&self) -> Vec<Uuid> {
        let added = self.lines.iter().filter_map(|line| match line.item {
            CatalogItem::Service(id) => Some(id),
            _ => None,
        });
        match &self.revision {
            Some(revision) => added.chain(revision.services()).collect(),
            None => added.collect(),
        }
    }

    /// An extra goes with one of the services it was set up for; anything else always fits.
    fn service_fits(&self, id: Uuid) -> bool {
        let Some(ServiceOption::Addon {
            allowed_service_ids,
        }) = self.options.get(&id)
        else {
            return true;
        };
        self.ticket_services()
            .iter()
            .any(|base| match self.options.get(base) {
                Some(ServiceOption::Addon { .. }) => false,
                Some(ServiceOption::Variant {
                    parent_service_id, ..
                }) => {
                    allowed_service_ids.contains(&base.to_string())
                        || allowed_service_ids.contains(parent_service_id)
                }
                None => allowed_service_ids.contains(&base.to_string()),
            })
    }

    fn line_fits(&self, line: &Line) -> bool {
        !matches!(line.item, CatalogItem::Service(id) if !self.service_fits(id))
    }

    fn extras_fit(&self) -> bool {
        self.lines.iter().all(|line| self.line_fits(line))
    }

    /// A discount needs every price: the server refuses it while one is still open.
    fn allows_discount(&self) -> bool {
        self.revision
            .as_ref()
            .is_none_or(|revision| !revision.price_pending())
    }

    fn build_sale(&self, cx: &App) -> Option<WalkInSale> {
        let (discount_cents, tip_cents) = self.adjustments(cx)?;
        Some(WalkInSale {
            idempotency_key: Uuid::now_v7(),
            lines: self.items(),
            client_id: self.client.as_ref().map(|(id, _)| *id),
            staff_id: self.staff.as_ref().map(|(id, _)| *id),
            use_client_discount: self.use_client_discount.then_some(true),
            discount_cents,
            tip_cents,
        })
    }

    fn items(&self) -> Vec<SaleItem> {
        self.lines
            .iter()
            .map(|line| match line.item {
                CatalogItem::Service(service_id) => SaleItem::Service {
                    service_id,
                    quantity: line.quantity,
                    catalog_price_review: line.price_review.clone(),
                    staff_id: line.staff_id(),
                },
                CatalogItem::Product(product_id) => SaleItem::Product {
                    product_id,
                    quantity: line.quantity,
                    catalog_price_review: line.price_review.clone(),
                    staff_id: line.staff_id(),
                },
                CatalogItem::Custom(unit_amount_cents) => SaleItem::Custom {
                    description: line.name.clone(),
                    unit_amount_cents,
                    quantity: line.quantity,
                    staff_id: line.staff_id(),
                },
            })
            .collect()
    }

    fn add(&mut self, item: CatalogItem, name: String, limit: u32, catalog_price: Option<u32>) {
        if self.frozen()
            || limit == 0
            || matches!(item, CatalogItem::Service(id) if !self.service_fits(id))
        {
            return;
        }
        let previous = self
            .lines
            .iter_mut()
            .find(|line| match (&line.item, &item) {
                (CatalogItem::Service(left), CatalogItem::Service(right))
                | (CatalogItem::Product(left), CatalogItem::Product(right)) => left == right,
                _ => false,
            });
        if let Some(line) = previous {
            line.quantity = (line.quantity + 1).min(limit);
            line.limit = limit;
        } else if self.lines.len() < 100 {
            self.lines.push(Line {
                item,
                name,
                quantity: 1,
                limit,
                catalog_price,
                price_review: None,
                staff: None,
            });
        }
        self.error = None;
    }

    fn edit_price(&mut self, index: usize, locale: i18n::Locale, cx: &mut App) {
        let Some(line) = self.lines.get(index) else {
            return;
        };
        let Some(catalog_price) = line.catalog_price else {
            return;
        };
        let amount = line
            .price_review
            .as_ref()
            .map_or(catalog_price, |r| r.unit_amount_cents);
        let reason = line.price_review.as_ref().map_or("", |r| r.reason.as_str());
        let amount = i18n::amount_field(locale, &format!("{}.{:02}", amount / 100, amount % 100));
        self.sale_price.update(cx, |field, cx| {
            field.set_text(&amount, cx);
        });
        self.price_reason
            .update(cx, |field, cx| field.set_text(reason, cx));
        self.price_line = Some(index);
        self.price_base = Some(catalog_price);
        self.price_reload = None;
    }

    fn reviewed_price(&self, cx: &App) -> Option<(usize, u32, Option<CatalogPriceReview>)> {
        if self.price_reload.is_some() {
            return None;
        }
        let index = self.price_line?;
        let base = self.price_base?;
        let amount = parse_reviewed_amount(self.sale_price.read(cx).text())?;
        if amount == base {
            return Some((index, base, None));
        }
        let reason = self.price_reason.read(cx).text().trim();
        if !(3..=200).contains(&reason.encode_utf16().count()) {
            return None;
        }
        Some((
            index,
            base,
            Some(CatalogPriceReview {
                expected_unit_amount_cents: base,
                unit_amount_cents: amount,
                reason: reason.to_owned(),
            }),
        ))
    }

    /// What the sale comes to, once every price is known here. A client's own
    /// discount is worked out by the server, so there is no total with it.
    fn total(&self, cx: &App) -> Option<i64> {
        let (discount, tip) = self.adjustments(cx)?;
        if self.use_client_discount {
            return None;
        }
        Some(self.subtotal(cx)? - i64::from(discount) + i64::from(tip)).filter(|cents| *cents >= 0)
    }

    fn step_quantity(&mut self, index: usize, step: i32) {
        if self.frozen() || self.price_line.is_some() {
            return;
        }
        let Some(line) = self.lines.get_mut(index) else {
            return;
        };
        line.quantity = line.quantity.saturating_add_signed(step).min(line.limit);
        if line.quantity == 0 {
            self.lines.remove(index);
            self.staff_line = None;
        }
    }

    /// Credits one cart line to a professional, or back to the seller with none.
    fn set_line_staff(&mut self, index: usize, staff: Option<(Uuid, String)>) {
        if self.frozen() || !self.can_assign_staff {
            return;
        }
        if let Some(line) = self.lines.get_mut(index) {
            line.staff = staff;
        }
        self.staff_line = None;
    }
}

impl Line {
    /// The unit price known on this computer, if there is one.
    fn unit_price(&self) -> Option<u32> {
        match self.item {
            CatalogItem::Custom(cents) => Some(cents),
            _ => self.catalog_price,
        }
    }

    fn staff_id(&self) -> Option<Uuid> {
        self.staff.as_ref().map(|(id, _)| *id)
    }
}

impl Root {
    pub(super) fn open_walk_in(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        let search = cx.new(|cx| TextField::new(self.t(Key::SaleSearch), false, cx));
        // Staff start a sale by typing what was sold, so the search is ready for input.
        if let Some(window) = window {
            search.read(cx).handle().focus(window, cx);
        }
        let zero = self.amount_label(0, "EUR");
        let discount = cx.new(|cx| TextField::new(zero.clone(), false, cx));
        let tip = cx.new(|cx| TextField::new(zero, false, cx));
        let description = cx.new(|cx| TextField::new(self.t(Key::SaleItemDescription), false, cx));
        let amount = cx.new(|cx| TextField::new("EUR", false, cx));
        let sale_price = cx.new(|cx| TextField::new(self.t(Key::SaleUnitPrice), false, cx));
        let price_reason = cx.new(|cx| TextField::new(self.t(Key::SalePriceReason), false, cx));
        let mut changed: Vec<_> = [
            &search,
            &discount,
            &tip,
            &description,
            &amount,
            &sale_price,
            &price_reason,
        ]
        .into_iter()
        .map(|field| cx.observe(field, |_, _, cx| cx.notify()))
        .collect();
        changed.push(cx.subscribe(&search, |root, _, event, cx| {
            if matches!(event, FieldEvent::Submit)
                && matches!(&root.overlay, Overlay::WalkIn(sale) if sale.tab == CatalogTab::Products)
                && root.status.connectivity == Connectivity::Online
            {
                root.search_sale_products(1, cx);
            }
        }));
        let access_request = Arc::new(());
        self.overlay = Overlay::WalkIn(Box::new(SaleDesk {
            tab: CatalogTab::Services,
            search,
            discount,
            discount_percent: false,
            options: self
                .services
                .iter()
                .filter_map(|service| Some((service.id.parse().ok()?, service.catalog.clone()?)))
                .collect(),
            tip,
            description,
            amount,
            sale_price,
            price_reason,
            price_line: None,
            price_base: None,
            price_reload: None,
            _changed: changed,
            lines: vec![],
            client: None,
            staff: None,
            use_client_discount: false,
            can_assign_staff: false,
            staff_line: None,
            tips_enabled: self.counter_setup.tips_enabled,
            access_request: access_request.clone(),
            products: None,
            loading_products: None,
            product_query: ProductQuery::default(),
            product_error: false,
            pending: None,
            revision: None,
            submitting: false,
            error: None,
        }));
        cx.notify();
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let allowed = cx
                .background_executor()
                .spawn(async move { transport.counter_setup() })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let setup = allowed.ok();
                let allowed = setup
                    .as_ref()
                    .is_some_and(|setup| setup.permissions.all_sales);
                if let Some(setup) = setup {
                    root.apply_counter_setup(setup, cx);
                }
                let tips_enabled = root.counter_setup.tips_enabled;
                if let Overlay::WalkIn(sale) = &mut root.overlay
                    && Arc::ptr_eq(&sale.access_request, &access_request)
                {
                    sale.can_assign_staff = allowed;
                    sale.tips_enabled = tips_enabled;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Opens a new sale with one unit of the product already in the cart, as Booksy's
    /// "Sell" on the product detail does.
    pub(super) fn sell_product(
        &mut self,
        product: &sob_core::inventory::Product,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        let limit = product
            .sellable_available
            .unwrap_or(product.available)
            .min(1000);
        if !product.active || product.currency != "EUR" || limit == 0 {
            return;
        }
        self.open_walk_in(window, cx);
        if let Overlay::WalkIn(sale) = &mut self.overlay {
            sale.tab = CatalogTab::Products;
            sale.add(
                CatalogItem::Product(product.id),
                product.name.clone(),
                limit,
                u32::try_from(product.price_cents).ok(),
            );
        }
        cx.notify();
    }

    fn search_sale_products(&mut self, page: u32, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let Overlay::WalkIn(sale) = &mut self.overlay else {
            return;
        };
        let query = if page == 1 {
            let Some(query) = ProductQuery::new(sale.search.read(cx).text(), false) else {
                sale.product_error = true;
                cx.notify();
                return;
            };
            query
        } else {
            sale.product_query.clone()
        };
        sale.product_query = query.clone();
        let request = Arc::new(());
        sale.loading_products = Some(request.clone());
        sale.product_error = false;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.products_for_sale(&query, page) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Overlay::WalkIn(sale) = &mut root.overlay else {
                    return;
                };
                if !sale
                    .loading_products
                    .as_ref()
                    .is_some_and(|active| Arc::ptr_eq(active, &request))
                {
                    return;
                }
                sale.loading_products = None;
                sale.product_error = result.is_err();
                sale.products = result.ok();
                cx.notify();
            });
        })
        .detach();
    }

    fn submit_walk_in(&mut self, cx: &mut Context<Self>) {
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
        let retrying = sale.pending.is_some();
        let Some(draft) = sale.pending.clone().or_else(|| sale.build_sale(cx)) else {
            return;
        };
        let key = draft.idempotency_key;
        sale.pending = Some(draft.clone());
        sale.submitting = true;
        sale.error = None;
        let revision = self
            .svc
            .store
            .live_view_revision("commerce")
            .unwrap_or_default();
        let session = self.svc.session.clone();
        cx.notify();
        let locale = self.locale;
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.create_walk_in_sale(&draft) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) || root.svc.current_session().is_none()
                {
                    return;
                }
                let fallback = root.t(Key::SaleUnconfirmed);
                let price_changed = root.t(Key::SalePriceChanged);
                let rate_limited = root.t(Key::FormRateLimited);
                let sign_in_again = root.t(Key::SaleSignInAgain);
                let Overlay::WalkIn(sale) = &mut root.overlay else {
                    return;
                };
                if !sale
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.idempotency_key == key)
                {
                    return;
                }
                sale.submitting = false;
                match result {
                    Ok(receipt) => {
                        root.overlay = Overlay::WalkInReceipt(
                            checkout::CheckoutReview::from_receipt(receipt, revision, cx),
                        );
                        root.svc.wake(Wake::Manual);
                    }
                    Err(WalkInSaleError::PriceChanged) => {
                        sale.pending = None;
                        sale.error = Some(price_changed.to_owned());
                    }
                    Err(WalkInSaleError::Transport(
                        error @ (TransportError::RateLimited(_) | TransportError::Unauthorized),
                    )) if !retrying => {
                        sale.pending = None;
                        sale.error = Some(if matches!(error, TransportError::Unauthorized) {
                            sign_in_again.to_owned()
                        } else {
                            rate_limited.to_owned()
                        });
                    }
                    Err(WalkInSaleError::Transport(
                        TransportError::BadRequest(message) | TransportError::Forbidden(message),
                    )) if !retrying => {
                        sale.pending = None;
                        sale.error = Some(sob_core::server_text::reason(locale, &message));
                    }
                    Err(_) => sale.error = Some(fallback.to_owned()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_walk_in(
        &self,
        sale: &SaleDesk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let online = self.status.connectivity == Connectivity::Online;
        let controls = div().flex().flex_wrap().gap_2().children(
            [
                (CatalogTab::Services, Key::SaleServices),
                (CatalogTab::Products, Key::SaleProducts),
                (CatalogTab::Clients, Key::ClientDirectory),
                (CatalogTab::Staff, Key::Staff),
                (CatalogTab::Custom, Key::SaleCustomItem),
            ]
            .into_iter()
            .enumerate()
            .filter(|(_, (tab, _))| match tab {
                CatalogTab::Clients => self.directory_enabled() && !sale.is_revision(),
                CatalogTab::Staff => sale.can_assign_staff && !sale.is_revision(),
                _ => true,
            })
            .map(|(index, (tab, label))| {
                self.chip(
                    ("sale-tab", index),
                    self.t(label),
                    sale.tab == tab,
                    cx.listener(move |root, _, _, cx| {
                        let Overlay::WalkIn(sale) = &mut root.overlay else {
                            return;
                        };
                        if sale.frozen() {
                            return;
                        }
                        sale.tab = tab;
                        sale.search.update(cx, |field, cx| field.set_text("", cx));
                        if tab == CatalogTab::Products
                            && sale.products.is_none()
                            && root.status.connectivity == Connectivity::Online
                        {
                            root.search_sale_products(1, cx);
                        }
                        cx.notify();
                    }),
                )
            }),
        );
        let mut editor = div().flex().flex_col().gap_2();
        if !sale.frozen() {
            editor = editor.child(controls);
            if sale.tab != CatalogTab::Custom {
                editor = editor.child(sale.search.clone());
            }
            editor = editor.child(self.render_sale_choices(sale, online, cx));
        }
        let receipt = div()
            .flex()
            .flex_col()
            .gap_2()
            .when(!sale.lines.is_empty() || !sale.is_revision(), |view| {
                view.child(
                    div()
                        .text_base()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::SaleCart)),
                )
            })
            .when_some(sale.client.as_ref(), |view, (_, label)| {
                view.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(label.clone())
                        .when(sale.pending.is_none(), |view| {
                            view.child(self.button(
                                "sale-remove-client",
                                self.t(Key::SaleRemove),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| {
                                    if let Overlay::WalkIn(sale) = &mut root.overlay {
                                        sale.client = None;
                                        sale.use_client_discount = false;
                                        cx.notify();
                                    }
                                }),
                            ))
                        }),
                )
            })
            .when_some(sale.staff.as_ref(), |view, (_, name)| {
                view.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(format!("{} · {name}", self.t(Key::Staff)))
                        .when(sale.pending.is_none(), |view| {
                            view.child(self.button(
                                "sale-remove-staff",
                                self.t(Key::SaleRemove),
                                Kind::Ghost,
                                cx.listener(|root, _, _, cx| {
                                    if let Overlay::WalkIn(sale) = &mut root.overlay {
                                        sale.staff = None;
                                        cx.notify();
                                    }
                                }),
                            ))
                        }),
                )
            })
            .children(sale.lines.iter().enumerate().map(|(index, line)| {
                let display_price = line
                    .price_review
                    .as_ref()
                    .map(|review| review.unit_amount_cents)
                    .or(line.unit_price());
                let row = div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(format!("{} × {}", line.quantity, line.name)),
                    )
                    .when(!sale.frozen() && sale.price_line.is_none(), |view| {
                        view.children(
                            [(-1, "−"), (1, "+")]
                                .into_iter()
                                .filter(|(step, _)| *step < 0 || line.quantity < line.limit)
                                .map(|(step, label)| {
                                    self.button(
                                        (
                                            if step > 0 {
                                                "sale-increase"
                                            } else {
                                                "sale-decrease"
                                            },
                                            index,
                                        ),
                                        label,
                                        Kind::Ghost,
                                        cx.listener(move |root, _, _, cx| {
                                            if let Overlay::WalkIn(sale) = &mut root.overlay {
                                                sale.step_quantity(index, step);
                                                cx.notify();
                                            }
                                        }),
                                    )
                                }),
                        )
                    })
                    .when_some(display_price, |view, cents| {
                        view.child(
                            div()
                                .flex()
                                .flex_none()
                                .justify_end()
                                .min_w(px(80.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(self.amount_label(
                                    i64::from(cents) * i64::from(line.quantity),
                                    "EUR",
                                )),
                        )
                    });
                let options = div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(sale.can_assign_staff, |view| {
                        view.child(self.button(
                            ("sale-line-staff", index),
                            line.staff.as_ref().map_or_else(
                                || self.t(Key::SaleLineStaffDefault).to_owned(),
                                |(_, name)| name.clone(),
                            ),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                if let Overlay::WalkIn(sale) = &mut root.overlay
                                    && !sale.frozen()
                                {
                                    sale.staff_line = if sale.staff_line == Some(index) {
                                        None
                                    } else {
                                        Some(index)
                                    };
                                    cx.notify();
                                }
                            }),
                        ))
                    })
                    // An appointment receipt takes catalogue items at their price.
                    .when(
                        line.catalog_price.is_some() && !sale.is_revision(),
                        |view| {
                            view.child(self.button(
                                ("sale-edit-catalog-price", index),
                                self.t(Key::SaleChangePrice),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    if let Overlay::WalkIn(sale) = &mut root.overlay
                                        && sale.pending.is_none()
                                    {
                                        sale.edit_price(index, root.locale, cx);
                                        cx.notify();
                                    }
                                }),
                            ))
                        },
                    );
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .py_2()
                    .border_t_1()
                    .border_color(theme::line_soft())
                    .child(row)
                    .when(!sale.line_fits(line), |view| {
                        view.child(
                            div()
                                .text_sm()
                                .text_color(theme::conflict_fg())
                                .child(self.t(Key::SaleExtraNeedsService)),
                        )
                    })
                    .when(!sale.frozen() && sale.price_line.is_none(), |view| {
                        view.child(options)
                    })
                    .when(sale.price_line == Some(index), |view| {
                        view.child(self.render_price_editor(sale, cx))
                    })
                    .when(
                        sale.staff_line == Some(index) && sale.can_assign_staff && !sale.frozen(),
                        |view| view.child(self.render_line_staff_picker(index, line, cx)),
                    )
            }))
            .when(
                !sale.frozen() && (!sale.lines.is_empty() || sale.is_revision()),
                |view| {
                    view.when(sale.client.is_some(), |view| {
                        view.child(self.chip(
                            "sale-client-discount",
                            self.t(Key::SaleClientDiscount),
                            sale.use_client_discount,
                            cx.listener(|root, _, _, cx| {
                                if let Overlay::WalkIn(sale) = &mut root.overlay
                                    && sale.client.is_some()
                                    && sale.pending.is_none()
                                {
                                    sale.use_client_discount = !sale.use_client_discount;
                                    cx.notify();
                                }
                            }),
                        ))
                    })
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .when(!sale.use_client_discount && sale.allows_discount(), |row| {
                                row.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap_1()
                                        .child(self.label(Key::CheckoutDiscount))
                                        .child(self.render_discount(sale, cx))
                                        .flex_1()
                                        .min_w_0(),
                                )
                            })
                            .when(sale.tips_enabled, |row| {
                                row.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap_1()
                                        .child(self.label(Key::SaleTip))
                                        .child(sale.tip.clone())
                                        .flex_1()
                                        .min_w_0(),
                                )
                            }),
                    )
                },
            );
        let content = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child(self.t(
                if sale.is_revision() {
                    Key::ReviseReceipt
                } else {
                    Key::WalkInSale
                },
            )))
            .child(
                div()
                    .id("walk-in-scroll")
                    .overflow_y_scroll()
                    .max_h((viewport.height - px(170.)).max(px(105.)))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_4()
                            .when_some(sale.revision.as_ref(), |view, revision| {
                                view.child(self.render_booked(revision, cx))
                            })
                            .child(editor)
                            .when(
                                !sale.lines.is_empty()
                                    || sale.client.is_some()
                                    || sale.staff.is_some()
                                    || sale.is_revision(),
                                |view| view.child(receipt),
                            ),
                    ),
            )
            // Always in view: it is what is about to be charged.
            .when_some(sale.total(cx).filter(|_| !sale.frozen()), |view, cents| {
                view.child(
                    div()
                        .flex()
                        .justify_between()
                        .pt_2()
                        .text_lg()
                        .font_weight(FontWeight::SEMIBOLD)
                        .debug_selector(|| "sale-total".to_owned())
                        .child(self.t(if sale.is_revision() {
                            Key::ReviseNewTotal
                        } else {
                            Key::SaleTotal
                        }))
                        .child(self.amount_label(cents, "EUR")),
                )
            })
            .when(!online, |view| view.child(self.t(Key::CheckoutOffline)))
            .when(sale.submitting, |view| {
                view.child(self.t(Key::CheckoutLoading))
            })
            .when_some(sale.error.as_ref(), |view, error| {
                view.child(div().text_color(theme::conflict_fg()).child(error.clone()))
            })
            .when(
                sale.is_revision() && !sale.frozen() && sale.adjustments(cx).is_none(),
                |view| {
                    view.child(
                        div()
                            .text_sm()
                            .text_color(theme::conflict_fg())
                            .child(self.t(Key::ReviseInvalid)),
                    )
                },
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_end()
                    .gap_2()
                    .when(sale.can_dismiss(), |view| {
                        view.child(self.button(
                            "close-walk-in",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
                        ))
                    })
                    .when(
                        online
                            && !sale.submitting
                            && (sale.frozen() || sale.adjustments(cx).is_some()),
                        |view| {
                            if sale.is_revision() {
                                return view.child(
                                    self.button(
                                        "save-revision",
                                        self.t(if sale.frozen() {
                                            Key::ReviseRetry
                                        } else {
                                            Key::ReviseSave
                                        }),
                                        Kind::Primary,
                                        cx.listener(|root, _, _, cx| root.submit_revision(cx)),
                                    )
                                    .debug_selector(|| "save-revision".to_owned()),
                                );
                            }
                            view.child(self.button(
                                "create-walk-in-receipt",
                                self.t(if sale.pending.is_some() {
                                    Key::SaleRetry
                                } else {
                                    Key::SaleCreateReceipt
                                }),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.submit_walk_in(cx)),
                            ))
                        },
                    ),
            );
        self.modal_with_height(
            content,
            (viewport.width - px(32.)).max(px(240.)).min(px(680.)),
            (viewport.height - px(24.)).max(px(180.)),
            None,
        )
    }

    fn reload_walk_in_price(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.svc.transport() else {
            return;
        };
        let Overlay::WalkIn(sale) = &mut self.overlay else {
            return;
        };
        let Some(line) = sale.price_line.and_then(|index| sale.lines.get(index)) else {
            return;
        };
        let (kind, id) = match line.item {
            CatalogItem::Service(id) => (SaleCatalogKind::Service, id),
            CatalogItem::Product(id) => (SaleCatalogKind::Product, id),
            CatalogItem::Custom(_) => return,
        };
        let request = Arc::new(());
        sale.price_reload = Some(request.clone());
        cx.notify();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.walk_in_catalog_price(kind, id) })
                .await;
            let _ = root.update(cx, |root, cx| {
                let unavailable = root.t(Key::SalePriceUnavailable);
                let Overlay::WalkIn(sale) = &mut root.overlay else {
                    return;
                };
                if !sale
                    .price_reload
                    .as_ref()
                    .is_some_and(|active| Arc::ptr_eq(active, &request))
                {
                    return;
                }
                sale.price_reload = None;
                match result {
                    Ok(price) => {
                        sale.price_base = Some(price);
                        sale.error = None;
                    }
                    Err(_) => {
                        sale.price_base = None;
                        sale.error = Some(unavailable.to_owned());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The discount in euros or as a percentage, with what it comes to.
    fn render_discount(&self, sale: &SaleDesk, cx: &mut Context<Self>) -> gpui::Div {
        let units = [("€", false), ("%", true)].map(|(label, percent)| {
            self.chip(
                ("sale-discount-unit", usize::from(percent)),
                label,
                sale.discount_percent == percent,
                cx.listener(move |root, _, _, cx| {
                    if let Overlay::WalkIn(sale) = &mut root.overlay
                        && !sale.frozen()
                    {
                        sale.discount_percent = percent;
                        cx.notify();
                    }
                }),
            )
            .debug_selector(move || format!("sale-discount-unit-{label}"))
        });
        let typed = !sale.discount.read(cx).text().trim().is_empty();
        let hint = match sale.discount_cents(cx) {
            _ if !typed => None,
            Some(cents) if sale.discount_percent => Some((
                i18n::fill(
                    self.t(Key::SaleDiscountPercent),
                    &[("amount", &self.amount_label(i64::from(cents), "EUR"))],
                ),
                false,
            )),
            Some(_) => None,
            None if sale.discount_percent && sale.subtotal(cx).is_none() => {
                Some((self.t(Key::SaleDiscountNeedsPrices).to_owned(), true))
            }
            None => Some((self.t(Key::SaleDiscountTooHigh).to_owned(), true)),
        };
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(div().flex_1().min_w_0().child(sale.discount.clone()))
                    .children(units),
            )
            .when_some(hint, |view, (text, wrong)| {
                view.child(
                    div()
                        .text_sm()
                        .text_color(if wrong {
                            theme::conflict_fg()
                        } else {
                            theme::muted()
                        })
                        .child(text),
                )
            })
    }

    /// Chips to credit one line to a professional, as the web POS does per line.
    fn render_line_staff_picker(
        &self,
        index: usize,
        line: &Line,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let current = line.staff_id();
        let mut chips = div().flex().flex_wrap().gap_2().child(self.chip(
            ("sale-line-staff-default", index),
            self.t(Key::SaleLineStaffDefault),
            current.is_none(),
            cx.listener(move |root, _, _, cx| {
                if let Overlay::WalkIn(sale) = &mut root.overlay {
                    sale.set_line_staff(index, None);
                    cx.notify();
                }
            }),
        ));
        for member in self.staff.iter().filter(|member| member.active) {
            let Ok(id) = Uuid::parse_str(&member.id) else {
                continue;
            };
            let name = member.display_name.clone();
            chips = chips.child(self.chip(
                SharedString::from(format!("sale-line-staff-{index}-{id}")),
                name.clone(),
                current == Some(id),
                cx.listener(move |root, _, _, cx| {
                    if let Overlay::WalkIn(sale) = &mut root.overlay {
                        sale.set_line_staff(index, Some((id, name.clone())));
                        cx.notify();
                    }
                }),
            ));
        }
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(self.label(Key::SaleLineStaff))
            .child(chips)
    }

    fn render_price_editor(&self, sale: &SaleDesk, cx: &mut Context<Self>) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when_some(sale.price_base, |view, cents| {
                view.child(format!(
                    "{} · {}",
                    self.t(Key::SaleCatalogPrice),
                    self.amount_label(i64::from(cents), "EUR")
                ))
            })
            .child(self.label(Key::SaleUnitPrice))
            .child(sale.sale_price.clone())
            .child(self.label(Key::SalePriceReason))
            .child(sale.price_reason.clone())
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(sale.reviewed_price(cx).is_some(), |view| {
                        view.child(self.button(
                            "sale-apply-catalog-price",
                            self.t(Key::SaleApplyPrice),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| {
                                if let Overlay::WalkIn(sale) = &mut root.overlay
                                    && let Some((index, base, review)) = sale.reviewed_price(cx)
                                {
                                    sale.lines[index].catalog_price = Some(base);
                                    sale.lines[index].price_review = review;
                                    sale.price_line = None;
                                    sale.error = None;
                                    cx.notify();
                                }
                            }),
                        ))
                    })
                    .when(sale.price_reload.is_none(), |view| {
                        view.child(self.button(
                            "sale-reload-catalog-price",
                            self.t(Key::SaleReloadPrice),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.reload_walk_in_price(cx)),
                        ))
                    })
                    .child(self.button(
                        "sale-cancel-catalog-price",
                        self.t(Key::Cancel),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| {
                            if let Overlay::WalkIn(sale) = &mut root.overlay {
                                sale.price_line = None;
                                sale.price_reload = None;
                                cx.notify();
                            }
                        }),
                    )),
            )
    }

    fn render_sale_choices(
        &self,
        sale: &SaleDesk,
        online: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let mut view = div().flex().flex_col();
        let needle = sale.search.read(cx).text().trim().to_lowercase();
        match sale.tab {
            CatalogTab::Services => {
                for service in self
                    .services
                    .iter()
                    .filter(|s| {
                        s.active && s.currency == "EUR" && s.name.to_lowercase().contains(&needle)
                    })
                    .take(12)
                {
                    let Ok(id) = Uuid::parse_str(&service.id) else {
                        continue;
                    };
                    let label = service.name.clone();
                    let price = (service.price_type.unwrap_or_default() == CatalogPrice::Fixed)
                        .then(|| u32::try_from(service.price_cents).ok())
                        .flatten();
                    let fits = sale.service_fits(id);
                    view = view
                        .child(
                            self.sale_choice(id, label, 1000, false, price, cx)
                                .when(!fits, |row| row.opacity(0.5).cursor_default()),
                        )
                        .when(!fits, |view| {
                            view.child(
                                div()
                                    .px_3()
                                    .pb_2()
                                    .text_sm()
                                    .text_color(theme::muted())
                                    .child(self.t(Key::SaleExtraNeedsService)),
                            )
                        });
                }
            }
            CatalogTab::Clients => {
                for (id, name) in self
                    .clients
                    .iter()
                    .filter(|(_, name)| name.to_lowercase().contains(&needle))
                    .take(12)
                {
                    let Ok(id) = Uuid::parse_str(id) else {
                        continue;
                    };
                    let label = name.clone();
                    view = view.child(super::shell::choice_row(
                        SharedString::from(format!("sale-client-{id}")),
                        name.clone(),
                        None,
                        cx.listener(move |root, _, _, cx| {
                            if let Overlay::WalkIn(sale) = &mut root.overlay
                                && sale.pending.is_none()
                            {
                                sale.client = Some((id, label.clone()));
                                sale.use_client_discount = false;
                                cx.notify();
                            }
                        }),
                    ));
                }
            }
            CatalogTab::Staff => {
                for member in self
                    .staff
                    .iter()
                    .filter(|member| {
                        member.active && member.display_name.to_lowercase().contains(&needle)
                    })
                    .take(12)
                {
                    let Ok(id) = Uuid::parse_str(&member.id) else {
                        continue;
                    };
                    let label = member.display_name.clone();
                    view = view.child(super::shell::choice_row(
                        SharedString::from(format!("sale-staff-{id}")),
                        label.clone(),
                        None,
                        cx.listener(move |root, _, _, cx| {
                            if let Overlay::WalkIn(sale) = &mut root.overlay
                                && sale.can_assign_staff
                                && sale.pending.is_none()
                            {
                                sale.staff = Some((id, label.clone()));
                                cx.notify();
                            }
                        }),
                    ));
                }
            }
            CatalogTab::Products => {
                if online {
                    view = view.child(self.button(
                        "sale-product-search",
                        self.t(Key::SaleSearch),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.search_sale_products(1, cx)),
                    ));
                }
                if sale.loading_products.is_some() {
                    return view.child(self.t(Key::CheckoutLoading));
                }
                if sale.product_error {
                    return view.child(self.t(Key::CheckoutUnavailable));
                }
                if let Some(page) = &sale.products {
                    for product in page.products.iter().filter(|p| {
                        p.sellable_available.unwrap_or(p.available) > 0 && p.currency == "EUR"
                    }) {
                        view = view.child(
                            self.sale_choice(
                                product.id,
                                product.name.clone(),
                                product
                                    .sellable_available
                                    .unwrap_or(product.available)
                                    .min(1000),
                                true,
                                u32::try_from(product.price_cents).ok(),
                                cx,
                            ),
                        );
                    }
                    let number = page.pagination.page;
                    let paging = div()
                        .flex()
                        .gap_2()
                        .when(online && number > 1, |view| {
                            view.child(self.button(
                                "sale-prev-products",
                                "<",
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.search_sale_products(number - 1, cx)
                                }),
                            ))
                        })
                        .when(online && page.pagination.has_next(), |view| {
                            view.child(self.button(
                                "sale-next-products",
                                ">",
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| {
                                    root.search_sale_products(number + 1, cx)
                                }),
                            ))
                        });
                    view = view.child(paging);
                }
            }
            CatalogTab::Custom => {
                view = view
                    .gap_2()
                    .child(sale.description.clone())
                    .child(sale.amount.clone());
                let label = sale.description.read(cx).text().trim().to_owned();
                if let Some(cents) = parse_reviewed_amount(sale.amount.read(cx).text())
                    && (1..=200).contains(&label.encode_utf16().count())
                {
                    view = view.child(self.button(
                        "sale-add-custom",
                        self.t(Key::SaleAddItem),
                        Kind::Ghost,
                        cx.listener(move |root, _, _, cx| {
                            if let Overlay::WalkIn(sale) = &mut root.overlay {
                                sale.add(CatalogItem::Custom(cents), label.clone(), 1000, None);
                                sale.description
                                    .update(cx, |field, cx| field.set_text("", cx));
                                sale.amount.update(cx, |field, cx| field.set_text("", cx));
                                cx.notify();
                            }
                        }),
                    ));
                }
            }
        }
        view
    }

    fn sale_choice(
        &self,
        id: Uuid,
        name: String,
        limit: u32,
        is_product: bool,
        catalog_price: Option<u32>,
        cx: &mut Context<Self>,
    ) -> Stateful<gpui::Div> {
        let kind = if is_product {
            "sale-product"
        } else {
            "sale-service"
        };
        super::shell::choice_row(
            SharedString::from(format!("{kind}-{id}")),
            name.clone(),
            catalog_price.map(|cents| self.amount_label(i64::from(cents), "EUR")),
            cx.listener(move |root, _, _, cx| {
                if let Overlay::WalkIn(sale) = &mut root.overlay {
                    let item = if is_product {
                        CatalogItem::Product(id)
                    } else {
                        CatalogItem::Service(id)
                    };
                    sale.add(item, name.clone(), limit, catalog_price);
                    cx.notify();
                }
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[gpui::test]
    async fn selling_from_the_product_detail_starts_a_sale_with_the_product(
        cx: &mut gpui::TestAppContext,
    ) {
        let (_dir, config) = crate::root::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            let product: sob_core::inventory::Product = serde_json::from_value(serde_json::json!({
                "id": Uuid::now_v7(), "name": "Repair shampoo", "sku": "SELL",
                "stockOnHand": 3, "stockReserved": 0, "available": 3, "unitLabel": "unit",
                "priceCents": 1500, "currency": "EUR", "active": true, "version": 1,
            }))
            .unwrap();
            root.sell_product(&product, None, cx);
            let Overlay::WalkIn(sale) = &root.overlay else {
                panic!("the sale did not open")
            };
            assert!(sale.tab == CatalogTab::Products);
            assert!(matches!(
                sale.lines.as_slice(),
                [Line { item: CatalogItem::Product(id), quantity: 1, limit: 3, catalog_price: Some(1500), .. }]
                    if *id == product.id
            ));
        });
    }

    #[gpui::test]
    async fn cart_respects_available_stock_and_freezes_reviewed_adjustments(
        cx: &mut gpui::TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window.update(cx, |root, _, cx| {
            root.open_walk_in(None, cx);
            let Overlay::WalkIn(desk) = &mut root.overlay else { panic!("sale did not open") };
            let product = Uuid::now_v7();
            desk.add(CatalogItem::Product(product), "Retail product".into(), 2, Some(1000));
            desk.add(CatalogItem::Product(product), "Retail product".into(), 2, Some(1000));
            desk.add(CatalogItem::Product(product), "Retail product".into(), 2, Some(1000));
            desk.discount.update(cx, |field, cx| field.set_text("3,20", cx));
            desk.tip.update(cx, |field, cx| field.set_text("1.05", cx));
            desk.edit_price(0, i18n::Locale::En, cx);
            assert!(desk.build_sale(cx).is_none());
            desk.sale_price.update(cx, |field, cx| field.set_text("8,55", cx));
            assert!(desk.reviewed_price(cx).is_none());
            desk.price_reason.update(cx, |field, cx| field.set_text("Reviewed offer", cx));
            let (index, base, review) = desk.reviewed_price(cx).unwrap();
            assert_eq!(base, 1000);
            desk.lines[index].price_review = review;
            desk.price_line = None;
            let draft = desk.build_sale(cx).unwrap();
            assert_eq!(draft.discount_cents, 320);
            assert_eq!(draft.tip_cents, 105);
            assert!(matches!(draft.lines.as_slice(), [SaleItem::Product { product_id, quantity: 2, .. }] if *product_id == product));
            let packet = serde_json::to_value(&draft).unwrap();
            assert_eq!(packet["lines"][0]["catalogPriceReview"]["expectedUnitAmountCents"], 1000);
            assert_eq!(packet["lines"][0]["catalogPriceReview"]["unitAmountCents"], 855);
            assert_eq!(packet["lines"][0]["catalogPriceReview"]["reason"], "Reviewed offer");
            desk.pending = Some(draft);
            desk.step_quantity(0, -1);
            assert_eq!(desk.lines[0].quantity, 2);
        }).unwrap();
    }

    #[gpui::test]
    async fn each_line_can_be_credited_to_its_own_professional(cx: &mut gpui::TestAppContext) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                root.open_walk_in(None, cx);
                let Overlay::WalkIn(desk) = &mut root.overlay else {
                    panic!("sale did not open")
                };
                desk.add(CatalogItem::Custom(1200), "Peinado".into(), 1000, None);
                desk.add(CatalogItem::Custom(800), "Lavado".into(), 1000, None);
                let stylist = Uuid::now_v7();
                desk.set_line_staff(0, Some((stylist, "Alex".into())));
                assert!(
                    desk.lines[0].staff.is_none(),
                    "needs the all-sales permission"
                );
                desk.can_assign_staff = true;
                desk.staff_line = Some(0);
                desk.set_line_staff(0, Some((stylist, "Alex".into())));
                assert_eq!(desk.staff_line, None);
                let packet = serde_json::to_value(desk.build_sale(cx).unwrap()).unwrap();
                assert_eq!(packet["lines"][0]["staffId"], stylist.to_string());
                assert!(packet["lines"][1].get("staffId").is_none());
            })
            .unwrap();
    }
}
