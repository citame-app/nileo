use std::fmt::Write as _;
use std::io::{self, BufRead, BufReader, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

use chrono_tz::Tz;

use crate::billing::AppointmentCheckout;
use crate::http::TaxRegime;
use crate::http::fiscal::FiscalInvoice;
use crate::http::gift_cards::{GiftReveal, GiftStatus};
use crate::i18n::{Key, Locale, amount_label, fill, payment_method_label, receipt_status_label, t};
use crate::pkce::new_verifier;

const PREVIEW_LIFETIME: Duration = Duration::from_secs(30);

/// A single-use local print preview of a reviewed receipt or voucher.
pub struct ReceiptPreview {
    listener: TcpListener,
    host: String,
    path: String,
    nonce: String,
    body: String,
}

impl ReceiptPreview {
    pub fn new(
        receipt: &AppointmentCheckout,
        salon: &str,
        timezone: Tz,
        locale: Locale,
    ) -> io::Result<Self> {
        Self::with_footer(receipt, salon, timezone, locale, None)
    }

    /// The receipt with the salon's footer text at the end.
    pub fn with_footer(
        receipt: &AppointmentCheckout,
        salon: &str,
        timezone: Tz,
        locale: Locale,
        footer: Option<&str>,
    ) -> io::Result<Self> {
        Self::with_tax(receipt, salon, timezone, locale, footer, TaxRegime::Iva)
    }

    /// The receipt naming the salon's tax (IVA, IGIC or IPSI), with the footer at the end.
    pub fn with_tax(
        receipt: &AppointmentCheckout,
        salon: &str,
        timezone: Tz,
        locale: Locale,
        footer: Option<&str>,
        tax: TaxRegime,
    ) -> io::Result<Self> {
        Self::build(|nonce| {
            let mut page = document(receipt, salon, timezone, locale, tax, nonce);
            insert_footer(&mut page, footer);
            page
        })
    }

    pub fn gift_voucher(
        gift: &GiftReveal,
        salon: &str,
        timezone: Tz,
        locale: Locale,
    ) -> io::Result<Self> {
        let code_matches =
            crate::billing::normalize_gift_card_code(&gift.code).is_some_and(|code| {
                gift.card.balance.code_last4.len() == 4
                    && code.ends_with(&gift.card.balance.code_last4)
            });
        if !matches!(
            gift.card.balance.status,
            GiftStatus::Active | GiftStatus::Expired
        ) || !code_matches
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Gift voucher unavailable",
            ));
        }
        Self::build(|nonce| gift_document(gift, salon, timezone, locale, nonce))
    }

    /// A printable fiscal invoice with its AEAT verification code.
    pub fn invoice(invoice: &FiscalInvoice, locale: Locale) -> io::Result<Self> {
        Self::invoice_with_footer(invoice, locale, None)
    }

    pub fn invoice_with_footer(
        invoice: &FiscalInvoice,
        locale: Locale,
        footer: Option<&str>,
    ) -> io::Result<Self> {
        Self::build(|nonce| {
            let mut page = invoice_document(invoice, locale, nonce);
            insert_footer(&mut page, footer);
            page
        })
    }

    fn build(render: impl FnOnce(&str) -> String) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let host = listener.local_addr()?.to_string();
        let nonce = new_verifier();
        let body = render(&nonce);
        Ok(Self {
            listener,
            host,
            path: format!("/{}", new_verifier()),
            nonce,
            body,
        })
    }

    pub fn url(&self) -> String {
        format!("http://{}{}", self.host, self.path)
    }

    pub fn serve(self) -> bool {
        self.serve_while(|| true)
    }

    pub fn serve_while(self, valid: impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + PREVIEW_LIFETIME;
        while Instant::now() < deadline && valid() {
            let mut socket = match self.listener.accept() {
                Ok((socket, _)) => socket,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                    continue;
                }
                Err(_) => return false,
            };
            // A listening socket is nonblocking, and some platforms inherit that on accept.
            // The bounded header reader needs blocking reads with its deadline instead.
            if socket.set_nonblocking(false).is_err()
                || socket
                    .set_write_timeout(Some(Duration::from_secs(1)))
                    .is_err()
            {
                continue;
            }
            if self.accepts(&mut socket, deadline) && valid() {
                return write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; script-src 'nonce-{}'; style-src 'nonce-{}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    self.nonce,
                    self.nonce,
                    self.body.len(),
                    self.body
                ).is_ok();
            }
            let _ = socket.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
        false
    }

    fn accepts(&self, socket: &mut TcpStream, deadline: Instant) -> bool {
        let deadline = deadline.min(Instant::now() + Duration::from_millis(500));
        let mut request = BufReader::new(socket);
        let mut bytes = Vec::with_capacity(2048);
        while bytes.len() < 8192 && !bytes.ends_with(b"\r\n\r\n") {
            let Some(timeout) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            if timeout.is_zero() || request.get_ref().set_read_timeout(Some(timeout)).is_err() {
                return false;
            }
            // Consume one bounded chunk at a time so a short read does not lose request bytes.
            let Ok(buffer) = request.fill_buf() else {
                return false;
            };
            let length = buffer.len().min(8192 - bytes.len());
            if length == 0 {
                return false;
            }
            bytes.extend_from_slice(&buffer[..length]);
            request.consume(length);
            if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        let Ok(headers) = std::str::from_utf8(&bytes) else {
            return false;
        };
        let Some((headers, _)) = headers.split_once("\r\n\r\n") else {
            return false;
        };
        let mut lines = headers.lines();
        if !lines.next().is_some_and(|line| {
            let mut words = line.split_ascii_whitespace();
            words.next() == Some("GET")
                && words.next() == Some(self.path.as_str())
                && words.next() == Some("HTTP/1.1")
                && words.next().is_none()
        }) {
            return false;
        }
        let mut hosts = lines.filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("host").then(|| value.trim())
        });
        hosts.next() == Some(self.host.as_str()) && hosts.next().is_none()
    }
}

