//! Fiscal invoices (Spain): the salon's invoicing settings and the invoice register, read and
//! written online through `/admin/fiscal`. The server issues and numbers every invoice; the
//! desktop only shows them and edits the settings.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FiscalEnvironment {
    Test,
    Production,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalSettings {
    pub enabled: bool,
    pub legal_name: String,
    pub tax_id: String,
    pub address: String,
    pub simplified_series: String,
    pub full_series: String,
    pub rectifying_series: String,
    pub environment: FiscalEnvironment,
    pub enabled_at: Option<String>,
    pub invoices_issued: u32,
    pub can_manage: bool,
    pub certificate: Option<CertificateInfo>,
    pub certificate_external: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CertificateInfo {
    pub fingerprint: String,
    pub expires: String,
}

/// What the settings form sends back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalSettingsDraft {
    pub enabled: bool,
    pub legal_name: String,
    pub tax_id: String,
    pub address: String,
    pub simplified_series: String,
    pub full_series: String,
    pub rectifying_series: String,
    pub environment: FiscalEnvironment,
}

/// The first field the server would reject, so the form can point at it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FiscalField {
    LegalName,
    TaxId,
    Address,
    Series,
    SeriesRepeated,
}

/// Spanish NIF: DNI, NIE or company CIF, with its control character.
pub fn is_spanish_tax_id(value: &str) -> bool {
    const DNI_LETTERS: &[u8] = b"TRWAGMYFPDXBNJZSQVHLCKE";
    const CIF_LETTERS: &[u8] = b"JABCDEFGHI";
    let id = value.to_ascii_uppercase();
    let bytes = id.as_bytes();
    if bytes.len() != 9 || !bytes[1..8].iter().all(u8::is_ascii_digit) {
        return false;
    }
    let (lead, last) = (bytes[0], bytes[8]);
    let middle = &id[1..8];
    // DNI (eight digits) or NIE (X, Y or Z for the first digit), then the check letter.
    let prefix = match lead {
        b'X' => Some('0'),
        b'Y' => Some('1'),
        b'Z' => Some('2'),
        digit if digit.is_ascii_digit() => Some(char::from(digit)),
        _ => None,
    };
    if let Some(prefix) = prefix {
        let Ok(number) = format!("{prefix}{middle}").parse::<u32>() else {
            return false;
        };
        return last.is_ascii_uppercase() && DNI_LETTERS[(number % 23) as usize] == last;
    }
    // Company CIF: letter, seven digits and a digit or letter control.
    if !b"ABCDEFGHJNPQRSUVW".contains(&lead) {
        return false;
    }
    let sum: u32 = middle
        .bytes()
        .enumerate()
        .map(|(index, digit)| {
            let n = u32::from(digit - b'0');
            if index % 2 == 0 {
                let doubled = n * 2;
                doubled / 10 + doubled % 10
            } else {
                n
            }
        })
        .sum();
    let control = ((10 - sum % 10) % 10) as usize;
    let digit = b'0' + control as u8;
    if b"KPQRSNW".contains(&lead) {
        last == CIF_LETTERS[control]
    } else if b"ABEH".contains(&lead) {
        last == digit
    } else {
        last == digit || last == CIF_LETTERS[control]
    }
}

fn tax_id_key(value: &str) -> String {
    value
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '.' && *c != '-')
        .collect::<String>()
        .to_uppercase()
}

