//! Payments taken at the desk while Cloud is unreachable: cash, or a card on the salon's own
//! terminal, for one appointment at the amount the desk confirmed.
//!
//! They wait in the replica until the connection returns. Each one is then registered on the
//! appointment's receipt. The receipt is opened with the payment's id as idempotency key and the
//! payment is sent with the same key, so a retry after a lost response never charges twice.
//! Anything that does not fit is never forced through. If the register is closed, the receipt
//! already collected, or the amount is above what Cloud lets the desk collect, the payment is kept
//! for review with the reason. If the amount is below the total, the payment is registered and the
//! rest stays pending in the review list.
//!
//! Gift cards, passes and points need a live balance and are never taken offline.

use chrono::{DateTime, Utc};
use rusqlite::{OptionalExtension, params};

use super::Store;
use crate::error::{CoreError, Result};
use crate::model::{Appointment, AppointmentStatus};
use crate::sync::{Transport, TransportError};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS offline_payment (
    id TEXT PRIMARY KEY,
    appointment_id TEXT NOT NULL,
    tender TEXT NOT NULL CHECK (tender IN ('cash', 'external_card')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'review', 'closed')),
    reason TEXT,
    message TEXT,
    checkout_id TEXT,
    remaining_cents INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS offline_payment_open ON offline_payment (state, recorded_at);
";

/// Highest amount accepted for one offline payment (9.999,99 €), as a typing safeguard.
pub const MAX_OFFLINE_CENTS: u32 = 999_999;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineTender {
    Cash,
    /// The salon's own card terminal, not an online bank payment.
    Card,
}

