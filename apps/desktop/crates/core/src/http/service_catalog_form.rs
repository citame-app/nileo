use super::service_catalog::ServiceDetails;
use crate::billing::parse_reviewed_amount;
use crate::model::{CatalogPrice, ProcessingTime};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ServiceField {
    Name,
    Description,
    Category,
    Color,
    Order,
    Duration,
    Buffer,
    ProcessingStart,
    ProcessingLength,
    BookingInterval,
    Instructions,
    Price,
    Currency,
}

impl ServiceField {
    pub const COUNT: usize = 13;
    pub const ALL: [Self; Self::COUNT] = [
        Self::Name,
        Self::Description,
        Self::Category,
        Self::Color,
        Self::Order,
        Self::Duration,
        Self::Buffer,
        Self::ProcessingStart,
        Self::ProcessingLength,
        Self::BookingInterval,
        Self::Instructions,
        Self::Price,
        Self::Currency,
    ];

    pub fn index(self) -> usize {
        self as usize
    }
}

#[derive(PartialEq, Eq)]
pub struct CatalogForm {
    pub fields: [String; ServiceField::COUNT],
    pub price_type: CatalogPrice,
    /// VAT in basis points; `None` follows the salon default.
    pub tax: Option<u32>,
    /// Exemption cause of a 0 % rate (E1–E6).
    pub exemption: Option<String>,
    pub online_booking: bool,
    pub active: bool,
}

/// VeriFactu exemption causes of a 0 % line: E1 art. 20 (health, education…), E2 art. 21, E3
/// art. 22, E4 arts. 23 and 24, E5 art. 25 and E6 other causes.
pub const TAX_EXEMPTIONS: [&str; 6] = ["E1", "E2", "E3", "E4", "E5", "E6"];

/// The cause kept with a rate: only a 0 % rate carries one, and only a known cause.
pub fn exemption_for(tax: Option<u32>, exemption: Option<&str>) -> Option<String> {
    exemption
        .filter(|cause| tax == Some(0) && TAX_EXEMPTIONS.contains(cause))
        .map(str::to_owned)
}

impl From<&ServiceDetails> for CatalogForm {
    fn from(service: &ServiceDetails) -> Self {
        let duration = |value: Option<u32>| value.map(|n| n.to_string()).unwrap_or_default();
        Self {
            fields: [
                service.name.clone(),
                service.description.clone().unwrap_or_default(),
                service.category.clone().unwrap_or_default(),
                service.color.clone().unwrap_or_default(),
                service.sort_order.to_string(),
                service.duration_minutes.to_string(),
                service.buffer_minutes.to_string(),
                service
                    .processing
                    .as_ref()
                    .map(|p| p.starts_after_minutes.to_string())
                    .unwrap_or_default(),
                service
                    .processing
                    .as_ref()
                    .map(|p| p.minutes.to_string())
                    .unwrap_or_default(),
                duration(service.booking_interval_minutes),
                service.client_instructions.clone().unwrap_or_default(),
                format!(
                    "{}.{:02}",
                    service.price_cents / 100,
                    service.price_cents % 100
                ),
                service.currency.clone(),
            ],
            price_type: service.price_type,
            tax: service.tax_basis_points,
            exemption: service.tax_exemption.clone(),
            online_booking: service.online_booking,
            active: service.active,
        }
    }
}

impl CatalogForm {
    fn text(&self, field: ServiceField) -> &str {
        &self.fields[field.index()]
    }

    pub fn details(&self, saved: &ServiceDetails) -> Option<ServiceDetails> {
        use ServiceField::*;
        let original = Self::from(saved);
        let text = |field| self.text(field).trim();
        let nullable = |field, existing: &Option<String>| {
            let value = text(field);
            if self.text(field) == original.text(field) {
                existing.clone()
            } else {
                (!value.is_empty()).then(|| value.to_owned())
            }
        };
        let name = if self.text(Name) == original.text(Name) {
            saved.name.clone()
        } else {
            text(Name).to_owned()
        };
        let currency = if self.text(Currency) == original.text(Currency) {
            saved.currency.clone()
        } else {
            text(Currency).to_ascii_uppercase()
        };
        if name.is_empty() || currency.len() != 3 {
            return None;
        }
        let (start, exposure) = (text(ProcessingStart), text(ProcessingLength));
        let interval = text(BookingInterval);
        Some(ServiceDetails {
            name,
            currency,
            description: nullable(Description, &saved.description),
            category: nullable(Category, &saved.category),
            color: nullable(Color, &saved.color),
            sort_order: text(Order).parse().ok()?,
            duration_minutes: text(Duration).parse().ok()?,
            buffer_minutes: text(Buffer).parse().ok()?,
            processing: if start.is_empty() && exposure.is_empty() {
                None
            } else {
                Some(ProcessingTime {
                    starts_after_minutes: start.parse().ok()?,
                    minutes: exposure.parse().ok()?,
                })
            },
            booking_interval_minutes: if interval.is_empty() {
                None
            } else {
                Some(interval.parse().ok()?)
            },
            client_instructions: nullable(Instructions, &saved.client_instructions),
            price_type: self.price_type,
            price_cents: if !self.price_type.requires_amount() {
                0
            } else if self.text(Price) == original.text(Price) {
                saved.price_cents
            } else {
                parse_catalogue_amount(text(Price))?
            },
            tax_basis_points: self.tax,
            tax_exemption: exemption_for(self.tax, self.exemption.as_deref()),
            online_booking: self.online_booking,
            active: self.active,
        })
    }

