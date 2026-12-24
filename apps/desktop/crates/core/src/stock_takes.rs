//! Stock counts kept as numbered documents on the server: a draft holds what was counted so far,
//! from any device, and finishing it records the differences as count movements.

use crate::inventory::Pagination;
use crate::warehouses::location_key;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize, Serializer};
use uuid::Uuid;

/// Lines one stock take may hold.
pub const MAX_STOCK_TAKE_LINES: usize = 2000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StockTakeStatus {
    Draft,
    Finished,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StockTakeSummary {
    pub id: Uuid,
    pub number: u32,
    pub status: StockTakeStatus,
    pub version: u32,
    pub warehouse_id: Option<Uuid>,
    pub warehouse_name: Option<String>,
    pub counted_on: NaiveDate,
    pub include_empty: bool,
    pub note: Option<String>,
    pub line_count: u32,
    pub updated_by_name: Option<String>,
    pub difference_units: Option<i64>,
    /// Present only to people who can read costs.
    #[serde(default)]
    pub difference_cost_cents: Option<i64>,
    pub products_missing_cost: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StockTakeLine {
    pub product_id: Uuid,
    pub name: String,
    pub sku: String,
    #[serde(default)]
    pub photo_version: Option<Uuid>,
    pub counted: u32,
    pub expected: u32,
    pub recorded_quantity: Option<u32>,
    pub quantity_delta: Option<i64>,
    #[serde(default)]
    pub unit_cost_cents: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StockTake {
    #[serde(flatten)]
    pub summary: StockTakeSummary,
    pub lines: Vec<StockTakeLine>,
    pub generation: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockTakeList {
    pub stock_takes: Vec<StockTakeSummary>,
    pub pagination: Pagination,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StockTakeLineInput {
    pub product_id: Uuid,
    pub counted: u32,
    /// Units the location held when this line was counted.
    pub expected: u32,
}

/// Creates a draft (version 0) or saves its next version; the lines replace the saved ones.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StockTakeDraft {
    #[serde(serialize_with = "serialize_location")]
    pub warehouse_id: Option<Uuid>,
    pub counted_on: NaiveDate,
    pub include_empty: bool,
    pub note: Option<String>,
    pub version: u32,
    pub generation: String,
    pub lines: Vec<StockTakeLineInput>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct StockTakeCommand {
    pub version: u32,
    pub generation: String,
}

fn serialize_location<S: Serializer>(id: &Option<Uuid>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&location_key(*id))
}

impl StockTakeDraft {
    /// The draft to save after `document`, with the lines counted now.
    pub fn next(document: &StockTake, lines: Vec<StockTakeLineInput>) -> Self {
        let summary = &document.summary;
        Self {
            warehouse_id: summary.warehouse_id,
            counted_on: summary.counted_on,
            include_empty: summary.include_empty,
            note: summary.note.clone(),
            version: summary.version,
            generation: document.generation.clone(),
            lines,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_main_location_is_sent_by_name_and_a_finished_take_reads_back() {
        let draft = StockTakeDraft {
            warehouse_id: None,
            counted_on: NaiveDate::from_ymd_opt(2026, 3, 9).unwrap(),
            include_empty: false,
            note: None,
            version: 0,
            generation: "g".into(),
            lines: vec![StockTakeLineInput {
                product_id: Uuid::nil(),
                counted: 2,
                expected: 3,
            }],
        };
        let json = serde_json::to_value(&draft).unwrap();
        assert_eq!(json["warehouseId"], "main");
        assert_eq!(json["countedOn"], "2026-03-09");
        assert_eq!(json["lines"][0]["expected"], 3);

        let document: StockTake = serde_json::from_value(serde_json::json!({
            "id": Uuid::nil(), "number": 7, "status": "finished", "version": 3,
            "warehouseId": null, "warehouseName": null, "countedOn": "2026-03-09",
            "includeEmpty": false, "note": "Shelf B", "lineCount": 1, "updatedByName": "Ana",
            "createdAt": "2026-03-09T10:00:00.000Z", "updatedAt": "2026-03-09T11:00:00.000Z",
            "finishedAt": "2026-03-09T11:00:00.000Z", "differenceUnits": -1,
            "productsMissingCost": 0, "generation": "g",
            "lines": [{ "productId": Uuid::nil(), "name": "Serum", "sku": "S", "unitLabel": "unit",
                "counted": 2, "expected": 3, "recordedQuantity": 2, "quantityDelta": -1 }]
        }))
        .unwrap();
        assert_eq!(document.summary.status, StockTakeStatus::Finished);
        assert_eq!(document.summary.difference_cost_cents, None);
        assert_eq!(document.lines[0].quantity_delta, Some(-1));
        let next = StockTakeDraft::next(&document, Vec::new());
        assert_eq!(next.version, 3);
        assert_eq!(next.note.as_deref(), Some("Shelf B"));
    }
}