impl OfflineTender {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cash => "cash",
            Self::Card => "external_card",
        }
    }

    fn parse(value: &str) -> Self {
        if value == "cash" {
            Self::Cash
        } else {
            Self::Card
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflinePaymentState {
    /// Waiting for the connection.
    Pending,
    /// Registered in Cloud.
    Sent,
    /// Needs the desk: see the reason.
    Review,
    /// Reviewed and closed by the desk.
    Closed,
}

impl OfflinePaymentState {
    fn parse(value: &str) -> Self {
        match value {
            "sent" => Self::Sent,
            "review" => Self::Review,
            "closed" => Self::Closed,
            _ => Self::Pending,
        }
    }
}

/// Why a payment taken offline needs the desk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewReason {
    /// Cash cannot be registered while the register is closed.
    RegisterClosed,
    /// Registered, but the receipt still has this much to collect.
    Remaining(u32),
    /// The amount is above what Cloud lets the desk collect now (for example, a deposit or a
    /// discount applied meanwhile, or the receipt already paid).
    AboveCollectible(u32),
    /// Cloud refused it for another reason (cancelled appointment, price to be set…).
    Refused,
}

impl ReviewReason {
    fn code(&self) -> &'static str {
        match self {
            Self::RegisterClosed => "register_closed",
            Self::Remaining(_) => "remaining",
            Self::AboveCollectible(_) => "above_collectible",
            Self::Refused => "refused",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflinePayment {
    pub id: String,
    pub appointment_id: String,
    pub tender: OfflineTender,
    pub amount_cents: u32,
    pub currency: String,
    pub recorded_at: DateTime<Utc>,
    pub state: OfflinePaymentState,
    pub reason: Option<ReviewReason>,
    /// What Cloud answered, for the review list.
    pub message: Option<String>,
    pub checkout_id: Option<String>,
}

/// A payment registered on its receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    pub checkout_id: String,
    /// What the receipt still has to collect after this payment.
    pub remaining_cents: u32,
}

#[derive(Debug)]
pub enum SettleError {
    /// Try again on a later cycle (offline, server error, rate limit, session).
    Retry(TransportError),
    /// Leave it for the desk.
    Review(ReviewReason, String),
}

/// The amount the desk is offered for an appointment: its service prices in euros.
pub fn suggested_cents(appointment: &Appointment) -> Option<u32> {
    if appointment.services.is_empty()
        || appointment
            .services
            .iter()
            .any(|line| line.currency != "EUR" || line.source_unpriced)
    {
        return None;
    }
    let total: i64 = appointment
        .services
        .iter()
        .map(|line| line.price_cents)
        .sum();
    u32::try_from(total).ok().filter(|cents| *cents > 0)
}

/// Whether the desk may take a payment for this appointment while offline.
pub fn can_take_offline(appointment: &Appointment) -> bool {
    appointment.status != AppointmentStatus::Cancelled
        && !appointment.externally_settled
        && appointment.external_balance.is_none()
        && appointment.billing_review_reasons.is_empty()
        && suggested_cents(appointment).is_some()
}

fn from_row(row: &rusqlite::Row) -> rusqlite::Result<OfflinePayment> {
    let reason: Option<String> = row.get(7)?;
    let remaining: Option<i64> = row.get(10)?;
    let collectible = || u32::try_from(remaining.unwrap_or(0)).unwrap_or(0);
    let recorded_at: String = row.get(5)?;
    Ok(OfflinePayment {
        id: row.get(0)?,
        appointment_id: row.get(1)?,
        tender: OfflineTender::parse(&row.get::<_, String>(2)?),
        amount_cents: u32::try_from(row.get::<_, i64>(3)?).unwrap_or(0),
        currency: row.get(4)?,
        recorded_at: recorded_at.parse().unwrap_or_default(),
        state: OfflinePaymentState::parse(&row.get::<_, String>(6)?),
        reason: reason.map(|code| match code.as_str() {
            "register_closed" => ReviewReason::RegisterClosed,
            "remaining" => ReviewReason::Remaining(collectible()),
            "above_collectible" => ReviewReason::AboveCollectible(collectible()),
            _ => ReviewReason::Refused,
        }),
        message: row.get(8)?,
        checkout_id: row.get(9)?,
    })
}

const COLUMNS: &str = "id, appointment_id, tender, amount_cents, currency, recorded_at, state, \
                       reason, message, checkout_id, remaining_cents";

impl Store {
    /// Saves a payment taken while offline. It is registered in Cloud on the next sync.
    pub fn record_offline_payment(
        &mut self,
        appointment_id: &str,
        tender: OfflineTender,
        amount_cents: u32,
        at: DateTime<Utc>,
    ) -> Result<OfflinePayment> {
        if amount_cents == 0 || amount_cents > MAX_OFFLINE_CENTS {
            return Err(CoreError::Invalid(
                "Enter an amount between €0.01 and €9,999.99".into(),
            ));
        }
        let appointment = crate::calendar::effective_appointment(self, appointment_id)?
            .ok_or_else(|| CoreError::NotFound(format!("appointment {appointment_id}")))?;
        if !can_take_offline(&appointment) {
            return Err(CoreError::Invalid(
                "This appointment cannot be charged without a connection".into(),
            ));
        }
        if self
            .offline_payments_for(appointment_id)?
            .iter()
            .any(|p| p.state == OfflinePaymentState::Pending)
        {
            return Err(CoreError::Invalid(
                "This appointment already has a payment waiting to be sent".into(),
            ));
        }
        let id = uuid::Uuid::now_v7().to_string();
        let recorded_at = at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        self.conn.execute(
            "INSERT INTO offline_payment (id, appointment_id, tender, amount_cents, currency, recorded_at)
             VALUES (?1, ?2, ?3, ?4, 'EUR', ?5)",
            params![id, appointment_id, tender.as_str(), amount_cents, recorded_at],
        )?;
        self.offline_payment(&id)?
            .ok_or_else(|| CoreError::NotFound(format!("offline payment {id}")))
    }

    pub fn offline_payment(&self, id: &str) -> Result<Option<OfflinePayment>> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM offline_payment WHERE id = ?1"),
                [id],
                from_row,
            )
            .optional()?)
    }

    pub fn offline_payments_for(&self, appointment_id: &str) -> Result<Vec<OfflinePayment>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM offline_payment WHERE appointment_id = ?1 ORDER BY recorded_at"
        ))?;
        Ok(statement
            .query_map([appointment_id], from_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Payments still waiting to be sent or needing the desk, oldest first.
    pub fn open_offline_payments(&self) -> Result<Vec<OfflinePayment>> {
        let mut statement = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM offline_payment WHERE state IN ('pending', 'review')
             ORDER BY recorded_at"
        ))?;
        Ok(statement
            .query_map([], from_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// The desk has dealt with a payment under review (for example, in the normal checkout).
    pub fn close_offline_payment(&mut self, id: &str) -> Result<()> {
        let changed = self.conn.execute(
            "UPDATE offline_payment SET state = 'closed' WHERE id = ?1 AND state = 'review'",
            [id],
        )?;
        if changed == 0 {
            return Err(CoreError::NotFound(format!(
                "offline payment under review {id}"
            )));
        }
        Ok(())
    }

    /// Sends the review back to the queue, for example after opening the register.
    pub fn retry_offline_payment(&mut self, id: &str) -> Result<()> {
        let changed = self.conn.execute(
            "UPDATE offline_payment SET state = 'pending', reason = NULL, message = NULL
             WHERE id = ?1 AND state = 'review' AND reason IN ('register_closed', 'refused')",
            [id],
        )?;
        if changed == 0 {
            return Err(CoreError::NotFound(format!(
                "offline payment to retry {id}"
            )));
        }
        Ok(())
    }

    fn settle_offline_payment_result(
        &mut self,
        payment: &OfflinePayment,
        result: &std::result::Result<Settled, SettleError>,
    ) -> Result<()> {
        match result {
            Ok(settled) if settled.remaining_cents == 0 => self.conn.execute(
                "UPDATE offline_payment SET state = 'sent', checkout_id = ?2, remaining_cents = 0,
                 reason = NULL, message = NULL WHERE id = ?1",
                params![payment.id, settled.checkout_id],
            ),
            Ok(settled) => self.conn.execute(
                "UPDATE offline_payment SET state = 'review', checkout_id = ?2, remaining_cents = ?3,
                 reason = 'remaining', message = NULL WHERE id = ?1",
                params![payment.id, settled.checkout_id, settled.remaining_cents],
            ),
            Err(SettleError::Review(reason, message)) => {
                let collectible = match reason {
                    ReviewReason::AboveCollectible(cents) | ReviewReason::Remaining(cents) => {
                        Some(*cents)
                    }
                    _ => None,
                };
                self.conn.execute(
                    "UPDATE offline_payment SET state = 'review', reason = ?2, message = ?3,
                     remaining_cents = ?4 WHERE id = ?1",
                    params![payment.id, reason.code(), message, collectible],
                )
            }
            Err(SettleError::Retry(error)) => self.conn.execute(
                "UPDATE offline_payment SET attempts = attempts + 1, message = ?2 WHERE id = ?1",
                params![payment.id, error.to_string()],
            ),
        }?;
        Ok(())
    }
}

/// Registers the payments waiting to be sent, oldest first. Stops at the first one that has to
/// wait for the connection, so payments reach Cloud in the order they were taken.
///
/// Returns how many left the queue (registered or sent to review).
pub fn settle_pending(store: &mut Store, transport: &dyn Transport) -> Result<usize> {
    let pending: Vec<OfflinePayment> = store
        .open_offline_payments()?
        .into_iter()
        .filter(|p| p.state == OfflinePaymentState::Pending)
        .collect();
    let mut settled = 0;
    for payment in pending {
        let result = transport.settle_offline_payment(&payment);
        store.settle_offline_payment_result(&payment, &result)?;
        if matches!(result, Err(SettleError::Retry(_))) {
            break;
        }
        settled += 1;
    }
    Ok(settled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{PullResponse, PushRequest, PushResponse};
    use std::sync::Mutex;

    struct Cloud {
        answers: Mutex<Vec<std::result::Result<Settled, SettleError>>>,
        seen: Mutex<Vec<(String, u32)>>,
    }

    impl Transport for Cloud {
        fn push(&self, _: &PushRequest) -> std::result::Result<PushResponse, TransportError> {
            unreachable!()
        }
        fn pull(&self, _: i64, _: u32) -> std::result::Result<PullResponse, TransportError> {
            unreachable!()
        }
        fn settle_offline_payment(
            &self,
            payment: &OfflinePayment,
        ) -> std::result::Result<Settled, SettleError> {
            self.seen
                .lock()
                .unwrap()
                .push((payment.id.clone(), payment.amount_cents));
            self.answers.lock().unwrap().remove(0)
        }
    }

    fn store_with_appointment() -> (Store, String) {
        let mut store = Store::open_in_memory().unwrap();
        let id = "01a1d81e-0000-7000-8000-0000000000e1".to_owned();
        let appointment = serde_json::json!({
            "id": id, "staffId": "01a1d81e-0000-7000-8000-000000000001",
            "clientId": "01a1d81e-0000-7000-8000-0000000000c1",
            "startsAt": "2026-03-09T15:00:00.000Z", "endsAt": "2026-03-09T16:00:00.000Z",
            "status": "booked", "notes": null, "version": 3,
            "services": [{"serviceId": "01a1d81e-0000-7000-8000-0000000000a1", "name": "Corte",
                "durationMinutes": 45, "bufferMinutes": 15, "priceCents": 4550, "currency": "EUR"}],
            "createdAt": "2026-03-01T10:00:00.000Z", "updatedAt": "2026-03-01T10:00:00.000Z"
        });
        store
            .apply_page(
                &[crate::model::RawChange {
                    seq: 1,
                    entity: "appointment".into(),
                    op: "upsert".into(),
                    id: id.clone(),
                    data: Some(appointment),
                }],
                1,
            )
            .unwrap();
        (store, id)
    }

    fn now() -> DateTime<Utc> {
        "2026-03-09T16:05:00Z".parse().unwrap()
    }

    #[test]
    fn the_suggested_amount_is_the_service_total_in_euros() {
        let (store, id) = store_with_appointment();
        let appointment = store.appointment(&id).unwrap().unwrap();
        assert_eq!(suggested_cents(&appointment), Some(4550));
        assert!(can_take_offline(&appointment));
    }

    #[test]
    fn one_payment_waits_per_appointment_and_amounts_are_bounded() {
        let (mut store, id) = store_with_appointment();
        assert!(
            store
                .record_offline_payment(&id, OfflineTender::Cash, 0, now())
                .is_err()
        );
        assert!(
            store
                .record_offline_payment(&id, OfflineTender::Cash, MAX_OFFLINE_CENTS + 1, now())
                .is_err()
        );
        store
            .record_offline_payment(&id, OfflineTender::Cash, 4550, now())
            .unwrap();
        assert!(
            store
                .record_offline_payment(&id, OfflineTender::Card, 4550, now())
                .is_err()
        );
    }

    #[test]
    fn payments_are_registered_in_order_and_kept_when_cloud_is_unreachable() {
        let (mut store, id) = store_with_appointment();
        let first = store
            .record_offline_payment(&id, OfflineTender::Cash, 4550, now())
            .unwrap();
        let cloud = Cloud {
            answers: Mutex::new(vec![Err(SettleError::Retry(TransportError::Offline(
                "down".into(),
            )))]),
            seen: Mutex::new(vec![]),
        };
        assert_eq!(settle_pending(&mut store, &cloud).unwrap(), 0);
        assert_eq!(
            store.offline_payment(&first.id).unwrap().unwrap().state,
            OfflinePaymentState::Pending
        );

        let cloud = Cloud {
            answers: Mutex::new(vec![Ok(Settled {
                checkout_id: "r1".into(),
                remaining_cents: 0,
            })]),
            seen: Mutex::new(vec![]),
        };
        assert_eq!(settle_pending(&mut store, &cloud).unwrap(), 1);
        let sent = store.offline_payment(&first.id).unwrap().unwrap();
        assert_eq!(sent.state, OfflinePaymentState::Sent);
        assert_eq!(sent.checkout_id.as_deref(), Some("r1"));
        assert!(store.open_offline_payments().unwrap().is_empty());
        // The same id is used on every attempt, so a lost answer never charges twice.
        assert_eq!(cloud.seen.lock().unwrap()[0], (first.id, 4550));
    }

    #[test]
    fn what_does_not_fit_is_kept_for_review_with_its_reason() {
        let (mut store, id) = store_with_appointment();
        let payment = store
            .record_offline_payment(&id, OfflineTender::Cash, 4550, now())
            .unwrap();
        let cloud = Cloud {
            answers: Mutex::new(vec![Err(SettleError::Review(
                ReviewReason::RegisterClosed,
                "Open the cash register before recording cash movements".into(),
            ))]),
            seen: Mutex::new(vec![]),
        };
        assert_eq!(settle_pending(&mut store, &cloud).unwrap(), 1);
        let review = store.offline_payment(&payment.id).unwrap().unwrap();
        assert_eq!(review.state, OfflinePaymentState::Review);
        assert_eq!(review.reason, Some(ReviewReason::RegisterClosed));

        // After opening the register, the desk sends it again.
        store.retry_offline_payment(&payment.id).unwrap();
        let cloud = Cloud {
            answers: Mutex::new(vec![Ok(Settled {
                checkout_id: "r1".into(),
                remaining_cents: 1000,
            })]),
            seen: Mutex::new(vec![]),
        };
        settle_pending(&mut store, &cloud).unwrap();
        let partial = store.offline_payment(&payment.id).unwrap().unwrap();
        assert_eq!(partial.reason, Some(ReviewReason::Remaining(1000)));
        // A remaining balance is collected in the normal checkout, then closed here.
        assert!(store.retry_offline_payment(&payment.id).is_err());
        store.close_offline_payment(&payment.id).unwrap();
        assert!(store.open_offline_payments().unwrap().is_empty());
    }
}