    fn changed_group(&self, before: &Self, fields: &[ServiceField]) -> bool {
        fields
            .iter()
            .any(|field| self.text(*field) != before.text(*field))
    }

    fn pricing_edited(&self, before: &Self) -> bool {
        self.price_type != before.price_type
            || self.changed_group(before, &[ServiceField::Price, ServiceField::Currency])
    }

    fn processing_edited(&self, before: &Self) -> bool {
        self.changed_group(
            before,
            &[
                ServiceField::ProcessingStart,
                ServiceField::ProcessingLength,
            ],
        )
    }

    pub fn has_overlapping_edits(&self, before: &Self, latest: &Self) -> bool {
        (self.pricing_edited(before) && latest.pricing_edited(before))
            || (self.tax != before.tax && latest.tax != before.tax && self.tax != latest.tax)
            || (self.exemption != before.exemption
                && latest.exemption != before.exemption
                && self.exemption != latest.exemption)
            || (self.processing_edited(before) && latest.processing_edited(before))
            || ServiceField::ALL.iter().any(|&field| {
                self.text(field) != before.text(field)
                    && latest.text(field) != before.text(field)
                    && self.text(field) != latest.text(field)
            })
    }

    /// Keep edits to money and processing together. The editor explicitly chooses
    /// whether overlapping groups are kept from the draft or from Cloud.
    pub fn review(mut self, before: &Self, latest: Self, keep_draft_groups: bool) -> Self {
        use ServiceField::*;
        let price_edited =
            self.pricing_edited(before) && (keep_draft_groups || !latest.pricing_edited(before));
        let processing_edited = self.processing_edited(before)
            && (keep_draft_groups || !latest.processing_edited(before));
        for field in ServiceField::ALL {
            let keep = match field {
                Price | Currency => price_edited,
                ProcessingStart | ProcessingLength => processing_edited,
                _ => {
                    self.text(field) != before.text(field)
                        && (keep_draft_groups || latest.text(field) == before.text(field))
                }
            };
            if !keep {
                self.fields[field.index()] = latest.fields[field.index()].clone();
            }
        }
        if !price_edited {
            self.price_type = latest.price_type;
        }
        if self.tax == before.tax || (!keep_draft_groups && latest.tax != before.tax) {
            self.tax = latest.tax;
        }
        if self.exemption == before.exemption
            || (!keep_draft_groups && latest.exemption != before.exemption)
        {
            self.exemption = latest.exemption;
        }
        if self.online_booking == before.online_booking {
            self.online_booking = latest.online_booking;
        }
        if self.active == before.active {
            self.active = latest.active;
        }
        self
    }
}

fn parse_catalogue_amount(input: &str) -> Option<u32> {
    // A final separator with one or two digits is decimal. Any thousands groups must
    // have exactly three digits and use one consistent separator.
    let decimal_at = input
        .rfind(['.', ','])
        .filter(|&index| matches!(input.len() - index - 1, 1 | 2));
    let (whole, fractional) =
        decimal_at.map_or((input, ""), |index| (&input[..index], &input[index + 1..]));
    if let Some(group) = whole
        .find(['.', ','])
        .map(|index| whole.as_bytes()[index] as char)
    {
        if decimal_at.is_some_and(|index| input.as_bytes()[index] as char == group) {
            return None;
        }
        let mut groups = whole.split(group);
        let first = groups.next()?;
        if !(1..=3).contains(&first.len()) || !groups.all(|part| part.len() == 3) {
            return None;
        }
        let normalized = whole.replace(group, "");
        return parse_reviewed_amount(&format!(
            "{normalized}.{}",
            if fractional.is_empty() {
                "00"
            } else {
                fractional
            }
        ));
    }
    parse_reviewed_amount(input)
}

impl crate::model::ServiceOption {
    pub fn label_overlaps(&self, before: Option<&Self>, current: Option<&Self>) -> bool {
        matches!(
            (self, before, current),
            (Self::Variant { option_label, .. },
             Some(Self::Variant { option_label: first, .. }),
             Some(Self::Variant { option_label: latest, .. }))
                if option_label != first && latest != first && option_label != latest
        )
    }

