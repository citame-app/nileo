#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub(super) use linux::{available, choose};

#[cfg(not(target_os = "linux"))]
use std::ffi::{CString, c_char};
use zeroize::Zeroizing;

#[cfg(not(target_os = "linux"))]
unsafe extern "C" {
    fn nileo_has_identity() -> bool;
    fn nileo_export_identity(
        destination: *const c_char,
        spanish: bool,
        replacing: bool,
        bytes: *mut u8,
        capacity: usize,
        password: *mut u8,
        password_len: usize,
    ) -> isize;
}

pub(super) struct Bundle {
    pub bytes: Zeroizing<Vec<u8>>,
    password: Zeroizing<[u8; 64]>,
}

impl Bundle {
    pub fn password(&self) -> Result<&str, ()> {
        std::str::from_utf8(&self.password[..]).map_err(|_| ())
    }
}

#[cfg(not(target_os = "linux"))]
pub(super) fn choose(
    destination: &str,
    spanish: bool,
    replacing: bool,
) -> Result<Option<Bundle>, ()> {
    let destination = CString::new(destination).map_err(|_| ())?;
    let mut bundle = Bundle {
        bytes: Zeroizing::new(vec![0; 262144]),
        password: Zeroizing::new([0; 64]),
    };
    // The native picker is synchronous and retains no pointers after returning.
    let len = unsafe {
        nileo_export_identity(
            destination.as_ptr(),
            spanish,
            replacing,
            bundle.bytes.as_mut_ptr(),
            bundle.bytes.len(),
            bundle.password.as_mut_ptr(),
            bundle.password.len(),
        )
    };
    if len == 0 {
        return Ok(None);
    }
    if len < 0 || len as usize > bundle.bytes.len() {
        return Err(());
    }
    bundle.bytes.truncate(len as usize);
    Ok(Some(bundle))
}

#[cfg(not(target_os = "linux"))]
pub(super) fn available() -> bool {
    // Metadata only. The native probe does not request private key access.
    unsafe { nileo_has_identity() }
}
