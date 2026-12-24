use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDetails {
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub color: Option<String>,
    pub sort_order: u32,
    pub duration_minutes: u32,
    pub buffer_minutes: u32,
    pub processing: Option<crate::model::ProcessingTime>,
    pub booking_interval_minutes: Option<u32>,
    pub client_instructions: Option<String>,
    #[serde(default)]
    pub price_type: CatalogPrice,
    pub price_cents: u32,
    pub currency: String,
    /// VAT included in the price, in basis points; `None` follows the salon default.
    #[serde(default)]
    pub tax_basis_points: Option<u32>,
    /// Exemption cause (E1–E6) of a 0 % rate; `None` reports it as not subject (N1).
    #[serde(default)]
    pub tax_exemption: Option<String>,
    pub online_booking: bool,
    pub active: bool,
}

impl ServiceDetails {
    pub(crate) fn patch(
        &self,
        proposed: &Self,
    ) -> serde_json::Result<serde_json::Map<String, serde_json::Value>> {
        let original = serde_json::to_value(self)?;
        let values = serde_json::to_value(proposed)?;
        Ok(values
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, value)| original.get(*key) != Some(*value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CatalogService {
    pub id: String,
    pub version: u64,
    #[serde(flatten)]
    pub details: ServiceDetails,
    pub catalog: Option<ServiceOption>,
    #[serde(default, rename = "staffIds")]
    pub staff_ids: BTreeSet<String>,
    /// Own prices of the assigned professionals, by staff id.
    #[serde(default, rename = "staffPrices", with = "staff_prices")]
    pub staff_prices: BTreeMap<String, u32>,
}

/// The API sends `[{staffId, priceCents}]`; the editor works with a map.
pub mod staff_prices {
    use crate::model::StaffPrice;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::collections::BTreeMap;

    pub fn serialize<S: Serializer>(
        prices: &BTreeMap<String, u32>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        to_list(prices).serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<BTreeMap<String, u32>, D::Error> {
        Ok(Vec::<StaffPrice>::deserialize(deserializer)?
            .into_iter()
            .map(|p| (p.staff_id, p.price_cents))
            .collect())
    }

    pub fn to_list(prices: &BTreeMap<String, u32>) -> Vec<StaffPrice> {
        prices
            .iter()
            .map(|(staff_id, price_cents)| StaffPrice {
                staff_id: staff_id.clone(),
                price_cents: *price_cents,
            })
            .collect()
    }
}

impl CatalogService {
    /// A pull can finish applying the team after the service revision has already arrived.
    pub fn supersedes_review(&self, version: u64, team: Option<&BTreeSet<String>>) -> bool {
        self.version > version
            || (self.version == version && team.is_some_and(|team| team != &self.staff_ids))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCatalogService {
    #[serde(flatten)]
    pub details: ServiceDetails,
    pub staff_ids: BTreeSet<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog: Option<ServiceOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceCreation {
    pub id: String,
    pub service: NewCatalogService,
}

#[derive(Debug, Deserialize)]
pub struct ReviewedCatalog {
    pub generation: String,
    pub services: Vec<CatalogService>,
}

#[derive(Debug, thiserror::Error)]
pub enum CatalogWriteError {
    #[error("The service configuration is invalid")]
    Invalid,
    #[error(transparent)]
    Transport(#[from] TransportError),
}

impl HttpTransport {
    pub fn reviewed_catalog(&self) -> Result<ReviewedCatalog, TransportError> {
        let response: ReviewedCatalog = read_response(
            self.get(&self.agent, "/admin/services/reviewed", None)?,
            false,
        )?;
        if response.generation.is_empty() || response.services.iter().any(|s| s.version == 0) {
            return Err(TransportError::Server(
                "Unexpected service catalogue response".into(),
            ));
        }
        Ok(response)
    }

    pub fn save_reviewed_service(
        &self,
        generation: &str,
        before: &CatalogService,
        proposed: &ServiceDetails,
    ) -> Result<CatalogService, CatalogWriteError> {
        let id = parse_id(&before.id)?;
        let changes = before
            .details
            .patch(proposed)
            .map_err(|_| TransportError::BadRequest("Invalid service details".into()))?;
        if changes.is_empty() {
            return Ok(before.clone());
        }
        let path = format!("/admin/services/{id}/reviewed");
        let response = self.send_put_json(
            &path,
            &serde_json::json!({ "generation": generation, "version": before.version, "service": changes }),
        )?;
        let saved: CatalogService = read_response_with(response, |status, retry_after, body| {
            if status == 400 {
                CatalogWriteError::Invalid
            } else {
                classify_status(status, retry_after, body, false).into()
            }
        })?;
        if saved.id != before.id || saved.version <= before.version {
            return Err(TransportError::Server("Unexpected service acknowledgement".into()).into());
        }
        Ok(saved)
    }
}
