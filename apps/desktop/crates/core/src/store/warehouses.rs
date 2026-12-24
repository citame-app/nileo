use super::*;
use crate::inventory::StockKind;
use crate::warehouses::{
    ADJUST, CountedUnits, PendingWarehouseChange, RecordedAdjustment, RecordedWarehouseTransfer,
    SAVE, TRANSFER, WarehouseAdjustment, WarehouseBalance, WarehouseEdit, WarehouseList,
    WarehouseLocation, WarehouseStock, WarehouseTransfer, location_key,
};
use serde::de::DeserializeOwned;
use uuid::Uuid;

fn stock_key(id: Option<Uuid>, search: &str, page: u32) -> String {
    format!("warehouse:page:{}:{page}:{search}", location_key(id))
}

fn count_key(id: Option<Uuid>, search: &str, page: u32) -> String {
    format!("warehouse:count:{}:{page}:{search}", location_key(id))
}

fn balance_key(id: Option<Uuid>, product: Uuid) -> String {
    format!("warehouse:balance:{}:{product}", location_key(id))
}

impl Store {
    fn read_warehouse_cache<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        self.get_meta(key)?
            .map(|value| Ok(serde_json::from_str(&value)?))
            .transpose()
    }

    pub fn pending_warehouse_changes(&self) -> Result<Vec<PendingWarehouseChange>> {
        if !self.can_read_cached_orders() {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare("SELECT kind, payload FROM outbox WHERE kind IN (?1, ?2, ?3) ORDER BY seq")?;
        let rows = statement.query_map(params![SAVE, TRANSFER, ADJUST], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (kind, payload) = row?;
            Ok(match kind.as_str() {
                SAVE => PendingWarehouseChange::Edit(serde_json::from_str(&payload)?),
                TRANSFER => PendingWarehouseChange::Transfer(serde_json::from_str(&payload)?),
                _ => PendingWarehouseChange::Adjustment(serde_json::from_str(&payload)?),
            })
        })
        .collect()
    }

    pub fn cached_warehouses(&self) -> Result<Option<WarehouseList>> {
        if !self.can_read_cached_orders() {
            return Ok(None);
        }
        self.read_warehouse_cache("warehouse:list")
    }

    pub fn cached_warehouse_balance(
        &self,
        id: Option<Uuid>,
        product: Uuid,
    ) -> Result<Option<WarehouseBalance>> {
        if !self.can_read_cached_orders() {
            return Ok(None);
        }
        self.read_warehouse_cache(&balance_key(id, product))
    }

    pub fn cached_warehouse_stock(
        &self,
        id: Option<Uuid>,
        search: &str,
        page: u32,
    ) -> Result<Option<WarehouseStock>> {
        if !self.can_read_cached_orders() {
            return Ok(None);
        }
        self.read_warehouse_cache(&stock_key(id, search, page))
    }

    pub fn cached_count_stock(
        &self,
        id: Option<Uuid>,
        search: &str,
        page: u32,
    ) -> Result<Option<WarehouseStock>> {
        if !self.can_read_cached_orders() {
            return Ok(None);
        }
        self.read_warehouse_cache(&count_key(id, search, page))
    }

    /// Keeps a stock count page and its balances, so the count can be reviewed and queued offline.
    pub fn cache_count_stock(
        &mut self,
        list: &WarehouseList,
        stock: &WarehouseStock,
        search: &str,
    ) -> Result<()> {
        self.write_transaction(|store| {
            if list.generation != stock.generation
                || store.verified_reviewed_generation()? != list.generation
                || !store.can_read_cached_orders()
            {
                return Err(CoreError::CalendarGenerationChanged);
            }
            Self::set_meta_at(&store.conn, "warehouse:list", &serde_json::to_string(list)?)?;
            Self::set_meta_at(
                &store.conn,
                &count_key(stock.warehouse.id, search, stock.pagination.page),
                &serde_json::to_string(stock)?,
            )?;
            store.cache_warehouse_balances(stock)
        })
    }

    pub fn cache_warehouses(
        &mut self,
        list: &WarehouseList,
        stock: &WarehouseStock,
        search: &str,
    ) -> Result<()> {
        self.write_transaction(|store| {
            if list.generation != stock.generation
                || store.verified_reviewed_generation()? != list.generation
                || !store.can_read_cached_orders()
            {
                return Err(CoreError::CalendarGenerationChanged);
            }
            Self::set_meta_at(&store.conn, "warehouse:list", &serde_json::to_string(list)?)?;
            Self::set_meta_at(
                &store.conn,
                &stock_key(stock.warehouse.id, search, stock.pagination.page),
                &serde_json::to_string(stock)?,
            )?;
            store.cache_warehouse_balances(stock)
        })
    }

    fn cache_warehouse_balances(&self, stock: &WarehouseStock) -> Result<()> {
        for row in &stock.products {
            let key = balance_key(stock.warehouse.id, row.product_id);
            if self
                .read_warehouse_cache::<WarehouseBalance>(&key)?
                .is_none_or(|current| current.version <= row.version)
            {
                Self::set_meta_at(&self.conn, &key, &serde_json::to_string(row)?)?;
            }
        }
        Ok(())
    }

    pub fn cache_warehouse_list(&mut self, list: &WarehouseList) -> Result<()> {
        self.cache_warehouse_review(list, &[])
    }

    pub fn cache_warehouse_review(
        &mut self,
        list: &WarehouseList,
        balances: &[WarehouseStock],
    ) -> Result<()> {
        self.write_transaction(|store| {
            if !store.can_read_cached_orders()
                || store.verified_reviewed_generation()? != list.generation
                || balances
                    .iter()
                    .any(|page| page.generation != list.generation)
            {
                return Err(CoreError::CalendarGenerationChanged);
            }
            Self::set_meta_at(&store.conn, "warehouse:list", &serde_json::to_string(list)?)?;
            for page in balances {
                store.cache_warehouse_balances(page)?;
            }
            Ok(())
        })
    }

    pub fn finish_warehouse_transfer_review(
        &mut self,
        generation: &str,
        conflict: &str,
        recorded: &RecordedWarehouseTransfer,
    ) -> Result<()> {
        self.write_transaction(|store| {
            if store.verified_reviewed_generation()? != generation
                || !store.can_read_cached_orders()
            {
                return Err(CoreError::CalendarGenerationChanged);
            }
            let row = store
                .conflict(conflict)?
                .filter(|row| row.kind == TRANSFER)
                .ok_or_else(|| CoreError::NotFound("warehouse transfer".into()))?;
            let proposal: WarehouseTransfer = serde_json::from_value(row.payload)?;
            if !recorded.matches(&proposal) {
                return Err(CoreError::CatalogueVersionChanged);
            }
            store.resolve_conflict(conflict, "recorded")
        })
    }

    pub fn queue_warehouse_edit(
        &mut self,
        generation: &str,
        mut edit: WarehouseEdit,
        replaces: Option<&str>,
    ) -> Result<()> {
        if !edit.normalize() {
            return Err(CoreError::Invalid("Invalid warehouse name".into()));
        }
        self.write_transaction(|store| {
            let list = store.warehouses_for_write(generation)?;
            let id = edit.id.to_string();
            if edit.version
                != list
                    .warehouses
                    .iter()
                    .find(|row| row.id == Some(edit.id))
                    .map_or(0, |row| row.version)
            {
                return Err(CoreError::CatalogueVersionChanged);
            }
            if store.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM outbox WHERE kind = ?1 AND entity_id = ?2)",
                params![SAVE, id],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(CoreError::CatalogueEditPending);
            }
            if let Some(previous) = replaces {
                store
                    .conflict(previous)?
                    .filter(|row| row.kind == SAVE && row.entity_id == id)
                    .ok_or_else(|| CoreError::NotFound("warehouse proposal".into()))?;
                store.resolve_conflict(previous, "resubmitted")?;
            }
            store.enqueue(SAVE, &id, serde_json::to_value(edit)?)?;
            Ok(())
        })
    }

    pub fn queue_warehouse_transfer(
        &mut self,
        generation: &str,
        mut transfer: WarehouseTransfer,
        replaces: Option<&str>,
    ) -> Result<()> {
        if !transfer.normalize() {
            return Err(CoreError::Invalid("Invalid warehouse transfer".into()));
        }
        self.write_transaction(|store| {
            let list = store.warehouses_for_write(generation)?;
            for id in [transfer.source_id, transfer.destination_id] {
                if !list.warehouses.iter().any(|row| row.id == id && row.active) {
                    return Err(CoreError::CatalogueVersionChanged);
                }
            }
            for line in &transfer.lines {
                let current = store.read_warehouse_cache::<WarehouseBalance>(&balance_key(
                    transfer.source_id,
                    line.product_id,
                ))?;
                if !current.is_some_and(|row| {
                    row.version == line.version && row.available() >= line.quantity
                }) {
                    return Err(CoreError::CatalogueVersionChanged);
                }
                if store.has_pending_location_stock(line.product_id)? {
                    return Err(CoreError::CatalogueEditPending);
                }
            }
            if let Some(previous) = replaces {
                store
                    .conflict(previous)?
                    .filter(|row| row.kind == TRANSFER && row.entity_id == transfer.id.to_string())
                    .ok_or_else(|| CoreError::NotFound("warehouse proposal".into()))?;
                store.resolve_conflict(previous, "resubmitted")?;
            }
            store.enqueue(
                TRANSFER,
                &transfer.id.to_string(),
                serde_json::to_value(transfer)?,
            )?;
            Ok(())
        })
    }

    pub(crate) fn has_pending_location_stock(&self, product: Uuid) -> Result<bool> {
        Ok(self.pending_stock(product)?.is_some() || self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE kind = ?1 AND json_extract(payload, '$.productId') = ?3
             UNION ALL SELECT 1 FROM outbox, json_each(outbox.payload, '$.lines') AS line
             WHERE outbox.kind IN (?2, 'stock.receipt') AND json_extract(line.value, '$.productId') = ?3)",
            params![ADJUST, TRANSFER, product.to_string()],
            |row| row.get(0),
        )?)
    }

    pub fn queue_warehouse_adjustment(
        &mut self,
        generation: &str,
        mut adjustment: WarehouseAdjustment,
        replaces: Option<&str>,
    ) -> Result<()> {
        if !adjustment.normalize() {
            return Err(CoreError::Invalid("Invalid stock adjustment".into()));
        }
        self.write_transaction(|store| {
            let list = store.warehouses_for_write(generation)?;
            store.enqueue_adjustment(&list, &adjustment)?;
            let id = adjustment.id.to_string();
            if let Some(previous) = replaces {
                store
                    .conflict(previous)?
                    .filter(|row| row.kind == ADJUST && row.entity_id == id)
                    .ok_or_else(|| CoreError::NotFound("stock adjustment".into()))?;
                store.resolve_conflict(previous, "resubmitted")?;
            }
            store.enqueue(ADJUST, &id, serde_json::to_value(adjustment)?)?;
            Ok(())
        })
    }

    /// Queues a ± adjustment made from the product list. The listed product is the reviewed
    /// main-location balance; it is cached (unless a newer balance is) so the queue checks the
    /// adjustment the same way as one made from the warehouse view.
    pub fn queue_quick_adjustment(
        &mut self,
        product: &crate::inventory::Product,
        mut adjustment: WarehouseAdjustment,
    ) -> Result<()> {
        if !adjustment.normalize() || adjustment.warehouse_id.0.is_some() {
            return Err(CoreError::Invalid("Invalid stock adjustment".into()));
        }
        let balance = product.main_balance();
        if !adjustment.matches_balance(&balance) {
            return Err(CoreError::CatalogueVersionChanged);
        }
        self.write_transaction(|store| {
            let generation = store.verified_reviewed_generation()?;
            if !store.can_queue_product_edits() {
                return Err(CoreError::CalendarGenerationChanged);
            }
            let list = match store
                .cached_warehouses()?
                .filter(|list| list.generation == generation)
            {
                Some(list) => list,
                None => {
                    // The main location always exists; other warehouses load with their view.
                    let list = WarehouseList {
                        warehouses: vec![crate::warehouses::Warehouse {
                            id: None,
                            name: None,
                            active: true,
                            version: 1,
                        }],
                        generation: generation.clone(),
                    };
                    Self::set_meta_at(
                        &store.conn,
                        "warehouse:list",
                        &serde_json::to_string(&list)?,
                    )?;
                    list
                }
            };
            let key = balance_key(None, product.id);
            if store
                .read_warehouse_cache::<WarehouseBalance>(&key)?
                .is_none_or(|current| current.version <= balance.version)
            {
                Self::set_meta_at(&store.conn, &key, &serde_json::to_string(&balance)?)?;
            }
            store.enqueue_adjustment(&list, &adjustment)?;
            store.enqueue(
                ADJUST,
                &adjustment.id.to_string(),
                serde_json::to_value(&adjustment)?,
            )?;
            Ok(())
        })
    }

    /// Queues a physical stock count: one count adjustment for each product whose counted units
    /// differ from the balance it was counted against. All lines are checked first and queued in
    /// one transaction, so a count is never left half queued. Returns how many were queued.
    pub fn queue_stock_count(
        &mut self,
        generation: &str,
        location: Option<Uuid>,
        reason: &str,
        counts: &[CountedUnits],
    ) -> Result<usize> {
        let mut adjustments = Vec::new();
        for line in counts {
            if line.quantity == line.reviewed_on_hand {
                continue;
            }
            if counts
                .iter()
                .filter(|other| other.product_id == line.product_id)
                .count()
                > 1
            {
                return Err(CoreError::Invalid("A product was counted twice".into()));
            }
            let mut adjustment = WarehouseAdjustment {
                id: Uuid::now_v7(),
                warehouse_id: WarehouseLocation(location),
                product_id: line.product_id,
                kind: StockKind::Count,
                quantity: line.quantity,
                version: line.version,
                reviewed_on_hand: line.reviewed_on_hand,
                reason: reason.to_owned(),
                reason_code: None,
                client_id: None,
                staff_id: None,
            };
            if !adjustment.normalize() {
                return Err(CoreError::Invalid("Invalid stock count".into()));
            }
            adjustments.push(adjustment);
        }
        if adjustments.is_empty() {
            return Ok(0);
        }
        self.write_transaction(|store| {
            let list = store.warehouses_for_write(generation)?;
            for adjustment in &adjustments {
                store.enqueue_adjustment(&list, adjustment)?;
                store.enqueue(
                    ADJUST,
                    &adjustment.id.to_string(),
                    serde_json::to_value(adjustment)?,
                )?;
            }
            Ok(adjustments.len())
        })
    }

    /// Checks an adjustment against the cached balance it was reviewed from.
    fn enqueue_adjustment(
        &self,
        list: &WarehouseList,
        adjustment: &WarehouseAdjustment,
    ) -> Result<()> {
        let location = adjustment.warehouse_id.0;
        if !list.has_active_location(location) {
            return Err(CoreError::CatalogueVersionChanged);
        }
        let Some(balance) = self
            .read_warehouse_cache::<WarehouseBalance>(&balance_key(
                location,
                adjustment.product_id,
            ))?
            .filter(|balance| adjustment.matches_balance(balance))
        else {
            return Err(CoreError::CatalogueVersionChanged);
        };
        if !adjustment.fits(&balance) {
            return Err(CoreError::Invalid(
                "Invalid quantity for the reviewed warehouse balance".into(),
            ));
        }
        if self.has_pending_location_stock(adjustment.product_id)? {
            return Err(CoreError::CatalogueEditPending);
        }
        Ok(())
    }

    pub fn finish_warehouse_adjustment_review(
        &mut self,
        generation: &str,
        conflict: &str,
        recorded: &RecordedAdjustment,
    ) -> Result<()> {
        self.write_transaction(|store| {
            if store.verified_reviewed_generation()? != generation
                || !store.can_read_cached_orders()
            {
                return Err(CoreError::CalendarGenerationChanged);
            }
            let row = store
                .conflict(conflict)?
                .filter(|row| row.kind == ADJUST)
                .ok_or_else(|| CoreError::NotFound("stock adjustment".into()))?;
            let proposal: WarehouseAdjustment = serde_json::from_value(row.payload)?;
            if !proposal.matches(recorded) {
                return Err(CoreError::CatalogueVersionChanged);
            }
            store.resolve_conflict(conflict, "recorded")
        })
    }

    fn warehouses_for_write(&self, generation: &str) -> Result<WarehouseList> {
        if self.verified_reviewed_generation()? != generation || !self.can_queue_product_edits() {
            return Err(CoreError::CalendarGenerationChanged);
        }
        self.cached_warehouses()?
            .filter(|list| list.generation == generation)
            .ok_or(CoreError::CalendarGenerationChanged)
    }
}
