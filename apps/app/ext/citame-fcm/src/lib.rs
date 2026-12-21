//! Firebase Cloud Messaging for the Nileo app: the push service's binding `nsh-extra`'s `Push`
//! needs on Android (`nsh_extra::push::PushProvider`). It has no TSX API of its own: once linked,
//! `Push.available()` is true on an Android package that carries a Firebase configuration, and
//! `Push.register()` resolves with the device's FCM token, which `src/push/device.ts` registers
//! with the salon's Nileo as `provider: "fcm"`.
//!
//! The package carries Firebase's libraries, the messaging service (`android/java`) and the
//! configuration as resources (`scripts/android-libs.ts`, from `google-services.json`). Without a
//! configuration the binding stays unset, so `Push.available()` is false and the app says
//! notifications are unavailable. Elsewhere (iOS has APNs, the desktops nothing) it does nothing.

#[cfg(target_os = "android")]
mod android;

use nsh_core::prelude::*;

#[native_module("citame-fcm")]
fn native(_registry: &mut Registry) {
    #[cfg(target_os = "android")]
    android::install();
}

/// The data of a message as `Push` hands it on: a JSON object of strings (FCM's data map), or an
/// empty object for anything else.
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub(crate) fn payload(data: &str) -> nsh_core::JsonValue {
    match serde_json::from_str(data) {
        Ok(value @ nsh_core::JsonValue::Object(_)) => value,
        _ => nsh_core::JsonValue::Object(Default::default()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_payload_is_its_data_object() {
        let value = payload(r#"{"appointmentId":"0193","kind":"new"}"#);
        assert_eq!(value.get("appointmentId").and_then(|v| v.as_str()), Some("0193"));
        assert_eq!(value.get("kind").and_then(|v| v.as_str()), Some("new"));
    }

    #[test]
    fn anything_else_is_an_empty_payload() {
        for data in ["", "null", "[1]", "\"x\"", "{broken"] {
            assert!(matches!(payload(data), nsh_core::JsonValue::Object(map) if map.is_empty()), "{data}");
        }
    }
}
