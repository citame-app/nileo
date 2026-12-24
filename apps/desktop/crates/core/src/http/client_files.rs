//! Private client photos (`/admin/clients/:id/photos`) and the client CSV export and import
//! (`/admin/clients/export`, `/admin/clients/import/preview`, `/admin/clients/import`). Online
//! only: photos never enter the offline replica and the import is reviewed on the server.
use super::{HttpTransport, TransportError, parse_id, read_response};
use base64::Engine as _;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Photos kept per client.
pub const CLIENT_PHOTO_LIMIT: usize = 20;
/// Largest image the server accepts, before it normalizes it.
pub const CLIENT_PHOTO_INPUT_MAX_BYTES: usize = 512 * 1024;
/// Largest CSV the import accepts, in UTF-8 bytes.
pub const CLIENT_CSV_MAX_BYTES: usize = 400_000;
/// Rows one import can create.
pub const CLIENT_IMPORT_MAX_ROWS: usize = 500;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientPhoto {
    pub id: Uuid,
    pub client_id: Uuid,
    pub caption: String,
    pub captured_on: Option<NaiveDate>,
    pub width: u32,
    pub height: u32,
    pub version: u32,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientPhotos {
    pub photos: Vec<ClientPhoto>,
    pub can_edit: bool,
}

/// One upload. Keep the idempotency key while the form is open so an uncertain response can be
/// retried without storing the photo twice.
#[derive(Clone, Debug)]
pub struct ClientPhotoUpload {
    pub idempotency_key: Uuid,
    pub caption: String,
    pub captured_on: Option<NaiveDate>,
    pub jpeg: Vec<u8>,
}

/// A caption as the server accepts it: 1 to 300 characters once trimmed.
pub fn photo_caption(value: &str) -> Option<String> {
    let caption = value.trim();
    (1..=300)
        .contains(&caption.chars().count())
        .then(|| caption.to_owned())
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportStatus {
    Create,
    Duplicate,
    Invalid,
    Ambiguous,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct ImportMatch {
    pub id: Uuid,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportRow {
    pub row: u32,
    pub name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub status: ImportStatus,
    #[serde(default)]
    pub issues: Vec<String>,
    #[serde(default)]
    pub matches: Vec<ImportMatch>,
    pub duplicate_row: Option<u32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct ImportCounts {
    pub create: u32,
    pub duplicate: u32,
    pub invalid: u32,
    pub ambiguous: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub review_hash: String,
    pub rows: Vec<ImportRow>,
    pub counts: ImportCounts,
}

impl ImportPreview {
    /// Rows created by default: the new ones. Duplicates and ambiguous rows wait for review.
    pub fn default_rows(&self) -> Vec<u32> {
        self.rows
            .iter()
            .filter(|row| row.status == ImportStatus::Create)
            .map(|row| row.row)
            .collect()
    }

    /// Rows staff may tick: invalid rows can never be imported.
    pub fn selectable(&self, row: u32) -> bool {
        self.rows
            .iter()
            .any(|candidate| candidate.row == row && candidate.status != ImportStatus::Invalid)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub created: u32,
    pub skipped: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientExport {
    pub csv: String,
    pub count: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportRequest<'a> {
    csv: &'a str,
    review_hash: &'a str,
    idempotency_key: Uuid,
    rows: &'a [u32],
}

/// Checks a CSV before it is sent for preview.
pub fn import_csv(text: &str) -> Option<&str> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    (!text.trim().is_empty() && text.len() <= CLIENT_CSV_MAX_BYTES).then_some(text)
}

impl HttpTransport {
    pub fn client_photos(&self, client: &str) -> Result<ClientPhotos, TransportError> {
        let client = parse_id(client)?;
        let photos: ClientPhotos = read_response(
            self.get(
                &self.agent,
                &format!("/admin/clients/{client}/photos"),
                None,
            )?,
            false,
        )?;
        if photos.photos.len() > CLIENT_PHOTO_LIMIT
            || photos.photos.iter().any(|photo| photo.client_id != client)
        {
            return Err(TransportError::Server("Unexpected client photos".into()));
        }
        Ok(photos)
    }

    pub fn client_photo_image(&self, client: Uuid, photo: Uuid) -> Result<Vec<u8>, TransportError> {
        self.read_private_jpeg(&format!("/admin/clients/{client}/photos/{photo}/image"))
    }

    pub fn upload_client_photo(
        &self,
        client: Uuid,
        upload: &ClientPhotoUpload,
    ) -> Result<ClientPhoto, TransportError> {
        let caption = photo_caption(&upload.caption)
            .ok_or_else(|| TransportError::BadRequest("Write a description".into()))?;
        if upload.jpeg.is_empty() || upload.jpeg.len() > CLIENT_PHOTO_INPUT_MAX_BYTES {
            return Err(TransportError::BadRequest("The photo is too large".into()));
        }
        let mut body = serde_json::json!({
            "idempotencyKey": upload.idempotency_key,
            "caption": caption,
            "permissionConfirmed": true,
            "imageBase64": base64::engine::general_purpose::STANDARD.encode(&upload.jpeg),
        });
        if let Some(date) = upload.captured_on {
            body["capturedOn"] = date.format("%Y-%m-%d").to_string().into();
        }
        let photo: ClientPhoto =
            self.post_json(&format!("/admin/clients/{client}/photos"), &body)?;
        if photo.client_id != client {
            return Err(TransportError::Server(
                "Unexpected photo acknowledgement".into(),
            ));
        }
        Ok(photo)
    }

    /// Erases the photo reviewed at `version`.
    pub fn delete_client_photo(
        &self,
        client: Uuid,
        photo: Uuid,
        version: u32,
    ) -> Result<(), TransportError> {
        let _: serde_json::Value = self.delete_json(&format!(
            "/admin/clients/{client}/photos/{photo}?version={version}"
        ))?;
        Ok(())
    }

    /// The client list as CSV (up to 5,000 rows), optionally narrowed by a search.
    pub fn export_clients(&self, search: &str) -> Result<ClientExport, TransportError> {
        let search = search.trim();
        let path = if search.is_empty() {
            "/admin/clients/export".to_owned()
        } else {
            let encoded: String = url::form_urlencoded::byte_serialize(search.as_bytes()).collect();
            format!("/admin/clients/export?search={encoded}")
        };
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    pub fn preview_client_import(&self, csv: &str) -> Result<ImportPreview, TransportError> {
        let csv = import_csv(csv)
            .ok_or_else(|| TransportError::BadRequest("Choose a CSV file".into()))?;
        self.post_json(
            "/admin/clients/import/preview",
            &serde_json::json!({ "csv": csv }),
        )
    }

    /// Creates the chosen rows of the reviewed preview. The same key makes a retry safe.
    pub fn import_clients(
        &self,
        csv: &str,
        preview: &ImportPreview,
        rows: &[u32],
        idempotency_key: Uuid,
    ) -> Result<ImportResult, TransportError> {
        let csv = import_csv(csv)
            .ok_or_else(|| TransportError::BadRequest("Choose a CSV file".into()))?;
        if rows.is_empty()
            || rows.len() > CLIENT_IMPORT_MAX_ROWS
            || !rows.iter().all(|row| preview.selectable(*row))
        {
            return Err(TransportError::BadRequest("Choose rows to import".into()));
        }
        self.post_json(
            "/admin/clients/import",
            &ImportRequest {
                csv,
                review_hash: &preview.review_hash,
                idempotency_key,
                rows,
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_select_new_rows_and_never_invalid_ones() {
        let preview: ImportPreview = serde_json::from_value(serde_json::json!({
            "reviewHash": "a".repeat(64),
            "rows": [
                {"row": 2, "name": "Ana", "email": null, "phone": "600000000", "status": "create",
                 "issues": [], "matches": [], "duplicateRow": null},
                {"row": 3, "name": "Luis", "email": "l@x.es", "phone": null, "status": "duplicate",
                 "issues": [], "matches": [{"id": Uuid::now_v7(), "name": "Luis P."}],
                 "duplicateRow": null},
                {"row": 4, "name": "", "email": null, "phone": null, "status": "invalid",
                 "issues": ["name", "contact_required"], "matches": [], "duplicateRow": null}
            ],
            "counts": {"create": 1, "duplicate": 1, "invalid": 1, "ambiguous": 0}
        }))
        .unwrap();
        assert_eq!(preview.default_rows(), vec![2]);
        assert!(preview.selectable(3));
        assert!(!preview.selectable(4));
        assert!(!preview.selectable(9));
    }

    #[test]
    fn captions_and_csv_are_checked_before_sending() {
        assert_eq!(photo_caption("  Antes  ").as_deref(), Some("Antes"));
        assert_eq!(photo_caption(" "), None);
        assert_eq!(photo_caption(&"x".repeat(301)), None);
        assert_eq!(import_csv("\u{feff}name\nAna"), Some("name\nAna"));
        assert_eq!(import_csv("  \n"), None);
        assert_eq!(import_csv(&"x".repeat(CLIENT_CSV_MAX_BYTES + 1)), None);
    }

    #[test]
    fn photo_lists_parse() {
        let client = Uuid::now_v7();
        let photos: ClientPhotos = serde_json::from_value(serde_json::json!({
            "photos": [{"id": Uuid::now_v7(), "clientId": client, "caption": "Antes",
                "capturedOn": "2026-12-01", "width": 800, "height": 600, "bytes": 1000,
                "version": 1, "createdAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:00Z"}],
            "canEdit": true, "limit": 20
        }))
        .unwrap();
        assert!(photos.can_edit);
        assert_eq!(photos.photos[0].client_id, client);
    }
}
