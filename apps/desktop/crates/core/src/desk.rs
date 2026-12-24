//! Front-desk mode: the app locks after some minutes without use and whoever types their
//! four-digit PIN works under their own name. The PINs are unique in the centre, so the PIN alone
//! says who it is. The server hands out PBKDF2 verifiers, so unlocking also works offline.

use std::num::NonZeroU32;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::pbkdf2;
use serde::{Deserialize, Serialize};

/// Requests carrying it act as that professional, within the signed-in account's rights.
pub const OPERATOR_HEADER: &str = "x-sob-operator";
/// Minutes without use before the desk locks, unless the owner chooses otherwise.
pub const DEFAULT_IDLE_MINUTES: u32 = 2;
/// Wrong PINs in a row before the keypad waits.
pub const MAX_FAILURES: u32 = 5;
pub const BLOCK: Duration = Duration::from_secs(30);

/// Staff id of whoever unlocked the app; shared with the transport.
pub type OperatorHandle = Arc<RwLock<Option<String>>>;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskOperators {
    pub enabled: bool,
    pub idle_minutes: u32,
    pub operators: Vec<DeskOperator>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskOperator {
    pub staff_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub portrait_version: Option<String>,
    pub salt: String,
    pub hash: String,
    pub iterations: u32,
}

impl DeskOperators {
    /// Locking only makes sense when somebody can unlock.
    pub fn active(&self) -> bool {
        self.enabled && !self.operators.is_empty()
    }

    pub fn idle(&self) -> Duration {
        Duration::from_secs(u64::from(self.idle_minutes.clamp(1, 60)) * 60)
    }

    /// Whose PIN this is, if anyone's.
    pub fn identify(&self, pin: &str) -> Option<&DeskOperator> {
        if pin.len() != 4 || !pin.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        self.operators.iter().find(|operator| operator.matches(pin))
    }
}

impl DeskOperator {
    pub fn matches(&self, pin: &str) -> bool {
        let (Ok(salt), Ok(hash), Some(iterations)) = (
            STANDARD.decode(&self.salt),
            STANDARD.decode(&self.hash),
            NonZeroU32::new(self.iterations),
        ) else {
            return false;
        };
        pbkdf2::verify(
            pbkdf2::PBKDF2_HMAC_SHA256,
            iterations,
            &salt,
            pin.as_bytes(),
            &hash,
        )
        .is_ok()
    }
}

/// Wrong PINs in a row; after [`MAX_FAILURES`] the keypad waits [`BLOCK`].
#[derive(Debug, Default, Clone)]
pub struct PinAttempts {
    failures: u32,
    blocked_until: Option<Instant>,
}

impl PinAttempts {
    /// Time left before another PIN may be tried.
    pub fn wait(&self, now: Instant) -> Option<Duration> {
        self.blocked_until
            .filter(|until| *until > now)
            .map(|until| until - now)
    }

    pub fn record(&mut self, ok: bool, now: Instant) {
        if ok {
            *self = Self::default();
            return;
        }
        self.failures += 1;
        if self.failures >= MAX_FAILURES {
            self.failures = 0;
            self.blocked_until = Some(now + BLOCK);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn operator(id: &str, pin: &str) -> DeskOperator {
        let salt = b"0123456789abcdef";
        let mut hash = [0u8; 32];
        let iterations = NonZeroU32::new(10_000).unwrap();
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            iterations,
            salt,
            pin.as_bytes(),
            &mut hash,
        );
        DeskOperator {
            staff_id: id.into(),
            display_name: id.into(),
            portrait_version: None,
            salt: STANDARD.encode(salt),
            hash: STANDARD.encode(hash),
            iterations: 10_000,
        }
    }

    #[test]
    fn the_pin_alone_says_who_it_is() {
        let desk = DeskOperators {
            enabled: true,
            idle_minutes: 2,
            operators: vec![operator("ana", "4821"), operator("bea", "1357")],
        };
        assert!(desk.active());
        assert_eq!(desk.idle(), Duration::from_secs(120));
        assert_eq!(
            desk.identify("1357").map(|o| o.staff_id.as_str()),
            Some("bea")
        );
        assert_eq!(
            desk.identify("4821").map(|o| o.staff_id.as_str()),
            Some("ana")
        );
        assert!(desk.identify("0000").is_none());
        assert!(desk.identify("48211").is_none());
        assert!(
            !DeskOperators {
                enabled: false,
                ..desk
            }
            .active()
        );
    }

    #[test]
    fn verifiers_from_the_server_are_accepted() {
        // pbkdf2Sync("4821", base64 "AAECAwQFBgcICQoLDA0ODw==", 10000, 32, "sha256") in Node.
        let from_server = DeskOperator {
            staff_id: "ana".into(),
            display_name: "Ana".into(),
            portrait_version: None,
            salt: "AAECAwQFBgcICQoLDA0ODw==".into(),
            hash: SERVER_HASH.into(),
            iterations: 10_000,
        };
        assert!(from_server.matches("4821"));
        assert!(!from_server.matches("4822"));
    }
    const SERVER_HASH: &str = "ai3UbCeDBT5nKdEHXGutZKoXwZELT3vm4xIneno6vN8=";

    #[test]
    fn five_wrong_pins_make_the_keypad_wait() {
        let start = Instant::now();
        let mut attempts = PinAttempts::default();
        for _ in 0..MAX_FAILURES - 1 {
            attempts.record(false, start);
        }
        assert!(attempts.wait(start).is_none());
        attempts.record(false, start);
        assert_eq!(attempts.wait(start), Some(BLOCK));
        assert!(attempts.wait(start + BLOCK).is_none());
        attempts.record(true, start);
        assert!(attempts.wait(start).is_none());
    }
}
