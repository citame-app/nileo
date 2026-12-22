//! Where the device key's seed is kept: the system's secure store (the Keychain on iOS and macOS,
//! the Credential Manager on Windows, the Secret Service on Linux). Android keeps it in the app's
//! private data directory, which no other app can read; a Linux desktop without a Secret Service
//! does the same.

/// The secure stores' service name (Android keeps its file instead).
#[cfg_attr(target_os = "android", allow(dead_code))]
const SERVICE: &str = "app.citame.device-key";

#[cfg(test)]
thread_local! {
    static MEMORY: std::cell::RefCell<Option<std::collections::HashMap<String, String>>> =
        const { std::cell::RefCell::new(None) };
}

/// Tests keep keys in memory, away from the machine's store.
#[cfg(test)]
pub fn use_memory() {
    MEMORY.with(|m| *m.borrow_mut() = Some(Default::default()));
}

#[cfg(test)]
fn memory<R>(f: impl FnOnce(&mut std::collections::HashMap<String, String>) -> R) -> Option<R> {
    MEMORY.with(|m| m.borrow_mut().as_mut().map(f))
}

/// Learns where the private files go. Call it on the engine's thread, before any work off it.
pub fn locate() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    file::locate();
}

pub fn get(account: &str) -> Result<Option<String>, String> {
    #[cfg(test)]
    if let Some(value) = memory(|m| m.get(account).cloned()) {
        return Ok(value);
    }
    platform::get(account)
}

pub fn set(account: &str, value: &str) -> Result<(), String> {
    #[cfg(test)]
    if memory(|m| m.insert(account.to_owned(), value.to_owned())).is_some() {
        return Ok(());
    }
    platform::set(account, value)
}

pub fn remove(account: &str) -> Result<(), String> {
    #[cfg(test)]
    if memory(|m| m.remove(account)).is_some() {
        return Ok(());
    }
    platform::remove(account)
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
mod platform {
    use super::SERVICE;

    fn entry(account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, account).map_err(|e| e.to_string())
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        match entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn set(account: &str, value: &str) -> Result<(), String> {
        entry(account)?.set_password(value).map_err(|e| e.to_string())
    }

    pub fn remove(account: &str) -> Result<(), String> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(all(target_os = "linux", not(target_os = "android")))]
mod platform {
    use super::{SERVICE, file};

    fn entry(account: &str) -> Option<keyring::Entry> {
        keyring::Entry::new(SERVICE, account).ok()
    }

    /// The Secret Service when the session has one, else the private file.
    pub fn get(account: &str) -> Result<Option<String>, String> {
        if let Some(entry) = entry(account) {
            match entry.get_password() {
                Ok(value) => return Ok(Some(value)),
                Err(keyring::Error::NoEntry) => return file::get(account),
                Err(keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)) => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        file::get(account)
    }

    pub fn set(account: &str, value: &str) -> Result<(), String> {
        if let Some(entry) = entry(account) {
            match entry.set_password(value) {
                Ok(()) => return Ok(()),
                Err(keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)) => {
                    eprintln!("citame-native: no Secret Service, keeping the device key in the app's data directory");
                }
                Err(error) => return Err(error.to_string()),
            }
        }
        file::set(account, value)
    }

    pub fn remove(account: &str) -> Result<(), String> {
        if let Some(entry) = entry(account) {
            let _ = entry.delete_credential();
        }
        file::remove(account)
    }
}

#[cfg(target_os = "android")]
mod platform {
    pub use super::file::{get, remove, set};
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "windows", target_os = "linux", target_os = "android")))]
mod platform {
    pub fn get(_: &str) -> Result<Option<String>, String> {
        Err("no secure store on this platform".to_owned())
    }
    pub fn set(_: &str, _: &str) -> Result<(), String> {
        Err("no secure store on this platform".to_owned())
    }
    pub fn remove(_: &str) -> Result<(), String> {
        Ok(())
    }
}

/// A file per account in the app's private data directory, readable by its owner only.
#[cfg(any(target_os = "linux", target_os = "android"))]
mod file {
    use std::path::PathBuf;
    use std::sync::OnceLock;

    /// The app's private data directory. The engine only tells it on its own thread, and the keys are
    /// read and written off it, so it is asked for first (`locate`).
    static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

    pub fn locate() {
        if DATA_DIR.get().is_none()
            && let Some(dir) = nsh_core::data_dir()
        {
            let _ = DATA_DIR.set(dir);
        }
    }

    fn path(account: &str) -> Result<PathBuf, String> {
        let dir = DATA_DIR.get().ok_or_else(|| "no data directory".to_owned())?.join("device-keys");
        // The account names a server and a user: hex keeps it a plain file name.
        let name: String = account.bytes().map(|b| format!("{b:02x}")).collect();
        Ok(dir.join(name))
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        match std::fs::read_to_string(path(account)?) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn set(account: &str, value: &str) -> Result<(), String> {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        let path = path(account)?;
        if let Some(dir) = path.parent() {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| e.to_string())?;
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| e.to_string())?;
        file.write_all(value.as_bytes()).map_err(|e| e.to_string())
    }

    pub fn remove(account: &str) -> Result<(), String> {
        match std::fs::remove_file(path(account)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}
