//! Runtime configuration from the environment, plus a saved non-secret theme preference.

use std::path::PathBuf;

use chrono::NaiveDate;
use sob_core::i18n::Locale;
use url::{Host, Url};

const DEFAULT_API_ORIGIN: &str = "http://127.0.0.1:3000";
const MAX_KNOWN_CENTRES: usize = 20;

/// A centre this device has signed in to, for the centre selector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownCentre {
    pub url: String,
    pub name: String,
    /// A saved session opens it without signing in again.
    pub has_session: bool,
}

#[derive(Debug, Clone)]
pub struct Config {
    /// API origin, e.g. `http://127.0.0.1:3000`. `SOB_API_URL`.
    pub api_url: String,
    pub api_url_locked: bool,
    /// Where the replica and the session live. `SOB_DATA_DIR`, else the XDG data dir.
    pub data_dir: PathBuf,
    /// `SOB_LANG`, else `LANG`; English unless Spanish.
    pub locale: Locale,
    /// `SOB_START_DATE` (`YYYY-MM-DD`): open the calendar on that day instead of today.
    pub start_date: Option<NaiveDate>,
    /// `SOB_START_VIEW`: open a selected calendar view or dialog at startup for QA.
    pub start_view: Option<String>,
}

/// The app's folder in the platform data directory. Installs from before the Nileo name kept
/// their replica and session under `sisters-of-beauty/desktop`: that folder moves to
/// `citame/desktop` the first time, and stays in use if it cannot be moved.
fn data_dir_in(base: &std::path::Path) -> PathBuf {
    let current = base.join("citame").join("desktop");
    let previous = base.join("sisters-of-beauty").join("desktop");
    if current.exists() || !previous.is_dir() {
        return current;
    }
    let moved = std::fs::create_dir_all(base.join("citame"))
        .and_then(|()| std::fs::rename(&previous, &current));
    match moved {
        Ok(()) => {
            let _ = std::fs::remove_dir(base.join("sisters-of-beauty"));
            current
        }
        Err(error) => {
            eprintln!("could not move {}: {error}", previous.display());
            previous
        }
    }
}

