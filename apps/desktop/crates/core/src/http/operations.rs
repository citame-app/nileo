//! Cash drawers, provider payouts, internal consumption and the monthly message counter. Online
//! only: the server owns the drawers, reads the provider and counts the deliveries, so none of
//! these are queued.
use super::*;
use crate::billing::CashSession;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CashDrawers {
    pub sessions: Vec<CashSession>,
    #[serde(default)]
    pub closed: Vec<CashSession>,
    pub max_open: u32,
    #[serde(default)]
    pub per_staff: bool,
    #[serde(default)]
    pub can_reopen: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPayout {
    pub id: String,
    pub amount_cents: i64,
    pub currency: String,
    pub status: String,
    pub arrival_date: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBalance {
    pub available_cents: i64,
    pub pending_cents: i64,
}

/// `provider` lists the gateway's payouts, `manual` means the bank settlement file is imported
/// on the web, and `none` means no card gateway is configured.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPayouts {
    pub mode: String,
    pub provider: Option<String>,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default)]
    pub balance: Option<ProviderBalance>,
    #[serde(default)]
    pub payouts: Vec<ProviderPayout>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// Messages sent on one channel this month and last month.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelUsage {
    pub channel: String,
    pub current: u32,
    pub previous: u32,
}

/// This month's messages of one source (a campaign, an automation, appointment notices…).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUsageSource {
    pub kind: String,
    pub id: Option<uuid::Uuid>,
    pub name: Option<String>,
    pub channel: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUsage {
    pub month: String,
    pub previous_month: String,
    pub channels: Vec<ChannelUsage>,
    #[serde(default)]
    pub sources: Vec<MessageUsageSource>,
}

impl MessageUsage {
    pub fn total(&self) -> u32 {
        self.channels.iter().map(|row| row.current).sum()
    }
}

/// One product consumed by the salon itself, taken out of stock without a sale.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalUseLine {
    pub product_id: uuid::Uuid,
    pub quantity: u32,
}

impl HttpTransport {
    pub fn cash_drawers(&self) -> Result<CashDrawers, TransportError> {
        read_response(
            self.get(&self.agent, "/admin/commerce/cash-sessions/drawers", None)?,
            false,
        )
    }

    /// Reopens a closed drawer; the server checks the permission and audits the reason.
    pub fn reopen_cash_session(
        &self,
        id: uuid::Uuid,
        reason: &str,
    ) -> Result<CashSession, TransportError> {
        let reason = reason.trim();
        if !(3..=300).contains(&reason.chars().count()) {
            return Err(TransportError::Server("Invalid reopen reason".into()));
        }
        let path = format!("/admin/commerce/cash-sessions/{id}/reopen");
        let session: CashSession =
            self.post_json(&path, &serde_json::json!({ "reason": reason }))?;
        if session.id != id || session.closed_at.is_some() {
            return Err(TransportError::Server(
                "Unexpected cash register acknowledgement".into(),
            ));
        }
        Ok(session)
    }

    pub fn provider_payouts(&self, after: Option<&str>) -> Result<ProviderPayouts, TransportError> {
        let path = match after {
            Some(cursor) if valid_payout_id(cursor) => {
                format!("/admin/commerce/payouts?after={cursor}")
            }
            Some(_) => return Err(TransportError::Server("Invalid payout cursor".into())),
            None => "/admin/commerce/payouts".to_owned(),
        };
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    /// Sends this month's counter, or the given `YYYY-MM` month's.
    pub fn message_usage(&self, month: Option<&str>) -> Result<MessageUsage, TransportError> {
        let path = match month {
            Some(month) if valid_month(month) => format!("/admin/marketing/usage?month={month}"),
            Some(_) => return Err(TransportError::Server("Invalid month".into())),
            None => "/admin/marketing/usage".to_owned(),
        };
        read_response(self.get(&self.agent, &path, None)?, false)
    }

    pub fn record_internal_use(
        &self,
        lines: &[InternalUseLine],
        reason: &str,
        staff_id: Option<uuid::Uuid>,
        idempotency_key: uuid::Uuid,
    ) -> Result<serde_json::Value, TransportError> {
        if lines.is_empty() || lines.len() > 50 || lines.iter().any(|line| line.quantity == 0) {
            return Err(TransportError::Server("Invalid internal use".into()));
        }
        let mut body = serde_json::json!({
            "lines": lines,
            "reason": reason.trim(),
            "idempotencyKey": idempotency_key,
        });
        // The server accepts an absent professional, not a null one.
        if let Some(staff_id) = staff_id {
            body["staffId"] = serde_json::json!(staff_id);
        }
        self.post_json("/admin/inventory/internal-use", &body)
    }

    /// Opens another drawer; `name` labels it when several are open at once.
    pub fn open_cash_drawer(
        &self,
        opening_cents: u32,
        name: Option<&str>,
    ) -> Result<CashSession, TransportError> {
        let id = uuid::Uuid::now_v7();
        let mut body = serde_json::json!({ "sessionId": id, "openingCents": opening_cents });
        if let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) {
            if name.chars().count() > 60 {
                return Err(TransportError::Server("Invalid drawer name".into()));
            }
            body["name"] = serde_json::json!(name);
        }
        let session: CashSession = self.post_json("/admin/commerce/cash-sessions", &body)?;
        if session.id != id {
            return Err(TransportError::Server(
                "Unexpected cash register acknowledgement".into(),
            ));
        }
        Ok(session)
    }

