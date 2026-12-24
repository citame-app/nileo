use super::*;

/// How often Desktop checks whether the owner changed the salon logo.
const REFRESH_EVERY: Duration = Duration::from_secs(5 * 60);

/// The salon logo from the business profile, shown at the top of the rail instead of the
/// Nileo mark. It is cached in the replica so it also shows offline.
#[derive(Default)]
pub(super) struct AppLogo {
    pub(super) image: Option<(String, Arc<gpui::Image>)>,
    checked_at: Option<Instant>,
    loading: bool,
}

fn jpeg(bytes: Vec<u8>) -> Arc<gpui::Image> {
    Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Jpeg, bytes))
}

impl Root {
    pub(super) fn load_app_logo(&mut self) {
        self.app_logo = AppLogo {
            image: self
                .svc
                .store
                .app_logo()
                .ok()
                .flatten()
                .map(|(version, bytes)| (version, jpeg(bytes))),
            ..AppLogo::default()
        };
    }

    /// Checks again on the next tick, for example right after the owner saved a new logo.
    pub(super) fn recheck_app_logo(&mut self) {
        self.app_logo.checked_at = None;
    }

    pub(super) fn refresh_app_logo(&mut self, reconnected: bool, cx: &mut Context<Self>) {
        let due = reconnected
            || self
                .app_logo
                .checked_at
                .is_none_or(|at| at.elapsed() >= REFRESH_EVERY);
        if !due || self.app_logo.loading {
            return;
        }
        let Some(transport) = self.svc.transport() else {
            return;
        };
        self.app_logo.loading = true;
        self.app_logo.checked_at = Some(Instant::now());
        let known = self
            .app_logo
            .image
            .as_ref()
            .map(|(version, _)| version.clone());
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let brand = transport.app_brand()?;
                    Ok::<_, sob_core::sync::TransportError>(match brand.logo {
                        None => Some(None),
                        Some(logo) if known.as_deref() == Some(&logo.version.to_string()) => None,
                        Some(logo) => {
                            let bytes = transport.app_logo(&logo)?;
                            Some(Some((logo.version.to_string(), bytes)))
                        }
                    })
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                root.app_logo.loading = false;
                // `None` means nothing changed; errors wait for the next check.
                let Ok(Some(change)) = result else {
                    return;
                };
                let cached = change
                    .as_ref()
                    .map(|(version, bytes)| (version.as_str(), bytes.as_slice()));
                if let Err(error) = root.svc.store.cache_app_logo(cached) {
                    eprintln!("could not cache the salon logo: {error}");
                }
                root.app_logo.image = change.map(|(version, bytes)| (version, jpeg(bytes)));
                cx.notify();
            });
        })
        .detach();
    }
}
