//! What a client holds and has bought (gift cards, packages, memberships and products), and the
//! "Añadir e invitar" booking link sent right after the team adds a client.
use super::{HttpTransport, TransportError, parse_id, read_response};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientGiftCard {
    pub id: Uuid,
    pub label: String,
    pub code_last4: String,
    pub amount_cents: u32,
    pub available_cents: u32,
    pub status: String,
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub buyer_client_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
}

impl ClientGiftCard {
    /// Whether this client bought the card, rather than got it as a present.
    pub fn bought_by(&self, client_id: &str) -> bool {
        self.buyer_client_id
            .is_some_and(|buyer| buyer.to_string().eq_ignore_ascii_case(client_id))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientPassPeriod {
    pub status: String,
    pub available_uses: u32,
    pub ends_at: Option<DateTime<Utc>>,
    /// Visits per service line; empty for a single shared pool.
    #[serde(default)]
    pub lines: Vec<crate::billing::PassPeriodLine>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientPass {
    pub id: Uuid,
    pub kind: String,
    pub name: String,
    pub status: String,
    pub included_uses: u32,
    pub periods: Vec<ClientPassPeriod>,
}

impl ClientPass {
    /// Uses left in the current period, or None for a discount-only membership.
    pub fn uses_left(&self) -> Option<u32> {
        (self.included_uses > 0).then(|| {
            self.periods
                .iter()
                .filter(|period| period.status == "active")
                .map(|period| period.available_uses)
                .sum()
        })
    }

    /// Visits left per service line of the active periods, in the plan's order.
    pub fn line_uses(&self) -> Vec<&crate::billing::PassPeriodLine> {
        self.periods
            .iter()
            .filter(|period| period.status == "active")
            .flat_map(|period| &period.lines)
            .collect()
    }

    pub fn current_end(&self) -> Option<DateTime<Utc>> {
        self.periods
            .iter()
            .filter(|period| period.status == "active")
            .filter_map(|period| period.ends_at)
            .max()
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptLine {
    kind: String,
    #[serde(default)]
    product_id: Option<Uuid>,
    description: String,
    quantity: u32,
    unit_amount_cents: i64,
    #[serde(default)]
    discount_cents: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    status: String,
    created_at: DateTime<Utc>,
    #[serde(default)]
    fulfilled_at: Option<DateTime<Utc>>,
    lines: Vec<ReceiptLine>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProductPurchase {
    pub key: String,
    pub name: String,
    pub quantity: u32,
    pub total_cents: i64,
    pub last_bought_at: DateTime<Utc>,
}

/// Products on the client's paid receipts, grouped by product, most recent first.
fn product_purchases(receipts: &[Receipt]) -> Vec<ProductPurchase> {
    let mut products: Vec<ProductPurchase> = Vec::new();
    for receipt in receipts
        .iter()
        .filter(|receipt| matches!(receipt.status.as_str(), "paid" | "partially_refunded"))
    {
        let at = receipt.fulfilled_at.unwrap_or(receipt.created_at);
        for line in receipt.lines.iter().filter(|line| line.kind == "product") {
            let key = line
                .product_id
                .map_or_else(|| format!("name:{}", line.description), |id| id.to_string());
            let amount = i64::from(line.quantity) * line.unit_amount_cents
                - line.discount_cents.unwrap_or(0);
            match products.iter_mut().find(|product| product.key == key) {
                Some(product) => {
                    product.quantity += line.quantity;
                    product.total_cents += amount;
                    if at > product.last_bought_at {
                        product.last_bought_at = at;
                        product.name = line.description.clone();
                    }
                }
                None => products.push(ProductPurchase {
                    key,
                    name: line.description.clone(),
                    quantity: line.quantity,
                    total_cents: amount,
                    last_bought_at: at,
                }),
            }
        }
    }
    products.sort_by_key(|product| std::cmp::Reverse(product.last_bought_at));
    products
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClientHoldings {
    pub gift_cards: Vec<ClientGiftCard>,
    pub passes: Vec<ClientPass>,
    pub products: Vec<ProductPurchase>,
}

/// The delivery channel of a booking invitation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InviteChannel {
    Optimized,
    Email,
    Sms,
}

impl InviteChannel {
    pub const ALL: [Self; 3] = [Self::Optimized, Self::Email, Self::Sms];

    /// The channels the client agreed to, given what contact the team typed in.
    pub fn consent(self, email: &str, phone: &str) -> Vec<&'static str> {
        let wanted: &[&'static str] = match self {
            Self::Optimized => &["email", "sms"],
            Self::Email => &["email"],
            Self::Sms => &["sms"],
        };
        wanted
            .iter()
            .copied()
            .filter(|channel| match *channel {
                "email" => !email.trim().is_empty(),
                _ => !phone.trim().is_empty(),
            })
            .collect()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookingInvite {
    pub request_id: Uuid,
    pub channel: InviteChannel,
    pub name: String,
    pub subject: String,
    pub body: String,
    pub consent: Vec<&'static str>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InviteResult {
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Deserialize)]
struct GiftCardPage {
    cards: Vec<ClientGiftCard>,
}

#[derive(Deserialize)]
struct PassPage {
    passes: Vec<ClientPass>,
}

/// A sold package or membership found by plan or holder name.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PassHit {
    pub id: Uuid,
    pub client_id: Uuid,
    #[serde(default)]
    pub client_name: Option<String>,
    pub kind: String,
    pub name: String,
    pub status: String,
}

#[derive(Deserialize)]
struct PassHits {
    passes: Vec<PassHit>,
}

#[derive(Deserialize)]
struct ReceiptPage {
    checkouts: Vec<Receipt>,
}

impl HttpTransport {
    pub fn client_holdings(&self, client_id: &str) -> Result<ClientHoldings, TransportError> {
        let id = parse_id(client_id)?;
        let cards: GiftCardPage = read_response(
            self.get(
                &self.agent,
                &format!("/admin/gift-cards?clientId={id}&page=1"),
                None,
            )?,
            false,
        )?;
        let passes: PassPage = read_response(
            self.get(
                &self.agent,
                &format!("/admin/passes?clientId={id}&page=1"),
                None,
            )?,
            false,
        )?;
        let receipts: ReceiptPage = read_response(
            self.get(
                &self.agent,
                &format!("/admin/commerce/checkouts?clientId={id}&page=1&pageSize=100"),
                None,
            )?,
            false,
        )?;
        let mut gift_cards = cards.cards;
        gift_cards.sort_by(|a, b| {
            (b.available_cents > 0)
                .cmp(&(a.available_cents > 0))
                .then(b.created_at.cmp(&a.created_at))
        });
        Ok(ClientHoldings {
            gift_cards,
            passes: passes.passes,
            products: product_purchases(&receipts.checkouts),
        })
    }

    /// Sold packages and memberships whose plan or holder matches `search`.
    pub fn search_passes(&self, search: &str) -> Result<Vec<PassHit>, TransportError> {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("page", "1");
        query.append_pair("search", search.trim());
        let page: PassHits = read_response(
            self.get(
                &self.agent,
                &format!("/admin/passes?{}", query.finish()),
                None,
            )?,
            false,
        )?;
        Ok(page.passes)
    }

    pub fn invite_client(
        &self,
        client_id: &str,
        invite: &BookingInvite,
    ) -> Result<InviteResult, TransportError> {
        let id = parse_id(client_id)?;
        self.post_json(&format!("/admin/clients/{id}/booking-invitation"), invite)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paid_product_lines_are_grouped_newest_first() {
        let receipts: Vec<Receipt> = serde_json::from_str(
            r#"[
              {"status":"paid","createdAt":"2026-01-01T10:00:00Z","fulfilledAt":null,"lines":[
                {"kind":"product","productId":"0190a000-0000-7000-8000-000000000001","description":"Champú","quantity":1,"unitAmountCents":1200},
                {"kind":"service","description":"Corte","quantity":1,"unitAmountCents":2500}
              ]},
              {"status":"void","createdAt":"2026-02-01T10:00:00Z","lines":[
                {"kind":"product","description":"Laca","quantity":3,"unitAmountCents":900}
              ]},
              {"status":"partially_refunded","createdAt":"2026-03-01T10:00:00Z","fulfilledAt":"2026-03-02T10:00:00Z","lines":[
                {"kind":"product","productId":"0190a000-0000-7000-8000-000000000001","description":"Champú suave","quantity":2,"unitAmountCents":1200,"discountCents":200},
                {"kind":"product","description":"Peine","quantity":1,"unitAmountCents":300}
              ]}
            ]"#,
        )
        .unwrap();
        let products = product_purchases(&receipts);
        assert_eq!(products.len(), 2);
        assert_eq!(products[0].name, "Champú suave");
        assert_eq!(products[0].quantity, 3);
        assert_eq!(products[0].total_cents, 1200 + 2400 - 200);
        assert_eq!(products[1].key, "name:Peine");
    }

    #[test]
    fn invites_ask_consent_only_for_channels_with_a_contact() {
        assert_eq!(
            InviteChannel::Optimized.consent("ana@example.com", " "),
            vec!["email"]
        );
        assert_eq!(
            InviteChannel::Optimized.consent("a@b.es", "600"),
            vec!["email", "sms"]
        );
        assert!(InviteChannel::Sms.consent("a@b.es", "").is_empty());
    }

    #[test]
    fn pass_hits_carry_their_holder() {
        let hits: PassHits = serde_json::from_str(
            r#"{"passes":[{"id":"0190a000-0000-7000-8000-000000000010","clientId":"0190a000-0000-7000-8000-000000000002","clientName":"Ana","kind":"membership","name":"Club","status":"active","extra":1}],"pagination":{}}"#,
        )
        .unwrap();
        assert_eq!(hits.passes[0].client_name.as_deref(), Some("Ana"));
        assert_eq!(hits.passes[0].kind, "membership");
    }

    #[test]
    fn gift_cards_know_who_bought_them_and_passes_count_active_uses() {
        let card: ClientGiftCard = serde_json::from_str(
            r#"{"id":"0190a000-0000-7000-8000-000000000009","label":"","codeLast4":"ab12","amountCents":5000,"availableCents":2000,"status":"active","expiresAt":null,"buyerClientId":"0190A000-0000-7000-8000-000000000002","createdAt":"2026-01-01T00:00:00Z","extra":1}"#,
        )
        .unwrap();
        assert!(card.bought_by("0190a000-0000-7000-8000-000000000002"));
        assert!(!card.bought_by("0190a000-0000-7000-8000-000000000003"));
        let pass: ClientPass = serde_json::from_str(
            r#"{"id":"0190a000-0000-7000-8000-000000000010","kind":"package","name":"5 masajes","status":"active","includedUses":5,"periods":[
              {"status":"active","availableUses":2,"endsAt":"2026-06-01T00:00:00Z"},
              {"status":"expired","availableUses":1,"endsAt":"2026-01-01T00:00:00Z"}
            ]}"#,
        )
        .unwrap();
        assert_eq!(pass.uses_left(), Some(2));
        assert_eq!(
            pass.current_end(),
            Some("2026-06-01T00:00:00Z".parse().unwrap())
        );
    }
}
