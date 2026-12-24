//! A physical stock count: every active product of one location with its photo, the units the
//! replica expects and a field for the units on the shelf. Online, the count is a numbered
//! document: it can be saved as a draft, continued from any device and finished, which records the
//! differences. Offline, recording queues one count adjustment per product that differs, through
//! the same offline queue as a single warehouse adjustment.

use super::image::{Preview, tracked_image};
use super::*;
use sob_core::stock_takes::{
    StockTake, StockTakeCommand, StockTakeDraft, StockTakeLineInput, StockTakeList, StockTakeStatus,
};
use sob_core::warehouses::{CountedUnits, WarehouseBalance, WarehouseList, WarehouseStock};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LineState {
    Empty,
    Invalid,
    BelowReserved,
    Matches,
    Difference(i64),
}

/// What a counted value means against the balance the shelf was counted from.
pub(super) fn line_state(balance: &WarehouseBalance, counted: &str) -> LineState {
    let value = counted.trim();
    if value.is_empty() {
        return LineState::Empty;
    }
    if value.len() > 9 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return LineState::Invalid;
    }
    let Ok(quantity) = value.parse::<u32>() else {
        return LineState::Invalid;
    };
    if quantity < balance.reserved {
        return LineState::BelowReserved;
    }
    match i64::from(quantity) - i64::from(balance.on_hand) {
        0 => LineState::Matches,
        delta => LineState::Difference(delta),
    }
}

struct Line {
    balance: WarehouseBalance,
    field: Entity<TextField>,
    changed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Confirm {
    Finish,
    Delete,
}

enum Photo {
    Loading(Uuid),
    Ready(Uuid, Preview),
    Missing(Uuid),
}

pub(super) struct Panel {
    location: Option<Uuid>,
    search: Entity<TextField>,
    _search_subscription: Subscription,
    term: String,
    page: u32,
    locations: Option<WarehouseList>,
    stock: Option<WarehouseStock>,
    lines: HashMap<Uuid, Line>,
    reason: Entity<TextField>,
    photos: HashMap<Uuid, Photo>,
    notice: Option<Key>,
    request: Option<Arc<()>>,
    discard: bool,
    observed_revision: i64,
    /// The draft being counted, once saved or continued.
    document: Option<StockTake>,
    history: Option<StockTakeList>,
    sending: bool,
    confirm: Option<Confirm>,
}

impl Panel {
    fn counted(&self, cx: &App) -> usize {
        self.lines
            .values()
            .filter(|line| !line.field.read(cx).text().trim().is_empty())
            .count()
    }

    pub(super) fn dismiss(&mut self, cx: &App) -> bool {
        if self.counted(cx) == 0 {
            return true;
        }
        self.discard = !self.discard;
        false
    }
}

impl Root {
    fn count_panel(&mut self) -> Option<&mut Panel> {
        match &mut self.overlay {
            Overlay::Inventory(desk) => desk.stock_count.as_deref_mut(),
            _ => None,
        }
    }

    pub(super) fn open_stock_count(&mut self, cx: &mut Context<Self>) {
        if !self.svc.store.can_queue_product_edits() {
            return;
        }
        let search_label = self.t(Key::InventorySearch);
        let reason_text = self.t(Key::InventoryCountDefaultReason).to_owned();
        let reason_label = self.t(Key::InventoryCountReason);
        let Overlay::Inventory(desk) = &mut self.overlay else {
            return;
        };
        let search = cx.new(|cx| TextField::new(search_label, false, cx));
        let subscription = cx.subscribe(&search, |root, _, event, cx| {
            if matches!(event, FieldEvent::Submit) {
                root.search_stock_count(cx);
            }
        });
        let reason = cx.new(|cx| TextField::new(reason_label, false, cx));
        reason.update(cx, |field, cx| field.set_text(&reason_text, cx));
        desk.stock_count = Some(Box::new(Panel {
            location: None,
            search,
            _search_subscription: subscription,
            term: String::new(),
            page: 1,
            locations: None,
            stock: None,
            lines: HashMap::new(),
            reason,
            photos: HashMap::new(),
            notice: None,
            request: None,
            discard: false,
            observed_revision: -1,
            document: None,
            history: None,
            sending: false,
            confirm: None,
        }));
        self.load_stock_count(cx);
        self.load_stock_take_history(cx);
    }

    /// Keeps what was counted when the replica's generation changes; the list is read again.
    pub(in crate::root) fn preserve_stock_count(&mut self) -> bool {
        let Some(panel) = self.count_panel() else {
            return false;
        };
        panel.stock = None;
        panel.locations = None;
        panel.request = None;
        panel.observed_revision = -1;
        panel.notice = Some(Key::InventoryCountChanged);
        true
    }

    pub(super) fn refresh_stock_count(
        &mut self,
        reconnected: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        let revision = self
            .svc
            .store
            .live_view_revision(LIVE_TOPIC)
            .unwrap_or_default();
        let allowed = self.svc.store.can_queue_product_edits();
        let Some(panel) = self.count_panel() else {
            return false;
        };
        if !allowed {
            panel.stock = None;
            panel.locations = None;
            return true;
        }
        if panel.request.is_none() && (reconnected || revision != panel.observed_revision) {
            self.load_stock_count(cx);
        }
        true
    }

