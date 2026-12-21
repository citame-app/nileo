//! The desktops' sign-in redirect (RFC 8252 §7.3): a one-shot HTTP listener on `127.0.0.1` and a
//! port the system picks. The authorization server redirects the browser to
//! `http://127.0.0.1:<port>/callback?code=…&state=…`; the listener answers that request with a
//! page telling the person to go back to the app, and hands the URL to TSX, which checks it and
//! trades the code as on the phones.
//!
//! Only a request to `/callback` with the sign-in's `state` ends the wait: anything else on the
//! port (a favicon, a stray tab, another program) gets an error page and the listener keeps
//! waiting. Nothing listens on another interface, and the listener closes after one sign-in.

use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The path of the redirect URI the API registers for the app (`http://127.0.0.1/callback`).
pub const CALLBACK_PATH: &str = "/callback";
/// How long a sign-in waits for the browser before it gives up.
pub const WAIT_LIMIT: Duration = Duration::from_secs(10 * 60);
/// How long one connection may take to send its whole request head (a slow or idle connection
/// never holds the listener longer, however it trickles its bytes).
const HEAD_LIMIT: Duration = Duration::from_secs(5);
/// How long writing the answer page may block.
const WRITE_LIMIT: Duration = Duration::from_secs(5);
/// The longest request head the listener reads.
const MAX_HEAD: usize = 8 * 1024;
/// How often the accept loop looks at its cancel flag.
const POLL: Duration = Duration::from_millis(50);

/// A listener waiting for its sign-in's redirect.
pub struct Listener {
    socket: TcpListener,
    port: u16,
    cancelled: Arc<AtomicBool>,
}

impl Listener {
    /// Listens on `127.0.0.1` and a free port.
    pub fn bind() -> io::Result<Self> {
        let socket = TcpListener::bind(("127.0.0.1", 0))?;
        socket.set_nonblocking(true)?;
        let port = socket.local_addr()?.port();
        Ok(Self { socket, port, cancelled: Arc::new(AtomicBool::new(false)) })
    }