    /// Charges, refunds and fees settled in one Stripe payout.
    pub fn payout_transactions(&self, id: &str) -> Result<Vec<PayoutTransaction>, TransportError> {
        if !valid_payout_id(id) {
            return Err(TransportError::Server("Invalid payout".into()));
        }
        let list: PayoutTransactions = read_response(
            self.get(
                &self.agent,
                &format!("/admin/commerce/payouts/{id}/transactions"),
                None,
            )?,
            false,
        )?;
        Ok(list.transactions)
    }

    /// Matches the bank's settlement file (Redsys, Addon Payments) against online payments.
    pub fn reconcile_settlement(
        &self,
        csv: &str,
    ) -> Result<SettlementReconciliation, TransportError> {
        if csv.trim().is_empty() || csv.len() > SETTLEMENT_CSV_MAX {
            return Err(TransportError::Server("Invalid settlement file".into()));
        }
        self.post_json(
            "/admin/commerce/payouts/reconciliation",
            &serde_json::json!({ "csv": csv }),
        )
    }

    /// Saves a professional's public profile and agenda flags.
    pub fn update_staff_profile(
        &self,
        staff_id: uuid::Uuid,
        edit: &StaffProfileEdit,
    ) -> Result<(), TransportError> {
        let _: serde_json::Value = self.patch_json(&format!("/admin/staff/{staff_id}"), edit)?;
        Ok(())
    }

    /// How many clients a professional looks after at once during active work.
    pub fn staff_capacity(&self, staff_id: uuid::Uuid) -> Result<StaffCapacity, TransportError> {
        let capacity: StaffCapacity = read_response(
            self.get(
                &self.agent,
                &format!("/admin/staff/{staff_id}/capacity"),
                None,
            )?,
            false,
        )?;
        expect_capacity(capacity, staff_id)
    }

    /// Changes it after the person confirmed; `version` is the one they reviewed.
    pub fn set_staff_capacity(
        &self,
        staff_id: uuid::Uuid,
        version: u32,
        max_concurrent: u8,
    ) -> Result<StaffCapacity, CapacityError> {
        if !(1..=STAFF_CAPACITY_MAX).contains(&max_concurrent) {
            return Err(TransportError::BadRequest("Invalid capacity".into()).into());
        }
        let response = self.send_put_json(
            &format!("/admin/staff/{staff_id}/capacity"),
            &serde_json::json!({
                "version": version,
                "maxConcurrent": max_concurrent,
                "confirmed": true,
            }),
        )?;
        let capacity: StaffCapacity = read_response_with(response, capacity_error)?;
        Ok(expect_capacity(capacity, staff_id)?)
    }

    /// Books several people at the same time; every guest gets an ordinary appointment.
    pub fn create_group_booking(
        &self,
        request: &GroupBooking,
    ) -> Result<GroupBookingResult, GroupBookingError> {
        if !(2..=GROUP_BOOKING_MAX).contains(&request.guests.len()) {
            return Err(TransportError::Server("Invalid group booking".into()).into());
        }
        let response = self.send_json("/appointments/group", request)?;
        let result: GroupBookingResult = read_response_with(response, group_booking_error)?;
        if result.group_booking_id != request.id {
            return Err(
                TransportError::Server("Unexpected group booking acknowledgement".into()).into(),
            );
        }
        Ok(result)
    }
}

/// Most clients one professional may look after at once.
pub const STAFF_CAPACITY_MAX: u8 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffCapacity {
    pub staff_id: uuid::Uuid,
    pub version: u32,
    pub max_concurrent: u8,
}

/// Why a capacity change was not saved.
#[derive(Debug)]
pub enum CapacityError {
    /// The lower limit cannot fit future active work or held offers; nothing changed and the
    /// person keeps their choice to review.
    Occupied,
    /// Someone changed the capacity after it was shown; reload it before deciding again.
    Changed,
    Transport(TransportError),
}

impl From<TransportError> for CapacityError {
    fn from(error: TransportError) -> Self {
        Self::Transport(error)
    }
}

