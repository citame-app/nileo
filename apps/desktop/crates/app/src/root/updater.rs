use super::*;
use anyhow::{Context as _, Result, ensure};
use semver::Version;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicU8;

const REPO: &str = "https://github.com/citame-app/nileo";
const LATEST: &str = "https://api.github.com/repos/citame-app/nileo/releases/latest";
const PLATFORM: &str = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    "linux-x86_64.tar.gz"
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "macos-arm64.zip"
} else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
    "macos-x86_64.zip"
} else {
    ""
};

pub(super) enum Update {
    Hidden,
    Available(Release),
    Installing(Arc<AtomicU8>),
    Failed(Release),
}

#[derive(Clone)]
pub(super) struct Release {
    version: Version,
    url: String,
    size: u64,
    digest: [u8; 32],
}

fn stable(tag: &str) -> Option<Version> {
    let v = Version::parse(tag.strip_prefix('v')?).ok()?;
    (v.pre.is_empty() && v.build.is_empty()).then_some(v)
}

fn select(data: &serde_json::Value, current: &str) -> Option<Release> {
    if PLATFORM.is_empty() || data["draft"].as_bool()? || data["prerelease"].as_bool()? {
        return None;
    }
    let version = stable(data["tag_name"].as_str()?)?;
    if version <= Version::parse(current).ok()? {
        return None;
    }
    let name = format!("nileo-desktop-{version}-{PLATFORM}");
    let url = format!("{REPO}/releases/download/v{version}/{name}");
    let asset = data["assets"]
        .as_array()?
        .iter()
        .find(|a| a["name"] == name)?;
    let size = asset["size"].as_u64()?;
    if asset["browser_download_url"] != url || !(1..=256 * 1024 * 1024).contains(&size) {
        return None;
    }
    let mut digest = [0; 32];
    hex::decode_to_slice(
        asset["digest"].as_str()?.strip_prefix("sha256:")?,
        &mut digest,
    )
    .ok()?;
    Some(Release {
        version,
        url,
        size,
        digest,
    })
}

fn fetch(url: &str, seconds: u64, limit: u64) -> Result<impl Read> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .https_only(true)
        .max_redirects(4)
        .timeout_global(Some(Duration::from_secs(seconds)))
        .build()
        .into();
    let response = agent
        .get(url)
        .header("User-Agent", "Nileo-Desktop")
        .call()?;
    ensure!(response.status() == 200);
    Ok(response
        .into_body()
        .into_with_config()
        .limit(limit)
        .reader())
}

fn latest() -> Result<Option<Release>> {
    #[cfg(target_os = "macos")]
    team(&installed().context("missing bundle")?)?;
    let data = serde_json::from_reader(fetch(LATEST, 15, 2 * 1024 * 1024)?)?;
    Ok(select(&data, env!("CARGO_PKG_VERSION")))
}

fn installed() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    if PLATFORM.is_empty() {
        return None;
    }
    #[cfg(target_os = "linux")]
    if exe.ends_with("citame/bin/sob-desktop") {
        return Some(exe);
    }
    #[cfg(target_os = "macos")]
    if exe.ends_with("Nileo.app/Contents/MacOS/sob-desktop") {
        return Some(exe.ancestors().nth(3)?.to_owned());
    }
    None
}

fn verify(
    mut stream: impl Read,
    mut file: File,
    release: &Release,
    progress: &AtomicU8,
) -> Result<()> {
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    let mut total = 0;
    loop {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ensure!(total <= release.size);
        progress.store((total * 100 / release.size) as u8, Ordering::Relaxed);
        hash.update(&buf[..n]);
        file.write_all(&buf[..n])?;
    }
    ensure!(total == release.size && hash.finalize()[..] == release.digest);
    Ok(())
}

