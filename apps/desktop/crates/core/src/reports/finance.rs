//! Fiscal (VAT by rate), tips, discounts, receivables, clients at risk and the 12-month trend.
//! Same data as the web reports; the CSV columns match the web exports.

use std::fmt::Write;

use chrono::{DateTime, NaiveDate, Utc};
use serde::Deserialize;

use super::ReportQuery;
use super::financial::{CURRENCY, csv_text};
use crate::i18n::Key;

fn csv_start(header: &str) -> String {
    format!("\u{feff}{header}\r\n")
}
fn optional<T: ToString>(value: Option<T>) -> String {
    value.map(|v| v.to_string()).unwrap_or_default()
}

impl ReportQuery {
    pub(crate) fn finance_path(&self, report: &str) -> String {
        self.url(&format!("/admin/reports/{report}"), false, &[])
    }
}

/// The trend reads the twelve months ending this month, for one professional or the whole team.
pub(crate) fn trend_path(staff_id: Option<&str>) -> String {
    match staff_id {
        Some(id) => {
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            query.append_pair("staffId", id);
            format!("/admin/reports/trend?{}", query.finish())
        }
        None => "/admin/reports/trend".to_owned(),
    }
}

/// Relative change against the previous period; `None` without a base to compare with.
pub fn percent_change(current: f64, previous: f64) -> Option<f64> {
    if previous == 0. {
        return (current == 0.).then_some(0.);
    }
    Some((current - previous) / previous.abs())
}

/// `+25 %`, `-10 %` or `0 %`, rounded to whole percent.
pub fn change_label(change: f64) -> String {
    let percent = (change * 100.).round() as i64;
    match percent.signum() {
        1 => format!("+{percent} %"),
        _ => format!("{percent} %"),
    }
}

/// The period of the same length that ends the day before `from`.
pub fn previous_range(from: NaiveDate, to: NaiveDate) -> (NaiveDate, NaiveDate) {
    let days = to.signed_duration_since(from).num_days() + 1;
    (
        from - chrono::Duration::days(days),
        from - chrono::Duration::days(1),
    )
}

