//! Everything the UI talks to: auth, the local store and the background sync worker.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread::JoinHandle;

use sob_core::auth::{
    AuthProvider, BetterAuthSession, FileTokenStore, Session, SessionHandle, TokenStore,
};
use sob_core::error::{CoreError, Result};
use sob_core::http::{HttpTransport, spawn_stream_listener};
use sob_core::runner::{RunnerCore, SharedStatus, SyncRunner, SyncStatus, Wake};
use sob_core::store::{Store, backup};

use crate::config::Config;

struct Sync {
    runner: SyncRunner,
    transport: Arc<HttpTransport>,
    stop: Arc<AtomicBool>,
    live: Arc<AtomicBool>,
    listener: Option<JoinHandle<()>>,
}

pub struct Services {
    pub config: Config,
    pub auth: Arc<BetterAuthSession>,
    pub session: SessionHandle,
    /// Front-desk mode: whoever unlocked the app; every request and queued change acts as them.
    pub desk_operator: sob_core::desk::OperatorHandle,
    pub tokens: Arc<FileTokenStore>,
    /// The UI's own connection; the worker has another one on the same WAL database.
    pub store: Store,
    sync: Option<Sync>,
    /// Set when the replica was damaged at sign-in and had to be recovered.
    pub recovery: Option<backup::Recovery>,
}

impl Services {
    pub fn open(config: Config) -> Result<Self> {
        let store = Store::open_in_memory()?;
        Ok(Self {
            auth: Arc::new(BetterAuthSession::new(&config.network_origin())),
            session: Arc::new(RwLock::new(None)),
            desk_operator: Default::default(),
            tokens: Arc::new(FileTokenStore::new(config.session_path())),
            store,
            config,
            sync: None,
            recovery: None,
        })
    }

    pub fn open_session(&mut self, session: Session) -> Result<()> {
        let path = self.config.db_path(&session);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path.parent().expect("replica directory"))?;
        }
        let (store, recovery) = backup::open_or_recover(&path, chrono::Utc::now())?;
        self.recovery = recovery;
        self.session.write().expect("session lock").take();
        self.stop_sync();
        self.session = Arc::new(RwLock::new(Some(session)));
        self.store = store;
        Ok(())
    }

    /// Local snapshots of the open replica, newest first.
    pub fn backups(&self) -> Vec<backup::BackupInfo> {
        self.store
            .file_path()
            .map(|path| backup::list(&backup::backup_dir(&path)))
            .unwrap_or_default()
    }

    /// Replaces the open replica with `snapshot`, keeping unsent work, then resumes sync.
    pub fn restore_backup(&mut self, snapshot: &std::path::Path) -> Result<backup::RestoreReport> {
        let session = self
            .current_session()
            .ok_or_else(|| CoreError::Invalid("No open session".into()))?;
        let path = self.config.db_path(&session);
        self.stop_sync();
        // Release the UI connection while the file is replaced.
        self.store = Store::open_in_memory()?;
        let restored = backup::restore(&path, snapshot, chrono::Utc::now());
        self.store = Store::open(&path)?;
        self.start_sync()?;
        restored
    }

    pub fn current_session(&self) -> Option<Session> {
        self.session.read().expect("session lock").clone()
    }

    pub fn start_sync(&mut self) -> Result<()> {
        if self.sync.is_some() {
            return Ok(());
        }
        let Some(session) = self.current_session() else {
            return Ok(());
        };
        let transport = Arc::new(
            HttpTransport::new(
                &self.config.network_origin(),
                self.session.clone(),
                self.auth.clone() as Arc<dyn AuthProvider>,
            )
            .with_token_store(self.tokens.clone())
            .with_operator(self.desk_operator.clone()),
        );
        let status: SharedStatus = Default::default();
        let core = RunnerCore::new(
            Store::open(&self.config.db_path(&session))?,
            transport.clone(),
            status,
        );
        let runner = SyncRunner::spawn(core);
        let live = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let listener = spawn_stream_listener(
            transport.clone(),
            runner.sender(),
            live.clone(),
            stop.clone(),
        );
        self.sync = Some(Sync {
            runner,
            transport,
            stop,
            live,
            listener: Some(listener),
        });
        Ok(())
    }

    pub fn transport(&self) -> Option<Arc<HttpTransport>> {
        self.sync.as_ref().map(|sync| sync.transport.clone())
    }

    pub fn stop_sync(&mut self) {
        if let Some(mut s) = self.sync.take() {
            s.stop.store(true, Ordering::SeqCst);
            // Drop signals Stop without waiting for an HTTP request on the UI thread.
            drop(s.runner);
            // The stream thread exits at its next line or reconnect; do not block the UI on it.
            drop(s.listener.take());
        }
    }

    pub fn status(&self) -> SyncStatus {
        match &self.sync {
            Some(s) => {
                let mut st = s.runner.status();
                st.stream_live = s.live.load(Ordering::SeqCst);
                st
            }
            None => SyncStatus::default(),
        }
    }

    pub fn wake(&self, why: Wake) {
        if let Some(s) = &self.sync {
            s.runner.wake(why);
        }
    }

    /// Who works at the front desk from now on; `None` locks it.
    pub fn set_desk_operator(&self, staff_id: Option<&str>) {
        *self.desk_operator.write().expect("operator lock") = staff_id.map(str::to_owned);
        if let Err(error) = self.store.set_desk_operator(staff_id) {
            eprintln!("could not record the front-desk operator: {error}");
        }
    }

    pub fn sign_out(&mut self) -> Option<Session> {
        self.set_desk_operator(None);
        self.stop_sync();
        if let Err(error) = self.store.clear_gift_register() {
            eprintln!("could not clear the offline gift register: {error}");
        }
        let session = self.session.write().expect("session lock").take();
        if let Err(error) = self.tokens.clear() {
            eprintln!("could not clear the saved session: {error}");
        }
        session
    }

    pub fn load_saved_session(&mut self) -> Option<Session> {
        let saved = self.tokens.load().ok().flatten()?;
        self.open_session(saved.clone()).ok()?;
        Some(saved)
    }
}