/// Puts the salon's footer just before the end of the printed content.
fn insert_footer(page: &mut String, footer: Option<&str>) {
    let Some(footer) = footer.map(str::trim).filter(|footer| !footer.is_empty()) else {
        return;
    };
    if let Some(end) = page.rfind("</main>") {
        page.insert_str(
            end,
            &format!(
                "<footer style=\"white-space:pre-line;text-align:center;margin-top:1.5rem\">{}</footer>",
                escaped(footer)
            ),
        );
    }
}

fn escaped(value: &str) -> String {
    let mut html = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => html.push_str("&amp;"),
            '<' => html.push_str("&lt;"),
            '>' => html.push_str("&gt;"),
            '"' => html.push_str("&quot;"),
            '\'' => html.push_str("&#39;"),
            _ => html.push(character),
        }
    }
    html
}

fn document(
    sale: &AppointmentCheckout,
    salon: &str,
    tz: Tz,
    locale: Locale,
    tax: TaxRegime,
    nonce: &str,
) -> String {
    let label = |key| t(locale, key);
    let money = |cents| {
        format!(
            "<span data-cents=\"{cents}\">{}</span>",
            escaped(&amount_label(locale, cents, &sale.currency))
        )
    };
    let lang = if locale == Locale::Es { "es-ES" } else { "en" };
    let title = label(Key::PrintReceiptTitle);
    let mut out = format!(
        r#"<!doctype html><html lang="{lang}">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title><style nonce="{nonce}">
body{{margin:0;color:#211c20;background:white;font:1rem/1.45 system-ui,sans-serif}}
main{{margin:auto;max-width:43rem;padding:1.5rem;overflow-wrap:anywhere}}
h1,h2,p{{margin:0 0 .65rem}} h1{{font-size:1.45rem}} h2{{font-size:1.18rem}}
button{{font:inherit;padding:.65rem 1rem;background:#823054;color:white;border:0;border-radius:.35rem;margin-bottom:1.25rem}}
table{{border-collapse:collapse;width:100%;margin:1rem 0;text-align:start}}
th,td{{padding:.4rem .2rem;border-bottom:1px solid #ded8dc}} th{{text-align:start}}
td:last-child,th:last-child{{text-align:end}} td:last-child{{font-variant-numeric:tabular-nums}}
dl{{margin:0}} dl>div{{display:flex;justify-content:space-between;gap:1rem;padding:.3rem .2rem}} dd{{margin:0;font-weight:600}}
tr,dl>div{{break-inside:avoid}}
@media print{{button{{display:none}} main{{max-width:none;padding:0}}}}
</style>
<main data-currency="{currency}" data-timezone="{tz}"><button type="button" id="print">{print}</button><h1>{salon}</h1><h2>{title}</h2><p>{receipt}</p>"#,
        print = label(Key::PrintReceipt),
        salon = escaped(salon),
        receipt = escaped(&sale.id),
        currency = escaped(&sale.currency),
    );
    if let Some(instant) = sale.created_at {
        let local = instant.with_timezone(&tz);
        let date_format = if locale == Locale::Es {
            "%d/%m/%Y %H:%M"
        } else {
            "%Y-%m-%d %H:%M"
        };
        let _ = write!(
            out,
            "<p><time datetime=\"{}\">{}</time></p>",
            instant.to_rfc3339(),
            local.format(date_format)
        );
    }
    let _ = write!(
        out,
        "<p>{}</p>",
        escaped(receipt_status_label(locale, &sale.status))
    );
    if sale.lines.iter().any(|line| line.price_pending) {
        let _ = write!(
            out,
            "<p>{}</p>",
            label(Key::PrintReceiptPricesPendingNotice)
        );
    }
    let _ = write!(
        out,
        "<table><thead><tr><th scope=\"col\">{}</th><th scope=\"col\">{}</th></tr></thead><tbody>",
        label(Key::PrintReceiptItems),
        label(Key::PrintReceiptLineAmount)
    );
    for line in &sale.lines {
        let amount = if line.price_pending {
            label(Key::PrintReceiptPricePending).to_owned()
        } else {
            money(i64::from(line.quantity).saturating_mul(i64::from(line.unit_amount_cents)))
        };
        let _ = write!(
            out,
            "<tr><th scope=\"row\">{} × {}</th><td>{amount}</td></tr>",
            escaped(&line.description),
            line.quantity
        );
    }
    out.push_str("</tbody></table><dl>");
    let totals = [
        (
            Key::CheckoutDiscount,
            -i64::from(sale.discount_cents),
            false,
        ),
        (Key::SaleTip, i64::from(sale.tip_cents), false),
        (Key::PrintReceiptTaxNamed, i64::from(sale.tax_cents), false),
        (Key::CheckoutTotal, i64::from(sale.total_cents), true),
        (
            Key::PrintReceiptCollected,
            sale.paid_cents.min(i64::MAX as u64) as i64,
            true,
        ),
        (
            Key::SalesStatusRefunded,
            sale.refunded_cents.min(i64::MAX as u64) as i64,
            false,
        ),
        (Key::CheckoutDue, i64::from(sale.balance_cents), true),
    ];
    for (key, cents, _) in totals
        .into_iter()
        .filter(|(_, cents, always)| *always || *cents != 0)
    {
        let name = if key == Key::PrintReceiptTaxNamed {
            fill(label(key), &[("tax", tax.name())])
        } else {
            label(key).to_owned()
        };
        let _ = write!(
            out,
            "<div><dt>{}</dt><dd>{}</dd></div>",
            escaped(&name),
            money(cents)
        );
    }
    out.push_str("</dl>");
    let payments: Vec<_> = sale.collected_payments().collect();
    if !payments.is_empty() {
        let _ = write!(out, "<h2>{}</h2><dl>", label(Key::PrintReceiptPayments));
        for (method, name, cents) in payments {
            let _ = write!(
                out,
                "<div><dt>{}</dt><dd>{}</dd></div>",
                escaped(&payment_method_label(locale, method, name)),
                money(i64::from(cents))
            );
        }
        out.push_str("</dl>");
    }
    if let Some(reward) = &sale.reward {
        let name = if reward.kind == crate::loyalty::checkout::RewardKind::Points {
            label(Key::PrintReceiptPoints)
        } else {
            &reward.name
        };
        let _ = write!(out, "<h2>{}</h2>", escaped(name));
        if let Some(code) = &reward.code {
            let _ = write!(out, "<p>{}</p>", escaped(code));
        }
        for (key, points) in [
            (Key::PrintReceiptPointsUsed, reward.points_used),
            (Key::PrintReceiptPointsReturned, reward.returned_points),
        ] {
            if points > 0 {
                let _ = write!(
                    out,
                    "<p>{}</p>",
                    fill(label(key), &[("points", &points.to_string())])
                );
            }
        }
    }
    let _ = write!(
        out,
        r#"</main><script nonce="{nonce}">
const root = document.querySelector("main");
const locale = document.documentElement.lang;
document.getElementById("print").addEventListener("click", () => window.print());
const formatDate = new Intl.DateTimeFormat(locale, {{dateStyle:"medium",timeStyle:"short",timeZone:root.dataset.timezone}});
const date = root.querySelector("time");
if (date) date.textContent = formatDate.format(new Date(date.dateTime));
const formatWhole = new Intl.NumberFormat(locale, {{style:"currency",currency:root.dataset.currency,minimumFractionDigits:0,maximumFractionDigits:0}});
const formatFraction = new Intl.NumberFormat(locale, {{style:"currency",currency:root.dataset.currency,minimumFractionDigits:2,maximumFractionDigits:2}});
for (const cell of root.querySelectorAll("[data-cents]")) {{
    const cents = Number(cell.dataset.cents);
    cell.textContent = (cents % 100 === 0 ? formatWhole : formatFraction).format(cents / 100);
}}
</script></html>"#
    );
    out
}

fn gift_document(gift: &GiftReveal, salon: &str, tz: Tz, locale: Locale, nonce: &str) -> String {
    let label = |key| t(locale, key);
    let card = &gift.card;
    let balance = &card.balance;
    let accent = card
        .offer_theme
        .map_or("#823054", |theme| theme.print_accent());
    let es = locale == Locale::Es;
    let lang = if es { "es-ES" } else { "en" };
    let date_format = if es {
        "%d/%m/%Y %H:%M"
    } else {
        "%Y-%m-%d %H:%M"
    };
    let expiry = match balance.expires_at {
        Some(date) => format!(
            "{} · {}",
            label(Key::GiftExpiry),
            date.with_timezone(&tz).format(date_format)
        ),
        None => label(Key::GiftNoExpiry).to_owned(),
    };
    let eligibility = if balance.eligible_services.is_empty() {
        String::new()
    } else {
        let names = balance
            .eligible_services
            .iter()
            .map(|service| service.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            "<p>{} · {}</p>",
            label(Key::GiftEligibleServices),
            escaped(&names)
        )
    };
    let price = |cents| escaped(&amount_label(locale, i64::from(cents), &balance.currency));
    let status = label(if balance.status == GiftStatus::Expired {
        Key::GiftExpired
    } else {
        Key::GiftActive
    });
    format!(
        r#"<!doctype html><html lang="{lang}">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title><style nonce="{nonce}">
body{{margin:0;color:#211c20;background:white;font:1rem/1.55 system-ui,sans-serif}}
main{{margin:auto;max-width:38rem;padding:1.5rem;overflow-wrap:anywhere;border-top:6px solid {accent}}}
h1,h2,p{{margin:0 0 .75rem}} code{{display:block;font-size:1.13rem;margin:1rem 0}}
button{{font:inherit;padding:.65rem 1rem;background:#823054;color:white;border:0;border-radius:.35rem;margin-bottom:1.25rem}}
@media print{{button{{display:none}} main{{max-width:none;padding:0}}}}
</style>
<main><button type="button" id="print">{print}</button>
<h1>{salon}</h1><h2>{title}</h2><p>{name}</p><p>{status}</p>
<p>{value_label} · {value}</p><p>{available_label} · {available}</p>
{eligibility}<code>{code}</code><p>{expiry}</p><p>{keep_private}</p></main>
<script nonce="{nonce}">document.getElementById("print").addEventListener("click", () => window.print());</script></html>"#,
        print = label(Key::GiftPrint),
        title = label(Key::SalesGiftCard),
        salon = escaped(salon),
        name = escaped(&card.label),
        value_label = label(Key::GiftVoucherValue),
        value = price(card.amount_cents),
        available_label = label(Key::GiftAvailable),
        available = price(balance.available_cents),
        code = escaped(&gift.code),
        expiry = escaped(&expiry),
        keep_private = label(Key::GiftVoucherPrivate),
    )
}

/// A tax rate in basis points, as "21 %" or "21%".
/// A rate in basis points as a percentage, the reader's way ("21 %" in Spanish).
pub fn percent_label(locale: Locale, basis_points: i64) -> String {
    let whole = basis_points / 100;
    let fraction = (basis_points % 100).unsigned_abs();
    let separator = if locale == Locale::Es { "," } else { "." };
    let mut number = whole.to_string();
    if fraction != 0 {
        let digits = format!("{fraction:02}");
        number = format!("{number}{separator}{}", digits.trim_end_matches('0'));
    }
    if locale == Locale::Es {
        format!("{number} %")
    } else {
        format!("{number}%")
    }
}

/// The AEAT verification code as inline SVG (level M, as the AEAT asks).
fn qr_svg(url: &str) -> String {
    let Ok(code) = qrcode::QrCode::with_error_correction_level(url.as_bytes(), qrcode::EcLevel::M)
    else {
        return String::new();
    };
    let width = code.width();
    let size = width + 8;
    let mut path = String::new();
    for (index, color) in code.to_colors().iter().enumerate() {
        if *color == qrcode::Color::Dark {
            let _ = write!(path, "M{} {}h1v1h-1z", index % width + 4, index / width + 4);
        }
    }
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" shape-rendering="crispEdges"><rect width="{size}" height="{size}" fill="#fff"/><path fill="#000" d="{path}"/></svg>"##
    )
}

fn invoice_document(invoice: &FiscalInvoice, locale: Locale, nonce: &str) -> String {
    let label = |key| t(locale, key);
    let es = locale == Locale::Es;
    let lang = if es { "es-ES" } else { "en" };
    let money = |cents| escaped(&amount_label(locale, cents, "EUR"));
    let tax = invoice.tax_regime.name();
    // A 0 % line names its exemption cause; without one it is not subject to the tax.
    let rate_label = |basis_points: i64, exemption: Option<&str>| match exemption {
        Some(cause) if basis_points == 0 => fill(label(Key::FiscalExempt), &[("cause", cause)]),
        _ => percent_label(locale, basis_points),
    };
    let date = chrono::NaiveDate::parse_from_str(&invoice.issue_date, "%Y-%m-%d").map_or_else(
        |_| invoice.issue_date.clone(),
        |date| {
            date.format(if es { "%d/%m/%Y" } else { "%Y-%m-%d" })
                .to_string()
        },
    );
    let production = invoice
        .qr_url
        .starts_with("https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR?");
    let verified = production && invoice.aeat_status == "accepted";
    let title = format!("{} {}", label(invoice.kind.label()), invoice.number);
    let party = |party: &crate::http::fiscal::FiscalParty| {
        format!(
            "<p>{}</p><p>NIF {}</p><p>{}</p>",
            escaped(&party.name),
            escaped(&party.tax_id),
            escaped(&party.address)
        )
    };
    let mut body = String::new();
    if let Some(corrects) = &invoice.corrects {
        let _ = write!(
            body,
            "<p>{}</p>",
            escaped(&fill(
                label(
                    if invoice.kind == crate::http::fiscal::FiscalInvoiceKind::F3 {
                        Key::FiscalReplaces
                    } else {
                        Key::FiscalCorrects
                    }
                ),
                &[("number", corrects)]
            ))
        );
    }
    if let Some(recipient) = &invoice.recipient {
        let _ = write!(
            body,
            "<h3>{}</h3>{}",
            label(Key::FiscalRecipient),
            party(recipient)
        );
    }
    body.push_str("<table>");
    for line in &invoice.lines {
        let _ = write!(
            body,
            "<tr><td>{} × {}</td><td>{}</td><td>{}</td></tr>",
            escaped(&line.description),
            line.quantity,
            escaped(&rate_label(
                line.tax_basis_points,
                line.exemption.as_deref()
            )),
            money(line.amount_cents)
        );
    }
    body.push_str("</table>");
    for part in &invoice.breakdown {
        let rate = fill(
            label(Key::FiscalTaxRate),
            &[
                ("tax", tax),
                (
                    "rate",
                    &rate_label(part.tax_basis_points, part.exemption.as_deref()),
                ),
            ],
        );
        let _ = write!(
            body,
            r#"<p class="sum">{} {} · {} {}</p>"#,
            label(Key::FiscalBase),
            money(part.base_cents),
            escaped(&rate),
            money(part.tax_cents)
        );
    }
    format!(
        r#"<!doctype html><html lang="{lang}">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title><style nonce="{nonce}">
body{{margin:0;color:#171717;background:white;font:13px/1.5 system-ui,sans-serif}}
main{{margin:auto;max-width:720px;padding:24px;overflow-wrap:anywhere}}
header{{display:flex;justify-content:space-between;gap:24px;align-items:flex-start}}
h1{{font-size:18px;margin:0}} h2{{font-size:16px}} h3{{font-size:14px;margin-bottom:0}} p{{margin:0}}
figure{{margin:0;text-align:center;width:36mm}} figure svg{{width:36mm;height:36mm}} figcaption{{font-size:10px}}
table{{width:100%;border-collapse:collapse;margin-top:16px}} tr{{border-bottom:1px solid #ddd}} td+td{{text-align:right}}
.sum{{margin-top:8px;text-align:right}} .total{{font-size:16px;font-weight:700;text-align:right}} .hash{{font-size:9px;word-break:break-all;color:#555}}
button{{font:inherit;padding:.65rem 1rem;background:#823054;color:white;border:0;border-radius:.35rem;margin-bottom:1.25rem}}
@media print{{button{{display:none}} main{{max-width:none;padding:0}}}}
</style>
<main><button type="button" id="print">{print}</button>
<header><div><h1>{issuer_name}</h1><p>NIF {issuer_tax_id}</p><p>{issuer_address}</p></div>
<figure>{legend}{qr}<figcaption>{verifiable}</figcaption></figure></header>
<h2>{title}</h2><p>{date_label}: {date}</p>{body}
<p class="total">{total_label} {total}</p><p class="hash">{hash_label}: {hash}</p></main>
<script nonce="{nonce}">document.getElementById("print").addEventListener("click", () => window.print());</script></html>"#,
        title = escaped(&title),
        print = label(Key::FiscalPrint),
        issuer_name = escaped(&invoice.issuer.name),
        issuer_tax_id = escaped(&invoice.issuer.tax_id),
        issuer_address = escaped(&invoice.issuer.address),
        qr = qr_svg(&invoice.qr_url),
        legend = if verified {
            "<p><strong>VERI*FACTU</strong></p>"
        } else {
            ""
        },
        verifiable = label(if verified {
            Key::FiscalVerifiable
        } else if production {
            Key::FiscalUnconfirmed
        } else {
            Key::FiscalTestQr
        }),
        date_label = label(Key::FiscalDate),
        total_label = label(Key::FiscalTotal),
        total = money(invoice.total_cents),
        hash_label = label(Key::FiscalHash),
        hash = escaped(&invoice.hash),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{billing::AppointmentCheckout, i18n::Locale};

    #[test]
    fn a_full_invoice_prints_its_parties_lines_taxes_and_the_aeat_code() {
        let invoice: crate::http::fiscal::FiscalInvoice = serde_json::from_value(serde_json::json!({
            "id": "0190c9c4-0000-7000-8000-000000000001", "kind": "F3", "number": "F2026-000007",
            "checkoutId": "0190c9c4-0000-7000-8000-000000000002", "refundId": null,
            "corrects": "T2026-000051", "replacedBy": null,
            "issuedAt": "2026-12-09T10:00:00.000Z", "issueDate": "2026-12-09",
            "issuer": {"name": "Salón <Uno>", "taxId": "B12345674", "address": "Calle Mayor 1"},
            "recipient": {"name": "Empresa & Co", "taxId": "12345678Z", "address": "Gran Vía 2"},
            "lines": [{"description": "Corte", "quantity": 2, "amountCents": 3630, "taxBasisPoints": 2100}],
            "breakdown": [{"taxBasisPoints": 2100, "baseCents": 3000, "taxCents": 630}],
            "totalCents": 3630, "taxCents": 630, "hash": "ABCDEF0123",
            "qrUrl": "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=F2026-000007"
        }))
        .unwrap();
        let page = invoice_document(&invoice, Locale::Es, "nonce");
        for expected in [
            "Factura en sustitución de simplificada F2026-000007",
            "Salón &lt;Uno&gt;",
            "NIF B12345674",
            "Empresa &amp; Co",
            "NIF 12345678Z",
            "Sustituye a T2026-000051",
            "Corte × 2",
            "21 %",
            "Base imponible 30,00 €",
            "IVA 21 % 6,30 €",
            "Total 36,30 €",
            "QR de pruebas",
            "Huella del registro: ABCDEF0123",
            "09/12/2026",
        ] {
            assert!(page.contains(expected), "missing {expected}");
        }
        assert!(!page.contains("VERI*FACTU"));
        // The AEAT code is drawn inline: the page's policy blocks every image source.
        assert!(page.contains("<svg") && !page.contains("<img"));
        let preview = ReceiptPreview::invoice(&invoice, Locale::Es).unwrap();
        assert!(preview.url().starts_with("http://127.0.0.1:"));
    }

    #[test]
    fn an_igic_invoice_names_its_tax_and_the_exemption_cause_of_a_zero_line() {
        let invoice: crate::http::fiscal::FiscalInvoice = serde_json::from_value(serde_json::json!({
            "id": "0190c9c4-0000-7000-8000-000000000001", "kind": "F2", "number": "T2026-000008",
            "checkoutId": "0190c9c4-0000-7000-8000-000000000002", "refundId": null,
            "corrects": null, "replacedBy": null,
            "issuedAt": "2026-12-09T10:00:00.000Z", "issueDate": "2026-12-09",
            "issuer": {"name": "Salón", "taxId": "B12345674", "address": "Calle Mayor 1"},
            "taxRegime": "igic", "recipient": null,
            "lines": [
                {"description": "Corte", "quantity": 1, "amountCents": 1070, "taxBasisPoints": 700},
                {"description": "Tratamiento", "quantity": 1, "amountCents": 3000, "taxBasisPoints": 0, "exemption": "E1"}
            ],
            "breakdown": [
                {"taxBasisPoints": 700, "baseCents": 1000, "taxCents": 70},
                {"taxBasisPoints": 0, "baseCents": 3000, "taxCents": 0, "exemption": "E1"}
            ],
            "totalCents": 4070, "taxCents": 70, "hash": "ABCDEF0123",
            "qrUrl": "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=T2026-000008"
        }))
        .unwrap();
        let page = invoice_document(&invoice, Locale::Es, "nonce");
        assert!(page.contains("IGIC 7 % 0,70 €"), "{page}");
        assert!(page.contains("Exenta (E1)"));
        assert!(!page.contains("IVA"));
    }

    #[test]
    fn printed_receipts_list_counter_methods_by_name_and_end_with_the_footer() {
        let receipt: AppointmentCheckout = serde_json::from_value(serde_json::json!({
            "id":"0198f5a0-7b1c-7000-8000-000000000101", "currency":"EUR", "status":"paid",
            "totalCents":2600, "discountCents":0, "paidCents":2600, "balanceCents":0,
            "payments":[
                {"method":"external_other", "methodLabel":"Bizum <salón>", "status":"succeeded",
                 "amountCents":1600},
                {"method":"cash", "status":"succeeded", "amountCents":1000},
                {"method":"external_card", "status":"failed", "amountCents":2600}
            ],
            "lines":[{"id":"0198f5a0-7b1c-7000-8000-000000000102","quantity":1,
                "unitAmountCents":2600, "description":"Corte"}]
        }))
        .unwrap();
        let preview = ReceiptPreview::with_footer(
            &receipt,
            "Salón",
            chrono_tz::Europe::Madrid,
            Locale::Es,
            Some("Gracias por tu visita <3"),
        )
        .unwrap();
        assert!(preview.body.contains("<dt>Bizum &lt;salón&gt;</dt>"));
        assert!(preview.body.contains("<dt>Efectivo</dt>"));
        assert!(!preview.body.contains("<dt>Tarjeta</dt>"));
        let footer = preview.body.find("Gracias por tu visita &lt;3").unwrap();
        assert!(footer < preview.body.find("</main>").unwrap());
        let plain = ReceiptPreview::new(&receipt, "Salón", chrono_tz::UTC, Locale::En).unwrap();
        assert!(!plain.body.contains("<footer"));
    }

    #[test]
    fn printable_receipt_keeps_amounts_and_escapes_salon_and_service_names() {
        let receipt: AppointmentCheckout = serde_json::from_value(serde_json::json!({
            "id":"0198f5a0-7b1c-7000-8000-000000000101",
            "createdAt":"2026-11-20T09:15:00Z", "currency":"EUR", "status":"partially_refunded",
            "totalCents":2600, "discountCents":300, "taxCents":200, "tipCents":100,
            "paidCents":2600, "refundedCents":400, "balanceCents":0, "payments":[],
            "lines":[{"id":"0198f5a0-7b1c-7000-8000-000000000102","quantity":2,
                "unitAmountCents":1400, "description":"<img src=x> & nails"}]
        }))
        .unwrap();
        let preview = ReceiptPreview::new(
            &receipt,
            "Salón <Belleza>",
            chrono_tz::Europe::Madrid,
            Locale::Es,
        )
        .unwrap();
        assert!(preview.body.contains("Salón &lt;Belleza&gt;"));
        assert!(preview.body.contains("&lt;img src=x&gt; &amp; nails"));
        assert!(preview.body.contains("10:15"));
        assert!(preview.body.contains("−3,00 €"));
        assert!(preview.body.contains("28,00 €"));
        assert!(preview.body.contains("26,00 €"));
        assert!(preview.body.contains("4,00 €"));
        assert!(!preview.body.contains("<img"));
    }
    #[test]
    fn gift_voucher_uses_a_one_time_private_preview_of_the_current_code() {
        let mut gift: GiftReveal = serde_json::from_value(serde_json::json!({
            "code": "SOB-AABB-CCDD-0011-2233-4455-6677",
            "card": {
                "id":"0198f5a0-7b1c-7000-8000-000000000101",
                "checkoutId":"0198f5a0-7b1c-7000-8000-000000000102",
                "label":"<b>GIFT</b>", "amountCents":2500, "balanceCents":1000,
                "reservedCents":0, "availableCents":1000, "currency":"EUR",
                "status":"active", "codeLast4":"6677", "codeRevision":"2", "version":2,
                "expiresAt":"2026-11-20T09:15:00Z"
            }
        }))
        .unwrap();
        let preview = ReceiptPreview::gift_voucher(
            &gift,
            "Salón & Spa",
            chrono_tz::Europe::Madrid,
            Locale::Es,
        )
        .unwrap();
        assert!(preview.body.contains("Salón &amp; Spa"));
        assert!(preview.body.contains("&lt;b&gt;GIFT&lt;/b&gt;"));
        assert!(!preview.body.contains("<b>GIFT</b>"));
        assert!(preview.body.contains("10:15"));
        assert!(preview.body.contains(&gift.code));
        assert!(!preview.url().contains(&gift.code));
        let address = preview.listener.local_addr().unwrap();
        assert!(!preview.serve_while(|| false));
        assert!(TcpStream::connect(address).is_err());
        gift.card.balance.status = GiftStatus::Void;
        assert!(ReceiptPreview::gift_voucher(&gift, "Salón", chrono_tz::UTC, Locale::Es).is_err());
    }

    #[test]
    fn local_preview_rejects_the_wrong_origin_and_is_served_once() {
        use std::io::Read;

        let receipt: AppointmentCheckout = serde_json::from_value(serde_json::json!({
            "id":"0198f5a0-7b1c-7000-8000-000000000101",
            "currency":"EUR", "status":"paid", "totalCents":2400,
            "discountCents":0, "paidCents":2400, "balanceCents":0, "payments":[]
        }))
        .unwrap();
        let preview =
            ReceiptPreview::new(&receipt, "Test salon", chrono_tz::UTC, Locale::En).unwrap();
        let address = preview.listener.local_addr().unwrap();
        let path = preview.path.clone();
        let host = preview.host.clone();
        let worker = std::thread::spawn(move || preview.serve());
        let get = |path: &str, host: &str| {
            let mut socket = TcpStream::connect(address).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            write!(socket, "GET {path} HTTP/1.1\r\n").unwrap();
            std::thread::sleep(Duration::from_millis(40));
            write!(socket, "Host: {host}\r\nConnection: close\r\n\r\n").unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            response
        };
        assert!(get(&path, "other.example").starts_with("HTTP/1.1 404"));
        assert!(get("/other", &host).starts_with("HTTP/1.1 404"));
        let response = get(&path, &host);
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("HTTP/1.1 200 OK"));
        assert!(headers.contains("Cache-Control: no-store"));
        assert!(headers.contains("Referrer-Policy: no-referrer"));
        assert!(headers.contains("frame-ancestors 'none'"));
        assert!(body.ends_with("</html>"));
        assert!(body.contains("Test salon"));
        assert!(worker.join().unwrap());
        assert!(TcpStream::connect(address).is_err());
    }
    #[test]
    fn a_pending_service_and_reward_show_the_same_information_as_cloud() {
        let receipt: AppointmentCheckout = serde_json::from_value(serde_json::json!({
            "id":"0198f5a0-7b1c-7000-8000-000000000101", "currency":"EUR", "status":"open",
            "totalCents":0, "discountCents":0, "paidCents":0, "balanceCents":0, "payments":[],
            "reward":{"kind":"points","name":"Customer rewards","code":null,"pointsUsed":10,"returnedPoints":2},
            "lines":[{"id":"0198f5a0-7b1c-7000-8000-000000000102","quantity":1,
                "unitAmountCents":1000, "description":"Treatment", "pricePending":true}]
        })).unwrap();
        let body = document(
            &receipt,
            "Test salon",
            chrono_tz::UTC,
            Locale::En,
            TaxRegime::Iva,
            "nonce",
        );
        assert!(
            body.contains(
                "The team must set the final service price before collecting the balance."
            )
        );
        assert!(body.contains("<td>Price varies</td>"));
        assert!(body.contains("<th scope=\"col\">Amount</th>"));
        assert!(body.contains("<dt>Collected</dt>"));
        assert!(body.contains("<h2>Loyalty points</h2>"));
        assert!(body.contains("10 points used"));
        assert!(body.contains("2 points returned"));
    }
}
