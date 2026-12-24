//! Inventory catalog and product metadata served by Nileo's inventory API.

use crate::sync::TransportError;
use serde::{Deserialize, Serialize};
use url::form_urlencoded;
use uuid::Uuid;

pub const LIVE_TOPIC: &str = "commerce";
pub const MAX_PAGE: u32 = 100_000;
pub const PRODUCTS_PATH: &str = "/admin/inventory/products";
const LEDGER_PATH: &str = "/admin/inventory/movements";
pub type ProductId = Uuid;
pub type StockRequestId = Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StockReturnAttempt {
    pub(crate) product_id: Uuid,
    pub(crate) receipt_id: Uuid,
    pub(crate) command: StockReturnCommand,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StockReturnCommand {
    pub(crate) actor_user_id: String,
    pub(crate) checkout_line_id: Uuid,
    pub(crate) quantity: u32,
    pub(crate) reason: String,
    pub(crate) generation: String,
    pub(crate) idempotency_key: StockRequestId,
}

impl StockReturnAttempt {
    pub fn valid_input(quantity: u32, maximum: u32, reason: &str) -> bool {
        (1..=maximum).contains(&quantity)
            && (3..=300).contains(&reason.trim().encode_utf16().count())
    }

    pub fn reason(&self) -> &str {
        &self.command.reason
    }

    pub fn line_id(&self) -> Uuid {
        self.command.checkout_line_id
    }

    pub fn quantity(&self) -> u32 {
        self.command.quantity
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProductActivity {
    #[default]
    Active,
    Archived,
    All,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProductSort {
    #[default]
    NameAscending,
    NameDescending,
    Updated,
    Stock,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProductPageSize {
    #[default]
    Twenty,
    Fifty,
    Hundred,
}

impl ProductPageSize {
    pub const fn number(self) -> u32 {
        match self {
            Self::Twenty => 20,
            Self::Fifty => 50,
            Self::Hundred => 100,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProductQuery {
    pub search: String,
    pub activity: ProductActivity,
    pub category: Option<String>,
    pub brand: Option<String>,
    pub category_id: Option<Uuid>,
    pub brand_id: Option<Uuid>,
    pub subcategory_id: Option<Uuid>,
    pub resellable: Option<bool>,
    pub low_stock: bool,
    pub sort: ProductSort,
    pub page_size: ProductPageSize,
}

impl ProductQuery {
    pub fn new(search: &str, include_archived: bool) -> Option<Self> {
        let query = Self {
            activity: if include_archived {
                ProductActivity::All
            } else {
                ProductActivity::Active
            },
            ..Self::default()
        };
        query.with_search(search)
    }

    pub fn with_search(mut self, search: &str) -> Option<Self> {
        let search = crate::trim_like_javascript(search);
        if search.encode_utf16().count() > 100 || search.contains('\0') {
            return None;
        }
        self.search = search.to_owned();
        Some(self)
    }

    fn parameters(&self, ordered: bool) -> String {
        let mut query = form_urlencoded::Serializer::new(String::new());
        query.append_pair("search", &self.search).append_pair(
            "active",
            match self.activity {
                ProductActivity::Active => "active",
                ProductActivity::Archived => "inactive",
                ProductActivity::All => "all",
            },
        );
        if let Some(category) = self.category_id {
            query.append_pair("categoryId", &category.to_string());
        } else if let Some(category) = &self.category {
            query.append_pair("category", category);
        }
        if let Some(subcategory) = self.subcategory_id {
            query.append_pair("subcategoryId", &subcategory.to_string());
        }
        if let Some(brand) = self.brand_id {
            query.append_pair("brandId", &brand.to_string());
        } else if let Some(brand) = &self.brand {
            query.append_pair("brand", brand);
        }
        if let Some(resellable) = self.resellable {
            query.append_pair("resellable", if resellable { "true" } else { "false" });
        }
        if self.low_stock {
            query.append_pair("lowStock", "true");
        }
        if ordered {
            query.append_pair(
                "sort",
                match self.sort {
                    ProductSort::NameAscending => "name_asc",
                    ProductSort::NameDescending => "name_desc",
                    ProductSort::Updated => "updated_desc",
                    ProductSort::Stock => "stock_asc",
                },
            );
        }
        query.finish()
    }

    pub(crate) fn path(&self, page: u32) -> String {
        format!(
            "{PRODUCTS_PATH}?{}&page={page}&pageSize={}",
            self.parameters(true),
            self.page_size.number()
        )
    }

    pub(crate) fn export_path(&self) -> String {
        format!("{PRODUCTS_PATH}/export?{}", self.parameters(true))
    }

    pub(crate) fn report_path(&self) -> String {
        format!("{PRODUCTS_PATH}/report?{}", self.parameters(false))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryReport {
    pub products: u64,
    pub on_hand: u64,
    pub reserved: u64,
    pub low_stock_products: u64,
    pub valuation: Option<InventoryValuation>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryValuation {
    pub currency: String,
    pub known_cost_cents: String,
    pub products_missing_cost: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct InventoryFacets {
    pub categories: Vec<String>,
    pub brands: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LedgerKind {
    Movement(StockKind),
    Transfer,
}

impl LedgerKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Movement(kind) => kind.as_str(),
            Self::Transfer => "transfer",
        }
    }

    fn includes(self, movement: &StockMovement) -> bool {
        match self {
            Self::Transfer => movement.transfer_id.is_some(),
            Self::Movement(kind) => movement.transfer_id.is_none() && movement.kind == kind,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LedgerQuery {
    search: String,
    pub kind: Option<LedgerKind>,
    pub warehouse: Option<crate::warehouses::WarehouseLocation>,
    pub reason_code: Option<ReasonCode>,
    pub anchor: Option<String>,
}

impl LedgerQuery {
    pub fn new(search: &str, kind: Option<LedgerKind>) -> Option<Self> {
        let search = trim_form_value(search);
        (search.encode_utf16().count() <= 100 && !search.contains('\0')).then(|| Self {
            search: search.to_owned(),
            kind,
            warehouse: None,
            reason_code: None,
            anchor: None,
        })
    }

    pub(crate) fn includes(&self, movement: &StockMovement) -> bool {
        self.kind.is_none_or(|kind| kind.includes(movement))
            && self
                .warehouse
                .is_none_or(|warehouse| movement.warehouse_id == warehouse.0)
            && self
                .reason_code
                .is_none_or(|code| movement.reason_code == Some(code))
    }

    fn filters(&self) -> String {
        let mut query = form_urlencoded::Serializer::new(String::new());
        query.append_pair("search", &self.search);
        if let Some(kind) = self.kind {
            query.append_pair("kind", kind.as_str());
        }
        if let Some(warehouse) = self.warehouse {
            query.append_pair("warehouseId", &String::from(warehouse));
        }
        if let Some(code) = self.reason_code {
            query.append_pair("reasonCode", code.as_str());
        }
        if let Some(anchor) = &self.anchor {
            query.append_pair("anchor", anchor);
        }
        query.finish()
    }

    pub(crate) fn list_path(&self, page: u32) -> String {
        format!("{LEDGER_PATH}?{}&page={page}", self.filters())
    }

    pub(crate) fn export_path(&self) -> String {
        format!("{LEDGER_PATH}/export?{}", self.filters())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PackageContent {
    pub quantity: String,
    pub unit: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidPackageContent;

#[derive(Debug, thiserror::Error)]
pub enum ContentWriteError {
    #[error("Another session changed this product")]
    Conflict,
    #[error(transparent)]
    Transport(#[from] TransportError),
}

fn trim_form_value(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

impl PackageContent {
    pub fn parse(quantity: &str, unit: &str) -> Result<Option<Self>, InvalidPackageContent> {
        let (quantity, unit) = (trim_form_value(quantity), trim_form_value(unit));
        if quantity.is_empty() && unit.is_empty() {
            return Ok(None);
        }
        let normalized = quantity.replace(',', ".");
        let (integer, fraction) = normalized.split_once('.').unwrap_or((&normalized, ""));
        if !(1..=9).contains(&integer.len())
            || !integer.bytes().all(|b| b.is_ascii_digit())
            || (normalized.contains('.') && !(1..=3).contains(&fraction.len()))
            || !fraction.bytes().all(|b| b.is_ascii_digit())
            || !(1..=20).contains(&unit.encode_utf16().count())
            || unit.contains('\0')
        {
            return Err(InvalidPackageContent);
        }
        let integer = integer.trim_start_matches('0');
        let fraction = fraction.trim_end_matches('0');
        let quantity = match (integer, fraction) {
            ("", "") => return Err(InvalidPackageContent),
            (integer, "") => integer.to_owned(),
            ("", fraction) => format!("0.{fraction}"),
            _ => format!("{integer}.{fraction}"),
        };
        Ok(Some(Self {
            quantity,
            unit: unit.to_owned(),
        }))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Product {
    pub id: ProductId,
    pub name: String,
    pub photo_version: Option<Uuid>,
    pub sku: String,
    pub barcode: Option<String>,
    pub category: Option<String>,
    pub brand: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<crate::inventory_classifications::ClassificationAssignment>,
    pub description: Option<String>,
    pub storage_location: Option<String>,
    pub stock_on_hand: u32,
    pub stock_reserved: u32,
    #[serde(default)]
    pub stock_allocated: u32,
    pub available: u32,
    pub sellable_available: Option<u32>,
    pub unit_label: String,
    pub package_content: Option<PackageContent>,
    pub price_cents: i64,
    pub cost_cents: Option<i64>,
    /// Purchase costs; only sent to people who can read costs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub costing: Option<ProductCosting>,
    #[serde(default)]
    pub tax_basis_points: u32,
    #[serde(default)]
    pub resellable: bool,
    pub target_stock: Option<u32>,
    #[serde(default)]
    pub low_stock_threshold: u32,
    #[serde(default)]
    pub low_stock: bool,
    pub currency: String,
    pub active: bool,
    pub version: u32,
    pub inventory_generation: Option<String>,
    #[serde(default)]
    pub can_manage: bool,
}

/// Purchase prices of a product: the latest delivery price, the weighted average, the value of
/// the units on hand and the margin per unit against the sale price without tax.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductCosting {
    pub last_cost_cents: Option<i64>,
    pub last_cost_at: Option<chrono::DateTime<chrono::Utc>>,
    pub average_cost_cents: Option<i64>,
    /// Exact cents as decimal digits; it can exceed what a JavaScript number holds.
    pub stock_value_cents: Option<String>,
    pub unit_margin_cents: Option<i64>,
}

impl ProductCosting {
    /// The stock value in cents, when it fits the formatter.
    pub fn stock_value(&self) -> Option<i64> {
        self.stock_value_cents.as_deref()?.parse().ok()
    }
}

impl Product {
    /// Clears every cost field, for people who lost permission to read costs.
    pub fn redact_costs(&mut self) {
        self.cost_cents = None;
        self.costing = None;
    }

    /// Main-location balance as the warehouse queue reviews it: units outside other warehouses.
    pub fn main_balance(&self) -> crate::warehouses::WarehouseBalance {
        crate::warehouses::WarehouseBalance {
            product_id: self.id,
            sku: self.sku.clone(),
            name: self.name.clone(),
            photo_version: self.photo_version,
            version: self.version,
            on_hand: self.stock_on_hand.saturating_sub(self.stock_allocated),
            reserved: self.stock_reserved,
        }
    }

    /// Unit purchase price to suggest on a delivery line: the price agreed on the supplier
    /// order when there is one, otherwise the latest purchase price.
    pub fn suggested_purchase_cost(&self, ordered: Option<i64>) -> Option<i64> {
        ordered.or_else(|| self.costing.as_ref().and_then(|cost| cost.last_cost_cents))
    }

    /// Units to order for a low-stock product: up to its target stock, or one above the
    /// minimum when it has no target. Never less than one; mirrors the web suggestion.
    pub fn reorder_quantity(&self) -> u32 {
        let goal = self
            .target_stock
            .unwrap_or_else(|| self.low_stock_threshold.saturating_add(1));
        goal.saturating_sub(self.available).max(1)
    }

    /// Active products at or below their minimum, the whole first page for a suggested order.
    pub fn low_stock_query() -> ProductQuery {
        ProductQuery {
            low_stock: true,
            page_size: ProductPageSize::Hundred,
            ..ProductQuery::new("", false).expect("an empty search is valid")
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPage {
    pub products: Vec<Product>,
    pub pagination: Pagination,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StockKind {
    Opening,
    #[default]
    Receive,
    Consume,
    Count,
    Sale,
    Return,
}

impl StockKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Opening => "opening",
            Self::Receive => "receive",
            Self::Consume => "consume",
            Self::Count => "count",
            Self::Sale => "sale",
            Self::Return => "return",
        }
    }
}

/// Typed reason of a manual stock adjustment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasonCode {
    Receipt,
    InternalUse,
    Breakage,
    Expired,
    Gift,
    CountCorrection,
    Other,
}

impl ReasonCode {
    pub const ALL: [Self; 7] = [
        Self::Receipt,
        Self::InternalUse,
        Self::Breakage,
        Self::Expired,
        Self::Gift,
        Self::CountCorrection,
        Self::Other,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Receipt => "receipt",
            Self::InternalUse => "internal_use",
            Self::Breakage => "breakage",
            Self::Expired => "expired",
            Self::Gift => "gift",
            Self::CountCorrection => "count_correction",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockMovement {
    pub id: Uuid,
    pub product_id: ProductId,
    pub kind: StockKind,
    pub quantity_delta: i64,
    pub reason: String,
    #[serde(default)]
    pub reason_code: Option<ReasonCode>,
    #[serde(default)]
    pub client_id: Option<Uuid>,
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub staff_id: Option<Uuid>,
    #[serde(default)]
    pub staff_name: Option<String>,
    pub receipt_id: Option<Uuid>,
    pub warehouse_id: Option<Uuid>,
    pub warehouse_name: Option<String>,
    pub transfer_id: Option<Uuid>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

impl StockMovement {
    /// The free-text note of a movement, without repeating its typed reason.
    pub fn note(&self) -> Option<&str> {
        let reason = self.reason.trim();
        (!reason.is_empty() && self.reason_code.is_none_or(|code| code.as_str() != reason))
            .then_some(reason)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MovementPage {
    pub movements: Vec<StockMovement>,
    pub pagination: Pagination,
    pub inventory_generation: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerMovement {
    #[serde(flatten)]
    pub movement: StockMovement,
    pub product_name: String,
    pub sku: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerPage {
    pub movements: Vec<LedgerMovement>,
    pub pagination: Pagination,
    pub anchor: Option<String>,
    #[serde(default)]
    pub has_newer: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockCommand {
    pub kind: StockKind,
    pub quantity: u32,
    pub reason: String,
    pub version: u32,
    pub generation: String,
    pub idempotency_key: StockRequestId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warehouse_id: Option<String>,
    /// Client and staff member of a salon use; only sent with `consume`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staff_id: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingStock {
    pub product_id: ProductId,
    pub command: StockCommand,
}

impl PendingStock {
    pub fn prepare(
        product: &Product,
        kind: StockKind,
        quantity: &str,
        reason: &str,
    ) -> Option<Self> {
        let quantity = trim_form_value(quantity);
        if !quantity.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let quantity = quantity.parse::<u32>().ok()?;
        let reason = trim_form_value(reason);
        let physical = match kind {
            StockKind::Receive if quantity > 0 => product.stock_on_hand.checked_add(quantity)?,
            StockKind::Consume if quantity > 0 => product.stock_on_hand.checked_sub(quantity)?,
            StockKind::Count => quantity.checked_add(product.stock_allocated)?,
            _ => return None,
        };
        if !product.can_manage
            || !(product
                .stock_reserved
                .saturating_add(product.stock_allocated)..=999_999_999)
                .contains(&physical)
            || !(3..=300).contains(&reason.encode_utf16().count())
            || reason.contains('\0')
        {
            return None;
        }
        Some(Self {
            product_id: product.id,
            command: StockCommand {
                kind,
                quantity,
                reason: reason.into(),
                version: product.version,
                generation: product.inventory_generation.clone()?,
                idempotency_key: Uuid::now_v7(),
                warehouse_id: (kind == StockKind::Count && product.stock_allocated > 0)
                    .then(|| "main".to_owned()),
                client_id: None,
                staff_id: None,
            },
        })
    }

    /// Records who a salon use was for and who used it; other movements ignore them.
    pub fn for_usage(mut self, client_id: Option<Uuid>, staff_id: Option<Uuid>) -> Self {
        if self.command.kind == StockKind::Consume {
            self.command.client_id = client_id;
            self.command.staff_id = staff_id;
        }
        self
    }
}

/// One field of a product change, with its values before and after when they were kept.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ProductChange {
    pub field: String,
    #[serde(default, deserialize_with = "present")]
    pub before: Option<ChangeValue>,
    #[serde(default, deserialize_with = "present")]
    pub after: Option<ChangeValue>,
}

/// A recorded value; the change keeps `None` instead for older entries that only named the field.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum ChangeValue {
    Null,
    Bool(bool),
    Number(i64),
    Text(String),
}

/// Distinguishes an explicit JSON `null` (a cleared value) from an absent key (not recorded).
fn present<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ChangeValue>, D::Error> {
    let value = Option::<ChangeValue>::deserialize(deserializer)?;
    Ok(Some(value.unwrap_or(ChangeValue::Null)))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProductHistoryAction {
    Created,
    Updated,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductHistoryEntry {
    pub id: Uuid,
    pub action: ProductHistoryAction,
    pub at: chrono::DateTime<chrono::Utc>,
    pub actor_name: Option<String>,
    pub changes: Vec<ProductChange>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ProductHistory {
    pub entries: Vec<ProductHistoryEntry>,
    pub pagination: Pagination,
}

pub(crate) fn history_path(id: ProductId, page: u32) -> String {
    format!("{PRODUCTS_PATH}/{id}/history?page={page}")
}

#[derive(Debug, thiserror::Error)]
pub enum StockWriteError {
    #[error("The product changed before the movement was recorded")]
    Conflict,
    #[error("The movement could not be applied")]
    Rejected,
    #[error(transparent)]
    Transport(#[from] TransportError),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pagination {
    pub page: u32,
    pub page_size: u32,
    pub total: u64,
}

impl Pagination {
    pub fn has_next(&self) -> bool {
        self.page < MAX_PAGE && u64::from(self.page) * u64::from(self.page_size) < self.total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggested_orders_fill_up_to_the_target_or_just_above_the_minimum() {
        let mut product: Product = serde_json::from_value(serde_json::json!({
            "id": "0198f5a0-7b1c-7000-8000-000000000a01",
            "name": "Repair shampoo",
            "sku": "SHAMPOO",
            "stockOnHand": 1,
            "stockReserved": 0,
            "available": 1,
            "unitLabel": "unit",
            "priceCents": 1500,
            "targetStock": 10,
            "lowStockThreshold": 2,
            "lowStock": true,
            "currency": "EUR",
            "active": true,
            "version": 1
        }))
        .unwrap();
        assert_eq!(product.reorder_quantity(), 9);
        product.target_stock = None;
        assert_eq!(product.reorder_quantity(), 2);
        product.target_stock = Some(0);
        assert_eq!(product.reorder_quantity(), 1);
        let query = Product::low_stock_query();
        assert!(query.path(1).contains("lowStock=true"));
        assert!(query.path(1).ends_with("pageSize=100"));
    }

    #[test]
    fn product_export_shares_filters_and_order_without_page_limits() {
        let mut query = ProductQuery::new("kit & foil", false).unwrap();
        query.category = Some("Manos / Pies".into());
        query.brand = Some("Marca +".into());
        query.resellable = Some(false);
        query.activity = ProductActivity::Archived;
        query.low_stock = true;
        query.sort = ProductSort::Stock;
        query.page_size = ProductPageSize::Hundred;
        let export = query.export_path();
        let list = query.path(4);
        let params = export.split_once('?').unwrap().1;
        assert_eq!(
            params,
            "search=kit+%26+foil&active=inactive&category=Manos+%2F+Pies&brand=Marca+%2B&resellable=false&lowStock=true&sort=stock_asc"
        );
        assert_eq!(
            list,
            format!("{PRODUCTS_PATH}?{params}&page=4&pageSize=100")
        );
        assert!(!query.report_path().contains("sort"));
    }

    #[test]
    fn package_content_validates_like_the_web_contract() {
        assert_eq!(PackageContent::parse("", "   "), Ok(None));
        assert_eq!(
            PackageContent::parse("00012,500", " ml ").unwrap().unwrap(),
            PackageContent {
                quantity: "12.5".into(),
                unit: "ml".into()
            }
        );
        assert_eq!(
            PackageContent::parse("0,001", "L")
                .unwrap()
                .unwrap()
                .quantity,
            "0.001"
        );
        for (quantity, unit) in [
            ("0.0", "ml"),
            ("12.", "ml"),
            ("0.0001", "ml"),
            ("1.2,3", "ml"),
            ("12", ""),
            ("12", "m\0l"),
            ("1000000000", "ml"),
        ] {
            assert_eq!(
                PackageContent::parse(quantity, unit),
                Err(InvalidPackageContent)
            );
        }
    }

    #[test]
    fn search_encodes_full_terms_and_rejects_overlong_input() {
        assert!(ProductQuery::new(&"🧴".repeat(51), false).is_none());
        let query = ProductQuery::new("  A&B / 2  ", true).unwrap();
        assert_eq!(
            query.path(2),
            "/admin/inventory/products?search=A%26B+%2F+2&active=all&sort=name_asc&page=2&pageSize=20"
        );
    }

    #[test]
    fn ledger_list_and_export_use_the_same_filters_without_limiting_the_csv_page() {
        let mut filter = LedgerQuery::new(
            "  A&B / 2  ",
            Some(LedgerKind::Movement(StockKind::Receive)),
        )
        .unwrap();
        assert_eq!(
            filter.list_path(3),
            "/admin/inventory/movements?search=A%26B+%2F+2&kind=receive&page=3"
        );
        assert_eq!(
            filter.export_path(),
            "/admin/inventory/movements/export?search=A%26B+%2F+2&kind=receive"
        );
        filter.kind = Some(LedgerKind::Transfer);
        filter.warehouse = Some(crate::warehouses::WarehouseLocation(None));
        filter.anchor = Some("revision:12".into());
        let expected = "search=A%26B+%2F+2&kind=transfer&warehouseId=main&anchor=revision%3A12";
        assert_eq!(
            filter.list_path(2),
            format!("/admin/inventory/movements?{expected}&page=2")
        );
        assert_eq!(
            filter.export_path(),
            format!("/admin/inventory/movements/export?{expected}")
        );
        assert!(LedgerQuery::new(&"🧴".repeat(51), None).is_none());
    }

    fn costed_product() -> Product {
        serde_json::from_value(serde_json::json!({
            "id": "0198f5a0-7b1c-7000-8000-000000000a01",
            "name": "Repair shampoo",
            "sku": "SHAMPOO",
            "stockOnHand": 20,
            "stockReserved": 2,
            "stockAllocated": 5,
            "available": 18,
            "unitLabel": "unit",
            "priceCents": 2420,
            "costCents": 700,
            "costing": {
                "lastCostCents": 900,
                "lastCostAt": "2026-12-01T10:00:00.000Z",
                "averageCostCents": 800,
                "stockValueCents": "16000",
                "unitMarginCents": -150
            },
            "currency": "EUR",
            "active": true,
            "version": 3,
            "canManage": true
        }))
        .unwrap()
    }

    #[test]
    fn purchase_costs_read_and_redact_with_the_reference_cost() {
        let mut product = costed_product();
        let costing = product.costing.clone().unwrap();
        assert_eq!(costing.stock_value(), Some(16_000));
        assert_eq!(costing.unit_margin_cents, Some(-150));
        assert_eq!(product.suggested_purchase_cost(Some(650)), Some(650));
        assert_eq!(product.suggested_purchase_cost(None), Some(900));
        let balance = product.main_balance();
        assert_eq!(
            (balance.on_hand, balance.reserved, balance.version),
            (15, 2, 3)
        );
        product.redact_costs();
        assert_eq!((product.cost_cents, product.costing.clone()), (None, None));
        assert_eq!(product.suggested_purchase_cost(None), None);
        assert!(
            !serde_json::to_value(&product)
                .unwrap()
                .as_object()
                .unwrap()
                .contains_key("costing")
        );
    }

    #[test]
    fn ledger_filters_by_typed_reason_and_movements_keep_their_note() {
        let mut filter = LedgerQuery::new("", None).unwrap();
        filter.reason_code = Some(ReasonCode::CountCorrection);
        assert_eq!(
            filter.list_path(1),
            "/admin/inventory/movements?search=&reasonCode=count_correction&page=1"
        );
        let movement = |reason: &str, code: Option<&str>| -> StockMovement {
            serde_json::from_value(serde_json::json!({
                "id": "0198f5a0-7b1c-7000-8000-000000000b01",
                "productId": "0198f5a0-7b1c-7000-8000-000000000a01",
                "kind": "consume",
                "quantityDelta": -1,
                "reason": reason,
                "reasonCode": code,
                "staffId": "0198f5a0-7b1c-7000-8000-000000000c01",
                "staffName": "Ana",
                "createdAt": "2026-12-01T10:00:00.000Z"
            }))
            .unwrap()
        };
        let typed = movement("breakage", Some("breakage"));
        assert_eq!(typed.note(), None);
        assert!(!filter.includes(&typed));
        let noted = movement("Dropped bottle", Some("count_correction"));
        assert_eq!(noted.note(), Some("Dropped bottle"));
        assert_eq!(noted.staff_name.as_deref(), Some("Ana"));
        assert!(filter.includes(&noted));
        assert_eq!(movement("Old reason", None).note(), Some("Old reason"));
    }

    #[test]
    fn product_history_tells_cleared_values_from_unrecorded_ones() {
        let history: ProductHistory = serde_json::from_value(serde_json::json!({
            "entries": [{
                "id": "0198f5a0-7b1c-7000-8000-000000000d01",
                "action": "updated",
                "at": "2026-12-01T10:00:00.000Z",
                "actorName": "Owner",
                "changes": [
                    {"field": "priceCents", "before": 2420, "after": 2600},
                    {"field": "barcode", "before": "123", "after": null},
                    {"field": "resellable", "before": true, "after": false},
                    {"field": "classification"}
                ]
            }],
            "pagination": {"page": 1, "pageSize": 20, "total": 1}
        }))
        .unwrap();
        let changes = &history.entries[0].changes;
        assert_eq!(changes[0].after, Some(ChangeValue::Number(2600)));
        assert_eq!(changes[1].after, Some(ChangeValue::Null));
        assert_eq!(changes[2].before, Some(ChangeValue::Bool(true)));
        assert_eq!(
            (changes[3].before.clone(), changes[3].after.clone()),
            (None, None)
        );
        assert_eq!(
            history_path(history.entries[0].id, 2),
            "/admin/inventory/products/0198f5a0-7b1c-7000-8000-000000000d01/history?page=2"
        );
    }

    #[test]
    fn salon_use_sends_client_and_staff_only_with_consumption() {
        let mut product = costed_product();
        product.inventory_generation = Some("generation".into());
        let staff = Uuid::now_v7();
        let used = PendingStock::prepare(&product, StockKind::Consume, "1", "Mask")
            .unwrap()
            .for_usage(None, Some(staff));
        let body = serde_json::to_value(&used.command).unwrap();
        assert_eq!(body["staffId"], staff.to_string());
        assert!(body.get("clientId").is_none());
        let received = PendingStock::prepare(&product, StockKind::Receive, "1", "Delivery")
            .unwrap()
            .for_usage(Some(staff), Some(staff));
        let body = serde_json::to_value(&received.command).unwrap();
        assert!(body.get("staffId").is_none() && body.get("clientId").is_none());
    }
}
