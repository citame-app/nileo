//! OAuth Authorization Code with PKCE and a loopback callback for the native app.

use crate::i18n::{Key, Locale, t};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub(crate) fn pct_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => match u8::from_str_radix(&s[i + 1..i + 3], 16) {
                Ok(v) => {
                    out.push(v);
                    i += 3;
                }
                Err(_) => {
                    out.push(b'%');
                    i += 1;
                }
            },
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `S256` code challenge for a verifier.
pub fn challenge_s256(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// A fresh high-entropy verifier (43 characters, unreserved alphabet).
pub fn new_verifier() -> String {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).expect("system randomness");
    URL_SAFE_NO_PAD.encode(buf)
}

#[derive(Debug, PartialEq, Eq)]
pub struct AuthorizationResponse {
    pub code: String,
    pub state: String,
    pub issuer: Option<String>,
}

/// Parses the request line of the loopback redirect (`GET /callback?code=..&state=.. HTTP/1.1`).
pub fn parse_redirect_request_line(line: &str) -> Result<AuthorizationResponse, String> {
    parse_callback(line)?.authorization()
}

struct Callback {
    state: String,
    code: Result<String, String>,
    issuer: Option<String>,
}

impl Callback {
    fn authorization(self) -> Result<AuthorizationResponse, String> {
        Ok(AuthorizationResponse {
            code: self.code?,
            state: self.state,
            issuer: self.issuer,
        })
    }
}

fn parse_callback(line: &str) -> Result<Callback, String> {
    let mut parts = line.split_whitespace();
    if parts.next() != Some("GET") {
        return Err("invalid callback method".into());
    }
    let query = parts
        .next()
        .and_then(|target| target.strip_prefix("/callback?"))
        .ok_or("invalid callback path")?;

    let (mut code, mut state, mut error, mut issuer) = (None, None, None, None);
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        match k {
            "code" => code = Some(pct_decode(v)),
            "state" => state = Some(pct_decode(v)),
            "error" => error = Some(pct_decode(v)),
            "iss" => issuer = Some(pct_decode(v)),
            _ => {}
        }
    }
    let state = state.ok_or("redirect without code or state")?;
    let code = match error {
        Some(error) => Err(format!("authorization failed: {error}")),
        None => Ok(code.ok_or("redirect without code or state")?),
    };
    Ok(Callback {
        state,
        code,
        issuer,
    })
}

/// Builds the authorization URL to open in the system browser.
pub fn authorization_url(
    authorize_endpoint: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
) -> String {
    format!(
        "{authorize_endpoint}?response_type=code&client_id={}&redirect_uri={}&state={}&code_challenge={challenge}&code_challenge_method=S256",
        pct_encode(client_id),
        pct_encode(redirect_uri),
        pct_encode(state),
    )
}