    /// The redirect URI this listener answers: `http://127.0.0.1:<port>/callback`.
    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}{CALLBACK_PATH}", self.port)
    }

    /// What stops [`Listener::wait`] from another thread.
    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        self.cancelled.clone()
    }

    /// Blocks until the browser brings the redirect with `state` (its URL), the flag is set or
    /// `limit` passes (`None`). `page` is the text the browser shows after the redirect.
    pub fn wait(&self, state: &str, page: &Page, limit: Duration) -> io::Result<Option<String>> {
        let deadline = Instant::now() + limit;
        loop {
            if self.cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline {
                return Ok(None);
            }
            match self.socket.accept() {
                Ok((stream, _)) => {
                    if let Some(url) = self.answer(stream, state, page, deadline) {
                        return Ok(Some(url));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => std::thread::sleep(POLL),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// Answers one connection: the redirect URL when it was the sign-in's. Reading its head stops
    /// at [`HEAD_LIMIT`], at the wait's `deadline` or once the wait is cancelled.
    fn answer(
        &self,
        mut stream: TcpStream,
        state: &str,
        page: &Page,
        deadline: Instant,
    ) -> Option<String> {
        let _ = stream.set_nonblocking(false);
        // Short reads, so the deadline and the cancel flag are looked at between them.
        let _ = stream.set_read_timeout(Some(POLL));
        let _ = stream.set_write_timeout(Some(WRITE_LIMIT));
        let head_deadline = deadline.min(Instant::now() + HEAD_LIMIT);
        let head = read_head(&mut stream, head_deadline, &self.cancelled).ok()?;
        let (status, body, url) = match check_request(&head, self.port, state) {
            Check::Callback(url) => ("200 OK", page.done.as_str(), Some(url)),
            Check::WrongState => ("400 Bad Request", page.invalid.as_str(), None),
            Check::Other => ("404 Not Found", page.invalid.as_str(), None),
        };
        let _ = stream.write_all(response(status, &page.title, body).as_bytes());
        let _ = stream.flush();
        url
    }
}

/// The text of the page the browser shows, in the app's language.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Page {
    pub title: String,
    /// After the sign-in's redirect: go back to the app.
    pub done: String,
    /// Any other request.
    pub invalid: String,
}

#[derive(Debug, PartialEq, Eq)]
enum Check {
    /// The sign-in's redirect, as the URL it was sent to.
    Callback(String),
    /// `/callback` without the sign-in's state.
    WrongState,
    /// Another request.
    Other,
}

/// Reads the request head (to its blank line, at most [`MAX_HEAD`] bytes), giving up
/// (`TimedOut`) at `deadline` or (`Interrupted`) once `cancelled` is set. `stream` should time out
/// its reads shortly, so both are looked at while a connection sends nothing.
fn read_head(
    stream: &mut impl Read,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> io::Result<String> {
    let mut head = Vec::with_capacity(1024);
    let mut buffer = [0u8; 1024];
    while head.len() < MAX_HEAD {
        if cancelled.load(Ordering::SeqCst) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "sign-in cancelled"));
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "request head too slow"));
        }
        let read = match stream.read(&mut buffer) {
            Ok(read) => read,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error),
        };
        if read == 0 {
            break;
        }
        head.extend_from_slice(&buffer[..read]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") || head.windows(2).any(|w| w == b"\n\n") {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

/// What the request whose head is `head` is, for a listener on `port` waiting for `state`.
fn check_request(head: &str, port: u16, state: &str) -> Check {
    let line = head.lines().next().unwrap_or_default();
    let mut parts = line.split(' ');
    let (Some("GET"), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next())
    else {
        return Check::Other;
    };
    if !version.starts_with("HTTP/1.") || !target.starts_with('/') {
        return Check::Other;
    }
    let Ok(url) = url::Url::parse(&format!("http://127.0.0.1:{port}{target}")) else {
        return Check::Other;
    };
    if url.path() != CALLBACK_PATH {
        return Check::Other;
    }
    let matches = !state.is_empty()
        && url.query_pairs().filter(|(key, _)| key == "state").map(|(_, value)| value).eq([
            std::borrow::Cow::Borrowed(state),
        ]);
    if matches { Check::Callback(url.into()) } else { Check::WrongState }
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// A complete HTTP response with a small page: no scripts, nothing cached, no referrer (the URL
/// carried the code).
fn response(status: &str, title: &str, message: &str) -> String {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" \
         content=\"width=device-width,initial-scale=1\"><title>{title}</title><style>\
         body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;\
         font-family:system-ui,sans-serif;background:#fbfaf6;color:#162e2b}}\
         main{{max-width:28rem;padding:2rem;text-align:center}}h1{{color:#07564f;font-size:1.5rem}}\
         @media (prefers-color-scheme:dark){{body{{background:#111d1b;color:#f5f5ec}}h1{{color:#8cdcc7}}}}\
         </style></head><body><main><h1>{title}</h1><p>{message}</p></main></body></html>",
        title = escape(title),
        message = escape(message),
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n\
         X-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// The app's one waiting sign-in: a new one cancels the earlier.
static CURRENT: Mutex<Option<(u64, Arc<AtomicBool>)>> = Mutex::new(None);
/// The listener `listen` made, until `wait` takes it.
static PENDING: Mutex<Option<(u64, Listener)>> = Mutex::new(None);
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Starts listening for a new sign-in (cancelling an earlier one) and returns its redirect URI.
pub fn listen() -> io::Result<String> {
    close();
    let listener = Listener::bind()?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let uri = listener.redirect_uri();
    *CURRENT.lock().unwrap_or_else(|e| e.into_inner()) = Some((id, listener.cancel_flag()));
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some((id, listener));
    Ok(uri)
}

/// Waits (blocking) for the redirect of the sign-in `listen` started; `None` when it was closed,
/// replaced or timed out, or when none was started.
pub fn wait(state: &str, page: &Page) -> io::Result<Option<String>> {
    let Some((id, listener)) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return Ok(None);
    };
    let result = listener.wait(state, page, WAIT_LIMIT);
    let mut current = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    if current.as_ref().is_some_and(|(running, _)| *running == id) {
        *current = None;
    }
    result
}

/// Stops the waiting sign-in, if any: its `wait` resolves with `None` and the port closes.
pub fn close() {
    if let Some((_, flag)) = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take() {
        flag.store(true, Ordering::SeqCst);
    }
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).take();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page() -> Page {
        Page { title: "Nileo".into(), done: "Back to <Nileo>".into(), invalid: "Nope".into() }
    }

    fn hit(uri: &str, path_and_query: &str) -> String {
        let address = uri.trim_start_matches("http://").split('/').next().unwrap().to_owned();
        let mut stream = TcpStream::connect(address).unwrap();
        write!(stream, "GET {path_and_query} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    #[test]
    fn the_redirect_uri_is_a_loopback_port_and_the_registered_path() {
        let listener = Listener::bind().unwrap();
        let uri = listener.redirect_uri();
        assert!(uri.starts_with("http://127.0.0.1:"));
        assert!(uri.ends_with("/callback"));
        assert_ne!(listener.port, 0);
    }

    #[test]
    fn the_redirect_with_the_state_ends_the_wait() {
        let listener = Listener::bind().unwrap();
        let uri = listener.redirect_uri();
        let browser = std::thread::spawn(move || {
            // Stray requests first: they are answered and the wait goes on.
            assert!(hit(&uri, "/favicon.ico").starts_with("HTTP/1.1 404"));
            assert!(hit(&uri, "/callback?code=x&state=other").starts_with("HTTP/1.1 400"));
            assert!(hit(&uri, "/callback?code=x").starts_with("HTTP/1.1 400"));
            hit(&uri, "/callback?code=abc%2Fd&state=s%201")
        });
        let url = listener.wait("s 1", &page(), Duration::from_secs(10)).unwrap().unwrap();
        let answer = browser.join().unwrap();
        assert!(answer.starts_with("HTTP/1.1 200"));
        assert!(answer.contains("Back to &lt;Nileo&gt;"));
        assert!(answer.contains("Cache-Control: no-store"));
        assert_eq!(url, format!("http://127.0.0.1:{}/callback?code=abc%2Fd&state=s%201", listener.port));
    }

    #[test]
    fn cancelling_or_the_limit_ends_the_wait_without_a_url() {
        let listener = Listener::bind().unwrap();
        assert_eq!(listener.wait("s", &page(), Duration::from_millis(120)).unwrap(), None);
        let flag = listener.cancel_flag();
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            flag.store(true, Ordering::SeqCst);
        });
        assert_eq!(listener.wait("s", &page(), Duration::from_secs(10)).unwrap(), None);
        stopper.join().unwrap();
    }

    /// A client that sends `GET /cal` then a byte every 100 ms, for up to `bytes` more.
    fn trickle(uri: &str, bytes: usize) -> std::thread::JoinHandle<()> {
        let address = uri.trim_start_matches("http://").split('/').next().unwrap().to_owned();
        std::thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            let _ = stream.write_all(b"GET /cal");
            for _ in 0..bytes {
                std::thread::sleep(Duration::from_millis(100));
                if stream.write_all(b"l").is_err() {
                    return;
                }
            }
        })
    }

    #[test]
    fn a_slow_connection_does_not_outlive_a_cancel() {
        let listener = Listener::bind().unwrap();
        let client = trickle(&listener.redirect_uri(), 40);
        let flag = listener.cancel_flag();
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            flag.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        assert_eq!(listener.wait("s", &page(), Duration::from_secs(30)).unwrap(), None);
        assert!(started.elapsed() < Duration::from_secs(2), "took {:?}", started.elapsed());
        stopper.join().unwrap();
        drop(listener);
        client.join().unwrap();
    }

    #[test]
    fn a_trickling_head_stops_at_its_deadline() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let uri = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        let client = trickle(&uri, 30);
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(POLL)).unwrap();
        let started = Instant::now();
        let result =
            read_head(&mut stream, started + Duration::from_millis(500), &AtomicBool::new(false));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_millis(1500), "took {:?}", started.elapsed());
        drop(stream);
        client.join().unwrap();
    }

    #[test]
    fn requests_are_checked_strictly() {
        let check = |head: &str| check_request(head, 5000, "st");
        assert_eq!(
            check("GET /callback?state=st&code=c HTTP/1.1\r\n\r\n"),
            Check::Callback("http://127.0.0.1:5000/callback?state=st&code=c".into())
        );
        assert_eq!(check("POST /callback?state=st HTTP/1.1"), Check::Other);
        assert_eq!(check("GET /callbackx?state=st HTTP/1.1"), Check::Other);
        assert_eq!(check("GET http://evil/callback?state=st HTTP/1.1"), Check::Other);
        assert_eq!(check("GET /callback?state=st&state=st HTTP/1.1"), Check::WrongState);
        assert_eq!(check("GET /callback?state=s HTTP/1.1"), Check::WrongState);
        assert_eq!(check_request("GET /callback?state= HTTP/1.1", 5000, ""), Check::WrongState);
        assert_eq!(check("garbage"), Check::Other);
    }

    #[test]
    fn a_new_sign_in_replaces_the_earlier_and_close_stops_it() {
        let first = listen().unwrap();
        let second = listen().unwrap();
        assert_ne!(first, second);
        // Only the latest listener is waited on; closing it ends the wait at once.
        let waiter = std::thread::spawn(|| wait("s", &Page::default()).unwrap());
        std::thread::sleep(Duration::from_millis(100));
        close();
        assert_eq!(waiter.join().unwrap(), None);
        // Nothing pending: the wait answers at once.
        assert_eq!(wait("s", &Page::default()).unwrap(), None);
    }
}
