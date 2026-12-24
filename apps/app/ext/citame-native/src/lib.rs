//! The app's Rust (`nsh.json` `"dependencies"`), imported from `citame-native` in TSX.
//!
//! The device key: the Ed25519 key a device signs its sign-in proofs with (ADR 0033). Its private
//! half is made here and never leaves Rust: TSX gets the public key to link the device, and
//! signatures of the proofs the API asks for.

mod loopback;
mod store;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use nsh_core::prelude::*;
use zeroize::Zeroizing;

#[native_module("citame-native")]
fn native(registry: &mut Registry) {
    registry.module::<DeviceKey>();
    registry.module::<Loopback>();
}

/// The desktops' sign-in redirect: a one-shot listener on `127.0.0.1` (RFC 8252 loopback
/// redirect), whose `http://127.0.0.1:<port>/callback` the authorization request names.
#[module]
pub struct Loopback;

#[module]
impl Loopback {
    /// Starts listening on a free port of `127.0.0.1` and resolves with the redirect URI to send
    /// (`http://127.0.0.1:<port>/callback`). A sign-in waiting already is cancelled.
    pub async fn listen() -> Result<String, String> {
        off_thread(|| loopback::listen().map_err(|e| e.to_string())).await
    }

    /// Waits for the browser to come back to the redirect URI with `state` and resolves with that
    /// URL (the code and state in its query), or `null` when `close` stopped it, a later `listen`
    /// replaced it or ten minutes passed. The browser shows `page`.
    pub async fn wait(state: String, page: LoopbackPage) -> Result<Option<String>, String> {
        let page = loopback::Page { title: page.title, done: page.done, invalid: page.invalid };
        off_thread(move || loopback::wait(&state, &page).map_err(|e| e.to_string())).await
    }

    /// Stops the waiting sign-in, if any: its `wait` resolves with `null`.
    pub async fn close() {
        loopback::close();
    }
}

/// What the browser shows once the redirect reached the app.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
#[prop(exact)]
pub struct LoopbackPage {
    /// The page's title and heading.
    pub title: String,
    /// The text after a successful redirect (go back to the app).
    pub done: String,
    /// The text for any other request to the port.
    pub invalid: String,
}

/// The device's signing key, one per account (a server and a user), in the system's secure store.
#[module]
pub struct DeviceKey;

#[module]
impl DeviceKey {
    /// The public key of `account`'s device key (32 bytes, base64url without padding), making the key
    /// when the account has none.
    pub async fn public_key(account: String) -> Result<String, String> {
        store::locate();
        off_thread(move || {
            let key = load_or_create(&account)?;
            Ok(URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()))
        })
        .await
    }

    /// The Ed25519 signature of `message` (UTF-8) with `account`'s device key, base64url without
    /// padding. Rejects when the account has no key.
    pub async fn sign(account: String, message: String) -> Result<String, String> {
        store::locate();
        off_thread(move || {
            let key = load(&account)?.ok_or_else(|| "no device key".to_owned())?;
            Ok(URL_SAFE_NO_PAD.encode(key.sign(message.as_bytes()).to_bytes()))
        })
        .await
    }

    /// Whether `account` has a device key.
    pub async fn exists(account: String) -> Result<bool, String> {
        store::locate();
        off_thread(move || Ok(load(&account)?.is_some())).await
    }

    /// Removes `account`'s device key (signing out). Nothing happens when it has none.
    pub async fn forget(account: String) -> Result<(), String> {
        store::locate();
        off_thread(move || store::remove(&account)).await
    }
}

/// Runs `work` off the UI thread: the secure stores may ask the user, or block on IPC.
async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    blocking(work).await.map_err(|e| e.to_string())?
}

fn load(account: &str) -> Result<Option<SigningKey>, String> {
    let Some(encoded) = store::get(account)? else { return Ok(None) };
    let seed = Zeroizing::new(URL_SAFE_NO_PAD.decode(encoded.as_bytes()).map_err(|e| e.to_string())?);
    let seed: &[u8; 32] = seed.as_slice().try_into().map_err(|_| "damaged device key".to_owned())?;
    Ok(Some(SigningKey::from_bytes(seed)))
}

fn load_or_create(account: &str) -> Result<SigningKey, String> {
    if let Some(key) = load(account)? {
        return Ok(key);
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    getrandom::fill(seed.as_mut()).map_err(|e| e.to_string())?;
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(seed.as_ref()));
    store::set(account, &encoded)?;
    Ok(SigningKey::from_bytes(&seed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};

    #[test]
    fn signs_with_the_stored_key() {
        let account = format!("test-{}", std::process::id());
        store::use_memory();
        let key = load_or_create(&account).unwrap();
        let again = load_or_create(&account).unwrap();
        assert_eq!(key.verifying_key(), again.verifying_key());
        let signature = load(&account).unwrap().unwrap().sign(b"proof");
        key.verifying_key().verify(b"proof", &Signature::from_bytes(&signature.to_bytes())).unwrap();
        store::remove(&account).unwrap();
        assert!(load(&account).unwrap().is_none());
    }
}