fn series_code(value: &str) -> Option<String> {
    let code = value.trim().to_uppercase();
    (1..=6)
        .contains(&code.len())
        .then_some(code)
        .filter(|code| {
            code.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
}

impl FiscalSettingsDraft {
    pub fn from_settings(settings: &FiscalSettings) -> Self {
        Self {
            enabled: settings.enabled,
            legal_name: settings.legal_name.clone(),
            tax_id: settings.tax_id.clone(),
            address: settings.address.clone(),
            simplified_series: settings.simplified_series.clone(),
            full_series: settings.full_series.clone(),
            rectifying_series: settings.rectifying_series.clone(),
            environment: settings.environment,
        }
    }

    /// Trims and upper-cases what the server would, or names the field to fix.
    pub fn normalized(&self) -> Result<Self, FiscalField> {
        let legal_name = self.legal_name.trim().to_owned();
        let tax_id = tax_id_key(&self.tax_id);
        let address = self.address.trim().to_owned();
        if legal_name.chars().count() > 120 || (self.enabled && legal_name.is_empty()) {
            return Err(FiscalField::LegalName);
        }
        if tax_id.len() > 20 || (self.enabled && !is_spanish_tax_id(&tax_id)) {
            return Err(FiscalField::TaxId);
        }
        if address.chars().count() > 300 || (self.enabled && address.is_empty()) {
            return Err(FiscalField::Address);
        }
        let series = [
            &self.simplified_series,
            &self.full_series,
            &self.rectifying_series,
        ]
        .map(|value| series_code(value));
        let [Some(simplified), Some(full), Some(rectifying)] = series else {
            return Err(FiscalField::Series);
        };
        if simplified == full || simplified == rectifying || full == rectifying {
            return Err(FiscalField::SeriesRepeated);
        }
        Ok(Self {
            enabled: self.enabled,
            legal_name,
            tax_id,
            address,
            simplified_series: simplified,
            full_series: full,
            rectifying_series: rectifying,
            environment: self.environment,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum FiscalInvoiceKind {
    /// Full invoice with the client's details.
    F1,
    /// Simplified invoice.
    F2,
    /// Full invoice replacing a simplified one.
    F3,
    /// Rectifying invoice of a full one.
    R1,
    /// Rectifying invoice of a simplified one.
    R5,
}

impl FiscalInvoiceKind {
    pub fn label(self) -> crate::i18n::Key {
        use crate::i18n::Key;
        match self {
            Self::F1 => Key::FiscalKindF1,
            Self::F2 => Key::FiscalKindF2,
            Self::F3 => Key::FiscalKindF3,
            Self::R1 => Key::FiscalKindR1,
            Self::R5 => Key::FiscalKindR5,
        }
    }

    /// Only full invoices name the customer.
    pub fn is_full(self) -> bool {
        matches!(self, Self::F1 | Self::F3)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalParty {
    pub name: String,
    pub tax_id: String,
    pub address: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalInvoiceLine {
    pub description: String,
    pub quantity: i64,
    pub amount_cents: i64,
    pub tax_basis_points: i64,
    /// Exemption cause (E1–E6) of a 0 % line; absent means not subject.
    #[serde(default)]
    pub exemption: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalTaxBreakdown {
    pub tax_basis_points: i64,
    pub base_cents: i64,
    pub tax_cents: i64,
    #[serde(default)]
    pub exemption: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalInvoice {
    pub id: String,
    pub kind: FiscalInvoiceKind,
    pub number: String,
    pub checkout_id: String,
    pub refund_id: Option<String>,
    pub corrects: Option<String>,
    pub replaced_by: Option<String>,
    pub issued_at: String,
    pub issue_date: String,
    pub issuer: FiscalParty,
    /// The tax the invoice charges (IVA, IGIC or IPSI). Older servers omit it: IVA.
    #[serde(default)]
    pub tax_regime: super::TaxRegime,
    pub recipient: Option<FiscalParty>,
    pub lines: Vec<FiscalInvoiceLine>,
    pub breakdown: Vec<FiscalTaxBreakdown>,
    pub total_cents: i64,
    pub tax_cents: i64,
    pub hash: String,
    pub qr_url: String,
    #[serde(default)]
    pub aeat_status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalInvoicePage {
    pub page: u32,
    pub page_size: u32,
    pub total: u32,
    pub invoices: Vec<FiscalInvoice>,
    /// False when a stored record no longer matches its hash chain.
    pub chain_valid: bool,
}

impl FiscalInvoicePage {
    pub fn pages(&self) -> u32 {
        self.total.div_ceil(self.page_size.max(1)).max(1)
    }
}

/// The invoices of one receipt, issued by the server when it is read.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutInvoices {
    pub enabled: bool,
    /// The receipt will be invoiced once it is settled.
    pub pending: bool,
    pub invoices: Vec<FiscalInvoice>,
    pub can_issue_full: bool,
}

/// The client's details for a full invoice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalRecipient {
    pub name: String,
    pub tax_id: String,
    pub address: String,
}

impl FiscalRecipient {
    /// Trimmed and checked like the server, or the field to fix.
    pub fn normalized(&self) -> Result<Self, FiscalField> {
        let name = self.name.trim().to_owned();
        let tax_id = tax_id_key(&self.tax_id);
        let address = self.address.trim().to_owned();
        if name.is_empty() || name.chars().count() > 120 {
            return Err(FiscalField::LegalName);
        }
        if !is_spanish_tax_id(&tax_id) {
            return Err(FiscalField::TaxId);
        }
        if address.is_empty() || address.chars().count() > 300 {
            return Err(FiscalField::Address);
        }
        Ok(Self {
            name,
            tax_id,
            address,
        })
    }
}

/// Receipt ids are UUIDs; anything else never reaches the URL.
fn checkout_path(id: &str) -> Result<uuid::Uuid, TransportError> {
    uuid::Uuid::parse_str(id).map_err(|_| TransportError::BadRequest("Invalid receipt".into()))
}

fn certificate_destination(base: &str) -> Option<String> {
    let url = url::Url::parse(base).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || base.contains('\\')
    {
        return None;
    }
    Some(url.to_string())
}

#[test]
fn keychain_destination_requires_an_unambiguous_https_server() {
    assert_eq!(
        certificate_destination("https://example.org:9443/api").as_deref(),
        Some("https://example.org:9443/api")
    );
    for bad in [
        "http://example.org",
        "https://a@b",
        "https://a?secret",
        "https://a#b",
        "file:///tmp",
        "https://a\\@b",
    ] {
        assert!(certificate_destination(bad).is_none());
    }
}

impl HttpTransport {
    pub fn keychain_destination(&self) -> Option<String> {
        certificate_destination(&self.base_url)
    }

    pub fn fiscal_settings(&self) -> Result<FiscalSettings, TransportError> {
        read_response(
            self.get(&self.agent, "/admin/fiscal/settings", None)?,
            false,
        )
    }

    pub fn import_fiscal_certificate(
        &self,
        bytes: &[u8],
        password: &str,
        expected: Option<&str>,
    ) -> Result<CertificateInfo, TransportError> {
        use base64::Engine as _;
        self.post_json("/admin/fiscal/certificate",&serde_json::json!({"bundle":base64::engine::general_purpose::STANDARD.encode(bytes),"password":password,"expected":expected}))
    }

    pub fn update_fiscal_settings(
        &self,
        draft: &FiscalSettingsDraft,
    ) -> Result<FiscalSettings, TransportError> {
        self.put_json("/admin/fiscal/settings", draft)
    }

    pub fn fiscal_invoices(&self, page: u32) -> Result<FiscalInvoicePage, TransportError> {
        let path = format!("/admin/fiscal/invoices?page={}", page.max(1));
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    pub fn checkout_invoices(&self, checkout_id: &str) -> Result<CheckoutInvoices, TransportError> {
        let path = format!("/admin/fiscal/checkouts/{}", checkout_path(checkout_id)?);
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    pub fn issue_full_invoice(
        &self,
        checkout_id: &str,
        recipient: &FiscalRecipient,
    ) -> Result<CheckoutInvoices, TransportError> {
        let path = format!(
            "/admin/fiscal/checkouts/{}/full",
            checkout_path(checkout_id)?
        );
        self.post_json(&path, recipient)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spanish_tax_ids_need_their_control_character() {
        for valid in [
            "12345678Z",
            "X1234567L",
            "Y1234567X",
            "B12345674",
            "A58818501",
            "Q2826004J",
            "P2807900B",
        ] {
            assert!(is_spanish_tax_id(valid), "{valid}");
        }
        for invalid in [
            "12345678A",
            "X1234567A",
            "B12345675",
            "Q2826004A",
            "",
            "1234",
            "B1234567",
        ] {
            assert!(!is_spanish_tax_id(invalid), "{invalid}");
        }
    }

    fn draft() -> FiscalSettingsDraft {
        FiscalSettingsDraft {
            enabled: true,
            legal_name: "  Salón Ejemplo SL ".into(),
            tax_id: "b-1234567.4".into(),
            address: " Calle Mayor 1, Madrid ".into(),
            simplified_series: " t ".into(),
            full_series: "f".into(),
            rectifying_series: "R".into(),
            environment: FiscalEnvironment::Test,
        }
    }

    #[test]
    fn the_draft_is_normalized_like_the_server_does() {
        let normalized = draft().normalized().unwrap();
        assert_eq!(normalized.legal_name, "Salón Ejemplo SL");
        assert_eq!(normalized.tax_id, "B12345674");
        assert_eq!(normalized.address, "Calle Mayor 1, Madrid");
        assert_eq!(
            (
                normalized.simplified_series.as_str(),
                normalized.full_series.as_str(),
                normalized.rectifying_series.as_str()
            ),
            ("T", "F", "R")
        );
    }

    #[test]
    fn issuing_invoices_needs_name_tax_id_and_address() {
        let mut empty = draft();
        empty.legal_name = " ".into();
        assert_eq!(empty.normalized(), Err(FiscalField::LegalName));
        let mut wrong = draft();
        wrong.tax_id = "B12345675".into();
        assert_eq!(wrong.normalized(), Err(FiscalField::TaxId));
        let mut nowhere = draft();
        nowhere.address = String::new();
        assert_eq!(nowhere.normalized(), Err(FiscalField::Address));
        // Switched off, the details can stay incomplete.
        let mut off = nowhere.clone();
        off.enabled = false;
        off.tax_id = String::new();
        assert!(off.normalized().is_ok());
    }

    #[test]
    fn each_series_has_its_own_short_code() {
        let mut long = draft();
        long.full_series = "FACTURA".into();
        assert_eq!(long.normalized(), Err(FiscalField::Series));
        let mut symbol = draft();
        symbol.full_series = "F-1".into();
        assert_eq!(symbol.normalized(), Err(FiscalField::Series));
        let mut same = draft();
        same.full_series = "t".into();
        assert_eq!(same.normalized(), Err(FiscalField::SeriesRepeated));
    }

    #[test]
    fn the_settings_and_their_draft_read_the_api_shape() {
        let settings: FiscalSettings = serde_json::from_value(serde_json::json!({
            "enabled": true, "legalName": "Salón", "taxId": "B12345674", "address": "Calle 1",
            "simplifiedSeries": "T", "fullSeries": "F", "rectifyingSeries": "R",
            "environment": "production", "enabledAt": "2026-12-01T10:00:00.000Z",
            "submission": "off", "invoicesIssued": 12, "canManage": true,
            "certificateExternal": false, "certificate": {"expires":"2028-01-01T00:00:00Z","fingerprint":"AB:CD"},
        }))
        .unwrap();
        assert_eq!(settings.environment, FiscalEnvironment::Production);
        assert_eq!(settings.certificate.as_ref().unwrap().fingerprint, "AB:CD");
        let sent = serde_json::to_value(FiscalSettingsDraft::from_settings(&settings)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({
                "enabled": true, "legalName": "Salón", "taxId": "B12345674", "address": "Calle 1",
                "simplifiedSeries": "T", "fullSeries": "F", "rectifyingSeries": "R",
                "environment": "production",
            })
        );
    }

    fn invoice(kind: &str, number: &str) -> serde_json::Value {
        serde_json::json!({
            "id": "0198f5a0-7b1c-7000-8000-000000000501", "kind": kind, "number": number,
            "checkoutId": "0198f5a0-7b1c-7000-8000-000000000502", "refundId": null,
            "corrects": null, "replacedBy": null, "issuedAt": "2026-12-09T10:00:00.000Z",
            "issueDate": "2026-12-09",
            "issuer": {"name": "Salón", "taxId": "B12345674", "address": "Calle 1"},
            "recipient": null,
            "lines": [{"description": "Corte", "quantity": 1, "unitAmountCents": 2500,
                "discountCents": 0, "amountCents": 2500, "taxBasisPoints": 2100, "taxCents": 434}],
            "breakdown": [{"taxBasisPoints": 2100, "baseCents": 2066, "taxCents": 434}],
            "totalCents": 2500, "taxCents": 434, "hash": "AB", "previousHash": null,
            "recordTimestamp": "2026-12-09T11:00:00+01:00",
            "qrUrl": "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674",
            "aeatStatus": "not_sent",
        })
    }

    #[test]
    fn the_register_and_a_receipt_read_the_api_invoices() {
        let page: FiscalInvoicePage = serde_json::from_value(serde_json::json!({
            "page": 2, "pageSize": 50, "total": 101, "chainValid": true,
            "invoices": [invoice("F2", "T2026-000051")],
        }))
        .unwrap();
        assert_eq!(page.pages(), 3);
        assert_eq!(page.invoices[0].kind, FiscalInvoiceKind::F2);
        assert_eq!(page.invoices[0].breakdown[0].base_cents, 2066);
        let receipt: CheckoutInvoices = serde_json::from_value(serde_json::json!({
            "enabled": true, "pending": false, "canIssueFull": true,
            "invoices": [invoice("F2", "T2026-000052")],
        }))
        .unwrap();
        assert!(receipt.can_issue_full);
    }

    #[test]
    fn a_full_invoice_needs_the_clients_name_tax_id_and_address() {
        let recipient = FiscalRecipient {
            name: " Ana Pérez ".into(),
            tax_id: "12345678-z".into(),
            address: " Calle Sol 2 ".into(),
        };
        assert_eq!(
            serde_json::to_value(recipient.normalized().unwrap()).unwrap(),
            serde_json::json!({"name": "Ana Pérez", "taxId": "12345678Z", "address": "Calle Sol 2"})
        );
        let wrong = FiscalRecipient {
            tax_id: "12345678A".into(),
            ..recipient.clone()
        };
        assert_eq!(wrong.normalized(), Err(FiscalField::TaxId));
        let nameless = FiscalRecipient {
            name: String::new(),
            ..recipient
        };
        assert_eq!(nameless.normalized(), Err(FiscalField::LegalName));
    }
}
