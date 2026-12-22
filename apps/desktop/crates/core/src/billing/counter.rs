//! Counter setup shared by every receipt: the payment methods the salon takes at the desk, the
//! tips switch and the receipt footer, plus the cancellation fees still owed and the receipt
//! email. All of it is read and written online; nothing here is queued offline because the
//! server must decide the drawer, the fee and the delivery.
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::ReceiptTender;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CounterKind {
    Cash,
    Card,
    Other,
}

impl CounterKind {
    /// The stored payment method: cash goes through the drawer, the rest are external.
    pub fn tender(self) -> ReceiptTender {
        match self {
            Self::Cash => ReceiptTender::Cash,
            Self::Card => ReceiptTender::ExternalCard,
            Self::Other => ReceiptTender::ExternalOther,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CounterMethod {
    pub id: Uuid,
    /// `cash` or `external_card` for the two built-in rows; none for the salon's own.
    pub builtin: Option<String>,
    /// None keeps the translated default name of a built-in method.
    pub name: Option<String>,
    pub kind: CounterKind,
    pub enabled: bool,
    /// A card terminal or cash machine is connected: it gets the amount and answers by itself.
    #[serde(default)]
    pub terminal: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommercePermissions {
    #[serde(default)]
    pub all_sales: bool,
    #[serde(default)]
    pub refunds: bool,
    #[serde(default)]
    pub manage_commissions: bool,
    #[serde(default)]
    pub manage_settings: bool,
    /// Book over an occupied slot ("Reservar igualmente"). Older servers omit it.
    #[serde(default)]
    pub overbook: Option<bool>,
}

/// `/admin/commerce/capabilities` as the desk uses it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CounterSetup {
    #[serde(default)]
    pub permissions: CommercePermissions,
    #[serde(default = "tips_default")]
    pub tips_enabled: bool,
    #[serde(default)]
    pub receipt_footer: Option<String>,
    /// Missing on older servers: the desk then offers plain cash and card.
    #[serde(default)]
    pub counter_methods: Option<Vec<CounterMethod>>,
    /// The salon's indirect tax (IVA, IGIC or IPSI). Older servers omit it: IVA.
    #[serde(default)]
    pub tax_regime: crate::http::TaxRegime,
}

fn tips_default() -> bool {
    true
}

impl Default for CounterSetup {
    fn default() -> Self {
        Self {
            permissions: CommercePermissions::default(),
            tips_enabled: true,
            receipt_footer: None,
            counter_methods: None,
            tax_regime: crate::http::TaxRegime::default(),
        }
    }
}

/// One payment choice at the counter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CounterChoice {
    /// Sent with the payment only when the server listed the method.
    pub id: Option<Uuid>,
    pub tender: ReceiptTender,
    /// The salon's own name; none shows the translated name of the tender.
    pub name: Option<String>,
    /// The amount can be sent to a connected device instead of being typed there.
    pub terminal: bool,
}

impl CounterSetup {
    /// Enabled methods in the salon's order, or cash and card when the server has no list.
    pub fn choices(&self) -> Vec<CounterChoice> {
        match &self.counter_methods {
            None => [ReceiptTender::Cash, ReceiptTender::ExternalCard]
                .into_iter()
                .map(|tender| CounterChoice {
                    id: None,
                    tender,
                    name: None,
                    terminal: false,
                })
                .collect(),
            Some(methods) => methods
                .iter()
                .filter(|method| method.enabled)
                .map(|method| CounterChoice {
                    id: Some(method.id),
                    tender: method.kind.tender(),
                    name: method.name.clone().filter(|name| !name.trim().is_empty()),
                    terminal: method.terminal,
                })
                .collect(),
        }
    }

    /// Some enabled method has a connected device.
    pub fn has_terminal(&self) -> bool {
        self.choices().iter().any(|choice| choice.terminal)
    }

    pub fn footer(&self) -> Option<&str> {
        self.receipt_footer
            .as_deref()
            .map(str::trim)
            .filter(|footer| !footer.is_empty())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TerminalStatus {
    Waiting,
    Approved,
    Declined,
    Cancelled,
    Expired,
    Failed,
    /// The device collected the money, but the receipt could not take the payment.
    Unrecorded,
    Resolved,
}

/// An amount sent to a card terminal or cash machine.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCharge {
    pub id: Uuid,
    pub checkout_id: Uuid,
    pub amount_cents: u32,
    pub status: TerminalStatus,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub payment_id: Option<Uuid>,
    /// Set when it collects every receipt of a visit; `checkout_id` is then the first of them.
    #[serde(default)]
    pub visit_appointment_id: Option<Uuid>,
}

impl TerminalCharge {
    /// It collected another amount: it cannot go on the receipt as it was asked for.
    pub fn amount_differs(&self) -> bool {
        self.message.as_deref() == Some("amount_mismatch")
    }
}

/// What staff do about a charge the device has not settled by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TerminalAction {
    Cancel,
    /// Puts an unrecorded charge on the receipt.
    Record,
    /// Dismisses an unrecorded charge sorted out by hand.
    Resolve,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CancellationFeeKind {
    LateCancellation,
    NoShow,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CancellationFeeStatus {
    Pending,
    Paid,
    Waived,
}

/// A late-cancellation or no-show fee the deposit did not cover.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CancellationFee {
    pub id: Uuid,
    pub appointment_id: Uuid,
    pub client_name: String,
    pub starts_at: DateTime<Utc>,
    #[serde(default)]
    pub service_names: Vec<String>,
    pub kind: CancellationFeeKind,
    pub fee_cents: u32,
    pub covered_cents: u32,
    pub amount_cents: u32,
    pub status: CancellationFeeStatus,
    pub checkout_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CancellationFeeList {
    pub(crate) fees: Vec<CancellationFee>,
}

impl CancellationFeeList {
    pub(crate) fn valid(&self) -> bool {
        let mut seen = std::collections::HashSet::new();
        self.fees.iter().all(|fee| {
            seen.insert(fee.id)
                && (1..=999_999_999).contains(&fee.amount_cents)
                && fee.fee_cents == fee.covered_cents.saturating_add(fee.amount_cents)
        })
    }
}

/// A counter method name as the server accepts it: 1 to 60 characters once trimmed.
pub fn counter_method_name(value: &str) -> Option<String> {
    let name = value.trim();
    (1..=60)
        .contains(&name.chars().count())
        .then(|| name.to_owned())
}

/// The reason staff give to waive a fee, as the server accepts it.
pub fn waiver_reason(value: &str) -> Option<String> {
    let reason = value.trim();
    (3..=300)
        .contains(&reason.chars().count())
        .then(|| reason.to_owned())
}

/// A plausible address for the receipt email; the server validates it again.
pub fn receipt_email(value: &str) -> Option<String> {
    let email = value.trim();
    let (local, domain) = email.split_once('@')?;
    (email.len() <= 254
        && !local.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !email.chars().any(char::is_whitespace)
        && !domain.contains('@'))
    .then(|| email.to_owned())
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineAttribution {
    pub id: Uuid,
    pub staff_id: Uuid,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enabled_counter_methods_keep_their_names_and_map_to_tenders() {
        let setup: CounterSetup = serde_json::from_value(serde_json::json!({
            "permissions": {"allSales": true, "refunds": false},
            "tipsEnabled": false,
            "receiptFooter": "  Gracias  ",
            "counterMethods": [
                {"id": "01900000-0000-7000-8000-000000000001", "builtin": "cash", "name": null,
                 "kind": "cash", "enabled": true, "position": 0},
                {"id": "01900000-0000-7000-8000-000000000002", "builtin": "external_card",
                 "name": null, "kind": "card", "enabled": false, "position": 1},
                {"id": "01900000-0000-7000-8000-000000000003", "builtin": null, "name": "Bizum",
                 "kind": "other", "enabled": true, "position": 2}
            ]
        }))
        .unwrap();
        assert!(!setup.tips_enabled);
        assert_eq!(setup.footer(), Some("Gracias"));
        let choices = setup.choices();
        assert_eq!(choices.len(), 2);
        assert_eq!(choices[0].tender, ReceiptTender::Cash);
        assert_eq!(choices[0].name, None);
        assert_eq!(choices[1].tender, ReceiptTender::ExternalOther);
        assert_eq!(choices[1].name.as_deref(), Some("Bizum"));
        assert!(!setup.has_terminal());
    }

    #[test]
    fn older_servers_offer_cash_and_card_with_tips() {
        let setup: CounterSetup =
            serde_json::from_value(serde_json::json!({"permissions": {"allSales": false}}))
                .unwrap();
        assert!(setup.tips_enabled);
        let tenders: Vec<_> = setup.choices().into_iter().map(|c| c.tender).collect();
        assert_eq!(tenders, [ReceiptTender::Cash, ReceiptTender::ExternalCard]);
        assert!(setup.choices().iter().all(|choice| choice.id.is_none()));
    }

    #[test]
    fn fee_lists_must_add_up() {
        let fee = |covered: u32, amount: u32| {
            serde_json::json!({
                "id": Uuid::now_v7(), "appointmentId": Uuid::now_v7(), "clientId": Uuid::now_v7(),
                "clientName": "Ana", "staffId": null, "startsAt": "2026-03-02T10:00:00Z",
                "serviceNames": ["Corte"], "kind": "no_show", "feeCents": 1500,
                "coveredCents": covered, "amountCents": amount, "status": "pending",
                "checkoutId": null, "waiverReason": null, "waivedAt": null,
                "createdAt": "2026-03-02T11:00:00Z"
            })
        };
        let good: CancellationFeeList =
            serde_json::from_value(serde_json::json!({"fees": [fee(500, 1000)]})).unwrap();
        assert!(good.valid());
        assert_eq!(good.fees[0].kind, CancellationFeeKind::NoShow);
        let bad: CancellationFeeList =
            serde_json::from_value(serde_json::json!({"fees": [fee(0, 1000)]})).unwrap();
        assert!(!bad.valid());
    }

    #[test]
    fn counter_method_names_are_trimmed_and_bounded() {
        assert_eq!(counter_method_name("  Bizum ").as_deref(), Some("Bizum"));
        assert_eq!(counter_method_name("   "), None);
        assert_eq!(counter_method_name(&"x".repeat(61)), None);
        assert_eq!(
            serde_json::to_value(CounterKind::Other).unwrap(),
            serde_json::json!("other")
        );
    }

    #[test]
    fn waiver_reasons_and_receipt_emails_are_checked_before_sending() {
        assert_eq!(waiver_reason("  ok "), None);
        assert_eq!(
            waiver_reason(" Cliente habitual ").as_deref(),
            Some("Cliente habitual")
        );
        assert_eq!(
            receipt_email(" ana@example.com ").as_deref(),
            Some("ana@example.com")
        );
        assert_eq!(receipt_email("ana@example"), None);
        assert_eq!(receipt_email("ana example@x.es"), None);
        assert_eq!(receipt_email("@x.es"), None);
    }
}