    pub fn review_change(
        self,
        before: Option<&Self>,
        current: Option<Self>,
        keep_draft: bool,
    ) -> Option<Self> {
        match (self, before, current) {
            (
                Self::Variant { option_label, .. },
                Some(Self::Variant {
                    option_label: first,
                    ..
                }),
                Some(Self::Variant {
                    parent_service_id,
                    option_label: latest,
                }),
            ) => Some(Self::Variant {
                parent_service_id,
                option_label: if &option_label != first && (keep_draft || &latest == first) {
                    option_label
                } else {
                    latest
                },
            }),
            (
                Self::Addon {
                    allowed_service_ids,
                },
                Some(Self::Addon {
                    allowed_service_ids: first,
                }),
                Some(Self::Addon {
                    allowed_service_ids: latest,
                }),
            ) => Some(Self::Addon {
                allowed_service_ids: crate::store::ServiceAssignment::reapply(
                    first,
                    &allowed_service_ids,
                    &latest,
                ),
            }),
            (_, _, current) => current,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CatalogForm, ServiceDetails, exemption_for, parse_catalogue_amount};
    use crate::model::{CatalogPrice, ServiceOption};

    fn details(tax: Option<u32>) -> ServiceDetails {
        ServiceDetails {
            name: "Corte".into(),
            description: None,
            category: None,
            color: None,
            sort_order: 0,
            duration_minutes: 30,
            buffer_minutes: 0,
            processing: None,
            booking_interval_minutes: None,
            client_instructions: None,
            price_type: CatalogPrice::Fixed,
            price_cents: 2000,
            currency: "EUR".into(),
            tax_basis_points: tax,
            tax_exemption: None,
            online_booking: true,
            active: true,
        }
    }

    #[test]
    fn only_a_zero_rate_keeps_a_known_exemption_cause() {
        assert_eq!(exemption_for(Some(0), Some("E1")).as_deref(), Some("E1"));
        assert_eq!(exemption_for(Some(2100), Some("E1")), None);
        assert_eq!(exemption_for(None, Some("E1")), None);
        assert_eq!(exemption_for(Some(0), Some("E9")), None);
        let before = details(Some(0));
        let mut form = CatalogForm::from(&before);
        form.exemption = Some("E2".into());
        let patch = before.patch(&form.details(&before).unwrap()).unwrap();
        assert_eq!(patch.get("taxExemption"), Some(&serde_json::json!("E2")));
        form.tax = Some(1000);
        let patch = before.patch(&form.details(&before).unwrap()).unwrap();
        assert!(patch.get("taxExemption").is_none());
    }

    #[test]
    fn the_vat_rate_is_sent_only_when_changed_and_reviewed_like_other_fields() {
        let saved = details(None);
        let mut form = CatalogForm::from(&saved);
        assert!(
            saved
                .patch(&form.details(&saved).unwrap())
                .unwrap()
                .is_empty()
        );
        form.tax = Some(1000);
        let patch = saved.patch(&form.details(&saved).unwrap()).unwrap();
        assert_eq!(patch.get("taxBasisPoints"), Some(&serde_json::json!(1000)));
        let before = CatalogForm::from(&saved);
        // Cloud changed the rate while the draft left it alone: the latest one wins.
        let untouched = CatalogForm::from(&saved);
        let latest = CatalogForm::from(&details(Some(400)));
        assert_eq!(untouched.review(&before, latest, false).tax, Some(400));
        // Both changed it differently: an overlap the editor must resolve.
        let latest = CatalogForm::from(&details(Some(400)));
        assert!(form.has_overlapping_edits(&before, &latest));
        assert_eq!(form.review(&before, latest, true).tax, Some(1000));
    }

    #[test]
    fn grouped_prices_match_the_web_catalogue() {
        assert_eq!(parse_catalogue_amount("1.234,50"), Some(123450));
        assert_eq!(parse_catalogue_amount("1,234.50"), Some(123450));
        assert_eq!(parse_catalogue_amount("12.345"), Some(1234500));
        assert_eq!(parse_catalogue_amount("1,23,50"), None);
        assert_eq!(parse_catalogue_amount("2.50"), Some(250));
    }

    #[test]
    fn an_extra_draft_reapplies_local_eligibility_changes_without_replacing_the_cloud_set() {
        let extra = |ids: &[&str]| ServiceOption::Addon {
            allowed_service_ids: ids.iter().map(|id| (*id).into()).collect(),
        };
        let cloud = extra(&["keep", "remove", "cloud"]);
        let before = extra(&["keep", "remove", "remote-removal"]);
        let draft = extra(&["keep", "local", "remote-removal"]);
        assert_eq!(
            draft.review_change(Some(&before), Some(cloud), false),
            Some(extra(&["keep", "local", "cloud"]))
        );
    }
}