/* Trend ------------------------------------------------------------------------------------ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTrend {
    pub timezone: String,
    pub months: Vec<TrendMonth>,
    pub forecast: Option<TrendForecast>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrendMonth {
    pub month: String,
    pub appointments: u64,
    pub completed: u64,
    pub net_collected_cents: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrendForecast {
    pub month: String,
    pub appointments: u64,
    pub net_collected_cents: Option<i64>,
    pub booked_value_cents: Option<i64>,
    pub pending_price_appointments: u64,
}

/* Fiscal ------------------------------------------------------------------------------------ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalAmounts {
    pub base_cents: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub documents: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalRate {
    pub tax_basis_points: u32,
    #[serde(flatten)]
    pub amounts: FiscalAmounts,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalKind {
    pub kind: String,
    #[serde(flatten)]
    pub amounts: FiscalAmounts,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalReport {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub source: String,
    pub rates: Vec<FiscalRate>,
    pub by_kind: Vec<FiscalKind>,
    pub totals: FiscalAmounts,
    pub replacements: u64,
}

/// `21` for 2100 basis points, `5.5` for 550.
pub fn vat_rate_label(basis_points: u32) -> String {
    if basis_points.is_multiple_of(100) {
        (basis_points / 100).to_string()
    } else {
        format!("{}", f64::from(basis_points) / 100.)
    }
}

impl FiscalReport {
    pub fn kind_label(kind: &str) -> Key {
        match kind {
            "F1" => Key::FiscalKindFull,
            "F2" => Key::FiscalKindSimplified,
            "R1" => Key::FiscalKindRectifying,
            "R5" => Key::FiscalKindRectifyingSimplified,
            "receipt_refund" => Key::FiscalKindReceiptRefund,
            _ => Key::FiscalKindReceipt,
        }
    }

    pub fn source_label(&self) -> Key {
        match self.source.as_str() {
            "invoices" => Key::FiscalSourceInvoices,
            "receipts" => Key::FiscalSourceReceipts,
            "mixed" => Key::FiscalSourceMixed,
            _ => Key::FiscalSourceNone,
        }
    }

    pub fn to_csv(&self) -> String {
        let mut csv = csv_start("\"from\",\"to\",\"source\"");
        let _ = write!(
            csv,
            "\"{}\",\"{}\",\"{}\"\r\n\r\n",
            self.from, self.to, self.source
        );
        csv.push_str("\"vat_rate_percent\",\"taxable_base_cents\",\"vat_cents\",\"total_cents\",\"documents\",\"currency\"\r\n");
        let mut row = |label: String, a: &FiscalAmounts| {
            let _ = write!(
                csv,
                "\"{label}\",\"{}\",\"{}\",\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                a.base_cents, a.tax_cents, a.total_cents, a.documents
            );
        };
        for rate in &self.rates {
            row(vat_rate_label(rate.tax_basis_points), &rate.amounts);
        }
        row("total".into(), &self.totals);
        csv.push_str("\r\n\"document_kind\",\"taxable_base_cents\",\"vat_cents\",\"total_cents\",\"documents\",\"currency\"\r\n");
        for kind in &self.by_kind {
            let a = &kind.amounts;
            let _ = write!(
                csv,
                "\"{}\",\"{}\",\"{}\",\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                kind.kind, a.base_cents, a.tax_cents, a.total_cents, a.documents
            );
        }
        let _ = write!(
            csv,
            "\"replacement_invoices_not_added\",\"\",\"\",\"\",\"{}\",\"\"\r\n",
            self.replacements
        );
        csv
    }
}

/* Tips ------------------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipsRow {
    pub staff_id: Option<String>,
    pub display_name: Option<String>,
    pub tips_cents: i64,
    pub receipts: u64,
    pub average_cents: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipsReport {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub total_cents: i64,
    pub receipts: u64,
    pub rows: Vec<TipsRow>,
}

impl TipsReport {
    pub fn to_csv(&self) -> String {
        let mut csv = csv_start(
            "\"from\",\"to\",\"staff_id\",\"professional\",\"tips_cents\",\"receipts\",\"average_cents\",\"currency\"",
        );
        for row in &self.rows {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",\"{}\",{},\"{}\",\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                self.from,
                self.to,
                row.staff_id.as_deref().unwrap_or_default(),
                csv_text(row.display_name.as_deref().unwrap_or_default()),
                row.tips_cents,
                row.receipts,
                row.average_cents
            );
        }
        csv
    }
}

/* Income per professional and payment method ------------------------------------------------ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffMethod {
    pub method: String,
    /// Name of a counter method the salon added; none for the built-in ones.
    pub method_label: Option<String>,
    pub net_cents: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffMethodsRow {
    pub staff_id: Option<String>,
    pub display_name: Option<String>,
    pub total_cents: i64,
    /// Collected minus refunded, one amount per entry of `methods`, in the same order.
    pub net_cents: Vec<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffMethodsReport {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub total_cents: i64,
    pub methods: Vec<StaffMethod>,
    pub rows: Vec<StaffMethodsRow>,
}

impl StaffMethodsReport {
    /// One row per professional and method that brought something in.
    pub fn to_csv(&self) -> String {
        let mut csv = csv_start(
            "\"from\",\"to\",\"staff_id\",\"professional\",\"method\",\"method_label\",\"net_cents\",\"currency\"",
        );
        for row in &self.rows {
            for (method, cents) in self.methods.iter().zip(&row.net_cents) {
                if *cents == 0 {
                    continue;
                }
                let _ = write!(
                    csv,
                    "\"{}\",\"{}\",\"{}\",{},{},{},\"{cents}\",\"{CURRENCY}\"\r\n",
                    self.from,
                    self.to,
                    row.staff_id.as_deref().unwrap_or_default(),
                    csv_text(row.display_name.as_deref().unwrap_or_default()),
                    csv_text(&method.method),
                    csv_text(method.method_label.as_deref().unwrap_or_default()),
                );
            }
        }
        csv
    }
}

/* Discounts -------------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountSource {
    pub source: String,
    pub amount_cents: i64,
    pub count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountPromotion {
    pub source: String,
    pub name: String,
    pub code: Option<String>,
    pub amount_cents: i64,
    pub count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountStaff {
    pub staff_id: Option<String>,
    pub display_name: Option<String>,
    pub amount_cents: i64,
    pub count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountItem {
    pub kind: String,
    pub item_id: Option<String>,
    pub name: String,
    pub amount_cents: i64,
    pub count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountsReport {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub total_cents: i64,
    pub receipts: u64,
    pub by_source: Vec<DiscountSource>,
    pub by_promotion: Vec<DiscountPromotion>,
    pub by_staff: Vec<DiscountStaff>,
    pub by_item: Vec<DiscountItem>,
}

impl DiscountsReport {
    pub fn source_label(source: &str) -> Key {
        match source {
            "promotion" => Key::DiscountSourcePromotion,
            "code" => Key::DiscountSourceCode,
            "points" => Key::DiscountSourcePoints,
            "membership" => Key::DiscountSourceMembership,
            _ => Key::DiscountSourceManual,
        }
    }

    pub fn to_csv(&self) -> String {
        let mut csv = csv_start("\"from\",\"to\"");
        let _ = write!(csv, "\"{}\",\"{}\"\r\n\r\n", self.from, self.to);
        csv.push_str("\"source\",\"amount_cents\",\"receipts\",\"currency\"\r\n");
        for row in &self.by_source {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                row.source, row.amount_cents, row.count
            );
        }
        csv.push_str(
            "\r\n\"source\",\"name\",\"code\",\"amount_cents\",\"receipts\",\"currency\"\r\n",
        );
        for row in &self.by_promotion {
            let _ = write!(
                csv,
                "\"{}\",{},{},\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                row.source,
                csv_text(&row.name),
                csv_text(row.code.as_deref().unwrap_or_default()),
                row.amount_cents,
                row.count
            );
        }
        csv.push_str(
            "\r\n\"staff_id\",\"professional\",\"amount_cents\",\"lines\",\"currency\"\r\n",
        );
        for row in &self.by_staff {
            let _ = write!(
                csv,
                "\"{}\",{},\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                row.staff_id.as_deref().unwrap_or_default(),
                csv_text(row.display_name.as_deref().unwrap_or_default()),
                row.amount_cents,
                row.count
            );
        }
        csv.push_str(
            "\r\n\"kind\",\"item_id\",\"name\",\"amount_cents\",\"lines\",\"currency\"\r\n",
        );
        for row in &self.by_item {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",{},\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                row.kind,
                row.item_id.as_deref().unwrap_or_default(),
                csv_text(&row.name),
                row.amount_cents,
                row.count
            );
        }
        csv
    }
}

/* Receivables ------------------------------------------------------------------------------ */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivableBucket {
    pub bucket: String,
    pub amount_cents: i64,
    pub items: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivableRow {
    pub kind: String,
    pub id: String,
    pub appointment_id: String,
    pub client_id: String,
    pub client_name: String,
    pub staff_id: Option<String>,
    pub date: NaiveDate,
    pub age_days: u64,
    pub bucket: String,
    pub amount_cents: Option<i64>,
    pub description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivablesReport {
    pub as_of: NaiveDate,
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub total_cents: i64,
    pub unknown_amounts: u64,
    pub buckets: Vec<ReceivableBucket>,
    pub rows: Vec<ReceivableRow>,
}

impl ReceivablesReport {
    pub fn bucket_label(bucket: &str) -> Key {
        match bucket {
            "31_60" => Key::ReceivablesBucket31,
            "61_90" => Key::ReceivablesBucket61,
            "over_90" => Key::ReceivablesBucketOver90,
            _ => Key::ReceivablesBucket0,
        }
    }

    pub fn to_csv(&self) -> String {
        let mut csv = csv_start("\"as_of\",\"from\",\"to\"");
        let _ = write!(
            csv,
            "\"{}\",\"{}\",\"{}\"\r\n\r\n",
            self.as_of, self.from, self.to
        );
        csv.push_str("\"bucket_days\",\"amount_cents\",\"items\",\"currency\"\r\n");
        for b in &self.buckets {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",\"{}\",\"{CURRENCY}\"\r\n",
                b.bucket, b.amount_cents, b.items
            );
        }
        csv.push_str("\r\n\"kind\",\"date\",\"age_days\",\"bucket_days\",\"client_id\",\"client\",\"staff_id\",\"description\",\"amount_cents\",\"currency\",\"appointment_id\"\r\n");
        for r in &self.rows {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",\"{}\",\"{}\",\"{}\",{},\"{}\",{},\"{}\",\"{CURRENCY}\",\"{}\"\r\n",
                r.kind,
                r.date,
                r.age_days,
                r.bucket,
                r.client_id,
                csv_text(&r.client_name),
                r.staff_id.as_deref().unwrap_or_default(),
                csv_text(&r.description),
                optional(r.amount_cents),
                r.appointment_id
            );
        }
        csv
    }
}