impl Config {
    pub fn from_env() -> Self {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let data_dir = get("SOB_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| {
            let base = get("XDG_DATA_HOME").map(PathBuf::from).or_else(|| {
                get("HOME").map(|h| {
                    if cfg!(target_os = "macos") {
                        PathBuf::from(h).join("Library").join("Application Support")
                    } else {
                        PathBuf::from(h).join(".local").join("share")
                    }
                })
            });
            data_dir_in(&base.unwrap_or_else(|| PathBuf::from(".")))
        });
        let explicit = get("SOB_API_URL");
        let configured = explicit
            .clone()
            .or_else(|| std::fs::read_to_string(data_dir.join("api-url")).ok());
        let api_url = match configured
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => DEFAULT_API_ORIGIN.into(),
            // Keep the exact valid legacy key so the saved replica and queue can still be found.
            Some(value) if server_origin(value).is_some() && value.contains("://") => {
                value.trim_end_matches('/').to_owned()
            }
            Some(_) => String::new(),
        };
        Self {
            api_url_locked: explicit.is_some() && !api_url.is_empty(),
            api_url,
            data_dir,
            locale: Locale::detect(
                &locale_preference(get("SOB_LANG"), get("LANG"), sys_locale::get_locale)
                    .unwrap_or_default(),
            ),
            start_date: get("SOB_START_DATE").and_then(|d| d.parse().ok()),
            start_view: get("SOB_START_VIEW"),
        }
    }

    /// Use the canonical network origin without changing the historical key for local data.
    pub fn network_origin(&self) -> String {
        server_origin(&self.api_url).unwrap_or_default()
    }

    pub fn db_path(&self, session: &sob_core::auth::Session) -> PathBuf {
        sob_core::auth::replica_path(&self.data_dir, &self.api_url, session)
    }

    pub fn session_path(&self) -> PathBuf {
        sob_core::auth::server_data_dir(&self.data_dir, &self.api_url).join("session.json")
    }

    pub fn needs_server_setup(&self) -> bool {
        self.api_url.is_empty()
            || (self.api_url == DEFAULT_API_ORIGIN
                && !self.api_url_locked
                && !self.data_dir.join("api-url").is_file())
    }

    pub fn save_server(&self) -> std::io::Result<()> {
        save_address(&self.data_dir.join("api-url"), &self.api_url)
    }

    pub fn remember_server_key(&self) -> std::io::Result<()> {
        if let Some(origin) = server_origin(&self.api_url)
            && origin != self.api_url
            && sob_core::auth::server_data_dir(&self.data_dir, &self.api_url).is_dir()
        {
            let marker =
                sob_core::auth::server_data_dir(&self.data_dir, &origin).join("legacy-origin");
            return save_address(&marker, &self.api_url);
        }
        Ok(())
    }

    pub fn retained_server_key(&self, origin: String) -> String {
        let marker = sob_core::auth::server_data_dir(&self.data_dir, &origin).join("legacy-origin");
        std::fs::read_to_string(marker)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| value.contains("://") && server_origin(value).as_ref() == Some(&origin))
            .unwrap_or(origin)
    }

    /// The centres this device has opened, most recent first.
    pub fn known_centres(&self) -> Vec<KnownCentre> {
        std::fs::read_to_string(self.data_dir.join("centres"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| {
                let (url, name) = line.split_once('\t')?;
                let url = server_origin(url)?;
                Some(KnownCentre {
                    has_session: sob_core::auth::server_data_dir(&self.data_dir, &url)
                        .join("session.json")
                        .is_file(),
                    url,
                    name: name.trim().to_owned(),
                })
            })
            .take(MAX_KNOWN_CENTRES)
            .collect()
    }

    /// Puts this centre first, with its current name.
    pub fn remember_centre(&self, name: &str) -> std::io::Result<()> {
        let Some(url) = server_origin(&self.api_url) else {
            return Ok(());
        };
        let name: String = name
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect();
        let mut lines = vec![format!("{url}\t{}", name.trim())];
        lines.extend(
            self.known_centres()
                .into_iter()
                .filter(|centre| centre.url != url)
                .map(|centre| format!("{}\t{}", centre.url, centre.name)),
        );
        lines.truncate(MAX_KNOWN_CENTRES);
        std::fs::create_dir_all(&self.data_dir)?;
        let path = self.data_dir.join("centres");
        let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
        std::fs::write(&temporary, lines.join("\n") + "\n")?;
        std::fs::rename(temporary, path)
    }

    pub fn saved_theme(&self) -> Option<bool> {
        match std::fs::read_to_string(self.data_dir.join("theme"))
            .ok()?
            .trim()
        {
            "dark" => Some(true),
            "light" => Some(false),
            _ => None,
        }
    }

    pub fn save_theme(&self, dark: bool) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        let temporary = self
            .data_dir
            .join(format!(".theme-{}.tmp", std::process::id()));
        std::fs::write(&temporary, if dark { "dark\n" } else { "light\n" })?;
        std::fs::rename(temporary, self.data_dir.join("theme"))
    }

    /// The calendar's opening view and density on this device.
    pub fn saved_calendar_preferences(&self) -> sob_core::calendar_filters::CalendarPreferences {
        sob_core::calendar_filters::CalendarPreferences::parse(
            &std::fs::read_to_string(self.data_dir.join("calendar-preferences"))
                .unwrap_or_default(),
        )
    }

    pub fn save_calendar_preferences(
        &self,
        preferences: sob_core::calendar_filters::CalendarPreferences,
    ) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        let temporary = self
            .data_dir
            .join(format!(".calendar-preferences-{}.tmp", std::process::id()));
        std::fs::write(&temporary, preferences.to_text())?;
        std::fs::rename(temporary, self.data_dir.join("calendar-preferences"))
    }
}

/// `SOB_LANG` wins, then a real `LANG`, then the system language. Finder and the Dock start apps
/// without `LANG`, and a shell can export the POSIX `C` locale, so both defer to the language the
/// user chose in System Settings.
fn locale_preference(
    explicit: Option<String>,
    lang: Option<String>,
    system: impl FnOnce() -> Option<String>,
) -> Option<String> {
    let posix = |value: &str| {
        let base = value.split('.').next().unwrap_or_default();
        base.eq_ignore_ascii_case("C") || base.eq_ignore_ascii_case("POSIX")
    };
    explicit
        .or_else(|| lang.filter(|value| !posix(value)))
        .or_else(system)
}

fn save_address(path: &std::path::Path, origin: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&temporary, format!("{origin}\n"))?;
    std::fs::rename(temporary, path)
}

