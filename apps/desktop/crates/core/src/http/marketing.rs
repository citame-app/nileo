use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use url::form_urlencoded;

const PATH: &str = "/admin/marketing/campaigns";
pub const LIVE_TOPIC: &str = "marketing";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Draft,
    Scheduled,
    Active,
    Completed,
    Cancelled,
}

impl Status {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Scheduled => "scheduled",
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Email,
    Sms,
    Optimized,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    Manual,
    FirstVisit,
    Inactive,
    Birthday,
    Annual,
}

/// Preferred local delivery slot for automated and manual sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SendWindow {
    Morning,
    Afternoon,
    Evening,
}

impl SendWindow {
    pub const ALL: [Self; 3] = [Self::Morning, Self::Afternoon, Self::Evening];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    Pending,
    Processing,
    Sent,
    Skipped,
    Failed,
    Unknown,
    Cancelled,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pagination {
    pub page: u32,
    pub page_size: u32,
    pub total: u32,
}

impl Pagination {
    pub fn has_next(&self) -> bool {
        self.page.saturating_mul(self.page_size) < self.total
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct EmailLayout {
    pub heading: String,
    pub preheader: String,
    /// Omit when unchanged. Explicit null removes the saved header.
    #[serde(
        default,
        rename = "headerImage",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_header_image"
    )]
    pub header_image: Option<Option<EmailHeaderImage>>,
    pub blocks: Vec<EmailBlock>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailHeaderImage {
    pub image_base64: String,
    pub alt: String,
}

fn deserialize_header_image<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<EmailHeaderImage>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

impl std::fmt::Debug for EmailHeaderImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmailHeaderImage").finish_non_exhaustive()
    }
}

impl EmailHeaderImage {
    pub fn from_jpeg(bytes: &[u8], alt: String) -> Self {
        Self {
            image_base64: STANDARD.encode(bytes),
            alt,
        }
    }

