//! Nileo front-desk client: GPUI shell over the offline-first `sob-core`.

mod config;
mod field;
#[cfg(target_os = "linux")]
mod linux_window;
mod profile_lock;
mod root;
mod services;
mod theme;
mod ui;

use std::{fs::File, sync::OnceLock};

use gpui::{
    App, Bounds, KeyBinding, Menu, MenuItem, TitlebarOptions, WindowBounds, WindowOptions, actions,
    prelude::*, px, size,
};
use sob_core::{
    i18n::{Key, Locale, t},
    store::Store,
};

actions!(citame, [Quit, Hide, HideOthers, ShowAll, Minimize]);

/// The standard application and window menus, so ⌘Q, ⌘H and ⌘M behave as on any Mac app.
fn install_menus(locale: Locale, cx: &mut App) {
    cx.on_action(|_: &Quit, cx| cx.quit());
    cx.on_action(|_: &Hide, cx| cx.hide());
    cx.on_action(|_: &HideOthers, cx| cx.hide_other_apps());
    cx.on_action(|_: &ShowAll, cx| cx.unhide_other_apps());
    cx.on_action(|_: &Minimize, cx| {
        if let Some(window) = cx.active_window() {
            let _ = window.update(cx, |_, window, _| window.minimize_window());
        }
    });
    let (quit, minimize) = if cfg!(target_os = "macos") {
        ("cmd-q", "cmd-m")
    } else {
        ("ctrl-q", "ctrl-m")
    };
    cx.bind_keys([
        KeyBinding::new(quit, Quit, None),
        KeyBinding::new(minimize, Minimize, None),
    ]);
    #[cfg(target_os = "macos")]
    cx.bind_keys([
        KeyBinding::new("cmd-h", Hide, None),
        KeyBinding::new("cmd-alt-h", HideOthers, None),
    ]);
    cx.set_menus(vec![
        Menu {
            name: "Nileo".into(),
            disabled: false,
            items: vec![
                MenuItem::action(t(locale, Key::MenuHideApp), Hide),
                MenuItem::action(t(locale, Key::MenuHideOthers), HideOthers),
                MenuItem::action(t(locale, Key::MenuShowAll), ShowAll),
                MenuItem::separator(),
                MenuItem::action(t(locale, Key::MenuQuit), Quit),
            ],
        },
        Menu {
            name: t(locale, Key::MenuWindow).into(),
            disabled: false,
            items: vec![MenuItem::action(t(locale, Key::MenuMinimize), Minimize)],
        },
    ]);
}

fn check_installation() -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::Builder::new()
        .prefix("citame-installation-")
        .tempdir()?;
    let path = directory.path().join("replica.sqlite3");
    let store = Store::open(&path)?;
    let version = store.schema_version()?;
    if version <= 0 {
        return Err("the replica schema was not initialized".into());
    }
    store.set_meta("installation_probe", "ready")?;
    drop(store);

    let reopened = Store::open(&path)?;
    if reopened.schema_version()? != version
        || reopened.get_meta("installation_probe")?.as_deref() != Some("ready")
    {
        return Err("the replica data did not survive reopening SQLite".into());
    }
    drop(reopened);
    directory.close()?;
    Ok(())
}