/* Clients at risk -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientAtRisk {
    pub client_id: String,
    pub name: String,
    pub visits: u64,
    pub first_visit: NaiveDate,
    pub last_visit: NaiveDate,
    pub average_interval_days: f64,
    pub days_since_last_visit: u64,
    pub overdue_days: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitlistLead {
    pub entry_id: String,
    pub client_id: String,
    pub name: String,
    pub service_names: Vec<String>,
    pub from_date: NaiveDate,
    pub to_date: NaiveDate,
    pub state: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientsAtRisk {
    pub as_of: NaiveDate,
    pub factor: f64,
    pub min_visits: u64,
    pub clients: Vec<ClientAtRisk>,
    pub clients_total: u64,
    pub waitlist: Vec<WaitlistLead>,
    pub waitlist_total: u64,
}

impl ClientsAtRisk {
    pub fn to_csv(&self) -> String {
        let mut csv = csv_start(
            "\"client_id\",\"client\",\"visits\",\"first_visit\",\"last_visit\",\"average_interval_days\",\"days_since_last_visit\",\"overdue_days\"",
        );
        for c in &self.clients {
            let _ = write!(
                csv,
                "\"{}\",{},\"{}\",\"{}\",\"{}\",\"{}\",\"{}\",\"{}\"\r\n",
                c.client_id,
                csv_text(&c.name),
                c.visits,
                c.first_visit,
                c.last_visit,
                c.average_interval_days,
                c.days_since_last_visit,
                c.overdue_days
            );
        }
        csv.push_str("\r\n\"waitlist_entry_id\",\"client_id\",\"client\",\"services\",\"from\",\"to\",\"state\",\"joined_at\"\r\n");
        for w in &self.waitlist {
            let _ = write!(
                csv,
                "\"{}\",\"{}\",{},{},\"{}\",\"{}\",\"{}\",\"{}\"\r\n",
                w.entry_id,
                w.client_id,
                csv_text(&w.name),
                csv_text(&w.service_names.join(", ")),
                w.from_date,
                w.to_date,
                w.state,
                w.created_at
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            );
        }
        csv
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_and_previous_ranges() {
        assert_eq!(percent_change(150., 100.), Some(0.5));
        assert_eq!(percent_change(0., 0.), Some(0.));
        assert_eq!(percent_change(5., 0.), None);
        assert_eq!(change_label(0.5), "+50 %");
        assert_eq!(change_label(-0.254), "-25 %");
        assert_eq!(change_label(0.), "0 %");
        let day = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        assert_eq!(
            previous_range(day("2026-03-01"), day("2026-03-31")),
            (day("2026-01-29"), day("2026-02-28"))
        );
        assert_eq!(vat_rate_label(2100), "21");
        assert_eq!(vat_rate_label(550), "5.5");
        assert_eq!(trend_path(None), "/admin/reports/trend");
        assert_eq!(trend_path(Some("a b")), "/admin/reports/trend?staffId=a+b");
    }

    #[test]
    fn exports_fiscal_tips_discounts_receivables_and_risk() {
        let fiscal: FiscalReport = serde_json::from_value(serde_json::json!({
            "from": "2026-02-01", "to": "2026-02-28", "timezone": "Europe/Madrid",
            "source": "mixed",
            "rates": [{"taxBasisPoints": 2100, "baseCents": 1000, "taxCents": 210,
                "totalCents": 1210, "documents": 1}],
            "byKind": [{"kind": "F2", "baseCents": 1000, "taxCents": 210,
                "totalCents": 1210, "documents": 1}],
            "totals": {"baseCents": 1000, "taxCents": 210, "totalCents": 1210, "documents": 1},
            "replacements": 2
        }))
        .unwrap();
        let csv = fiscal.to_csv();
        assert!(csv.contains("\"21\",\"1000\",\"210\",\"1210\",\"1\",\"EUR\""));
        assert!(csv.contains("\"total\",\"1000\",\"210\",\"1210\",\"1\",\"EUR\""));
        assert!(csv.contains("\"F2\",\"1000\""));
        assert!(csv.contains("\"replacement_invoices_not_added\",\"\",\"\",\"\",\"2\""));

        let tips: TipsReport = serde_json::from_value(serde_json::json!({
            "from": "2026-02-01", "to": "2026-02-28", "totalCents": 500, "receipts": 1,
            "rows": [{"staffId": null, "displayName": "=Ana", "tipsCents": 500,
                "receipts": 1, "averageCents": 500}]
        }))
        .unwrap();
        assert!(
            tips.to_csv()
                .contains(",\"'=Ana\",\"500\",\"1\",\"500\",\"EUR\"")
        );

        let income: StaffMethodsReport = serde_json::from_value(serde_json::json!({
            "from": "2026-02-01", "to": "2026-02-28", "totalCents": 1500,
            "methods": [
                {"method": "cash", "methodLabel": null, "netCents": 1000},
                {"method": "external_other", "methodLabel": "Bizum", "netCents": 500}
            ],
            "rows": [{"staffId": null, "displayName": "Ana", "totalCents": 500,
                "netCents": [0, 500]}]
        }))
        .unwrap();
        let csv = income.to_csv();
        assert!(csv.contains("\"Ana\",\"external_other\",\"Bizum\",\"500\",\"EUR\""));
        // A method that brought nothing has no row.
        assert!(!csv.contains("\"cash\""));

        let discounts: DiscountsReport = serde_json::from_value(serde_json::json!({
            "from": "2026-02-01", "to": "2026-02-28", "totalCents": 900, "receipts": 1,
            "bySource": [{"source": "code", "amountCents": 900, "count": 1}],
            "byPromotion": [{"source": "code", "name": "Primavera", "code": "SPRING",
                "amountCents": 900, "count": 1}],
            "byStaff": [], "byItem": []
        }))
        .unwrap();
        assert!(
            discounts
                .to_csv()
                .contains("\"code\",\"Primavera\",\"SPRING\",\"900\",\"1\",\"EUR\"")
        );

        let receivables: ReceivablesReport = serde_json::from_value(serde_json::json!({
            "asOf": "2026-03-02", "from": "2025-03-02", "to": "2026-03-02",
            "totalCents": 3000, "unknownAmounts": 1,
            "buckets": [{"bucket": "0_30", "amountCents": 3000, "items": 2}],
            "rows": [{"kind": "appointment", "id": "a", "appointmentId": "a", "clientId": "c",
                "clientName": "Lucía", "staffId": null, "date": "2026-02-20", "ageDays": 10,
                "bucket": "0_30", "amountCents": null, "description": "Corte"}]
        }))
        .unwrap();
        let csv = receivables.to_csv();
        assert!(csv.contains("\"0_30\",\"3000\",\"2\",\"EUR\""));
        assert!(csv.contains("\"appointment\",\"2026-02-20\",\"10\",\"0_30\",\"c\",\"Lucía\",\"\",\"Corte\",\"\",\"EUR\",\"a\""));

        let risk: ClientsAtRisk = serde_json::from_value(serde_json::json!({
            "asOf": "2026-03-02", "factor": 1.5, "minVisits": 2,
            "clients": [{"clientId": "c", "name": "Late", "visits": 3,
                "firstVisit": "2026-01-01", "lastVisit": "2026-01-21",
                "averageIntervalDays": 10, "daysSinceLastVisit": 40, "overdueDays": 25}],
            "clientsTotal": 1,
            "waitlist": [{"entryId": "w", "clientId": "c", "name": "+Lu",
                "serviceNames": ["Corte", "Color"], "fromDate": "2026-02-01",
                "toDate": "2026-02-28", "state": "waiting",
                "createdAt": "2026-02-01T10:00:00.000Z"}],
            "waitlistTotal": 1
        }))
        .unwrap();
        let csv = risk.to_csv();
        assert!(
            csv.contains("\"c\",\"Late\",\"3\",\"2026-01-01\",\"2026-01-21\",\"10\",\"40\",\"25\"")
        );
        assert!(csv.contains("\"w\",\"c\",\"'+Lu\",\"Corte, Color\""));
    }
}