/// The page the browser ends on: no scripts, nothing cached, no referrer (its URL carried the code).
fn page(locale: Locale, status: &str, message: Key) -> String {
    let title = t(locale, Key::AppTitle);
    let message = t(locale, message);
    let lang = match locale {
        Locale::En => "en",
        Locale::Es => "es-ES",
    };
    let body = format!(
        "<!doctype html><html lang=\"{lang}\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" \
         content=\"width=device-width,initial-scale=1\"><title>{title}</title><style>\
         body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;\
         font-family:system-ui,sans-serif;background:#fbfaf6;color:#162e2b}}\
         main{{max-width:28rem;padding:2rem;text-align:center}}h1{{color:#07564f;font-size:1.5rem}}\
         @media (prefers-color-scheme:dark){{body{{background:#111d1b;color:#f5f5ec}}h1{{color:#8cdcc7}}}}\
         </style></head><body><main><h1>{title}</h1><p>{message}</p></main></body></html>"
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n\
         X-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// One-shot loopback listener on `127.0.0.1:<ephemeral port>`.
pub struct LoopbackReceiver {
    listener: std::net::TcpListener,
    locale: Locale,
}

impl LoopbackReceiver {
    /// `locale` is the language of the page the browser ends on.
    pub fn bind(locale: Locale) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        listener.set_nonblocking(true)?;
        Ok(Self { listener, locale })
    }

    pub fn redirect_uri(&self) -> String {
        let port = self.listener.local_addr().map(|a| a.port()).unwrap_or(0);
        format!("http://127.0.0.1:{port}/callback")
    }

    /// Blocks until the browser hits the redirect, answers with a small page, and checks `state`.
    pub fn wait(
        self,
        expected_state: &str,
        timeout: Duration,
    ) -> Result<AuthorizationResponse, String> {
        self.wait_cancellable(expected_state, timeout, &AtomicBool::new(false))
    }

    pub fn wait_cancellable(
        self,
        expected_state: &str,
        timeout: Duration,
        cancelled: &AtomicBool,
    ) -> Result<AuthorizationResponse, String> {
        let deadline = Instant::now() + timeout;
        loop {
            if cancelled.load(Ordering::Relaxed) {
                return Err("authorization cancelled".into());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("timed out waiting for the browser".into());
            }
            let mut stream = match self.listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(remaining.min(Duration::from_millis(25)));
                    continue;
                }
                Err(e) => return Err(e.to_string()),
            };
            stream.set_nonblocking(false).map_err(|e| e.to_string())?;
            stream
                .set_read_timeout(Some(remaining.min(Duration::from_millis(500))))
                .map_err(|e| e.to_string())?;
            let mut line = String::new();
            let result = BufReader::new(Read::take(&stream, 8192))
                .read_line(&mut line)
                .ok()
                .filter(|_| line.ends_with('\n'))
                .and_then(|_| parse_callback(&line).ok())
                .filter(|callback| callback.state == expected_state)
                .map(Callback::authorization);
            let (status, message) = match &result {
                Some(Ok(_)) => ("200 OK", Key::BrowserPageDone),
                Some(Err(_)) => ("200 OK", Key::BrowserPageFailed),
                None => ("400 Bad Request", Key::BrowserPageUnrelated),
            };
            let _ = stream.write_all(page(self.locale, status, message).as_bytes());
            if let Some(result) = result {
                return result;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn s256_matches_the_rfc_7636_appendix_b_vector() {
        assert_eq!(
            challenge_s256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifiers_are_unique_and_rfc_compliant() {
        let a = new_verifier();
        let b = new_verifier();
        assert_ne!(a, b);
        assert!((43..=128).contains(&a.len()));
        assert!(
            a.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._~".contains(c))
        );
    }

    #[test]
    fn parses_code_and_state_from_the_redirect() {
        let r =
            parse_redirect_request_line("GET /callback?code=abc%20d&state=xyz HTTP/1.1").unwrap();
        assert_eq!(
            r,
            AuthorizationResponse {
                code: "abc d".into(),
                state: "xyz".into(),
                issuer: None,
            }
        );
    }

    #[test]
    fn redirect_error_is_surfaced() {
        let e = parse_redirect_request_line("GET /callback?error=access_denied&state=s HTTP/1.1")
            .unwrap_err();
        assert!(e.contains("access_denied"));
    }

    #[test]
    fn authorization_url_encodes_parameters() {
        let url = authorization_url(
            "http://api/authorize",
            "desktop",
            "http://127.0.0.1:5000/callback",
            "s t",
            "ch",
        );
        assert!(url.starts_with("http://api/authorize?response_type=code&client_id=desktop"));
        assert!(url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback"));
        assert!(url.contains("state=s%20t"));
        assert!(url.contains("code_challenge=ch&code_challenge_method=S256"));
    }

    fn browser_hit(uri: &str, query: &str) -> String {
        let port = uri
            .rsplit(':')
            .next()
            .unwrap()
            .split('/')
            .next()
            .unwrap()
            .to_string();
        let mut s = std::net::TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        write!(s, "GET /callback?{query} HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn loopback_receives_the_code_on_an_ephemeral_port() {
        let rx = LoopbackReceiver::bind(Locale::En).unwrap();
        let uri = rx.redirect_uri();
        assert!(uri.starts_with("http://127.0.0.1:") && uri.ends_with("/callback"));
        let t = std::thread::spawn(move || browser_hit(&uri, "code=C1&state=S1"));
        let got = rx.wait("S1", Duration::from_secs(5)).unwrap();
        assert!(t.join().unwrap().starts_with("HTTP/1.1 200"));
        assert_eq!(got.code, "C1");
    }

    #[test]
    fn loopback_discards_unrelated_requests_and_keeps_waiting_for_the_browser() {
        let rx = LoopbackReceiver::bind(Locale::En).unwrap();
        let uri = rx.redirect_uri();
        let t = std::thread::spawn(move || {
            for query in [
                "state=S1",
                "code=C0&state=OTHER",
                "error=access_denied&state=OTHER",
            ] {
                assert!(browser_hit(&uri, query).starts_with("HTTP/1.1 400"));
            }
            assert!(browser_hit(&uri, "code=C1&state=S1").starts_with("HTTP/1.1 200"));
        });
        let got = rx.wait("S1", Duration::from_secs(5)).unwrap();
        t.join().unwrap();
        assert_eq!(got.code, "C1");
    }

    #[test]
    fn loopback_reports_refusal_from_the_active_sign_in() {
        let rx = LoopbackReceiver::bind(Locale::En).unwrap();
        let uri = rx.redirect_uri();
        let t = std::thread::spawn(move || browser_hit(&uri, "error=access_denied&state=S1"));
        let err = rx.wait("S1", Duration::from_secs(5)).unwrap_err();
        assert!(t.join().unwrap().contains("Sign-in failed"));
        assert_eq!(err, "authorization failed: access_denied");
    }

    #[test]
    fn loopback_times_out_when_nobody_comes() {
        let rx = LoopbackReceiver::bind(Locale::En).unwrap();
        assert!(
            rx.wait("S", Duration::from_millis(150))
                .unwrap_err()
                .contains("timed out")
        );
    }
}
