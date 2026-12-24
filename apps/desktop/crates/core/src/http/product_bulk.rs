//! "Acciones en bloque" in Productos (`POST /admin/inventory/products/bulk`): one change to up to
//! 100 products, all or nothing. Online only; the server audits every product it changes.
use super::{HttpTransport, TransportError};
use crate::inventory::{Product, ProductId};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Products one bulk action can change at once.
pub const PRODUCT_BULK_MAX: usize = 100;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProductBulkChange {
    /// Archive (false) or restore (true).
    Active {
        active: bool,
    },
    /// Sold at the counter (true) or internal use only (false).
    Resellable {
        resellable: bool,
    },
    /// Catalogue category; the server clears the subcategory.
    Category {
        category_id: Option<Uuid>,
    },
    Tax {
        tax_basis_points: u32,
    },
    Location {
        storage_location: Option<String>,
    },
}

impl ProductBulkChange {
    /// A storage location as the server accepts it: none when empty, at most 80 characters.
    pub fn location(value: &str) -> Option<Self> {
        let value = value.trim();
        (value.chars().count() <= 80).then(|| Self::Location {
            storage_location: (!value.is_empty()).then(|| value.to_owned()),
        })
    }
}

#[derive(Debug, Deserialize)]
struct BulkResult {
    updated: usize,
    products: Vec<Product>,
}

impl HttpTransport {
    pub fn bulk_update_products(
        &self,
        ids: &[ProductId],
        change: &ProductBulkChange,
    ) -> Result<Vec<Product>, TransportError> {
        let mut unique = ids.to_vec();
        unique.sort_unstable();
        unique.dedup();
        if unique.is_empty() || unique.len() != ids.len() || ids.len() > PRODUCT_BULK_MAX {
            return Err(TransportError::BadRequest(
                "Choose up to 100 products".into(),
            ));
        }
        if let ProductBulkChange::Tax { tax_basis_points } = change
            && *tax_basis_points > 10_000
        {
            return Err(TransportError::BadRequest("Invalid VAT rate".into()));
        }
        let result: BulkResult = self.post_json(
            "/admin/inventory/products/bulk",
            &serde_json::json!({ "productIds": ids, "change": change }),
        )?;
        if result.updated != ids.len()
            || result.products.len() != ids.len()
            || !result
                .products
                .iter()
                .all(|product| unique.binary_search(&product.id).is_ok())
        {
            return Err(TransportError::Server(
                "Unexpected bulk acknowledgement".into(),
            ));
        }
        Ok(result.products)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bulk_changes_serialize_as_the_api_expects() {
        let category = Uuid::now_v7();
        assert_eq!(
            serde_json::to_value(ProductBulkChange::Category {
                category_id: Some(category)
            })
            .unwrap(),
            serde_json::json!({"kind": "category", "categoryId": category})
        );
        assert_eq!(
            serde_json::to_value(ProductBulkChange::Tax {
                tax_basis_points: 1000
            })
            .unwrap(),
            serde_json::json!({"kind": "tax", "taxBasisPoints": 1000})
        );
        assert_eq!(
            serde_json::to_value(ProductBulkChange::location("  ").unwrap()).unwrap(),
            serde_json::json!({"kind": "location", "storageLocation": null})
        );
        assert_eq!(ProductBulkChange::location(&"x".repeat(81)), None);
    }
}