    fn search_stock_count(&mut self, cx: &mut Context<Self>) {
        let Some(panel) = self.count_panel() else {
            return;
        };
        let term = panel.search.read(cx).text().trim().to_owned();
        if term.encode_utf16().count() > 100 {
            panel.notice = Some(Key::InventorySearchInvalid);
            cx.notify();
            return;
        }
        panel.term = term;
        panel.page = 1;
        self.load_stock_count(cx);
    }

    fn choose_count_location(&mut self, location: Option<Uuid>, cx: &mut Context<Self>) {
        let Some(panel) = self.count_panel() else {
            return;
        };
        if panel.counted(cx) > 0 || panel.document.is_some() || panel.location == location {
            return;
        }
        panel.location = location;
        panel.page = 1;
        panel.lines.clear();
        self.load_stock_count(cx);
    }

    fn count_page(&mut self, page: u32, cx: &mut Context<Self>) {
        if let Some(panel) = self.count_panel() {
            panel.page = page;
            self.load_stock_count(cx);
        }
    }

    fn load_stock_count(&mut self, cx: &mut Context<Self>) {
        let Some((location, term, page)) = self
            .count_panel()
            .map(|panel| (panel.location, panel.term.clone(), panel.page))
        else {
            return;
        };
        let locations = self.svc.store.cached_warehouses().ok().flatten();
        let stock = self
            .svc
            .store
            .cached_count_stock(location, &term, page)
            .ok()
            .flatten();
        let revision = self
            .svc
            .store
            .live_view_revision(LIVE_TOPIC)
            .unwrap_or_default();
        let transport = self
            .svc
            .transport()
            .filter(|_| self.svc.status().connectivity == Connectivity::Online);
        let session = self.svc.session.clone();
        if let Some(panel) = self.count_panel() {
            panel.locations = locations;
            panel.observed_revision = revision;
            if let Some(stock) = stock {
                panel.stock = Some(stock);
            }
        }
        self.sync_count_lines(cx);
        let token = Arc::new(());
        if let Some(panel) = self.count_panel() {
            panel.request = transport.as_ref().map(|_| token.clone());
        }
        cx.notify();
        let Some(transport) = transport else {
            self.load_count_photos(cx);
            return;
        };
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let list = transport.inventory_warehouses()?;
                    let stock = transport.inventory_count_stock(location, &term, page)?;
                    Ok::<_, TransportError>((list, stock, term))
                })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session)
                    || !root.count_panel().is_some_and(|panel| {
                        panel
                            .request
                            .as_ref()
                            .is_some_and(|request| Arc::ptr_eq(request, &token))
                    })
                {
                    return;
                }
                if matches!(
                    result,
                    Err(TransportError::Unauthorized | TransportError::Forbidden(_))
                ) {
                    let _ = root.svc.store.withdraw_inventory_access();
                }
                let refreshed = match result {
                    Ok((list, stock, term)) if root.svc.store.can_read_cached_orders() => root
                        .svc
                        .store
                        .cache_count_stock(&list, &stock, &term)
                        .ok()
                        .map(|_| (list, stock)),
                    _ => None,
                };
                if let Some(panel) = root.count_panel() {
                    panel.request = None;
                    match refreshed {
                        Some((list, stock)) => {
                            panel.locations = Some(list);
                            panel.stock = Some(stock);
                        }
                        None => panel.notice = Some(Key::InventoryWarehouseUnavailable),
                    }
                }
                root.sync_count_lines(cx);
                root.load_count_photos(cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// Gives each listed product a field. A line someone counted keeps the balance it was counted
    /// against; an untouched line follows the latest balance, and untouched lines of other pages go.
    fn sync_count_lines(&mut self, cx: &mut Context<Self>) {
        let label = self.t(Key::InventoryCountCounted);
        let Some(panel) = self.count_panel() else {
            return;
        };
        let rows = panel
            .stock
            .as_ref()
            .filter(|stock| stock.warehouse.id == panel.location)
            .map(|stock| stock.products.clone())
            .unwrap_or_default();
        panel.lines.retain(|id, line| {
            !line.field.read(cx).text().trim().is_empty()
                || rows.iter().any(|row| row.product_id == *id)
        });
        for row in rows {
            match panel.lines.get_mut(&row.product_id) {
                Some(line) if line.field.read(cx).text().trim().is_empty() => line.balance = row,
                Some(_) => {}
                None => {
                    let field = cx.new(|cx| TextField::new(label, false, cx));
                    cx.observe(&field, |_, _, cx| cx.notify()).detach();
                    panel.lines.insert(
                        row.product_id,
                        Line {
                            balance: row,
                            field,
                            changed: false,
                        },
                    );
                }
            }
        }
    }

    fn load_count_photos(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.svc.status().connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        let renderer = cx.svg_renderer();
        let Some(panel) = self.count_panel() else {
            return;
        };
        let wanted: Vec<(Uuid, Uuid)> = panel
            .stock
            .iter()
            .flat_map(|stock| &stock.products)
            .filter_map(|row| row.photo_version.map(|version| (row.product_id, version)))
            .filter(|(id, version)| {
                !matches!(
                    panel.photos.get(id),
                    Some(Photo::Loading(seen) | Photo::Ready(seen, _) | Photo::Missing(seen))
                        if seen == version
                )
            })
            .collect();
        if wanted.is_empty() {
            return;
        }
        for (id, version) in &wanted {
            panel.photos.insert(*id, Photo::Loading(*version));
        }
        cx.spawn(async move |handle, cx| {
            for (id, version) in wanted {
                let transport = transport.clone();
                let renderer = renderer.clone();
                let image = cx
                    .background_executor()
                    .spawn(async move {
                        transport
                            .inventory_product_photo(id, version)
                            .ok()
                            .and_then(|bytes| {
                                gpui::Image::from_bytes(gpui::ImageFormat::Jpeg, bytes)
                                    .to_image_data(renderer)
                                    .ok()
                            })
                    })
                    .await;
                let alive = handle.update(cx, |root, cx| {
                    if !Arc::ptr_eq(&root.svc.session, &session) {
                        return false;
                    }
                    let preview = image.map(|image| tracked_image(image, cx));
                    let Some(panel) = root.count_panel() else {
                        return false;
                    };
                    if matches!(panel.photos.get(&id), Some(Photo::Loading(seen)) if *seen == version)
                    {
                        panel.photos.insert(
                            id,
                            preview.map_or(Photo::Missing(version), |preview| {
                                Photo::Ready(version, preview)
                            }),
                        );
                        cx.notify();
                    }
                    true
                });
                if !matches!(alive, Ok(true)) {
                    return;
                }
            }
        })
        .detach();
    }

    fn record_stock_count(&mut self, cx: &mut Context<Self>) {
        let Some(panel) = self.count_panel() else {
            return;
        };
        let Some(generation) = panel.stock.as_ref().map(|stock| stock.generation.clone()) else {
            panel.notice = Some(Key::InventoryCountChanged);
            cx.notify();
            return;
        };
        let location = panel.location;
        let reason = panel.reason.read(cx).text().to_owned();
        let mut counts = Vec::new();
        let mut invalid = false;
        for line in panel.lines.values() {
            let text = line.field.read(cx).text().to_owned();
            match line_state(&line.balance, &text) {
                LineState::Empty => {}
                LineState::Invalid | LineState::BelowReserved => invalid = true,
                LineState::Matches | LineState::Difference(_) => counts.push(CountedUnits {
                    product_id: line.balance.product_id,
                    version: line.balance.version,
                    reviewed_on_hand: line.balance.on_hand,
                    quantity: text.trim().parse().unwrap_or_default(),
                }),
            }
        }
        if invalid || counts.is_empty() {
            panel.notice = Some(if invalid {
                Key::InventoryCountFix
            } else {
                Key::InventoryCountNothing
            });
            cx.notify();
            return;
        }
        let result = self
            .svc
            .store
            .queue_stock_count(&generation, location, &reason, &counts);
        let latest: HashMap<Uuid, WarehouseBalance> = counts
            .iter()
            .filter_map(|line| {
                self.svc
                    .store
                    .cached_warehouse_balance(location, line.product_id)
                    .ok()
                    .flatten()
                    .map(|balance| (line.product_id, balance))
            })
            .collect();
        let Some(panel) = self.count_panel() else {
            return;
        };
        panel.discard = false;
        panel.notice = Some(match &result {
            Ok(0) => Key::InventoryCountNothing,
            Ok(_) => Key::InventoryCountQueued,
            Err(CoreError::CatalogueEditPending) => Key::InventoryCountPending,
            Err(CoreError::Invalid(_)) => Key::InventoryCountFix,
            Err(_) => Key::InventoryCountChanged,
        });
        match &result {
            Ok(_) => {
                for line in panel.lines.values() {
                    line.field.update(cx, |field, cx| field.set_text("", cx));
                }
                for line in panel.lines.values_mut() {
                    line.changed = false;
                }
            }
            Err(CoreError::CatalogueEditPending | CoreError::Invalid(_)) => {}
            Err(_) => {
                // Lines counted against an older balance move to the latest one, marked to check.
                for (id, balance) in latest {
                    if let Some(line) = panel.lines.get_mut(&id)
                        && (line.balance.version != balance.version
                            || line.balance.on_hand != balance.on_hand)
                    {
                        line.balance = balance;
                        line.changed = true;
                    }
                }
            }
        }
        if matches!(result, Ok(queued) if queued > 0)
            && self.svc.status().connectivity == Connectivity::Online
        {
            self.edited(cx);
        }
        cx.notify();
    }

    fn discard_stock_count(&mut self, cx: &mut Context<Self>) {
        if let Some(panel) = self.count_panel() {
            for line in panel.lines.values_mut() {
                line.changed = false;
            }
            for line in panel.lines.values() {
                line.field.update(cx, |field, cx| field.set_text("", cx));
            }
            panel.discard = false;
            panel.notice = None;
            panel.document = None;
            panel.confirm = None;
        }
        self.sync_count_lines(cx);
        cx.notify();
    }

    fn online_transport(&self) -> Option<Arc<sob_core::http::HttpTransport>> {
        self.svc
            .transport()
            .filter(|_| self.svc.status().connectivity == Connectivity::Online)
    }

    fn load_stock_take_history(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.online_transport() else {
            return;
        };
        let session = self.svc.session.clone();
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.stock_takes("", 1) })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                if let (Some(panel), Ok(list)) = (root.count_panel(), result) {
                    panel.history = Some(list);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// What was counted, as document lines; `None` while a line needs fixing.
    fn stock_take_lines(&mut self, cx: &mut Context<Self>) -> Option<Vec<StockTakeLineInput>> {
        let panel = self.count_panel()?;
        let mut lines = Vec::new();
        for line in panel.lines.values() {
            let text = line.field.read(cx).text().to_owned();
            match line_state(&line.balance, &text) {
                LineState::Empty => {}
                LineState::Invalid | LineState::BelowReserved => return None,
                LineState::Matches | LineState::Difference(_) => lines.push(StockTakeLineInput {
                    product_id: line.balance.product_id,
                    counted: text.trim().parse().unwrap_or_default(),
                    expected: line.balance.on_hand,
                }),
            }
        }
        lines.sort_by_key(|line| line.product_id);
        Some(lines)
    }

    /// Saves the count as a draft and, when `finish`, records it and updates the stock.
    fn send_stock_take(&mut self, finish: bool, cx: &mut Context<Self>) {
        let Some(transport) = self.online_transport() else {
            self.record_stock_count(cx);
            return;
        };
        let today = Utc::now().with_timezone(&self.tz).date_naive();
        let default_reason = self.t(Key::InventoryCountDefaultReason).to_owned();
        let lines = self.stock_take_lines(cx);
        let session = self.svc.session.clone();
        let Some(panel) = self.count_panel() else {
            return;
        };
        panel.confirm = None;
        let Some(lines) = lines else {
            panel.notice = Some(Key::InventoryCountFix);
            cx.notify();
            return;
        };
        if lines.is_empty() && (finish || panel.document.is_none()) {
            panel.notice = Some(Key::InventoryCountNothing);
            cx.notify();
            return;
        }
        let draft = match &panel.document {
            Some(document) => (document.summary.id, StockTakeDraft::next(document, lines)),
            None => {
                let Some(generation) = panel.stock.as_ref().map(|stock| stock.generation.clone())
                else {
                    panel.notice = Some(Key::InventoryCountChanged);
                    cx.notify();
                    return;
                };
                let note = panel.reason.read(cx).text().trim().to_owned();
                let id = Uuid::now_v7();
                (
                    id,
                    StockTakeDraft {
                        warehouse_id: panel.location,
                        counted_on: today,
                        include_empty: true,
                        note: (!note.is_empty() && note != default_reason).then_some(note),
                        version: 0,
                        generation,
                        lines,
                    },
                )
            }
        };
        panel.sending = true;
        panel.notice = None;
        cx.notify();
        cx.spawn(async move |handle, cx| {
            let (id, draft) = draft;
            let result = cx
                .background_executor()
                .spawn(async move {
                    let saved = transport.save_stock_take(id, &draft)?;
                    if !finish {
                        return Ok(saved);
                    }
                    let command = StockTakeCommand {
                        version: saved.summary.version,
                        generation: saved.generation.clone(),
                    };
                    transport.finish_stock_take(id, &command)
                })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                root.stock_take_sent(result, cx);
            });
        })
        .detach();
    }

    fn stock_take_sent(
        &mut self,
        result: Result<StockTake, TransportError>,
        cx: &mut Context<Self>,
    ) {
        let Some(panel) = self.count_panel() else {
            return;
        };
        panel.sending = false;
        let finished = match result {
            Ok(document) if document.summary.status == StockTakeStatus::Finished => {
                panel.document = None;
                panel.notice = Some(Key::InventoryCountFinished);
                for line in panel.lines.values_mut() {
                    line.changed = false;
                }
                for line in panel.lines.values() {
                    line.field.update(cx, |field, cx| field.set_text("", cx));
                }
                true
            }
            Ok(document) => {
                panel.document = Some(document);
                panel.notice = Some(Key::InventoryCountDraftSaved);
                false
            }
            Err(TransportError::ReplicaGenerationChanged | TransportError::BadRequest(_)) => {
                panel.notice = Some(Key::InventoryCountChanged);
                false
            }
            Err(_) => {
                panel.notice = Some(Key::InventoryCountDocumentFailed);
                false
            }
        };
        self.load_stock_take_history(cx);
        if finished {
            self.edited(cx);
            self.load_stock_count(cx);
        }
        cx.notify();
    }

    /// Opens a saved draft: its location, and the units counted against what was expected then.
    fn continue_stock_take(&mut self, id: Uuid, cx: &mut Context<Self>) {
        let Some(transport) = self.online_transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(panel) = self.count_panel() else {
            return;
        };
        if panel.counted(cx) > 0 || panel.sending {
            return;
        }
        panel.sending = true;
        cx.notify();
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.stock_take(id) })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                match result {
                    Ok(document) if document.summary.status == StockTakeStatus::Draft => {
                        root.open_stock_take_draft(document, cx)
                    }
                    _ => {
                        if let Some(panel) = root.count_panel() {
                            panel.sending = false;
                            panel.notice = Some(Key::InventoryCountDocumentFailed);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn open_stock_take_draft(&mut self, document: StockTake, cx: &mut Context<Self>) {
        let label = self.t(Key::InventoryCountCounted);
        let Some(panel) = self.count_panel() else {
            return;
        };
        panel.sending = false;
        panel.location = document.summary.warehouse_id;
        panel.page = 1;
        panel.lines.clear();
        panel.notice = None;
        for saved in &document.lines {
            let field = cx.new(|cx| TextField::new(label, false, cx));
            let counted = saved.counted.to_string();
            field.update(cx, |input, cx| input.set_text(&counted, cx));
            cx.observe(&field, |_, _, cx| cx.notify()).detach();
            panel.lines.insert(
                saved.product_id,
                Line {
                    balance: WarehouseBalance {
                        product_id: saved.product_id,
                        sku: saved.sku.clone(),
                        name: saved.name.clone(),
                        photo_version: saved.photo_version,
                        version: 0,
                        on_hand: saved.expected,
                        reserved: 0,
                    },
                    field,
                    changed: false,
                },
            );
        }
        panel.document = Some(document);
        self.load_stock_count(cx);
    }

    fn delete_stock_take(&mut self, cx: &mut Context<Self>) {
        let Some(transport) = self.online_transport() else {
            return;
        };
        let session = self.svc.session.clone();
        let Some(panel) = self.count_panel() else {
            return;
        };
        panel.confirm = None;
        let Some(document) = panel.document.as_ref() else {
            return;
        };
        let id = document.summary.id;
        let command = StockTakeCommand {
            version: document.summary.version,
            generation: document.generation.clone(),
        };
        panel.sending = true;
        cx.notify();
        cx.spawn(async move |handle, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.delete_stock_take(id, &command) })
                .await;
            let _ = handle.update(cx, |root, cx| {
                if !Arc::ptr_eq(&root.svc.session, &session) {
                    return;
                }
                let deleted = result.is_ok();
                if deleted {
                    root.discard_stock_count(cx);
                }
                if let Some(panel) = root.count_panel() {
                    panel.sending = false;
                    panel.notice = Some(if deleted {
                        Key::InventoryCountDraftDeleted
                    } else {
                        Key::InventoryCountDocumentFailed
                    });
                }
                root.load_stock_take_history(cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn ask_stock_take(&mut self, confirm: Option<Confirm>, cx: &mut Context<Self>) {
        if let Some(panel) = self.count_panel() {
            panel.confirm = confirm;
            cx.notify();
        }
    }

    fn render_stock_take_history(&self, panel: &Panel, cx: &mut Context<Self>) -> gpui::Div {
        let can_continue = panel.document.is_none() && !panel.sending && panel.counted(cx) == 0;
        let rows = panel
            .history
            .iter()
            .flat_map(|list| &list.stock_takes)
            .enumerate()
            .map(|(index, row)| {
                let mut details = vec![
                    i18n::date_label(self.locale, row.counted_on),
                    row.warehouse_name
                        .clone()
                        .unwrap_or_else(|| self.t(Key::InventoryWarehouseMain).to_owned()),
                ];
                details.extend(row.updated_by_name.clone());
                let outcome = match (row.status, row.difference_units) {
                    (StockTakeStatus::Finished, Some(units)) => {
                        let mut text = format!(
                            "{} {}{}",
                            self.t(Key::InventoryCountDifference),
                            if units > 0 {
                                "+"
                            } else if units < 0 {
                                "−"
                            } else {
                                ""
                            },
                            units.unsigned_abs()
                        );
                        if let Some(cents) = row.difference_cost_cents {
                            text.push_str(&format!(
                                " · {} {}",
                                self.t(Key::InventoryCountValue),
                                self.amount_label(cents, "EUR")
                            ));
                        }
                        text
                    }
                    _ => self.t(Key::InventoryCountDraft).to_owned(),
                };
                let id = row.id;
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .py_2()
                    .border_b_1()
                    .border_color(theme::line())
                    .child(
                        div()
                            .flex_1()
                            .child(format!(
                                "{}{}",
                                self.t(Key::InventoryCountNumber),
                                row.number
                            ))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(theme::muted())
                                    .child(details.join(" · ")),
                            ),
                    )
                    .child(div().text_sm().child(outcome))
                    .when(
                        row.status == StockTakeStatus::Draft && can_continue,
                        |line| {
                            line.child(self.button(
                                ("count-continue", index),
                                self.t(Key::InventoryCountContinue),
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.continue_stock_take(id, cx)),
                            ))
                        },
                    )
            })
            .collect::<Vec<_>>();
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::InventoryCountHistory)),
            )
            .when(rows.is_empty(), |list| {
                list.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::InventoryCountNoHistory)),
                )
            })
            .children(rows)
    }

    pub(super) fn render_stock_count(&self, panel: &Panel, cx: &mut Context<Self>) -> gpui::Div {
        let counted = panel.counted(cx);
        let online = self.svc.status().connectivity == Connectivity::Online;
        let mut differences = 0;
        for line in panel.lines.values() {
            if matches!(
                line_state(&line.balance, line.field.read(cx).text()),
                LineState::Difference(_)
            ) {
                differences += 1;
            }
        }
        let body =
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(div().text_lg().font_weight(FontWeight::SEMIBOLD).child(
                    match &panel.document {
                        Some(document) => format!(
                            "{}{} · {}",
                            self.t(Key::InventoryCountNumber),
                            document.summary.number,
                            self.t(Key::InventoryCountDraft)
                        ),
                        None => self.t(Key::InventoryCountTitle).to_owned(),
                    },
                ))
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::InventoryCountLead)),
                )
                .when_some(panel.notice, |body, key| {
                    body.child(div().text_sm().child(self.t(key)))
                })
                .when(panel.request.is_some() || panel.sending, |body| {
                    body.child(self.t(Key::InventoryLoading))
                });
        if panel.discard {
            return body
                .child(self.t(Key::SalonConfirmDiscard))
                .child(self.button(
                    "count-discard-confirm",
                    self.t(Key::InventoryCountDiscard),
                    Kind::Danger,
                    cx.listener(|root, _, _, cx| root.discard_stock_count(cx)),
                ));
        }
        let locations = panel
            .locations
            .iter()
            .flat_map(|list| &list.warehouses)
            .filter(|row| row.active)
            .enumerate()
            .map(|(index, row)| {
                let location = row.id;
                self.chip(
                    ("count-location", index),
                    self.warehouse_name(row).to_owned(),
                    panel.location == location,
                    cx.listener(move |root, _, _, cx| root.choose_count_location(location, cx)),
                )
            })
            .collect::<Vec<_>>();
        let stock = panel
            .stock
            .as_ref()
            .filter(|stock| stock.warehouse.id == panel.location);
        body.child(div().flex().flex_wrap().gap_2().children(locations))
            .child(
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .child(div().flex_1().child(panel.search.clone()))
                    .child(self.button(
                        "count-search",
                        self.t(Key::InventoryRefresh),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.search_stock_count(cx)),
                    )),
            )
            .when(stock.is_none() && panel.request.is_none(), |body| {
                body.child(self.t(Key::InventoryWarehouseUnavailable))
            })
            .when_some(stock, |body, stock| {
                let page = stock.pagination.page;
                body.when(stock.products.is_empty(), |body| {
                    body.child(self.t(Key::InventoryEmpty))
                })
                .children(stock.products.iter().filter_map(|row| {
                    let line = panel.lines.get(&row.product_id)?;
                    Some(self.render_count_line(line, panel.photos.get(&row.product_id), cx))
                }))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .items_center()
                        .when(page > 1, |row| {
                            row.child(self.button(
                                "count-prev",
                                "‹",
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.count_page(page - 1, cx)),
                            ))
                        })
                        .child(page.to_string())
                        .when(stock.pagination.has_next(), |row| {
                            row.child(self.button(
                                "count-next",
                                "›",
                                Kind::Ghost,
                                cx.listener(move |root, _, _, cx| root.count_page(page + 1, cx)),
                            ))
                        }),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line())
                    .child(div().text_sm().child(format!(
                        "{}: {counted} · {}: {differences}",
                        self.t(Key::InventoryCountCounted),
                        self.t(Key::InventoryCountWithDifference),
                    )))
                    .when(panel.document.is_none(), |bar| {
                        bar.child(self.label(if online {
                            Key::InventoryCountNote
                        } else {
                            Key::InventoryCountReason
                        }))
                        .child(panel.reason.clone())
                    })
                    .when(!online, |bar| {
                        bar.child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::InventoryCountOffline)),
                        )
                    })
                    .when_some(panel.confirm, |bar, confirm| {
                        let (text, label, kind) = match confirm {
                            Confirm::Finish => (
                                Key::InventoryCountFinishConfirm,
                                Key::InventoryCountFinish,
                                Kind::Primary,
                            ),
                            Confirm::Delete => (
                                Key::InventoryCountDeleteConfirm,
                                Key::InventoryCountDeleteDraft,
                                Kind::Danger,
                            ),
                        };
                        bar.child(div().text_sm().child(self.t(text))).child(
                            div()
                                .flex()
                                .gap_2()
                                .child(self.button(
                                    "count-confirm",
                                    self.t(label),
                                    kind,
                                    cx.listener(move |root, _, _, cx| match confirm {
                                        Confirm::Finish => root.send_stock_take(true, cx),
                                        Confirm::Delete => root.delete_stock_take(cx),
                                    }),
                                ))
                                .child(self.button(
                                    "count-confirm-cancel",
                                    self.t(Key::Cancel),
                                    Kind::Ghost,
                                    cx.listener(|root, _, _, cx| root.ask_stock_take(None, cx)),
                                )),
                        )
                    })
                    .when(panel.confirm.is_none() && !panel.sending, |bar| {
                        bar.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .when(online, |row| {
                                    row.child(self.button(
                                        "count-finish",
                                        self.t(Key::InventoryCountFinish),
                                        Kind::Primary,
                                        cx.listener(|root, _, _, cx| {
                                            root.ask_stock_take(Some(Confirm::Finish), cx)
                                        }),
                                    ))
                                    .child(self.button(
                                        "count-draft",
                                        self.t(Key::InventoryCountSaveDraft),
                                        Kind::Ghost,
                                        cx.listener(|root, _, _, cx| {
                                            root.send_stock_take(false, cx)
                                        }),
                                    ))
                                    .when(
                                        panel.document.is_some(),
                                        |row| {
                                            row.child(self.button(
                                                "count-delete",
                                                self.t(Key::InventoryCountDeleteDraft),
                                                Kind::Ghost,
                                                cx.listener(|root, _, _, cx| {
                                                    root.ask_stock_take(Some(Confirm::Delete), cx)
                                                }),
                                            ))
                                        },
                                    )
                                })
                                .when(!online, |row| {
                                    row.child(self.button(
                                        "count-record",
                                        self.t(Key::InventoryCountSave),
                                        Kind::Primary,
                                        cx.listener(|root, _, _, cx| root.record_stock_count(cx)),
                                    ))
                                })
                                .when(counted > 0, |row| {
                                    row.child(self.button(
                                        "count-discard",
                                        self.t(Key::InventoryCountDiscard),
                                        Kind::Ghost,
                                        cx.listener(|root, _, _, cx| {
                                            if let Some(panel) = root.count_panel() {
                                                panel.discard = true;
                                                cx.notify();
                                            }
                                        }),
                                    ))
                                }),
                        )
                    }),
            )
            .when(online, |body| {
                body.child(self.render_stock_take_history(panel, cx))
            })
    }

    fn render_count_line(
        &self,
        line: &Line,
        photo: Option<&Photo>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let balance = &line.balance;
        let state = line_state(balance, line.field.read(cx).text());
        let status = match state {
            LineState::Empty => String::new(),
            LineState::Matches => self.t(Key::InventoryCountMatches).to_owned(),
            LineState::Difference(delta) => format!(
                "{} {}{}",
                self.t(Key::InventoryCountDifference),
                if delta > 0 { "+" } else { "−" },
                delta.unsigned_abs()
            ),
            LineState::Invalid => self.t(Key::InventoryCountInvalid).to_owned(),
            LineState::BelowReserved => self.t(Key::InventoryCountBelowReserved).to_owned(),
        };
        let warn = matches!(state, LineState::Invalid | LineState::BelowReserved);
        let thumbnail = match photo {
            Some(Photo::Ready(_, preview)) => div().child(
                gpui::img(preview.read(cx).clone())
                    .size(px(48.))
                    .rounded(crate::theme::radius_md())
                    .object_fit(gpui::ObjectFit::Contain),
            ),
            _ => div()
                .size(px(48.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::line())
                .text_color(theme::muted())
                .child(
                    balance
                        .name
                        .trim()
                        .chars()
                        .next()
                        .map(|letter| letter.to_uppercase().to_string())
                        .unwrap_or_default(),
                ),
        };
        let mut expected = format!(
            "{} · {} {}",
            balance.sku,
            self.t(Key::InventoryCountExpected),
            balance.on_hand
        );
        if balance.reserved > 0 {
            expected.push_str(&format!(
                " · {} {}",
                balance.reserved,
                self.t(Key::InventoryCountReserved)
            ));
        }
        div()
            .flex()
            .items_center()
            .gap_3()
            .py_2()
            .border_b_1()
            .border_color(theme::line())
            .child(thumbnail)
            .child(
                div()
                    .flex_1()
                    .child(balance.name.clone())
                    .child(div().text_xs().text_color(theme::muted()).child(expected))
                    .when(line.changed, |info| {
                        info.child(div().text_xs().child(self.t(Key::InventoryCountChanged)))
                    }),
            )
            .child(div().w(px(96.)).child(line.field.clone()))
            .child(
                div()
                    .w(px(150.))
                    .text_sm()
                    .when(warn, |status| status.font_weight(FontWeight::SEMIBOLD))
                    .child(status),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;
    use sob_core::inventory::{Pagination, StockKind};
    use sob_core::warehouses::{PendingWarehouseChange, Warehouse};

    fn balance(on_hand: u32, reserved: u32) -> WarehouseBalance {
        WarehouseBalance {
            product_id: Uuid::now_v7(),
            sku: "COUNT".into(),
            name: "Synthetic serum".into(),
            photo_version: None,
            version: 3,
            on_hand,
            reserved,
        }
    }

    #[test]
    fn a_counted_value_is_compared_with_the_balance_it_was_counted_against() {
        let row = balance(5, 2);
        assert_eq!(line_state(&row, " "), LineState::Empty);
        assert_eq!(line_state(&row, "5"), LineState::Matches);
        assert_eq!(line_state(&row, " 8 "), LineState::Difference(3));
        assert_eq!(line_state(&row, "2"), LineState::Difference(-3));
        assert_eq!(line_state(&row, "1"), LineState::BelowReserved);
        assert_eq!(line_state(&row, "2,5"), LineState::Invalid);
        assert_eq!(line_state(&row, "-1"), LineState::Invalid);
        assert_eq!(line_state(&row, "9999999999"), LineState::Invalid);
    }

    #[gpui::test]
    async fn a_count_queues_one_adjustment_per_difference_and_works_offline(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                root.svc.stop_sync();
                let generation = root.svc.store.verified_reviewed_generation().unwrap();
                root.svc
                    .store
                    .set_meta("inventory_write_access", &generation)
                    .unwrap();
                let main = Warehouse {
                    id: None,
                    active: true,
                    name: None,
                    version: 0,
                };
                let counted = balance(5, 1);
                let matching = WarehouseBalance {
                    product_id: Uuid::now_v7(),
                    name: "Synthetic mask".into(),
                    ..balance(2, 0)
                };
                let untouched = WarehouseBalance {
                    product_id: Uuid::now_v7(),
                    name: "Synthetic oil".into(),
                    ..balance(4, 0)
                };
                root.svc
                    .store
                    .cache_count_stock(
                        &WarehouseList {
                            warehouses: vec![main.clone()],
                            generation: generation.clone(),
                        },
                        &WarehouseStock {
                            warehouse: main,
                            products: vec![counted.clone(), matching.clone(), untouched],
                            pagination: Pagination {
                                page: 1,
                                page_size: 50,
                                total: 3,
                            },
                            generation,
                        },
                        "",
                    )
                    .unwrap();
                root.prepare_inventory(cx);
                root.open_stock_count(cx);
                let panel = root.count_panel().unwrap();
                assert_eq!(panel.lines.len(), 3);
                let field = |panel: &Panel, id| panel.lines[&id].field.clone();
                field(panel, counted.product_id).update(cx, |input, cx| input.set_text("3", cx));
                let panel = root.count_panel().unwrap();
                field(panel, matching.product_id).update(cx, |input, cx| input.set_text("2", cx));
                assert!(!root.count_panel().unwrap().dismiss(cx));
                root.count_panel().unwrap().discard = false;
                root.record_stock_count(cx);
                let queued = root.svc.store.pending_warehouse_changes().unwrap();
                let reason = root.t(Key::InventoryCountDefaultReason).to_owned();
                assert!(
                    matches!(&queued[..], [PendingWarehouseChange::Adjustment(adjustment)]
                    if adjustment.product_id == counted.product_id
                        && adjustment.quantity == 3
                        && adjustment.reviewed_on_hand == 5
                        && adjustment.kind == StockKind::Count
                        && adjustment.reason == reason)
                );
                let panel = root.count_panel().unwrap();
                assert_eq!(panel.notice, Some(Key::InventoryCountQueued));
                assert_eq!(panel.counted(cx), 0);
                assert!(panel.dismiss(cx));
            })
            .unwrap();
    }

    #[gpui::test]
    async fn a_count_below_the_reserved_units_is_not_queued(cx: &mut TestAppContext) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                root.svc.stop_sync();
                let generation = root.svc.store.verified_reviewed_generation().unwrap();
                root.svc
                    .store
                    .set_meta("inventory_write_access", &generation)
                    .unwrap();
                let main = Warehouse {
                    id: None,
                    active: true,
                    name: None,
                    version: 0,
                };
                let reserved = balance(5, 2);
                root.svc
                    .store
                    .cache_count_stock(
                        &WarehouseList {
                            warehouses: vec![main.clone()],
                            generation: generation.clone(),
                        },
                        &WarehouseStock {
                            warehouse: main,
                            products: vec![reserved.clone()],
                            pagination: Pagination {
                                page: 1,
                                page_size: 50,
                                total: 1,
                            },
                            generation,
                        },
                        "",
                    )
                    .unwrap();
                root.prepare_inventory(cx);
                root.open_stock_count(cx);
                let panel = root.count_panel().unwrap();
                panel.lines[&reserved.product_id]
                    .field
                    .clone()
                    .update(cx, |input, cx| input.set_text("1", cx));
                root.record_stock_count(cx);
                assert!(
                    root.svc
                        .store
                        .pending_warehouse_changes()
                        .unwrap()
                        .is_empty()
                );
                assert_eq!(
                    root.count_panel().unwrap().notice,
                    Some(Key::InventoryCountFix)
                );
            })
            .unwrap();
    }

    #[gpui::test]
    async fn a_continued_draft_restores_what_was_counted_and_keeps_its_location(
        cx: &mut TestAppContext,
    ) {
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                root.svc.stop_sync();
                let generation = root.svc.store.verified_reviewed_generation().unwrap();
                root.svc
                    .store
                    .set_meta("inventory_write_access", &generation)
                    .unwrap();
                root.prepare_inventory(cx);
                root.open_stock_count(cx);
                let back_room = Uuid::now_v7();
                let product = Uuid::now_v7();
                let document: StockTake = serde_json::from_value(serde_json::json!({
                    "id": Uuid::now_v7(), "number": 12, "status": "draft", "version": 2,
                    "warehouseId": back_room, "warehouseName": "Back room",
                    "countedOn": "2026-03-09", "includeEmpty": true, "note": null,
                    "lineCount": 1, "updatedByName": null,
                    "createdAt": "2026-03-09T10:00:00.000Z",
                    "updatedAt": "2026-03-09T10:00:00.000Z", "finishedAt": null,
                    "differenceUnits": null, "productsMissingCost": null,
                    "generation": generation,
                    "lines": [{ "productId": product, "name": "Synthetic serum", "sku": "S",
                        "unitLabel": "unit", "counted": 4, "expected": 6,
                        "recordedQuantity": null, "quantityDelta": null }]
                }))
                .unwrap();
                root.open_stock_take_draft(document, cx);
                let panel = root.count_panel().unwrap();
                assert_eq!(panel.location, Some(back_room));
                assert_eq!(panel.counted(cx), 1);
                let line = &panel.lines[&product];
                assert_eq!(
                    line_state(&line.balance, line.field.read(cx).text()),
                    LineState::Difference(-2)
                );
                root.choose_count_location(None, cx);
                assert_eq!(root.count_panel().unwrap().location, Some(back_room));
                let lines = root.stock_take_lines(cx).unwrap();
                assert_eq!(
                    lines,
                    vec![StockTakeLineInput {
                        product_id: product,
                        counted: 4,
                        expected: 6,
                    }]
                );
                root.discard_stock_count(cx);
                let panel = root.count_panel().unwrap();
                assert!(panel.document.is_none());
                assert_eq!(panel.counted(cx), 0);
            })
            .unwrap();
    }
}
