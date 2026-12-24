use super::*;
use crate::stock_takes::{StockTake, StockTakeCommand, StockTakeDraft, StockTakeList};
use url::form_urlencoded;
use uuid::Uuid;

impl HttpTransport {
    /// Stock counts, drafts first and then the latest.
    pub fn stock_takes(&self, search: &str, page: u32) -> Result<StockTakeList, TransportError> {
        let query = form_urlencoded::Serializer::new(String::new())
            .append_pair("search", search)
            .append_pair("page", &page.to_string())
            .finish();
        read_response(
            self.get(
                &self.agent,
                &format!("/admin/inventory/stock-takes?{query}"),
                None,
            )?,
            false,
        )
    }

    pub fn stock_take(&self, id: Uuid) -> Result<StockTake, TransportError> {
        let document: StockTake = read_response(
            self.get(
                &self.agent,
                &format!("/admin/inventory/stock-takes/{id}"),
                None,
            )?,
            false,
        )?;
        expect_stock_take(document, id)
    }

    /// Creates the draft `id` (version 0) or saves its next version.
    pub fn save_stock_take(
        &self,
        id: Uuid,
        draft: &StockTakeDraft,
    ) -> Result<StockTake, TransportError> {
        let document = self.put_json(&format!("/admin/inventory/stock-takes/{id}"), draft)?;
        expect_stock_take(document, id)
    }

    /// Records the differences and closes the count.
    pub fn finish_stock_take(
        &self,
        id: Uuid,
        command: &StockTakeCommand,
    ) -> Result<StockTake, TransportError> {
        let document = self.post_json(
            &format!("/admin/inventory/stock-takes/{id}/finish"),
            command,
        )?;
        expect_stock_take(document, id)
    }

    pub fn delete_stock_take(
        &self,
        id: Uuid,
        command: &StockTakeCommand,
    ) -> Result<(), TransportError> {
        let response = self.send_json(
            &format!("/admin/inventory/stock-takes/{id}/delete"),
            command,
        )?;
        if response.status().as_u16() == 204 {
            return Ok(());
        }
        read_response::<serde_json::Value>(response, false).map(|_| ())
    }
}

fn expect_stock_take(document: StockTake, id: Uuid) -> Result<StockTake, TransportError> {
    if document.summary.id != id {
        return Err(TransportError::Server("Unexpected stock take".into()));
    }
    Ok(document)
}