    pub fn jpeg_bytes(&self) -> Option<Vec<u8>> {
        STANDARD.decode(&self.image_base64).ok()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EmailBlock {
    Heading {
        text: String,
    },
    Paragraph {
        text: String,
        emphasis: EmailEmphasis,
    },
    Booking {
        label: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EmailEmphasis {
    None,
    Strong,
    Italic,
}

impl EmailLayout {
    pub const BODY_LIMIT: usize = 10_000;
    pub const HEADING_LIMIT: usize = 140;
    pub const PREHEADER_LIMIT: usize = 150;
    pub const IMAGE_ALT_LIMIT: usize = 180;
    pub const BOOKING_LIMIT: usize = 80;
    pub const BLOCK_LIMIT: usize = 16;
    pub const PARAGRAPH_LINE_LIMIT: usize = 256;

    pub fn header_image(&self) -> Option<&EmailHeaderImage> {
        self.header_image.as_ref()?.as_ref()
    }

    pub fn plain_text(&self) -> String {
        [&self.heading, &self.preheader]
            .into_iter()
            .cloned()
            .chain(self.blocks.iter().map(|block| match block {
                EmailBlock::Heading { text } | EmailBlock::Paragraph { text, .. } => text.clone(),
                EmailBlock::Booking { label } => format!("{label}: {{{{booking_url}}}}"),
            }))
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    pub fn has_booking_link(&self) -> bool {
        self.heading.contains("{{booking_url}}")
            || self.blocks.iter().any(|block| match block {
                EmailBlock::Booking { .. } => true,
                EmailBlock::Heading { text } | EmailBlock::Paragraph { text, .. } => {
                    text.contains("{{booking_url}}")
                }
            })
    }

    pub fn validated_plain_text(&self) -> Option<String> {
        let fits = |text: &str, limit| text.encode_utf16().count() <= limit && !text.contains('\0');
        let line = |text: &str, limit| fits(text, limit) && !text.contains(['\r', '\n']);
        if !line(&self.heading, Self::HEADING_LIMIT)
            || !line(&self.preheader, Self::PREHEADER_LIMIT)
            || self.header_image().is_some_and(|image| {
                image.alt.trim().is_empty() || !line(&image.alt, Self::IMAGE_ALT_LIMIT)
            })
            || !(1..=Self::BLOCK_LIMIT).contains(&self.blocks.len())
            || !self.blocks.iter().all(|block| match block {
                EmailBlock::Heading { text } => !text.is_empty() && line(text, Self::HEADING_LIMIT),
                EmailBlock::Paragraph { text, .. } => {
                    !text.is_empty()
                        && fits(text, Self::BODY_LIMIT)
                        && !text.contains('\r')
                        && text.split('\n').count() <= Self::PARAGRAPH_LINE_LIMIT
                }
                EmailBlock::Booking { label } => {
                    !label.is_empty() && line(label, Self::BOOKING_LIMIT)
                }
            })
        {
            return None;
        }
        let body = self.plain_text();
        (body.encode_utf16().count() <= Self::BODY_LIMIT).then_some(body)
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Campaign {
    pub id: String,
    pub name: String,
    pub channel: Channel,
    pub trigger: Trigger,
    pub status: Status,
    pub version: u32,
    pub subject: String,
    pub email_body: String,
    pub email_layout: Option<EmailLayout>,
    pub sms_body: String,
    pub delay_minutes: u32,
    pub birthday_lead_days: u32,
    pub scheduled_for: Option<DateTime<Utc>>,
    pub audience: Audience,
    pub counts: Counts,
    #[serde(default)]
    pub selected_contacts: Vec<InvitationContact>,
    /// Yearly date rule; kept verbatim so edits never drop it.
    #[serde(default)]
    pub annual_rule: Option<serde_json::Value>,
    #[serde(default)]
    pub send_window: Option<SendWindow>,
}

#[derive(Clone, Deserialize)]
pub struct InvitationContact {
    pub id: String,
    pub name: String,
}

// Matches BOOKING_INVITATION_MAX_CONTACTS in the shared campaign contract.
pub const MAX_INVITATION_CONTACTS: usize = 100;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Audience {
    pub tags: Vec<String>,
    pub no_future_appointments: bool,
    pub inactive_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_client_ids: Option<Vec<String>>,
    /// Saved client-list filter (segment, tag, booking search); passed through unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<serde_json::Value>,
    /// Explicit selection from the client list (no 100-contact cap).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_ids: Option<Vec<String>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub name: String,
    pub channel: Channel,
    pub trigger: Trigger,
    pub subject: String,
    pub email_body: String,
    /// An omitted field preserves an existing layout. Explicit null converts it to plain text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_layout: Option<Option<Box<EmailLayout>>>,
    pub sms_body: String,
    pub delay_minutes: u32,
    pub birthday_lead_days: u32,
    pub audience: Audience,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annual_rule: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub send_window: Option<SendWindow>,
}

impl Draft {
    pub fn from_template(trigger: Trigger, name: &str, subject: &str, message: &str) -> Self {
        let inactive = trigger == Trigger::Inactive;
        Self {
            name: name.into(),
            channel: Channel::Email,
            trigger,
            subject: subject.into(),
            email_body: message.into(),
            email_layout: None,
            sms_body: message.into(),
            delay_minutes: if trigger == Trigger::FirstVisit {
                120
            } else {
                0
            },
            birthday_lead_days: 0,
            audience: Audience {
                tags: Vec::new(),
                inactive_days: inactive.then_some(60),
                no_future_appointments: inactive,
                selected_client_ids: None,
                filter: None,
                client_ids: None,
            },
            annual_rule: None,
            send_window: None,
        }
    }

    pub fn duplicate(campaign: &Campaign, copy_label: &str) -> Self {
        let mut draft = Self::from(campaign);
        let suffix = format!(" · {copy_label}");
        let mut remaining = 160usize.saturating_sub(suffix.encode_utf16().count());
        draft.name = campaign
            .name
            .chars()
            .take_while(|character| {
                let Some(next) = remaining.checked_sub(character.len_utf16()) else {
                    return false;
                };
                remaining = next;
                true
            })
            .collect();
        draft.name.push_str(&suffix);
        draft
    }
}

impl From<&Campaign> for Draft {
    fn from(campaign: &Campaign) -> Self {
        Self {
            name: campaign.name.clone(),
            channel: campaign.channel,
            trigger: campaign.trigger,
            subject: campaign.subject.clone(),
            email_body: campaign.email_body.clone(),
            email_layout: campaign
                .email_layout
                .clone()
                .map(|layout| Some(Box::new(layout))),
            sms_body: campaign.sms_body.clone(),
            delay_minutes: campaign.delay_minutes,
            birthday_lead_days: campaign.birthday_lead_days,
            audience: campaign.audience.clone(),
            annual_rule: campaign.annual_rule.clone(),
            send_window: campaign.send_window,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
pub enum DraftRevision {
    Create {
        id: String,
    },
    Edit {
        #[serde(skip)]
        id: String,
        version: u32,
    },
}

#[derive(Clone, Serialize)]
pub struct DraftWrite {
    #[serde(skip)]
    pub generation: String,
    #[serde(flatten)]
    pub revision: DraftRevision,
    #[serde(flatten)]
    pub draft: Draft,
}

#[derive(Clone, Deserialize)]
pub struct Counts {
    pub pending: u32,
    pub processing: u32,
    pub sent: u32,
    pub skipped: u32,
    pub failed: u32,
    pub unknown: u32,
    pub cancelled: u32,
}

/// Appointments booked by recipients after a delivery (last touch) and what they paid.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attribution {
    pub days: u32,
    pub sent: u32,
    pub clients: u32,
    pub appointments: u32,
    pub net_cents: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewTotals {
    pub campaigns: u32,
    pub active: u32,
    pub sent: u32,
    pub appointments: u32,
    pub net_cents: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub days: u32,
    pub totals: OverviewTotals,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateCopy {
    pub name: String,
    pub subject: String,
    pub email_body: String,
    pub sms_body: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TemplateCopies {
    pub es: TemplateCopy,
    pub en: TemplateCopy,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: String,
    pub trigger: Trigger,
    pub delay_minutes: u32,
    pub birthday_lead_days: u32,
    pub annual_rule: Option<serde_json::Value>,
    pub send_window: Option<SendWindow>,
    pub inactive_days: Option<u32>,
    pub no_future_appointments: bool,
    pub copy: TemplateCopies,
}

#[derive(Deserialize)]
struct Templates {
    templates: Vec<Template>,
}

impl Template {
    pub fn draft(&self, spanish: bool) -> Draft {
        let copy = if spanish {
            &self.copy.es
        } else {
            &self.copy.en
        };
        let mut draft =
            Draft::from_template(self.trigger, &copy.name, &copy.subject, &copy.email_body);
        draft.sms_body.clone_from(&copy.sms_body);
        draft.delay_minutes = self.delay_minutes;
        draft.birthday_lead_days = self.birthday_lead_days;
        draft.annual_rule.clone_from(&self.annual_rule);
        draft.send_window = self.send_window;
        draft.audience.inactive_days = self.inactive_days;
        draft.audience.no_future_appointments = self.no_future_appointments;
        draft
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampaignComparison {
    pub campaigns: Vec<ComparedCampaign>,
}

#[derive(Deserialize)]
pub struct ComparedCampaign {
    pub name: String,
    pub channel: Channel,
    pub status: Status,
    pub counts: Counts,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampaignPage {
    pub campaigns: Vec<Campaign>,
    pub pagination: Pagination,
    #[serde(default)]
    pub booking_invitations: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub id: String,
    pub client_name: String,
    pub channel: Channel,
    pub status: DeliveryStatus,
    pub created_at: DateTime<Utc>,
    pub sent_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
pub struct DeliveryPage {
    pub deliveries: Vec<Delivery>,
    pub pagination: Pagination,
}

#[derive(Deserialize)]
pub struct Capabilities {
    pub email: bool,
    pub sms: bool,
    pub worker: bool,
    #[serde(default, rename = "canTestEmail")]
    pub can_test_email: bool,
}

impl Capabilities {
    pub fn can_deliver(&self, channel: Channel) -> bool {
        self.worker
            && match channel {
                Channel::Email => self.email,
                Channel::Sms => self.sms,
                Channel::Optimized => self.email || self.sms,
            }
    }
}

#[derive(Clone, Copy)]
pub enum TestChannel {
    Email,
    Sms,
}

#[derive(Clone, Copy)]
pub enum TestTarget<'a> {
    Email,
    Sms {
        review_token: &'a str,
        replaces_request_id: Option<uuid::Uuid>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TestDeliveryStatus {
    Accepted,
    Pending,
    Unconfirmed,
    Rejected,
    NotRequested,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TestDeliveryMode {
    Send,
    Check,
    ReplaceUnconfirmed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestDeliveryReceipt {
    pub status: TestDeliveryStatus,
    pub request_id: uuid::Uuid,
}

#[derive(Clone, Deserialize)]
pub struct AudienceSample {
    pub name: String,
    pub channel: Channel,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub campaign_id: String,
    pub version: u32,
    pub audience_hash: String,
    pub eligible: u32,
    pub email: u32,
    pub sms: u32,
    pub excluded: u32,
    pub sample: Vec<AudienceSample>,
    pub sms_test: Option<SmsTestReview>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmsTestReview {
    pub last_four: String,
    pub message: String,
    pub review_token: String,
    pub generation: String,
}

#[derive(Clone)]
pub struct CampaignAction {
    pub campaign_id: String,
    pub generation: String,
    action: Action,
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
enum Action {
    Queue(Queue),
    Cancel(Cancel),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Queue {
    version: u32,
    audience_hash: String,
    scheduled_for: Option<DateTime<Utc>>,
}

#[derive(Clone, Serialize)]
struct Cancel {
    version: u32,
}

impl CampaignAction {
    pub fn queue(
        campaign: &Campaign,
        preview: &Preview,
        generation: String,
        scheduled_for: Option<DateTime<Utc>>,
    ) -> Option<Self> {
        if campaign.status != Status::Draft
            || preview.campaign_id != campaign.id
            || preview.version != campaign.version
            || (campaign.trigger == Trigger::Manual && preview.eligible == 0)
        {
            return None;
        }
        Some(Self {
            campaign_id: campaign.id.clone(),
            generation,
            action: Action::Queue(Queue {
                version: preview.version,
                audience_hash: preview.audience_hash.clone(),
                scheduled_for,
            }),
        })
    }

    pub fn cancel(campaign: &Campaign, generation: String) -> Option<Self> {
        matches!(campaign.status, Status::Scheduled | Status::Active).then(|| Self {
            campaign_id: campaign.id.clone(),
            generation,
            action: Action::Cancel(Cancel {
                version: campaign.version,
            }),
        })
    }

    pub fn is_cancel(&self) -> bool {
        matches!(self.action, Action::Cancel(_))
    }

    pub fn scheduled_for(&self) -> Option<DateTime<Utc>> {
        match &self.action {
            Action::Queue(queue) => queue.scheduled_for,
            Action::Cancel(_) => None,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum MutationError {
    #[error("campaign or audience changed")]
    Changed,
    #[error("campaign delivery was rejected")]
    Rejected,
    #[error(transparent)]
    Transport(#[from] TransportError),
}

impl HttpTransport {
    pub fn marketing_campaigns(
        &self,
        page: u32,
        search: &str,
        status: Option<Status>,
    ) -> Result<CampaignPage, TransportError> {
        let mut params = form_urlencoded::Serializer::new(String::new());
        params
            .append_pair("page", &page.to_string())
            .append_pair("bookingInvitations", "1")
            .append_pair("emailLayout", "1")
            .append_pair("search", search);
        if let Some(status) = status {
            params.append_pair("status", status.wire());
        }
        read_response(
            self.get(&self.agent, &format!("{PATH}?{}", params.finish()), None)?,
            false,
        )
    }

    pub fn marketing_campaign_comparison(
        &self,
        ids: &[String],
    ) -> Result<CampaignComparison, TransportError> {
        let ids = ids
            .iter()
            .map(|id| parse_id(id).map(|id| id.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut params = form_urlencoded::Serializer::new(String::new());
        params.append_pair("ids", &ids.join(","));
        read_response(
            self.get(
                &self.agent,
                &format!("{PATH}/comparison?{}", params.finish()),
                None,
            )?,
            false,
        )
    }

    pub fn marketing_attribution(&self, id: &str) -> Result<Attribution, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("{PATH}/{}/attribution", parse_id(id)?),
                None,
            )?,
            false,
        )
    }

    pub fn marketing_overview(&self) -> Result<Overview, TransportError> {
        read_response(
            self.get(&self.agent, "/admin/marketing/overview", None)?,
            false,
        )
    }

    pub fn marketing_templates(&self) -> Result<Vec<Template>, TransportError> {
        read_response::<Templates>(
            self.get(&self.agent, "/admin/marketing/templates", None)?,
            false,
        )
        .map(|page| page.templates)
    }

    pub fn marketing_campaign(&self, id: &str) -> Result<Campaign, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("{PATH}/{}?emailLayout=1&headerImages=1", parse_id(id)?),
                None,
            )?,
            false,
        )
    }

    pub fn marketing_deliveries(
        &self,
        id: &str,
        page: u32,
    ) -> Result<DeliveryPage, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("{PATH}/{}/deliveries?page={page}", parse_id(id)?),
                None,
            )?,
            false,
        )
    }

    pub fn marketing_preview(&self, id: &str) -> Result<Preview, TransportError> {
        read_response(
            self.get(
                &self.agent,
                &format!("{PATH}/{}/preview", parse_id(id)?),
                None,
            )?,
            false,
        )
    }

    pub fn marketing_capabilities(&self) -> Result<Capabilities, TransportError> {
        read_response(
            self.get(&self.agent, "/admin/marketing/capabilities", None)?,
            false,
        )
    }

    pub fn act_on_campaign(&self, action: &CampaignAction) -> Result<Campaign, MutationError> {
        let body = serde_json::to_string(&action.action)
            .map_err(|e| TransportError::BadRequest(e.to_string()))?;
        let id = parse_id(&action.campaign_id)?;
        let endpoint = if action.is_cancel() {
            "cancel"
        } else {
            "queue"
        };
        let req = self
            .agent
            .post(&format!("{}{PATH}/{id}/{endpoint}", self.base_url));
        self.send_campaign_write(req, &action.generation, body)
    }

    pub fn send_campaign_test(
        &self,
        campaign_id: &str,
        generation: &str,
        version: u32,
        request_id: uuid::Uuid,
        mode: TestDeliveryMode,
        target: TestTarget<'_>,
    ) -> Result<TestDeliveryReceipt, MutationError> {
        let id = parse_id(campaign_id)?;
        let mut body =
            serde_json::json!({ "version": version, "requestId": request_id, "mode": mode });
        let endpoint = match target {
            TestTarget::Email => "test-email",
            TestTarget::Sms {
                review_token,
                replaces_request_id,
            } => {
                body["reviewToken"] = serde_json::Value::String(review_token.to_owned());
                if let Some(previous) = replaces_request_id {
                    body["replacesRequestId"] = serde_json::json!(previous);
                }
                "test-sms"
            }
        };
        let req = self
            .agent
            .post(&format!("{}{PATH}/{id}/{endpoint}", self.base_url));
        self.send_campaign_write(req, generation, body.to_string())
    }

    pub fn save_campaign_draft(&self, write: &DraftWrite) -> Result<Campaign, MutationError> {
        let body =
            serde_json::to_string(write).map_err(|e| TransportError::BadRequest(e.to_string()))?;
        let req = match &write.revision {
            DraftRevision::Create { id } => {
                parse_id(id)?;
                self.agent.post(&format!("{}{PATH}", self.base_url))
            }
            DraftRevision::Edit { id, .. } => {
                self.agent
                    .patch(&format!("{}{PATH}/{}", self.base_url, parse_id(id)?))
            }
        };
        self.send_campaign_write(req, &write.generation, body)
    }

    fn send_campaign_write<T: DeserializeOwned>(
        &self,
        mut req: ureq::RequestBuilder<ureq::typestate::WithBody>,
        generation: &str,
        body: String,
    ) -> Result<T, MutationError> {
        for (key, value) in self.headers()? {
            req = req.header(key, value);
        }
        let response = req
            .header("x-citame-generation", generation)
            .content_type("application/json")
            .send(body)
            .map_err(|error| TransportError::Offline(error.to_string()))?;
        read_response_with(response, |status, retry_after, body| {
            let detail = serde_json::from_str::<serde_json::Value>(body).ok();
            let code = detail
                .as_ref()
                .and_then(|value| value.pointer("/error/code"))
                .and_then(serde_json::Value::as_str);
            match (status, code) {
                (409, Some("version_conflict")) => MutationError::Changed,
                (400, Some("validation_error")) | (409, Some("invalid_state")) => {
                    MutationError::Rejected
                }
                _ => review_transport_error(status, retry_after, body).into(),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_keep_yearly_rules_send_slots_and_client_list_audiences() {
        let campaign: Campaign = serde_json::from_value(serde_json::json!({
            "id": "019b0000-0000-7000-8000-000000000001", "name": "Navidad", "channel": "email",
            "trigger": "annual", "status": "draft", "version": 2, "subject": "Hola",
            "emailBody": "Texto", "emailLayout": null, "smsBody": "Texto", "delayMinutes": 0,
            "birthdayLeadDays": 0, "scheduledFor": null,
            "audience": {
                "tags": [], "noFutureAppointments": false, "inactiveDays": null,
                "filter": {"segment": "loyal"}, "clientIds": ["a", "b"]
            },
            "counts": {"pending": 0, "processing": 0, "sent": 0, "skipped": 0, "failed": 0,
                "unknown": 0, "cancelled": 0},
            "annualRule": {"kind": "date", "month": 12, "day": 1},
            "sendWindow": "evening"
        }))
        .unwrap();
        let body = serde_json::to_value(Draft::from(&campaign)).unwrap();
        assert_eq!(body["trigger"], "annual");
        assert_eq!(body["annualRule"]["month"], 12);
        assert_eq!(body["sendWindow"], "evening");
        assert_eq!(body["audience"]["filter"]["segment"], "loyal");
        assert_eq!(body["audience"]["clientIds"][1], "b");
        assert!(body["audience"].get("selectedClientIds").is_none());

        let attribution: Attribution = serde_json::from_value(serde_json::json!({
            "campaignId": campaign.id, "days": 7, "sent": 3, "clients": 1,
            "appointments": 2, "netCents": 4000
        }))
        .unwrap();
        assert_eq!((attribution.appointments, attribution.net_cents), (2, 4000));
    }
}