/// Select the web origin explicitly. Plain HTTP is only allowed for a local development server.
pub fn server_origin(value: &str) -> Option<String> {
    let value = value.trim();
    let (scheme, authority) = value.split_once("://").unwrap_or(("https", value));
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty()
        || authority
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || "/\\@?#%".contains(ch))
    {
        return None;
    }
    let parsed = Url::parse(&format!("{scheme}://{authority}")).ok()?;
    let loopback = match parsed.host()? {
        Host::Domain(domain) => domain == "localhost",
        Host::Ipv4(address) => address.is_loopback(),
        Host::Ipv6(address) => address.is_loopback(),
    };
    if parsed.scheme() != "https" && !(loopback && parsed.scheme() == "http") {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_install_from_before_the_citame_name_keeps_its_data() {
        let base = tempfile::tempdir().unwrap();
        let old = base.path().join("sisters-of-beauty").join("desktop");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("replica.db"), "data").unwrap();
        let dir = super::data_dir_in(base.path());
        assert_eq!(dir, base.path().join("citame").join("desktop"));
        assert_eq!(
            std::fs::read_to_string(dir.join("replica.db")).unwrap(),
            "data"
        );
        assert!(!base.path().join("sisters-of-beauty").exists());
        // A later launch, or a fresh install, just uses the new folder.
        assert_eq!(super::data_dir_in(base.path()), dir);
        let fresh = tempfile::tempdir().unwrap();
        assert_eq!(
            super::data_dir_in(fresh.path()),
            fresh.path().join("citame").join("desktop")
        );
    }

    use super::*;

    #[test]
    fn a_previous_noncanonical_address_keeps_its_existing_storage_key() {
        let data = tempfile::tempdir().unwrap();
        let config = Config {
            api_url: "https://NILEO.example:443".into(),
            api_url_locked: false,
            data_dir: data.path().to_path_buf(),
            locale: Locale::En,
            start_date: None,
            start_view: None,
        };
        let normalized = "https://nileo.example";
        std::fs::create_dir_all(config.session_path().parent().unwrap()).unwrap();
        config.remember_server_key().unwrap();
        assert_eq!(
            config.retained_server_key(normalized.into()),
            config.api_url
        );
        assert_eq!(
            config.retained_server_key("https://another.example".into()),
            "https://another.example"
        );
    }

    #[test]
    fn the_device_remembers_its_centres_most_recent_first_with_their_sessions() {
        let data = tempfile::tempdir().unwrap();
        let at = |url: &str| Config {
            api_url: url.into(),
            api_url_locked: false,
            data_dir: data.path().to_path_buf(),
            locale: Locale::En,
            start_date: None,
            start_view: None,
        };
        assert!(at("https://uno.example").known_centres().is_empty());
        at("https://uno.example")
            .remember_centre("Centro\tUno\n")
            .unwrap();
        at("https://dos.example")
            .remember_centre("Centro Dos")
            .unwrap();
        std::fs::create_dir_all(at("https://uno.example").session_path().parent().unwrap())
            .unwrap();
        std::fs::write(at("https://uno.example").session_path(), "{}").unwrap();
        at("https://uno.example")
            .remember_centre("Centro Uno")
            .unwrap();
        let known = at("https://dos.example").known_centres();
        assert_eq!(
            known,
            vec![
                KnownCentre {
                    url: "https://uno.example".into(),
                    name: "Centro Uno".into(),
                    has_session: true
                },
                KnownCentre {
                    url: "https://dos.example".into(),
                    name: "Centro Dos".into(),
                    has_session: false
                },
            ]
        );
        // A damaged line is skipped, not fatal.
        std::fs::write(
            data.path().join("centres"),
            "nonsense\nhttps://tres.example\tTres\n",
        )
        .unwrap();
        assert_eq!(at("https://uno.example").known_centres().len(), 1);
    }

    #[test]
    fn a_finder_launch_without_lang_uses_the_system_language() {
        let system = || Some("es-ES".to_owned());
        let pick = |explicit: Option<&str>, lang: Option<&str>| {
            Locale::detect(
                &locale_preference(explicit.map(Into::into), lang.map(Into::into), system)
                    .unwrap_or_default(),
            )
        };
        assert_eq!(pick(None, None), Locale::Es);
        assert_eq!(pick(None, Some("C")), Locale::Es);
        assert_eq!(pick(None, Some("C.UTF-8")), Locale::Es);
        assert_eq!(pick(None, Some("en_US.UTF-8")), Locale::En);
        assert_eq!(pick(Some("en"), Some("es_ES.UTF-8")), Locale::En);
        assert_eq!(
            Locale::detect(&locale_preference(None, None, || None).unwrap_or_default()),
            Locale::Es
        );
    }

    #[test]
    fn server_addresses_are_origins_and_require_tls_except_on_loopback() {
        for (address, expected) in [
            (" nileo.example ", "https://nileo.example"),
            ("https://Nileo.Example:443/", "https://nileo.example"),
            ("http://localhost:4278", "http://localhost:4278"),
            ("http://127.0.0.1:4278/", "http://127.0.0.1:4278"),
            ("http://[::1]:4278", "http://[::1]:4278"),
        ] {
            assert_eq!(
                server_origin(address).as_deref(),
                Some(expected),
                "{address}"
            );
        }
        for address in [
            "",
            "http://nileo.example",
            "http://192.168.1.12",
            "http://localhost.example",
            "https://user:password@nileo.example",
            "https://nileo.example/admin",
            "https://nileo.example?target=test",
            "https://nileo.example#anchor",
            "https://nileo.example\\admin",
            "file:///somewhere",
        ] {
            assert_eq!(server_origin(address), None, "{address}");
        }
    }
}
