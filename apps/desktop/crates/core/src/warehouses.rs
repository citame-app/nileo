use crate::inventory::Pagination;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const SAVE: &str = "warehouse.save";
pub const TRANSFER: &str = "warehouse.transfer";

pub(crate) fn location_key(id: Option<Uuid>) -> String {
    id.map_or_else(|| "main".into(), |id| id.to_string())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warehouse {
    pub id: Option<Uuid>,
    pub name: Option<String>,
    pub active: bool,
    pub version: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WarehouseList {
    pub warehouses: Vec<Warehouse>,
    pub generation: String,
}

impl WarehouseList {
    pub fn has_active_location(&self, id: Option<Uuid>) -> bool {
        self.warehouses.iter().any(|row| row.id == id && row.active)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarehouseBalance {
    pub product_id: Uuid,
    pub sku: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo_version: Option<Uuid>,
    pub version: u32,
    pub on_hand: u32,
    pub reserved: u32,
}

impl WarehouseBalance {
    pub fn available(&self) -> u32 {
        self.on_hand.saturating_sub(self.reserved)
    }
}

/** Products a stock count lists per page: every active one, with or without units. */
pub const COUNT_PAGE_SIZE: u32 = 50;

/** Units counted on the shelf for one product, against the balance shown while counting. */
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CountedUnits {
    pub product_id: Uuid,
    pub version: u32,
    pub reviewed_on_hand: u32,
    pub quantity: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WarehouseStock {
    pub warehouse: Warehouse,
    pub products: Vec<WarehouseBalance>,
    pub generation: String,
    pub pagination: Pagination,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WarehouseEdit {
    pub id: Uuid,
    pub name: String,
    pub version: u32,
    pub active: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferLine {
    pub product_id: Uuid,
    pub quantity: u32,
    pub version: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarehouseTransfer {
    pub id: Uuid,
    pub source_id: Option<Uuid>,
    pub destination_id: Option<Uuid>,
    pub reason: String,
    pub lines: Vec<TransferLine>,
}

impl WarehouseEdit {
    pub(crate) fn normalize(&mut self) -> bool {
        self.name = crate::trim_like_javascript(&self.name).to_owned();
        !self.name.is_empty()
            && self.name.encode_utf16().count() <= 100
            && !self.name.contains('\0')
    }
}

impl WarehouseTransfer {
    pub(crate) fn normalize(&mut self) -> bool {
        self.reason = crate::trim_like_javascript(&self.reason).to_owned();
        self.source_id != self.destination_id
            && !self.reason.is_empty()
            && self.reason.encode_utf16().count() <= 300
            && !self.reason.contains('\0')
            && (1..=50).contains(&self.lines.len())
            && self
                .lines
                .iter()
                .all(|line| (1..=999_999_999).contains(&line.quantity))
            && self
                .lines
                .iter()
                .map(|line| line.product_id)
                .collect::<std::collections::HashSet<_>>()
                .len()
                == self.lines.len()
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedWarehouseTransfer {
    pub id: Uuid,
    pub source_id: Option<Uuid>,
    pub source_name: Option<String>,
    pub destination_id: Option<Uuid>,
    pub destination_name: Option<String>,
    pub reason: String,
    pub lines: Vec<RecordedTransferLine>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedTransferLine {
    pub product_id: Uuid,
    pub sku: String,
    pub name: String,
    pub quantity: u32,
}

impl RecordedWarehouseTransfer {
    pub fn matches(&self, proposed: &WarehouseTransfer) -> bool {
        self.id == proposed.id
            && self.source_id == proposed.source_id
            && self.destination_id == proposed.destination_id
            && self.reason == proposed.reason
            && self.lines.len() == proposed.lines.len()
            && proposed.lines.iter().all(|planned| {
                self.lines.iter().any(|recorded| {
                    planned.product_id == recorded.product_id
                        && planned.quantity == recorded.quantity
                })
            })
    }
}

pub enum PendingWarehouseChange {
    Edit(WarehouseEdit),
    Transfer(WarehouseTransfer),
    Adjustment(WarehouseAdjustment),
}

pub const ADJUST: &str = "warehouse.adjust";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct WarehouseLocation(pub Option<Uuid>);

impl TryFrom<String> for WarehouseLocation {
    type Error = uuid::Error;

    fn try_from(key: String) -> Result<Self, Self::Error> {
        if key == "main" {
            return Ok(Self(None));
        }
        Ok(Self(Some(key.parse()?)))
    }
}

impl From<WarehouseLocation> for String {
    fn from(location: WarehouseLocation) -> Self {
        location_key(location.0)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarehouseAdjustment {
    pub id: Uuid,
    pub warehouse_id: WarehouseLocation,
    pub product_id: Uuid,
    pub kind: crate::inventory::StockKind,
    pub quantity: u32,
    pub version: u32,
    pub reviewed_on_hand: u32,
    pub reason: String,
    /// Typed reason; with it the free-text reason is an optional note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<crate::inventory::ReasonCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staff_id: Option<Uuid>,
}

impl WarehouseAdjustment {
    pub(crate) fn normalize(&mut self) -> bool {
        use crate::inventory::StockKind;
        self.reason = crate::trim_like_javascript(&self.reason).to_owned();
        let allowed_kind = match self.kind {
            StockKind::Receive | StockKind::Consume => self.quantity > 0,
            StockKind::Count => true,
            _ => false,
        };
        let minimum = if self.reason_code.is_some() { 0 } else { 3 };
        allowed_kind
            && self.quantity <= 999_999_999
            && (minimum..=300).contains(&self.reason.encode_utf16().count())
            && !self.reason.contains('\0')
            && (self.kind == StockKind::Consume
                || (self.client_id.is_none() && self.staff_id.is_none()))
    }

    /// Reason text the server records: the note, or the code when there is no note.
    fn recorded_reason(&self) -> &str {
        match self.reason_code {
            Some(code) if self.reason.is_empty() => code.as_str(),
            _ => &self.reason,
        }
    }

    /// A ± adjustment of the main location from the product list: a positive change receives
    /// units and a negative one consumes them, both with a typed reason and an optional note.
    pub fn quick(
        product: &crate::inventory::Product,
        change: i64,
        code: crate::inventory::ReasonCode,
        note: &str,
    ) -> Option<Self> {
        use crate::inventory::StockKind;
        let quantity = u32::try_from(change.unsigned_abs()).ok()?;
        let mut adjustment = Self {
            id: Uuid::now_v7(),
            warehouse_id: WarehouseLocation(None),
            product_id: product.id,
            kind: if change > 0 {
                StockKind::Receive
            } else {
                StockKind::Consume
            },
            quantity,
            version: product.version,
            reviewed_on_hand: product.main_balance().on_hand,
            reason: note.to_owned(),
            reason_code: Some(code),
            client_id: None,
            staff_id: None,
        };
        (product.can_manage && adjustment.normalize() && adjustment.fits(&product.main_balance()))
            .then_some(adjustment)
    }

    pub(crate) fn matches_balance(&self, balance: &WarehouseBalance) -> bool {
        self.product_id == balance.product_id
            && self.version == balance.version
            && self.reviewed_on_hand == balance.on_hand
    }

    pub(crate) fn fits(&self, balance: &WarehouseBalance) -> bool {
        use crate::inventory::StockKind;
        match self.kind {
            StockKind::Receive => balance
                .on_hand
                .checked_add(self.quantity)
                .is_some_and(|next| next <= 999_999_999),
            StockKind::Consume => balance.available() >= self.quantity,
            StockKind::Count => self.quantity >= balance.reserved,
            _ => false,
        }
    }

    pub fn matches(&self, recorded: &RecordedAdjustment) -> bool {
        let row = &recorded.movement;
        row.id == self.id
            && row.product_id == self.product_id
            && row.warehouse_id == self.warehouse_id.0
            && row.kind == self.kind
            && row.reason == self.recorded_reason()
            && row.reason_code == self.reason_code
            && recorded.review.version == self.version
            && recorded.review.on_hand == self.reviewed_on_hand
            && recorded.review.quantity == self.quantity
    }
}

#[derive(Debug, Deserialize)]
pub struct RecordedAdjustment {
    #[serde(flatten)]
    pub movement: crate::inventory::StockMovement,
    pub review: AdjustmentReview,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustmentReview {
    pub version: u32,
    pub on_hand: u32,
    pub quantity: u32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inventory::{Product, ReasonCode, StockKind};

    fn product(on_hand: u32, reserved: u32) -> Product {
        serde_json::from_value(serde_json::json!({
            "id": "0198f5a0-7b1c-7000-8000-000000000a01",
            "name": "Repair shampoo",
            "sku": "SHAMPOO",
            "stockOnHand": on_hand,
            "stockReserved": reserved,
            "available": on_hand - reserved,
            "unitLabel": "unit",
            "priceCents": 2420,
            "currency": "EUR",
            "active": true,
            "version": 4,
            "canManage": true
        }))
        .unwrap()
    }

    #[test]
    fn quick_adjustments_receive_or_consume_with_a_typed_reason() {
        let item = product(5, 1);
        let added = WarehouseAdjustment::quick(&item, 3, ReasonCode::Receipt, "  ").unwrap();
        assert_eq!((added.kind, added.quantity), (StockKind::Receive, 3));
        assert_eq!((added.version, added.reviewed_on_hand), (4, 5));
        let body = serde_json::to_value(&added).unwrap();
        assert_eq!(body["reasonCode"], "receipt");
        assert_eq!(body["reason"], "");
        assert_eq!(body["warehouseId"], "main");
        assert!(body.get("clientId").is_none() && body.get("staffId").is_none());
        let broken = WarehouseAdjustment::quick(&item, -4, ReasonCode::Breakage, "Fell").unwrap();
        assert_eq!((broken.kind, broken.quantity), (StockKind::Consume, 4));
        // Reserved units stay out of reach, and nothing changes without a quantity.
        assert!(WarehouseAdjustment::quick(&item, -5, ReasonCode::Breakage, "").is_none());
        assert!(WarehouseAdjustment::quick(&item, 0, ReasonCode::Other, "").is_none());
        let mut reader = item.clone();
        reader.can_manage = false;
        assert!(WarehouseAdjustment::quick(&reader, 1, ReasonCode::Other, "").is_none());
    }

    #[test]
    fn a_recorded_quick_adjustment_matches_the_code_standing_in_for_its_note() {
        let item = product(5, 0);
        let adjustment = WarehouseAdjustment::quick(&item, -2, ReasonCode::Expired, "").unwrap();
        let recorded = |reason: &str, code: &str| -> RecordedAdjustment {
            serde_json::from_value(serde_json::json!({
                "id": adjustment.id,
                "productId": item.id,
                "kind": "consume",
                "quantityDelta": -2,
                "reason": reason,
                "reasonCode": code,
                "createdAt": "2026-12-01T10:00:00.000Z",
                "review": {"version": 4, "onHand": 5, "quantity": 2}
            }))
            .unwrap()
        };
        assert!(adjustment.matches(&recorded("expired", "expired")));
        assert!(!adjustment.matches(&recorded("expired", "breakage")));
        // Without a typed reason the note is still required.
        let mut untyped = adjustment.clone();
        untyped.reason_code = None;
        assert!(!untyped.normalize());
    }
}