fn capacity_error(status: u16, retry_after: Option<&str>, body: &str) -> CapacityError {
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .pointer("/error/code")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
    match (status, code.as_deref()) {
        (409, Some("slot_taken" | "slot_unavailable")) => CapacityError::Occupied,
        (409, Some("version_conflict")) => CapacityError::Changed,
        _ => classify_status(status, retry_after, body, false).into(),
    }
}

fn expect_capacity(
    capacity: StaffCapacity,
    staff_id: uuid::Uuid,
) -> Result<StaffCapacity, TransportError> {
    if capacity.staff_id != staff_id || !(1..=STAFF_CAPACITY_MAX).contains(&capacity.max_concurrent)
    {
        return Err(TransportError::Server("Unexpected staff capacity".into()));
    }
    Ok(capacity)
}

/// Largest settlement file the server reads, in bytes.
pub const SETTLEMENT_CSV_MAX: usize = 1_000_000;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayoutTransaction {
    pub id: String,
    /// charge, refund, payout, stripe_fee, adjustment…
    #[serde(rename = "type")]
    pub kind: String,
    pub amount_cents: i64,
    pub fee_cents: i64,
    pub net_cents: i64,
    pub created_at: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub order: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PayoutTransactions {
    transactions: Vec<PayoutTransaction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettlementRow {
    pub line: u32,
    pub order: String,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub amount_cents: Option<i64>,
    /// matched, amount_mismatch or not_found.
    pub status: String,
    #[serde(default)]
    pub payment_amount_cents: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingSettlement {
    pub order: String,
    pub amount_cents: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettlementReconciliation {
    pub rows: Vec<SettlementRow>,
    pub matched: u32,
    pub mismatched: u32,
    pub not_found: u32,
    pub total_cents: i64,
    #[serde(default)]
    pub missing: Vec<MissingSettlement>,
}

/// The public profile fields of a professional. Every field is sent, so a cleared title or
/// description is removed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffProfileEdit {
    pub job_title: Option<String>,
    pub bio: Option<String>,
    pub calendar_visible: bool,
    pub online_bookable: bool,
}

impl StaffProfileEdit {
    /// Trims the texts; empty clears them. `None` when a text is too long.
    pub fn new(
        job_title: &str,
        bio: &str,
        calendar_visible: bool,
        online_bookable: bool,
    ) -> Option<Self> {
        let text = |value: &str, max: usize| {
            let value = crate::trim_like_javascript(value);
            if value.chars().count() > max {
                None
            } else {
                Some((!value.is_empty()).then(|| value.to_owned()))
            }
        };
        Some(Self {
            job_title: text(job_title, 80)?,
            bio: text(bio, 1000)?,
            calendar_visible,
            online_bookable,
        })
    }
}

/// Most people in one group booking.
pub const GROUP_BOOKING_MAX: usize = 8;

/// Who comes: a known client, or a new one by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GroupClient {
    ClientId(uuid::Uuid),
    Client {
        name: String,
        /// The visit has no client; the name is only what the calendar shows.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        anonymous: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupGuest {
    pub id: uuid::Uuid,
    #[serde(flatten)]
    pub client: GroupClient,
    pub staff_id: uuid::Uuid,
    pub service_ids: Vec<uuid::Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupBooking {
    /// The group id, also the idempotency key.
    pub id: uuid::Uuid,
    pub starts_at: chrono::DateTime<chrono::Utc>,
    pub guests: Vec<GroupGuest>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub overbook: bool,
}

/// Why a group booking was not made.
#[derive(Debug)]
pub enum GroupBookingError {
    /// A professional is already busy at that time; staff with the `overbook` permission may
    /// send the request again with `overbook`.
    SlotTaken,
    Transport(TransportError),
}

impl From<TransportError> for GroupBookingError {
    fn from(error: TransportError) -> Self {
        Self::Transport(error)
    }
}

fn group_booking_error(status: u16, retry_after: Option<&str>, body: &str) -> GroupBookingError {
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .pointer("/error/code")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
    match (status, code.as_deref()) {
        (409, Some("slot_taken" | "slot_unavailable")) => GroupBookingError::SlotTaken,
        _ => classify_status(status, retry_after, body, false).into(),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupBookingResult {
    pub group_booking_id: uuid::Uuid,
    pub appointments: Vec<serde_json::Value>,
}

pub fn valid_payout_id(value: &str) -> bool {
    value.strip_prefix("po_").is_some_and(|rest| {
        (6..=255).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

pub fn valid_month(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7
        && bytes[4] == b'-'
        && bytes[..4].iter().chain(&bytes[5..]).all(u8::is_ascii_digit)
        && matches!(value[5..].parse::<u8>(), Ok(1..=12))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_payout_cursors_and_months() {
        assert!(valid_payout_id("po_1Abc23XYZ"));
        assert!(!valid_payout_id("po_1&x=y"));
        assert!(!valid_payout_id("tr_123456"));
        assert!(valid_month("2026-12"));
        assert!(!valid_month("2026-13"));
        assert!(!valid_month("26-12"));
    }

    #[test]
    fn staff_profile_edits_trim_and_clear_texts() {
        let edit = StaffProfileEdit::new("  Estilista ", "", true, false).unwrap();
        assert_eq!(edit.job_title.as_deref(), Some("Estilista"));
        assert_eq!(edit.bio, None);
        let json = serde_json::to_value(&edit).unwrap();
        assert_eq!(json["bio"], serde_json::Value::Null);
        assert_eq!(json["onlineBookable"], false);
        assert!(StaffProfileEdit::new(&"x".repeat(81), "", true, true).is_none());
    }

    #[test]
    fn group_guests_name_a_known_or_a_new_client() {
        let id = uuid::Uuid::nil();
        let known = GroupGuest {
            id,
            client: GroupClient::ClientId(id),
            staff_id: id,
            service_ids: vec![id],
        };
        let json = serde_json::to_value(&known).unwrap();
        assert_eq!(json["clientId"], id.to_string());
        assert!(json.get("client").is_none());
        let new = GroupGuest {
            client: GroupClient::Client {
                name: "Ana".into(),
                anonymous: false,
            },
            ..known
        };
        let json = serde_json::to_value(&new).unwrap();
        assert_eq!(json["client"], serde_json::json!({"name": "Ana"}));
        let nobody = GroupClient::Client {
            name: "No client".into(),
            anonymous: true,
        };
        assert_eq!(
            serde_json::to_value(&nobody).unwrap(),
            serde_json::json!({"client": {"name": "No client", "anonymous": true}})
        );
        let request = GroupBooking {
            id,
            starts_at: "2026-12-10T10:00:00Z".parse().unwrap(),
            guests: vec![new],
            overbook: false,
        };
        assert!(
            serde_json::to_value(&request)
                .unwrap()
                .get("overbook")
                .is_none()
        );
    }

    #[test]
    fn a_lower_capacity_that_does_not_fit_is_told_apart_from_a_stale_one() {
        let taken = r#"{"error":{"code":"slot_taken","message":"busy"}}"#;
        assert!(matches!(
            capacity_error(409, None, taken),
            CapacityError::Occupied
        ));
        let stale = r#"{"error":{"code":"version_conflict","message":"reload"}}"#;
        assert!(matches!(
            capacity_error(409, None, stale),
            CapacityError::Changed
        ));
        let forbidden = r#"{"error":{"code":"forbidden","message":"no"}}"#;
        assert!(matches!(
            capacity_error(403, None, forbidden),
            CapacityError::Transport(TransportError::Forbidden(_))
        ));
    }

    #[test]
    fn a_taken_slot_is_told_apart_from_other_rejections() {
        let taken = r#"{"error":{"code":"slot_taken","message":"busy"}}"#;
        assert!(matches!(
            group_booking_error(409, None, taken),
            GroupBookingError::SlotTaken
        ));
        let invalid = r#"{"error":{"code":"validation_error","message":"bad"}}"#;
        assert!(matches!(
            group_booking_error(400, None, invalid),
            GroupBookingError::Transport(TransportError::BadRequest(_))
        ));
    }

    #[test]
    fn reads_a_settlement_reconciliation() {
        let result: SettlementReconciliation = serde_json::from_value(serde_json::json!({
            "rows": [{"line": 2, "order": "0001ab", "date": "2026-12-01", "amountCents": 2500,
                "status": "matched", "paymentId": null, "checkoutId": null,
                "paymentAmountCents": 2500, "paymentStatus": "succeeded"}],
            "matched": 1, "mismatched": 0, "notFound": 0, "totalCents": 2500, "missing": []
        }))
        .unwrap();
        assert_eq!(result.rows[0].status, "matched");
    }

    #[test]
    fn reads_the_message_counter() {
        let usage: MessageUsage = serde_json::from_value(serde_json::json!({
            "month": "2026-12",
            "previousMonth": "2026-11",
            "channels": [
                { "channel": "email", "current": 3, "previous": 1 },
                { "channel": "sms", "current": 2, "previous": 0 },
                { "channel": "whatsapp", "current": 1, "previous": 4 }
            ],
            "sources": [{ "kind": "campaign", "id": null, "name": "Navidad", "channel": "sms", "count": 2 }]
        }))
        .unwrap();
        assert_eq!(usage.total(), 6);
        assert_eq!(usage.sources[0].count, 2);
    }
}
