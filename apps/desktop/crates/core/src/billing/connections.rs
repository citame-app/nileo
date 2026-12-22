//! What the counter talks to: the card terminal or cash machine of a payment method, and the
//! addresses told about every payment and refund. The owner sets them online.
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Where a payment method sends its amounts.
#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct TerminalConnection {
    pub url: Option<String>,
    /// Signing secret; only in the answer that creates it.
    #[serde(default)]
    pub secret: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct HookTest {
    pub ok: bool,
    pub status: Option<u16>,
    /// `not_public`, `unreachable`, `timeout` or `http`.
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub enum HookEvent {
    #[serde(rename = "payment.succeeded")]
    Payment,
    #[serde(rename = "payment.refunded")]
    Refund,
}

impl HookEvent {
    pub const ALL: [Self; 2] = [Self::Payment, Self::Refund];
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    Pending,
    Delivered,
    Failed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HookDelivery {
    pub id: Uuid,
    pub event: HookEvent,
    pub status: DeliveryStatus,
    pub attempts: u32,
    pub response_status: Option<u16>,
    pub created_at: DateTime<Utc>,
}

impl HookDelivery {
    /// A delivery that already failed once can be sent again by hand.
    pub fn can_retry(&self) -> bool {
        self.status != DeliveryStatus::Delivered && self.attempts > 0
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct PaymentHook {
    pub id: Uuid,
    pub name: String,
    pub url: String,
    pub events: Vec<HookEvent>,
    pub enabled: bool,
    /// Signing secret; only in the answer that creates it.
    #[serde(default)]
    pub secret: Option<String>,
    /// Newest first, a few at most.
    pub deliveries: Vec<HookDelivery>,
}

#[derive(Clone, Serialize)]
pub struct NewPaymentHook {
    pub name: String,
    pub url: String,
    pub events: Vec<HookEvent>,
}

impl NewPaymentHook {
    /// None while the name, the address or the events are missing or not valid.
    pub fn new(name: &str, url: &str, events: &[HookEvent]) -> Option<Self> {
        let name = name.trim();
        ((1..=60).contains(&name.encode_utf16().count()) && !events.is_empty()).then_some(())?;
        Some(Self {
            name: name.to_owned(),
            url: endpoint_url(url)?,
            events: events.to_vec(),
        })
    }
}

#[derive(Clone, Copy)]
pub enum HookChange {
    Enable(bool),
    RotateSecret,
}

/// A complete web address; whether it is public is for the server to check.
pub fn endpoint_url(text: &str) -> Option<String> {
    let text = text.trim();
    let lower = text.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    let host = rest.split(['/', '?', '#']).next()?;
    (!host.is_empty() && text.len() <= 2000 && !text.contains(char::is_whitespace))
        .then(|| text.to_owned())
}

/// The host of an address, short enough for one line.
pub fn endpoint_host(url: &str) -> &str {
    url.split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
        .unwrap_or(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_need_a_scheme_and_a_host() {
        assert_eq!(
            endpoint_url(" https://pago.example/cobro?x=1 ").as_deref(),
            Some("https://pago.example/cobro?x=1")
        );
        for wrong in [
            "",
            "pago.example",
            "https://",
            "ftp://a.example",
            "https://a b",
        ] {
            assert_eq!(endpoint_url(wrong), None, "{wrong}");
        }
        assert_eq!(endpoint_host("https://pago.example/cobro"), "pago.example");
        assert!(NewPaymentHook::new("Caja", "https://a.example", &[]).is_none());
        assert!(NewPaymentHook::new(" ", "https://a.example", &HookEvent::ALL).is_none());
        let hook = NewPaymentHook::new(" Caja ", "https://a.example", &HookEvent::ALL).unwrap();
        assert_eq!(
            serde_json::to_value(hook).unwrap(),
            serde_json::json!({"name": "Caja", "url": "https://a.example",
                "events": ["payment.succeeded", "payment.refunded"]})
        );
    }
}