#[cfg(target_os = "linux")]
fn extract(archive: &Path, staged: &Path, release: &Release) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::process::Stdio;
    let member = format!("nileo-desktop-{}-linux-x86_64/sob-desktop", release.version);
    let mut out = File::options()
        .write(true)
        .create_new(true)
        .mode(0o755)
        .open(staged)?;
    let mut tar = Command::new("/usr/bin/tar")
        .env_remove("TAR_OPTIONS")
        .arg("-xOzf")
        .arg(archive)
        .arg(member)
        .stdout(Stdio::piped())
        .spawn()?;
    let limit = 512 * 1024 * 1024;
    let count = std::io::copy(&mut tar.stdout.take().unwrap().take(limit + 1), &mut out);
    ensure!(tar.wait()?.success() && (1..=limit).contains(&count?));
    out.sync_all()?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn team(bundle: &Path) -> Result<String> {
    ensure!(
        Command::new("/usr/bin/codesign")
            .args([
                "--verify",
                "--strict",
                "--deep",
                "-R=anchor apple generic and identifier \"app.citame.desktop\""
            ])
            .arg(bundle)
            .status()?
            .success()
    );
    let info = Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=4"])
        .arg(bundle)
        .output()?;
    ensure!(info.status.success());
    let details = String::from_utf8(info.stderr)?;
    let id = details
        .lines()
        .find_map(|s| s.strip_prefix("TeamIdentifier="))
        .context("missing team")?;
    ensure!(id.len() == 10 && id.bytes().all(|c| c.is_ascii_alphanumeric()));
    Ok(id.into())
}

#[cfg(target_os = "macos")]
fn extract(archive: &Path, staged: &Path, _: &Release) -> Result<()> {
    ensure!(
        Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(archive)
            .arg(staged.parent().unwrap())
            .status()?
            .success()
    );
    ensure!(
        staged.canonicalize()? == staged
            && executable(staged).canonicalize()? == executable(staged)
    );
    ensure!(team(staged)? == team(&installed().context("missing bundle")?)?);
    ensure!(
        Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(staged)
            .status()?
            .success()
    );
    Ok(())
}

fn executable(target: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        target.join("Contents/MacOS/sob-desktop")
    } else {
        target.to_owned()
    }
}

struct Staged {
    dir: tempfile::TempDir,
    target: PathBuf,
    candidate: PathBuf,
}

fn prepare(
    target: PathBuf,
    release: &Release,
    stream: impl Read,
    progress: &AtomicU8,
) -> Result<Staged> {
    let dir = tempfile::Builder::new()
        .prefix(".nileo-update-")
        .tempdir_in(target.parent().context("missing parent")?)?;
    let archive = dir.path().join("download");
    verify(stream, File::create_new(&archive)?, release, progress)?;
    let candidate = dir.path().canonicalize()?.join(target.file_name().unwrap());
    extract(&archive, &candidate, release)?;
    let check = Command::new(executable(&candidate))
        .arg("--check-installation")
        .output()?;
    ensure!(
        check.status.success()
            && String::from_utf8(check.stdout)?.trim()
                == format!("Nileo {} SQLite ready", release.version)
    );
    Ok(Staged {
        dir,
        target,
        candidate,
    })
}