// This protocol accepts one fixed navigation target and never carries credentials.
static SHOW_CERTIFICATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
fn certificate_link(value: &str) -> bool {
    matches!(value, "nileo://certificate" | "nileo://certificate/")
}

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--check-installation")
    {
        match check_installation() {
            Ok(()) => {
                println!("Nileo {} SQLite ready", env!("CARGO_PKG_VERSION"))
            }
            Err(error) => {
                eprintln!("Nileo could not verify its local SQLite replica: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    #[cfg(target_os = "linux")]
    linux_window::prefer_native_gnome_decorations();

    #[cfg(windows)]
    {
        unsafe extern "C" {
            fn nileo_register_certificate_link();
        }
        // No inputs or borrowed pointers cross this boundary.
        unsafe { nileo_register_certificate_link() };
    }
    let startup = std::time::Instant::now();
    let report_startup = std::env::var_os("SOB_STARTUP_TIMINGS").is_some();
    let config = config::Config::from_env();
    let certificate = std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg.to_str().is_some_and(certificate_link));
    SHOW_CERTIFICATE.store(certificate, std::sync::atomic::Ordering::Relaxed);
    // A sync worker can still be shutting down after the GPUI event loop returns.
    static PROFILE_LOCK: OnceLock<File> = OnceLock::new();
    let after_update = std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--after-update");
    let mut profile = profile_lock::acquire(&config.data_dir);
    // The updater launches us before quitting so a failed spawn can be rolled back.
    while after_update
        && matches!(profile, Ok(None))
        && startup.elapsed() < std::time::Duration::from_secs(30)
    {
        std::thread::sleep(std::time::Duration::from_millis(100));
        profile = profile_lock::acquire(&config.data_dir);
    }
    match profile {
        Ok(Some(lock)) => PROFILE_LOCK
            .set(lock)
            .expect("initialize the profile lock once"),
        Ok(None) => {
            if certificate {
                let _ = std::fs::create_dir(config.data_dir.join(".open-certificate"));
                return;
            }
            eprintln!("Nileo is already open with this local profile.");
            return;
        }
        Err(error) => {
            eprintln!("Nileo could not lock its local profile: {error}");
            std::process::exit(1);
        }
    }
    #[cfg(target_os = "linux")]
    let application = linux_window::open_application();
    #[cfg(not(target_os = "linux"))]
    let application = gpui_kit::platform::application();
    #[cfg(target_os = "macos")]
    application.on_open_urls(|urls| {
        if urls.iter().any(|url| certificate_link(url)) {
            SHOW_CERTIFICATE.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    });
    application
        .with_assets(ui::Assets)
        .run(move |cx: &mut App| {
            install_menus(config.locale, cx);
            if let Err(error) = cx.text_system().add_fonts(theme::fonts()) {
                eprintln!("could not load the theme fonts: {error}");
            }
            let bounds = Bounds::centered(None, size(px(1280.), px(800.)), cx);
            let title = t(config.locale, Key::AppTitle);
            // The front desk keeps Nileo as its main window: on a Mac it opens zoomed to the screen.
            let window_bounds = if cfg!(target_os = "macos") {
                WindowBounds::Maximized(bounds)
            } else {
                WindowBounds::Windowed(bounds)
            };
            let opened = cx.open_window(
                WindowOptions {
                    app_id: Some("app.citame.desktop".into()),
                    window_bounds: Some(window_bounds),
                    window_min_size: Some(size(px(960.), px(640.))),
                    #[cfg(target_os = "linux")]
                    window_decorations: Some(linux_window::requested_decorations()),
                    titlebar: Some(TitlebarOptions {
                        title: Some(title.into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                move |window, cx| {
                    let root = cx.new(|cx| root::Root::new(config, window, cx));
                    if report_startup {
                        window.on_next_frame(move |_, _| {
                            eprintln!(
                                "nileo startup first frame callback: {} ms",
                                startup.elapsed().as_millis()
                            );
                        });
                    }
                    root
                },
            );
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    // The X11 close callback still holds the platform client borrow.
                    // Quit on the next foreground turn after the callback releases it.
                    cx.spawn(async |cx| {
                        cx.update(|cx| {
                            if cx.windows().is_empty() {
                                cx.quit();
                            }
                        });
                    })
                    .detach();
                }
            })
            .detach();
            cx.spawn(async move |cx| {
                if let Err(error) = opened.await {
                    #[cfg(target_os = "linux")]
                    linux_window::retry_on_wayland();
                    eprintln!("Could not open the main window: {error:#}");
                    std::process::exit(1);
                }
                cx.update(|cx| cx.activate(true));
            })
            .detach();
        });
}
