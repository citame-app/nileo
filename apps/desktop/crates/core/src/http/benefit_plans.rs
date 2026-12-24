//! The catalogue of packages (bonos) and memberships the salon sells, and the form that creates
//! or edits one. Passes already sold keep the terms they were sold with.
use super::{HttpTransport, TransportError, read_response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlanKind {
    Package,
    Membership,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanLine {
    pub service_ids: Vec<String>,
    pub uses: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BenefitPlan {
    pub id: Uuid,
    pub kind: PlanKind,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub price_cents: u32,
    pub tax_basis_points: u32,
    pub included_uses: u32,
    pub discount_basis_points: u32,
    pub service_ids: Vec<String>,
    #[serde(default)]
    pub lines: Vec<PlanLine>,
    #[serde(default)]
    pub internal_note: Option<String>,
    pub validity_days: Option<u32>,
    pub period_months: Option<u32>,
    pub active: bool,
    pub version: u32,
}

/// The terms sent to the server; `kind` only on creation.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanTerms {
    pub name: String,
    pub description: Option<String>,
    pub price_cents: u32,
    pub tax_basis_points: u32,
    pub included_uses: u32,
    pub discount_basis_points: u32,
    pub service_ids: Vec<String>,
    pub lines: Vec<PlanLine>,
    pub internal_note: Option<String>,
    pub validity_days: Option<u32>,
    pub period_months: Option<u32>,
    pub active: bool,
}

/// What is wrong with a draft, so the form can say it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanProblem {
    Name,
    Price,
    Uses,
    Tax,
    Services,
    Days,
    Months,
    Discount,
    EmptyMembership,
}

/// What the form holds, as typed.
#[derive(Clone, Debug, PartialEq)]
pub struct PlanDraft {
    pub kind: PlanKind,
    pub name: String,
    pub description: String,
    pub price: String,
    pub uses: String,
    pub tax: String,
    pub days: String,
    pub months: String,
    pub discount: String,
    pub unlimited: bool,
    pub service_ids: Vec<String>,
    pub active: bool,
    /// A package with its own number of visits per service (5 cuts + 5 colours).
    pub per_service: bool,
    /// Visits per service while `per_service` is on, as typed.
    pub line_uses: Vec<(String, String)>,
    pub note: String,
}

fn decimal(value: u32) -> String {
    if value.is_multiple_of(100) {
        (value / 100).to_string()
    } else {
        format!("{},{:02}", value / 100, value % 100)
    }
}

fn whole(text: &str) -> Option<u32> {
    let text = text.trim();
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// Hundredths from "21", "10,5" or "7.25" (percent or euros).
fn hundredths(text: &str) -> Option<u32> {
    crate::billing::parse_reviewed_amount(text)
}

impl PlanDraft {
    pub fn new(plan: Option<&BenefitPlan>) -> Self {
        Self {
            kind: plan.map_or(PlanKind::Package, |plan| plan.kind),
            name: plan.map_or_else(String::new, |plan| plan.name.clone()),
            description: plan
                .and_then(|plan| plan.description.clone())
                .unwrap_or_default(),
            price: plan.map_or_else(String::new, |plan| decimal(plan.price_cents)),
            uses: plan.map_or(5, |plan| plan.included_uses).to_string(),
            tax: decimal(plan.map_or(2100, |plan| plan.tax_basis_points)),
            days: plan
                .and_then(|plan| plan.validity_days)
                .map_or_else(String::new, |days| days.to_string()),
            months: plan
                .and_then(|plan| plan.period_months)
                .unwrap_or(1)
                .to_string(),
            discount: plan
                .filter(|plan| plan.discount_basis_points < 10000)
                .map_or_else(|| "0".into(), |plan| decimal(plan.discount_basis_points)),
            unlimited: plan.is_some_and(|plan| plan.discount_basis_points >= 10000),
            service_ids: plan.map_or_else(Vec::new, |plan| plan.service_ids.clone()),
            active: plan.is_none_or(|plan| plan.active),
            per_service: plan.is_some_and(|plan| plan.lines.len() > 1),
            line_uses: plan
                .map(|plan| {
                    plan.lines
                        .iter()
                        .filter(|line| line.service_ids.len() == 1)
                        .map(|line| (line.service_ids[0].clone(), line.uses.to_string()))
                        .collect()
                })
                .unwrap_or_default(),
            note: plan
                .and_then(|plan| plan.internal_note.clone())
                .unwrap_or_default(),
        }
    }

    /// Visits typed for one service while counting per service.
    pub fn line_text(&self, service_id: &str) -> &str {
        self.line_uses
            .iter()
            .find(|(id, _)| id == service_id)
            .map_or("1", |(_, uses)| uses.as_str())
    }

    pub fn set_line(&mut self, service_id: &str, uses: &str) {
        match self.line_uses.iter_mut().find(|(id, _)| id == service_id) {
            Some(line) => line.1 = uses.to_owned(),
            None => self
                .line_uses
                .push((service_id.to_owned(), uses.to_owned())),
        }
    }

    /// The plan's terms, or the first thing wrong with the draft.
    pub fn terms(&self) -> Result<PlanTerms, PlanProblem> {
        let name = self.name.trim();
        if name.is_empty() || name.chars().count() > 160 {
            return Err(PlanProblem::Name);
        }
        let price_cents = hundredths(&self.price)
            .filter(|cents| *cents > 0)
            .ok_or(PlanProblem::Price)?;
        let split = self.kind == PlanKind::Package && self.per_service;
        let lines = if split {
            self.service_ids
                .iter()
                .map(|id| {
                    whole(self.line_text(id))
                        .filter(|uses| (1..=1000).contains(uses))
                        .map(|uses| PlanLine {
                            service_ids: vec![id.clone()],
                            uses,
                        })
                        .ok_or(PlanProblem::Uses)
                })
                .collect::<Result<Vec<_>, _>>()?
        } else {
            Vec::new()
        };
        let included_uses = if split {
            lines.iter().map(|line| line.uses).sum()
        } else {
            whole(&self.uses).ok_or(PlanProblem::Uses)?
        };
        if included_uses > 1000 || included_uses > price_cents {
            return Err(PlanProblem::Uses);
        }
        let tax_basis_points = if self.tax.trim().is_empty() {
            0
        } else {
            hundredths(&self.tax)
                .filter(|tax| *tax <= 10000)
                .ok_or(PlanProblem::Tax)?
        };
        if self.service_ids.is_empty() || self.service_ids.len() > 100 {
            return Err(PlanProblem::Services);
        }
        let (mut validity_days, mut period_months, mut discount_basis_points) = (None, None, 0);
        match self.kind {
            PlanKind::Package => {
                if included_uses < 1 {
                    return Err(PlanProblem::Uses);
                }
                if !self.days.trim().is_empty() {
                    validity_days = Some(
                        whole(&self.days)
                            .filter(|days| (1..=3650).contains(days))
                            .ok_or(PlanProblem::Days)?,
                    );
                }
            }
            PlanKind::Membership => {
                period_months = Some(
                    whole(&self.months)
                        .filter(|months| (1..=12).contains(months))
                        .ok_or(PlanProblem::Months)?,
                );
                discount_basis_points = if self.unlimited {
                    10000
                } else if self.discount.trim().is_empty() {
                    0
                } else {
                    hundredths(&self.discount)
                        .filter(|discount| *discount <= 10000)
                        .ok_or(PlanProblem::Discount)?
                };
                if included_uses == 0 && discount_basis_points == 0 {
                    return Err(PlanProblem::EmptyMembership);
                }
            }
        }
        let optional = |text: &str| {
            let text = text.trim();
            (!text.is_empty()).then(|| text.chars().take(1000).collect::<String>())
        };
        Ok(PlanTerms {
            name: name.to_owned(),
            description: optional(&self.description),
            price_cents,
            tax_basis_points,
            included_uses,
            discount_basis_points,
            service_ids: self.service_ids.clone(),
            lines,
            internal_note: optional(&self.note),
            validity_days,
            period_months,
            active: self.active,
        })
    }
}

#[derive(Deserialize)]
struct PlanList {
    plans: Vec<BenefitPlan>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatePlan<'a> {
    kind: PlanKind,
    #[serde(flatten)]
    terms: &'a PlanTerms,
    idempotency_key: Uuid,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePlan<'a> {
    #[serde(flatten)]
    terms: &'a PlanTerms,
    version: u32,
}

impl HttpTransport {
    /// Every plan, including those no longer on sale.
    pub fn benefit_plans(&self) -> Result<Vec<BenefitPlan>, TransportError> {
        let list: PlanList =
            read_response(self.get(&self.agent, "/admin/benefit-plans", None)?, false)?;
        Ok(list.plans)
    }

    pub fn create_benefit_plan(
        &self,
        kind: PlanKind,
        terms: &PlanTerms,
        idempotency_key: Uuid,
    ) -> Result<BenefitPlan, TransportError> {
        self.post_json(
            "/admin/benefit-plans",
            &CreatePlan {
                kind,
                terms,
                idempotency_key,
            },
        )
    }

    /// Saves new terms over `version`; a newer version on the server is a conflict.
    pub fn update_benefit_plan(
        &self,
        id: Uuid,
        terms: &PlanTerms,
        version: u32,
    ) -> Result<BenefitPlan, TransportError> {
        self.patch_json(
            &format!("/admin/benefit-plans/{id}"),
            &UpdatePlan { terms, version },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(kind: PlanKind) -> PlanDraft {
        PlanDraft {
            kind,
            name: " Bono 5 cortes ".into(),
            price: "100".into(),
            service_ids: vec!["a".into(), "b".into()],
            ..PlanDraft::new(None)
        }
    }

    #[test]
    fn a_package_has_visits_and_an_optional_validity() {
        let terms = draft(PlanKind::Package).terms().unwrap();
        assert_eq!(terms.name, "Bono 5 cortes");
        assert_eq!(terms.price_cents, 10000);
        assert_eq!(terms.included_uses, 5);
        assert_eq!(terms.tax_basis_points, 2100);
        assert_eq!(terms.validity_days, None);
        assert!(terms.lines.is_empty());
        let mut expiring = draft(PlanKind::Package);
        expiring.days = "0".into();
        assert_eq!(expiring.terms(), Err(PlanProblem::Days));
        expiring.days = "365".into();
        assert_eq!(expiring.terms().unwrap().validity_days, Some(365));
    }

    #[test]
    fn visits_per_service_add_up_to_the_included_visits() {
        let mut split = draft(PlanKind::Package);
        split.per_service = true;
        split.set_line("a", "5");
        split.set_line("b", "3");
        let terms = split.terms().unwrap();
        assert_eq!(terms.included_uses, 8);
        assert_eq!(terms.lines.len(), 2);
        assert_eq!(terms.lines[1].uses, 3);
        split.set_line("b", "x");
        assert_eq!(split.terms(), Err(PlanProblem::Uses));
    }

    #[test]
    fn a_membership_needs_visits_or_a_discount() {
        let mut membership = draft(PlanKind::Membership);
        membership.uses = "0".into();
        assert_eq!(membership.terms(), Err(PlanProblem::EmptyMembership));
        membership.discount = "15".into();
        let terms = membership.terms().unwrap();
        assert_eq!(terms.discount_basis_points, 1500);
        assert_eq!(terms.period_months, Some(1));
        membership.unlimited = true;
        assert_eq!(membership.terms().unwrap().discount_basis_points, 10000);
        membership.months = "13".into();
        assert_eq!(membership.terms(), Err(PlanProblem::Months));
    }

    #[test]
    fn a_saved_plan_round_trips_through_the_draft() {
        let plan: BenefitPlan = serde_json::from_str(
            r#"{"id":"0190a000-0000-7000-8000-000000000010","kind":"package","name":"Bono","description":null,
            "priceCents":12050,"taxBasisPoints":1000,"includedUses":10,"discountBasisPoints":0,
            "serviceIds":["a","b"],"lines":[{"serviceIds":["a"],"uses":6},{"serviceIds":["b"],"uses":4}],
            "internalNote":"solo martes","validityDays":180,"periodMonths":null,"active":false,
            "currency":"EUR","version":3,"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        let draft = PlanDraft::new(Some(&plan));
        assert_eq!(draft.price, "120,50");
        assert_eq!(draft.tax, "10");
        assert!(draft.per_service && !draft.active);
        let terms = draft.terms().unwrap();
        assert_eq!(terms.price_cents, 12050);
        assert_eq!(terms.lines, plan.lines);
        assert_eq!(terms.internal_note.as_deref(), Some("solo martes"));
        let body = serde_json::to_value(UpdatePlan {
            terms: &terms,
            version: 3,
        })
        .unwrap();
        assert_eq!(body["version"], 3);
        assert_eq!(body["validityDays"], 180);
        assert!(body.get("kind").is_none());
    }
}