fn exchange(a: &Path, b: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let a = CString::new(a.as_os_str().as_bytes())?;
    let b = CString::new(b.as_os_str().as_bytes())?;
    // Both paths are live, NUL-terminated strings on the same filesystem.
    #[cfg(target_os = "linux")]
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            a.as_ptr(),
            libc::AT_FDCWD,
            b.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    #[cfg(target_os = "macos")]
    let rc = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

impl Staged {
    fn restart(self) -> Result<()> {
        exchange(&self.candidate, &self.target)?;
        if let Err(error) = Command::new(executable(&self.target))
            .arg("--after-update")
            .spawn()
        {
            if let Err(rollback) = exchange(&self.candidate, &self.target) {
                let backup = self.dir.keep();
                anyhow::bail!("rollback failed: {rollback}, backup at {backup:?}");
            }
            return Err(error.into());
        }
        Ok(())
    }
}

impl Root {
    pub(super) fn watch_updates(cx: &mut Context<Self>) {
        if installed().is_none() {
            return;
        }
        cx.spawn(async move |root, cx| {
            loop {
                let result = cx.background_executor().spawn(async { latest() }).await;
                if root
                    .update(cx, |root, cx| {
                        if !matches!(root.update, Update::Installing(_))
                            && let Ok(release) = result
                        {
                            root.update = release.map_or(Update::Hidden, Update::Available);
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_secs(6 * 3600))
                    .await;
            }
        })
        .detach();
    }

    pub(super) fn can_restart(&self) -> bool {
        matches!(self.overlay, Overlay::None)
            && !self.login.server_editor
            && !self.login.busy
            && !self.disconnecting
            && !self.desk.locked()
            && self.slot_drag.is_none()
            && self.pending_loyalty.is_none()
            && self.pending_stamp.is_none()
    }

    fn start_update(&mut self, cx: &mut Context<Self>) {
        if !self.can_restart() {
            return;
        }
        let (Update::Available(release) | Update::Failed(release)) = &self.update else {
            return;
        };
        let Some(target) = installed() else {
            return;
        };
        let release = release.clone();
        let progress = Arc::new(AtomicU8::new(0));
        self.update = Update::Installing(progress.clone());
        cx.spawn(async move |root, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(120))
                    .await;
                if !root
                    .update(cx, |root, cx| {
                        if !matches!(root.update, Update::Installing(_)) {
                            return false;
                        }
                        cx.notify();
                        true
                    })
                    .unwrap_or(false)
                {
                    break;
                }
            }
        })
        .detach();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let download = release.clone();
            let staged = cx
                .background_executor()
                .spawn(async move {
                    let stream = fetch(&download.url, 180, download.size)?;
                    prepare(target, &download, stream, &progress)
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if root.can_restart() {
                    match staged.and_then(Staged::restart) {
                        Ok(()) => {
                            cx.quit();
                            return;
                        }
                        Err(err) => eprintln!("Nileo update: {err}"),
                    }
                    root.update = Update::Failed(release);
                } else {
                    root.update = Update::Available(release);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn update_button(&self, cx: &mut Context<Self>) -> Option<Stateful<gpui::Div>> {
        use Locale::*;
        use Update::*;
        if !self.can_restart() {
            return None;
        }
        let label = match (&self.update, self.locale) {
            (Hidden, _) => return None,
            (Available(r), En) => format!("Update to {} and restart", r.version),
            (Available(r), Es) => format!("Actualizar a {} y reiniciar", r.version),
            (Failed(r), En) => format!("Update failed. Retry {} and restart", r.version),
            (Failed(r), Es) => format!("Error al actualizar. Reintentar {} y reiniciar", r.version),
            (Installing(p), En) => format!("Installing update… {}%", p.load(Ordering::Relaxed)),
            (Installing(p), Es) => {
                format!("Instalando actualización… {}%", p.load(Ordering::Relaxed))
            }
        };
        let busy = matches!(self.update, Installing(_));
        Some(
            div()
                .id("desktop-update")
                .accessibility_id("desktop-update")
                .debug_selector(|| "desktop-update".into())
                .role(gpui::Role::Button)
                .aria_label(label.clone())
                .tooltip(ui::Tooltip::text(label.into()))
                .size(px(34.))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .relative()
                .rounded_full()
                .bg(theme::accent_soft())
                .focus(|s| s.border_1().border_color(theme::rail_fg()))
                .when(matches!(self.update, Available(_)), |d| {
                    d.child(
                        div()
                            .absolute()
                            .top(px(3.))
                            .right(px(3.))
                            .size(px(9.))
                            .rounded_full()
                            .border_2()
                            .border_color(theme::accent_soft())
                            .bg(theme::accent_text())
                            .debug_selector(|| "release-dot".into()),
                    )
                })
                .when_some(
                    match &self.update {
                        Installing(p) => Some(p.load(Ordering::Relaxed)),
                        _ => None,
                    },
                    |d, percent| {
                        d.child(
                            div().absolute().inset_0().child(
                                gpui::canvas(
                                    |_, _, _| (),
                                    move |bounds, (), window, _| {
                                        let mut ring = gpui::PathBuilder::stroke(px(2.));
                                        ring.translate(bounds.origin);
                                        for i in 0..=percent.max(2) {
                                            let angle = f32::from(i) * std::f32::consts::TAU / 100.;
                                            let pt = gpui::point(
                                                px(17. + 15. * angle.sin()),
                                                px(17. - 15. * angle.cos()),
                                            );
                                            if i == 0 {
                                                ring.move_to(pt)
                                            } else {
                                                ring.line_to(pt)
                                            }
                                        }
                                        if let Ok(path) = ring.build() {
                                            window.paint_path(path, theme::accent_text());
                                        }
                                    },
                                )
                                .size_full(),
                            ),
                        )
                    },
                )
                .when(!busy, |d| {
                    d.cursor_pointer()
                        .tab_index(0)
                        .hover(|s| s.opacity(0.8))
                        .on_click(cx.listener(|root, _, _, cx| root.start_update(cx)))
                })
                .child(ui::icon(
                    if matches!(self.update, Failed(_)) {
                        ui::Icon::Alert
                    } else {
                        ui::Icon::Download
                    },
                    px(18.),
                    theme::accent_text(),
                )),
        )
    }
}

#[cfg(all(
    test,
    any(
        target_arch = "x86_64",
        all(target_os = "macos", target_arch = "aarch64")
    )
))]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_install_checks_package_rolls_back_and_relaunches() -> Result<()> {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let package = "nileo-desktop-1.10.0-linux-x86_64";
        fs::create_dir(root.join(package))?;
        let target = root.join("citame/bin/sob-desktop");
        fs::create_dir_all(target.parent().unwrap())?;
        fs::write(&target, b"previous")?;
        fs::write(
            root.join(package).join("sob-desktop"),
            r#"#!/bin/sh
if [ "$1" = "--check-installation" ]; then
    echo "Nileo 1.10.0 SQLite ready"
elif [ "$1" = "--after-update" ]; then
    touch "$0.started"
fi
"#,
        )?;
        let archive = Command::new("/usr/bin/tar")
            .current_dir(root)
            .args(["-czf", "-", package])
            .output()?;
        assert!(archive.status.success());
        let bytes = archive.stdout;
        let mut release = select(&metadata(), "1.0.0").unwrap();
        release.size = bytes.len() as u64;
        let stage = |release: &Release| {
            prepare(target.clone(), release, bytes.as_slice(), &AtomicU8::new(0))
        };
        assert!(stage(&release).is_err());
        release.digest = Sha256::digest(&bytes).into();
        let staged = stage(&release)?;
        fs::set_permissions(&staged.candidate, fs::Permissions::from_mode(0o600))?;
        assert!(staged.restart().is_err());
        assert_eq!(fs::read(&target)?, b"previous");
        stage(&release)?.restart()?;
        let marker = target.with_extension("started");
        for _ in 0..100 {
            if marker.exists() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        anyhow::bail!("updated executable did not restart")
    }

    fn metadata() -> serde_json::Value {
        let name = format!("nileo-desktop-1.10.0-{PLATFORM}");
        json!({"tag_name":"v1.10.0","draft":false,"prerelease":false,
          "assets":[{"name":name,"size":123,"digest":format!("sha256:{}", "ab".repeat(32)),
          "browser_download_url":format!("{REPO}/releases/download/v1.10.0/{name}")}]})
    }

    #[test]
    fn only_new_stable_exact_assets_with_digest() {
        let data = metadata();
        assert!(select(&data, "1.9.9").is_some());
        assert!(select(&data, "1.10.0").is_none());
        assert!(select(&data, "2.0.0").is_none());
        for key in ["draft", "prerelease"] {
            let mut bad = data.clone();
            bad[key] = json!(true);
            assert!(select(&bad, "1.0.0").is_none());
        }
        for tag in ["v2.0.0-rc.1", "v2.0.0+build", "v01.0.0", "2.0.0"] {
            assert!(stable(tag).is_none());
        }
        for (key, value) in [
            ("digest", json!("sha256:123")),
            ("size", json!(9999999999u64)),
            ("name", json!("other.zip")),
            ("browser_download_url", json!("https://example.org")),
        ] {
            let mut bad = data.clone();
            bad["assets"][0][key] = value;
            assert!(select(&bad, "1.0.0").is_none());
        }
    }

    #[gpui::test]
    async fn update_button_respects_drafts_and_busy_state(cx: &mut gpui::TestAppContext) {
        let (_dir, config) = super::super::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(900.)));
        cx.run_until_parked();
        assert!(cx.debug_bounds("desktop-update").is_none());
        root.update(cx, |root, cx| {
            root.update = Update::Available(select(&metadata(), "1.0.0").unwrap());
            cx.notify();
        });
        cx.run_until_parked();
        let button = cx.debug_bounds("desktop-update").unwrap();
        assert!(
            cx.debug_bounds("release-dot").is_some(),
            "available update must show its notification dot"
        );
        assert!(button.left() < px(60.) && button.top() > px(800.));
        root.update(cx, |root, cx| {
            root.overlay = Overlay::Blocks;
            root.start_update(cx);
            assert!(matches!(root.update, Update::Available(_)));
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("desktop-update").is_none());
        root.update(cx, |root, cx| {
            root.overlay = Overlay::None;
            root.update = Update::Installing(Arc::new(AtomicU8::new(50)));
            root.start_update(cx);
            assert!(matches!(root.update, Update::Installing(_)));
            root.update = Update::Failed(select(&metadata(), "1.0.0").unwrap());
            cx.notify();
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("desktop-update").is_some());
    }
}
