//! The centres linked to this one, for the desktop's centre selector.

use serde::Deserialize;

use super::{HttpTransport, read_response};
use crate::sync::TransportError;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedCentre {
    pub id: String,
    pub name: String,
    /// The other centre's web origin.
    pub url: String,
    pub address: Option<String>,
    /// Set when the last read of that centre failed.
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LinkedCentres {
    centres: Vec<LinkedCentre>,
}

impl HttpTransport {
    /// The linked centres. Owner only: others get `Forbidden`.
    pub fn linked_centres(&self) -> Result<Vec<LinkedCentre>, TransportError> {
        let list: LinkedCentres = read_response(
            self.get(
                &self.agent,
                "/admin/chain/centres",
                Some("application/json"),
            )?,
            false,
        )?;
        Ok(list.centres)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_linked_centre_reads_the_fields_the_selector_needs() {
        let list: LinkedCentres = serde_json::from_value(serde_json::json!({"centres": [{
            "id": "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", "name": "Centro Dos",
            "url": "https://dos.example", "keyPrefix": "sob_ab", "scopes": ["chain:read"],
            "address": null, "showInBooking": true, "createdAt": "2026-03-01T10:00:00.000Z",
            "lastSeenAt": null, "lastError": "unreachable"
        }]}))
        .unwrap();
        assert_eq!(list.centres[0].url, "https://dos.example");
        assert_eq!(list.centres[0].last_error.as_deref(), Some("unreachable"));
    }
}
