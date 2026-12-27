//! Headless sync tests against the REAL API, Postgres and Valkey (no server mocks).
//!
//! They are `#[ignore]`d so a plain `cargo test` needs no infrastructure. Run them with a
//! dedicated database (see apps/desktop/README.md):
//!
//! ```text
//! SOB_TEST_API_URL=http://127.0.0.1:3055 \
//! SOB_TEST_EMAIL=owner@desktop.test SOB_TEST_PASSWORD=... \
//!   cargo test -p sob-core --test headless_sync -- --ignored --test-threads=1 --skip through_the_proxy
//! ```
//!
//! The proxy-specific tests require fixtures prepared by scripts/smoke-prod.sh.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, Duration as Span, NaiveTime, TimeZone, Utc};
use serde_json::json;
use sob_core::auth::{AuthProvider, BetterAuthSession, Credentials, SessionHandle};
use sob_core::billing::{
    CashAdjustment, CashCommand, CheckoutFinalPrice, ImportedPartialPaymentPreview,
    ImportedSettlement, PaymentAttempt, ReceiptTender,
};
use sob_core::billing::{SaleItem, WalkInSale};
use sob_core::calendar::{self, salon_tz};
use sob_core::http::{
    DatedShiftCopy, DatedShiftEdit, DatedShiftSelection, HttpTransport, spawn_stream_listener,
};
use sob_core::intake::Answer;
use sob_core::inventory::{
    ContentWriteError, LIVE_TOPIC as INVENTORY_TOPIC, LedgerKind, LedgerQuery, PackageContent,
    PendingStock, ProductQuery, StockKind, StockWriteError,
};
use sob_core::model::*;
use sob_core::ops::{self, NewAppointment, Resolution};
use sob_core::reports::ReportQuery;
use sob_core::reviews::{EmailStatus, ModerationCommand, ReviewStatus};
use sob_core::runner::{Connectivity, RunnerCore, SharedStatus, SyncRunner, Wake};
use sob_core::store::{AssignmentWork, SalonConfigurationWork, ServiceAssignment, Store};
use sob_core::sync::{self, Transport, TransportError};
use sob_core::waitlist::{
    AcceptOffer, WaitlistPage, WaitlistPolicy, WaitlistRange, WaitlistRequest, WaitlistState,
    WaitlistView,
};

#[path = "support/proxy_device.rs"]
mod proxy_device;
use proxy_device::ProxyDevice;

fn env(name: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| panic!("{name} must be set to run the headless sync tests"))
}

fn proxy_device() -> ProxyDevice {
    ProxyDevice::link(
        &env("SOB_TEST_API_URL"),
        &env("SOB_TEST_EMAIL"),
        &env("SOB_TEST_PASSWORD"),
    )
}

#[test]
#[ignore = "needs the isolated production smoke stack behind the web gateway (see README)"]
fn native_stamp_programme_shares_revision_and_card_terms_through_the_proxy() {
    use sob_core::loyalty::LIVE_TOPIC;
    use sob_core::loyalty::stamps::{
        Action, Change, Command, Issue, RewardNoticeRead, State,
        programme::{ExistingCards, Review},
    };
    use uuid::Uuid;

    let mut web = Device::sign_in();
    web.sync();
    let name = format!("Synthetic stamp account {}", Uuid::now_v7());
    let client: Uuid = ops::create_client(&mut web.store, &name, None)
        .unwrap()
        .parse()
        .unwrap();
    web.sync();
    let marker = web.store.live_view_revision(LIVE_TOPIC).unwrap();
    let device = proxy_device();
    let original = device.transport.stamp_programme().unwrap();
    let initial = original.clone();
    let mut input = Review {
        reviewed: initial,
        existing_cards: ExistingCards::Keep,
    };
    let program = &mut input.reviewed.program;
    program.card.enabled = true;
    program.card.name = "Synthetic reviewed treatment card".into();
    program.card.goal = 4;
    program.card.welcome_stamps = 1;
    program.automatic_issue = false;
    let current = device.transport.save_stamp_programme(&input).unwrap();
    let check = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let endpoint = "/admin/rewards/stamps/program";
        assert_eq!(
            web.rest_get(endpoint),
            serde_json::to_value(&current).unwrap()
        );
        assert_eq!(
            device.transport.save_stamp_programme(&input).unwrap(),
            current
        );
        assert!(matches!(
            device.transport.save_stamp_programme(&Review {
                existing_cards: ExistingCards::Void,
                ..input
            }),
            Err(TransportError::BadRequest(_))
        ));
        let card = device
            .transport
            .change_stamp_card(&Command::Issue(Issue {
                client_id: client,
                generation: current.generation.clone(),
                program_version: current.version,
                idempotency_key: Uuid::now_v7(),
                initial_stamps: 1,
                expires_at: None,
            }))
            .unwrap();

        let mut subsequent = Review {
            reviewed: current.clone(),
            existing_cards: ExistingCards::Keep,
        };
        subsequent.reviewed.program.card.goal = 5;
        let newer = device.transport.save_stamp_programme(&subsequent).unwrap();
        assert_eq!(web.rest_get(endpoint)["program"]["goal"], 5);
        let reviewed_cards = device.transport.stamp_cards(client).unwrap();
        assert_eq!(reviewed_cards.program_version, newer.version);
        assert!(reviewed_cards.can_edit);
        assert_eq!(reviewed_cards.cards[0].id, card.id);
        assert_eq!(reviewed_cards.cards[0].state, State::Active);
        assert_eq!(reviewed_cards.cards[0].program.goal, 4);
        let completed = device
            .transport
            .change_stamp_card(&Command::Change(
                card.id,
                Change {
                    generation: newer.generation.clone(),
                    idempotency_key: Uuid::now_v7(),
                    version: reviewed_cards.cards[0].version,
                    action: Action::Edit {
                        stamps: 4,
                        expires_at: None,
                        reason: "Synthetic reviewed stamp award".into(),
                    },
                },
            ))
            .unwrap();
        assert_eq!(completed.state, State::Completed);
        let inbox = device.transport.stamp_notices(1, true, false).unwrap();
        let notice = inbox
            .entries
            .iter()
            .find(|entry| entry.card_id == card.id)
            .unwrap();
        assert_eq!(notice.client_id, Some(client));
        assert_eq!(notice.card_name, "Synthetic reviewed treatment card");
        assert_eq!(
            web.rest_get("/admin/rewards/stamps/notices?unread=true")["entries"][0]["cardId"],
            serde_json::json!(card.id)
        );
        let acknowledgment = RewardNoticeRead {
            card_id: notice.card_id,
            revision: notice.revision,
            generation: inbox.generation,
        };
        device.transport.read_stamp_notice(&acknowledgment).unwrap();
        device.transport.read_stamp_notice(&acknowledgment).unwrap();
        assert!(
            !device
                .transport
                .stamp_notices(1, true, false)
                .unwrap()
                .entries
                .iter()
                .any(|entry| entry.card_id == card.id)
        );
        assert!(
            !web.rest_get("/admin/rewards/stamps/notices?unread=true")["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["cardId"] == serde_json::json!(card.id))
        );

        use sob_core::loyalty::stamps::bulk::Scope;
        let reviewed = device
            .transport
            .review_stamp_batch(Scope::Completed)
            .unwrap();
        assert_eq!(
            reviewed.total, 1,
            "only the synthetic card should match this isolated stack"
        );
        let request = reviewed
            .prepare("Synthetic reviewed bulk annulment")
            .unwrap();
        let receipt = device.transport.void_stamp_batch(&request).unwrap();
        assert_eq!(receipt.total, 1);
        assert_eq!(
            device
                .transport
                .void_stamp_batch(&request)
                .unwrap()
                .voided_at,
            receipt.voided_at
        );
        assert_eq!(
            device.transport.stamp_cards(client).unwrap().cards[0].state,
            State::Void
        );
        assert_eq!(
            web.rest_get("/admin/rewards/stamps/bulk/preview?scope=completed")["total"],
            0
        );
        web.sync();
        assert!(web.store.live_view_revision(LIVE_TOPIC).unwrap() > marker);
    }));
    let latest = device.transport.stamp_programme().unwrap();
    device
        .transport
        .save_stamp_programme(&Review {
            reviewed: sob_core::loyalty::stamps::programme::Programme {
                program: original.program,
                ..latest
            },
            existing_cards: ExistingCards::Keep,
        })
        .unwrap();
    if let Err(error) = check {
        std::panic::resume_unwind(error);
    }
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_loyalty_reviews_adjustments_and_checkout_rewards_through_the_proxy() {
    use sob_core::loyalty::checkout::{Application, Choice, ReturnPoints, RewardError};
    use sob_core::loyalty::{LIVE_TOPIC, Policy};
    let mut web = Device::sign_in();
    web.sync();
    let name = format!("Synthetic loyalty {}", uuid::Uuid::now_v7());
    let client = ops::create_client(&mut web.store, &name, None).unwrap();
    web.sync();
    let id = client.parse().unwrap();
    let device = proxy_device();
    let statement = device.transport.loyalty_statement(id, 1).unwrap();
    assert_eq!(statement.available_points, 0);
    assert!(statement.can_adjust);
    assert_eq!(
        statement.generation,
        web.store.verified_reviewed_generation().ok()
    );
    let request = sob_core::loyalty::Adjustment::prepare(
        id,
        "old-history".into(),
        "25",
        "Synthetic desk adjustment",
    )
    .unwrap();
    assert!(matches!(
        device.transport.adjust_loyalty(&request),
        Err(TransportError::ReplicaGenerationChanged)
    ));
    let choices = device.transport.find_loyalty_clients(&name).unwrap();
    assert_eq!(choices.first().unwrap().id, id);

    let path = "/admin/rewards/policy";
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let url = format!("{}{prefix}{path}", web.base);
    let cookie = web.cookie.clone();
    let put_policy = |policy: &Policy| -> Policy {
        let mut response = ureq::put(&url)
            .header("Cookie", &cookie)
            .content_type("application/json")
            .send(serde_json::to_string(policy).unwrap())
            .unwrap();
        serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap()
    };
    let prior_marker = web.store.live_view_revision(LIVE_TOPIC).unwrap();
    let reviewed = device.transport.loyalty_policy().unwrap();
    assert_eq!(
        Some(reviewed.generation.as_str()),
        statement.generation.as_deref()
    );
    let mut changed = reviewed.policy.clone();
    changed.enabled = true;
    changed.redeem_value_cents = 1;
    changed.maximum_discount_basis_points = 10_000;
    assert!(matches!(
        device
            .transport
            .save_loyalty_policy("old-history", &changed),
        Err(TransportError::ReplicaGenerationChanged)
    ));
    let enabled = device
        .transport
        .save_loyalty_policy(&reviewed.generation, &changed)
        .unwrap();
    let adjusted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        assert_eq!(enabled.policy.version, changed.version + 1);
        let exact_retry = device
            .transport
            .save_loyalty_policy(&reviewed.generation, &changed)
            .unwrap();
        assert_eq!(exact_retry.policy.version, enabled.policy.version);
        assert_eq!(web.rest_get(path)["enabled"], true);
        web.sync();
        assert!(web.store.live_view_revision(LIVE_TOPIC).unwrap() > prior_marker);

        let current = statement.generation.unwrap();
        let request =
            sob_core::loyalty::Adjustment::prepare(id, current, "25", "Synthetic desk adjustment")
                .unwrap();
        let first = device.transport.adjust_loyalty(&request).unwrap();
        let replay = device.transport.adjust_loyalty(&request).unwrap();
        assert_eq!(first.id, replay.id);
        let after = device.transport.loyalty_statement(id, 1).unwrap();
        assert_eq!(after.available_points, 25);
        assert_eq!(after.movements.len(), 1);
        assert_eq!(after.movements[0].id, first.id);

        let catalogue = catalog(&web);
        let create_receipt = |cents| {
            let receipt = web.rest_post(
                "/admin/commerce/checkouts",
                json!({
                    "clientId": id,
                    "staffId": catalogue.staff,
                    "idempotencyKey": uuid::Uuid::now_v7(),
                    "lines": [{
                        "kind": "custom", "description": "Synthetic reviewed reward",
                        "quantity": 1, "unitAmountCents": cents
                    }]
                }),
            );
            let receipt: sob_core::billing::AppointmentCheckout =
                serde_json::from_value(receipt).unwrap();
            receipt
        };
        let receipt = create_receipt(25);
        let choice = Choice::points("25").unwrap();
        let quote = device
            .transport
            .quote_checkout_reward(&receipt, &choice)
            .unwrap();
        assert_eq!(quote.discount_cents, 25);
        let application = Application::reviewed(choice, &quote, receipt.total_cents).unwrap();
        assert!(matches!(
            device
                .transport
                .apply_checkout_reward(&receipt, &application, "old-history"),
            Err(RewardError::Transport(
                TransportError::ReplicaGenerationChanged
            ))
        ));
        for _ in 0..2 {
            let paid = device
                .transport
                .apply_checkout_reward(&receipt, &application, &reviewed.generation)
                .unwrap();
            assert_eq!(paid.status, "paid");
            assert_eq!(paid.paid_cents, 0);
            assert_eq!(paid.total_cents, 0);
            assert!(paid.can_return_points());
        }
        let request = ReturnPoints::reviewed("Synthetic return paid only in points").unwrap();
        for _ in 0..2 {
            let returned = device
                .transport
                .return_checkout_points(&receipt, &request, &reviewed.generation)
                .unwrap();
            assert_eq!(returned.status, "refunded");
            assert_eq!(returned.refunded_cents, 0);
            assert_eq!(returned.reward.unwrap().returned_points, 25);
        }
        assert_eq!(
            device
                .transport
                .loyalty_statement(id, 1)
                .unwrap()
                .available_points,
            25
        );

        let code = format!(
            "TEST-{}",
            uuid::Uuid::now_v7().simple().to_string()[20..].to_uppercase()
        );
        let promotion = web.rest_post(
            "/admin/rewards/promotions",
            json!({
                "code": code, "name": "Synthetic checkout promotion", "kind": "fixed", "value": 500
            }),
        );
        let sale = create_receipt(2_000);
        let choice = Choice::promotion(&code).unwrap();
        let quote = device
            .transport
            .quote_checkout_reward(&sale, &choice)
            .unwrap();
        assert_eq!(quote.new_total_cents, 1_500);
        let application = Application::reviewed(choice.clone(), &quote, sale.total_cents).unwrap();
        let path = format!(
            "/admin/rewards/promotions/{}",
            promotion["id"].as_str().unwrap()
        );
        ureq::put(&format!("{}{prefix}{path}", web.base))
            .header("Cookie", &web.cookie)
            .content_type("application/json")
            .send(json!({
                "code": code, "name": "Synthetic checkout promotion", "kind": "fixed", "value": 600,
                "version": promotion["version"]
            }).to_string())
            .unwrap();
        assert!(matches!(
            device
                .transport
                .apply_checkout_reward(&sale, &application, &reviewed.generation),
            Err(RewardError::Conflict)
        ));
        let quote = device
            .transport
            .quote_checkout_reward(&sale, &choice)
            .unwrap();
        let application = Application::reviewed(choice, &quote, sale.total_cents).unwrap();
        let applied = device
            .transport
            .apply_checkout_reward(&sale, &application, &reviewed.generation)
            .unwrap();
        assert_eq!(applied.collectible_cents(), 1_400);
        assert_eq!(applied.reward.unwrap().code.as_deref(), Some(code.as_str()));
    }));
    let mut restore = reviewed.policy;
    restore.version = enabled.policy.version;
    let restored = put_policy(&restore);
    if let Err(panic) = adjusted {
        std::panic::resume_unwind(panic);
    }
    let current = device.transport.loyalty_policy().unwrap();
    assert_eq!(current.policy.version, restored.version);
    assert_eq!(current.policy.enabled, restored.enabled);
    assert!(matches!(
        device
            .transport
            .save_loyalty_policy(&reviewed.generation, &changed),
        Err(TransportError::BadRequest(_))
    ));
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn desktop_opens_cloud_management_with_the_linked_users_web_session_through_the_proxy() {
    use sob_core::auth::BrowserWorkspace;
    let device = proxy_device();
    let workspaces = device.transport.browser_workspaces().unwrap();
    assert!(
        workspaces
            .iter()
            .any(|area| matches!(area, BrowserWorkspace::Settings))
    );
    device.assert_browser_workspace();
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_manages_timed_promotions_through_the_proxy() {
    use sob_core::promotions::{
        Discount, Eligible, LIVE_TOPIC, PromotionWriteError, SavePromotion, Terms, Timing,
    };
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let device = proxy_device();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let code = format!("DESK-{}", &uuid::Uuid::now_v7().simple().to_string()[16..]);
    let mut save = SavePromotion {
        revision: None,
        generation: "old-replica".into(),
        terms: Terms {
            code: code.to_uppercase(),
            name: "Synthetic weekday promotion".into(),
            kind: Discount::Percent,
            value: 1500,
            minimum_spend_cents: 2000,
            maximum_discount_cents: Some(5000),
            usage_limit: Some(10),
            per_client_limit: Some(1),
            starts_at: None,
            ends_at: None,
            eligible_kinds: vec![Eligible::Service],
            service_ids: vec![catalog.haircut.parse().unwrap()],
            active: true,
            show_online: None,
            timing: Some(Timing {
                weekdays: vec![1, 3],
                start_minute: 16 * 60,
                end_minute: 1440,
                last_minute_hours: Some(24),
                windows: None,
            }),
        },
    };
    assert!(matches!(
        device.transport.save_promotion(&save),
        Err(PromotionWriteError::Transport(
            TransportError::ReplicaGenerationChanged
        ))
    ));
    save.generation = generation;
    let previous = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let created = device.transport.save_promotion(&save).unwrap();
    browser.sync();
    let published = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    assert!(published > previous);
    assert_eq!(created.terms, save.terms);
    assert_eq!(
        device.transport.save_promotion(&save).unwrap().id,
        created.id
    );
    save.revision = Some((created.id, created.version));
    save.terms.active = false;
    let edited = device.transport.save_promotion(&save).unwrap();
    assert_eq!(edited.version, created.version + 1);
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > published);
    assert_eq!(
        device.transport.save_promotion(&save).unwrap().version,
        edited.version
    );
    save.terms.active = true;
    assert!(matches!(
        device.transport.save_promotion(&save),
        Err(PromotionWriteError::Conflict)
    ));
    let result = device.transport.promotions(1, &code).unwrap();
    assert_eq!(result.promotions.len(), 1);
    assert!(!result.promotions[0].terms.active);
    assert_eq!(result.promotions[0].used_count, 0);
}

#[test]
#[ignore = "needs the public web gateway and the synthetic catalogue from smoke-prod.sh"]
fn native_booking_links_use_public_catalogue_through_the_proxy() {
    use sob_core::booking_links::{Selection, qr_png};
    let device = proxy_device();
    let catalog = device.transport.public_booking_catalog().unwrap();
    assert!(!catalog.salon_name.is_empty());
    let mut selection = Selection::default();
    let service = catalog
        .services
        .iter()
        .find(|service| !service.is_extra())
        .unwrap();
    assert!(selection.toggle(&catalog, service.id, None));
    let professional = selection.eligible(&catalog).next().unwrap().id;
    selection.staff = Some(professional);
    let origin = env("SOB_TEST_API_URL");
    let links = selection.links(&origin, &catalog).unwrap();
    assert_eq!(links.book.path(), "/book");
    assert_eq!(links.widget.path(), "/widget");
    let query = links
        .book
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(query.get("services").unwrap(), &service.id.to_string());
    assert_eq!(query.len(), 2);
    assert!(qr_png(&links.book).unwrap().starts_with(b"\x89PNG"));
}

#[test]
#[ignore = "needs the synthetic account and production proxy seeded by smoke-prod.sh"]
fn native_unlinked_account_review_through_the_proxy() {
    use sob_core::http::AccountRole;
    let device = proxy_device();
    let mut web = Device::sign_in();
    web.sync();
    let before = web.store.staff_directory_revision().unwrap();
    let email = env("SOB_TEST_UNLINKED_ACCOUNT_EMAIL");
    let review = device
        .transport
        .lookup_unlinked_account(&email.to_uppercase())
        .unwrap();
    assert_eq!(review.email, email);
    assert_eq!(review.role, AccountRole::Client);
    assert!(review.email_verified);
    let receipt = device
        .transport
        .change_unlinked_role(&review, AccountRole::Staff)
        .unwrap();
    assert!(receipt.client_id.is_some());
    let staff_id = receipt.staff_id.as_deref().unwrap();
    web.sync();
    assert!(web.store.staff_directory_revision().unwrap() > before);
    assert!(
        web.store
            .staff_including_inactive()
            .unwrap()
            .iter()
            .any(|staff| staff.id == staff_id
                && staff.active
                && staff.user_id.as_deref() == Some(review.user_id.as_str()))
    );
    assert!(device.transport.lookup_unlinked_account(&email).is_err());
    assert!(
        device
            .transport
            .change_unlinked_role(&review, AccountRole::Owner)
            .is_err()
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_team_access_uses_reviewed_permissions_through_the_proxy() {
    use sob_core::http::{AccessPreset, AccountRole, StaffAccountError};

    let device = proxy_device();
    let mut web = Device::sign_in();
    web.sync();
    let before_notice = web.store.staff_directory_revision().unwrap();
    let generation = web.store.refresh_reviewed_generation().unwrap();
    let name = "Synthetic access review staff";
    let display_name = "Synthetic access calendar";
    let email = format!("access-{}@example.test", uuid::Uuid::now_v7());
    let password = env("SOB_TEST_PASSWORD");
    assert_eq!(
        device.transport.create_staff_account(
            "history-before-current-database",
            name,
            Some(display_name),
            &email,
            Some(&password),
        ),
        Err(StaffAccountError::Transport(
            TransportError::ReplicaGenerationChanged
        )),
    );
    let created = device
        .transport
        .create_staff_account(
            &generation,
            name,
            Some(display_name),
            &email,
            Some(&password),
        )
        .unwrap();
    let id = created.access.staff_id.as_str();
    web.sync();
    assert!(web.store.staff_directory_revision().unwrap() > before_notice);
    assert!(
        web.store
            .staff_including_inactive()
            .unwrap()
            .iter()
            .any(|staff| staff.id == id && staff.display_name == display_name && staff.active)
    );
    let before_notice = web.store.staff_directory_revision().unwrap();
    let reviewed = device.transport.staff_access(id).unwrap();
    assert_eq!(reviewed, created);
    assert!(reviewed.access.editable());
    let saved = device
        .transport
        .save_staff_access(&reviewed, AccessPreset::Receptionist)
        .unwrap();
    assert_eq!(saved.access.version, reviewed.access.version + 1);
    let path = format!("/admin/staff/{id}/access/reviewed");
    assert_eq!(web.rest_get(&path)["access"]["preset"], "receptionist");
    assert!(
        device
            .transport
            .save_staff_access(&reviewed, AccessPreset::Manager)
            .is_err()
    );
    web.sync();
    assert!(web.store.staff_directory_revision().unwrap() > before_notice);

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!("{}{prefix}{path}", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(
            json!({
                "generation": saved.generation,
                "accountId": saved.account_id,
                "version": saved.access.version,
                "preset": "restricted",
            })
            .to_string(),
        )
        .unwrap();
    assert!(
        device
            .transport
            .save_staff_access(&saved, AccessPreset::Manager)
            .is_err()
    );
    let current = device.transport.staff_access(id).unwrap();
    assert_eq!(current.access.preset, AccessPreset::Restricted);
    assert!(
        device
            .transport
            .change_staff_role(&saved, AccountRole::Client)
            .is_err()
    );
    let demoted = device
        .transport
        .change_staff_role(&current, AccountRole::Client)
        .unwrap();
    assert_eq!(web.rest_get(&path)["access"]["accountRole"], "client");
    web.sync();
    assert!(
        web.store
            .staff_including_inactive()
            .unwrap()
            .iter()
            .any(|staff| staff.id == id && !staff.active)
    );
    let restored = device
        .transport
        .change_staff_role(&demoted, AccountRole::Staff)
        .unwrap();
    assert_eq!(restored.access.preset, AccessPreset::Restricted);
    assert_eq!(web.rest_get(&path)["access"]["accountRole"], "staff");
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_resource_pool_creation_and_edits_resume_through_the_proxy() {
    use sob_core::resource_pools::{PendingPool, PoolDraft, ResourceKind};
    let device = proxy_device();
    let web = Device::sign_in();
    let service = web.rest_post(
        "/admin/services",
        json!({
            "name":"Synthetic existing resource catalogue","durationMinutes":30,"priceCents":2500
        }),
    );
    let service_id = service["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("resource-pools.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let revision = store.resource_catalogue_revision().unwrap();
    let requirements = device.transport.service_resources(service_id).unwrap();
    store
        .remember_service_resources(&requirements, revision)
        .unwrap();
    let initial = store.managed_resource_pools().unwrap().unwrap();
    let id = uuid::Uuid::now_v7().to_string();
    let created = PoolDraft {
        name: "Synthetic native equipment".into(),
        kind: ResourceKind::Equipment,
        capacity: 2,
        active: true,
        weekly_hours: Some(None),
    };
    assert!(
        store
            .queue_resource_pool(&initial.generation, &id, None, created.clone(), None)
            .unwrap()
    );
    drop(store);

    let mut store = Store::open(&path).unwrap();
    let pending = store.pending_resource_pools().unwrap();
    assert_eq!(pending[0].edit.proposed, created);
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.pending_resource_pools().unwrap().is_empty());
    let confirmed = store.managed_resource_pools().unwrap().unwrap();
    let original = confirmed.pools.iter().find(|pool| pool.id == id).unwrap();
    assert_eq!(original.version, 1);
    assert_eq!(original.settings, created);
    let offline_requirements = store
        .reviewed_service_resources(service_id)
        .unwrap()
        .unwrap();
    assert!(
        offline_requirements
            .resources
            .iter()
            .any(|pool| pool.id == id)
    );

    let mut local = original.settings.clone();
    local.name = "Synthetic renamed equipment".into();
    assert!(
        store
            .queue_resource_pool(
                &confirmed.generation,
                &id,
                Some(original),
                local.clone(),
                None
            )
            .unwrap()
    );
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!("{}{prefix}/admin/resources/{id}", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(
            json!({"name":created.name,"kind":"equipment","active":true,"capacity":3,"version":1})
                .to_string(),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let edit = store.conflicts().unwrap().pop().unwrap();
    assert_eq!(edit.reason, "conflict");
    let rejected: PendingPool = serde_json::from_value(edit.payload).unwrap();
    let latest = store.managed_resource_pools().unwrap().unwrap();
    let current = latest.pools.iter().find(|pool| pool.id == id).unwrap();
    assert_eq!(current.settings.capacity, 3);
    let reviewed = rejected
        .proposed
        .rebase(&rejected.reviewed.unwrap(), &current.settings, true);
    assert!(
        store
            .queue_resource_pool(
                &latest.generation,
                &id,
                Some(current),
                reviewed,
                Some(&edit.mutation_id)
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let saved = store.managed_resource_pools().unwrap().unwrap();
    let resource = saved.pools.iter().find(|pool| pool.id == id).unwrap();
    assert_eq!(resource.version, 3);
    assert_eq!(resource.settings.name, local.name);
    assert_eq!(resource.settings.capacity, 3);
    assert!(store.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_combinations_resume_after_restart_and_preserve_cloud_order() {
    use sob_core::combinations::{CombinationDraft, FixedCombinationTerms, PendingCombination};

    let device = proxy_device();
    let web = Device::sign_in();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("combinations.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let staff = store.staff().unwrap().remove(0).id;
    let service_ids: Vec<_> = [
        "First combination treatment",
        "Second combination treatment",
    ]
    .into_iter()
    .map(|name| {
        web.rest_post(
            "/admin/services",
            json!({
                "name":name,"durationMinutes":30,"priceCents":2500,"currency":"EUR","staffIds":[staff],
            }),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned()
    })
    .collect();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let initial = store.managed_combinations().unwrap().unwrap();
    let id = uuid::Uuid::now_v7().to_string();
    let original = CombinationDraft {
        name: "Offline combination".into(),
        description: Some("Line one\n\nLine three".into()),
        service_ids,
        active: true,
        fixed_terms: None,
    };
    assert!(
        store
            .queue_combination(
                &initial.generation,
                &id,
                None,
                CombinationDraft {
                    name: "First offline draft".into(),
                    ..original.clone()
                },
                None,
                None,
            )
            .unwrap()
    );
    let first = store.pending_combinations().unwrap().remove(0);
    assert!(!first.submitted);
    assert!(
        store
            .queue_combination(
                &initial.generation,
                &id,
                None,
                original.clone(),
                Some(&first.mutation_id),
                None,
            )
            .unwrap()
    );
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        store.pending_combinations().unwrap()[0].edit.proposed,
        original
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.pending_combinations().unwrap().is_empty());
    let confirmed = store.managed_combinations().unwrap().unwrap();
    let saved = confirmed
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(saved.draft, original);
    let proposed = CombinationDraft {
        name: "Offline name update".into(),
        ..original.clone()
    };
    assert!(
        store
            .queue_combination(
                &confirmed.generation,
                &id,
                Some(saved.version),
                proposed.clone(),
                None,
                None
            )
            .unwrap()
    );
    let mut cloud_order = original.service_ids.clone();
    cloud_order.reverse();
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!(
        "{}{prefix}/admin/services/combinations/{id}",
        web.base
    ))
    .header("Cookie", &web.cookie)
    .header("Origin", &web.base)
    .content_type("application/json")
    .send(
        json!({
            "name":original.name,"description":original.description,"serviceIds":cloud_order,
            "active":false,"version":saved.version,
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store.conflicts().unwrap().pop().unwrap();
    let edit: PendingCombination = serde_json::from_value(conflict.payload).unwrap();
    let latest = store.managed_combinations().unwrap().unwrap();
    let current = latest.combinations.iter().find(|row| row.id == id).unwrap();
    assert_eq!(current.draft.service_ids, cloud_order);
    assert!(!current.draft.active);
    let reviewed = edit
        .proposed
        .rebase(&edit.reviewed.unwrap(), &current.draft, true);
    assert!(
        store
            .queue_combination(
                &latest.generation,
                &id,
                Some(current.version),
                reviewed,
                None,
                Some(&conflict.mutation_id)
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let published = web.rest_get("/admin/services/combinations");
    let row = published["combinations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap();
    assert_eq!(row["name"], proposed.name);
    assert_eq!(row["serviceIds"], json!(cloud_order));
    assert_eq!(row["active"], false);
    assert!(store.conflicts().unwrap().is_empty());

    let catalogue = store.managed_combinations().unwrap().unwrap();
    let previous = catalogue
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    let fixed = CombinationDraft {
        active: true,
        fixed_terms: Some(FixedCombinationTerms {
            prices_cents: vec![1735, 1265],
            staff_ids: vec![staff],
            online_booking: Some(false),
        }),
        ..previous.draft.clone()
    };
    assert!(
        store
            .queue_combination(
                &catalogue.generation,
                &id,
                Some(previous.version),
                fixed.clone(),
                None,
                None
            )
            .unwrap()
    );
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        store.pending_combinations().unwrap()[0].edit.proposed,
        fixed
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let catalogue = store.managed_combinations().unwrap().unwrap();
    let previous = catalogue
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(previous.draft, fixed);
    assert!(previous.bookable);
    let mut legacy = CombinationDraft {
        fixed_terms: None,
        ..fixed.clone()
    };
    let reviewed = legacy.clone();
    legacy.name = "Legacy offline name".into();
    legacy.service_ids.reverse();
    let pending = PendingCombination {
        id: id.clone(),
        version: Some(previous.version),
        proposed: legacy,
        reviewed: Some(reviewed),
    };
    let outdated = store
        .enqueue(
            "combination.update",
            &id,
            serde_json::to_value(&pending).unwrap(),
        )
        .unwrap();
    let reviewed_proposal = pending.restore_reviewed_terms(&previous.draft).unwrap();
    assert_eq!(reviewed_proposal.fixed_terms, previous.draft.fixed_terms);
    assert!(matches!(
        store.queue_combination(
            &catalogue.generation,
            &id,
            Some(previous.version),
            pending.proposed.clone(),
            Some(&outdated.mutation_id),
            None,
        ),
        Err(sob_core::error::CoreError::CombinationPricingNeedsReview)
    ));
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    assert_eq!(
        store
            .conflict(&outdated.mutation_id)
            .unwrap()
            .unwrap()
            .reason,
        "conflict"
    );
    let fixed = pending
        .proposed
        .rebase(pending.reviewed.as_ref().unwrap(), &previous.draft, true);
    assert_eq!(fixed.service_ids, previous.draft.service_ids);
    assert_eq!(fixed.fixed_terms, previous.draft.fixed_terms);
    assert_eq!(fixed.name, "Legacy offline name");
    assert!(
        store
            .queue_combination(
                &catalogue.generation,
                &id,
                Some(previous.version),
                fixed.clone(),
                None,
                Some(&outdated.mutation_id)
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let catalogue = store.managed_combinations().unwrap().unwrap();
    let previous = catalogue
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(previous.draft, fixed);
    let fixed_archived = CombinationDraft {
        active: false,
        ..fixed
    };
    assert!(
        store
            .queue_combination(
                &catalogue.generation,
                &id,
                Some(previous.version),
                fixed_archived.clone(),
                None,
                None
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let catalogue = store.managed_combinations().unwrap().unwrap();
    let previous = catalogue
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(previous.draft, fixed_archived);
    let without_fixed_terms = CombinationDraft {
        fixed_terms: None,
        ..fixed_archived
    };
    assert!(
        store
            .queue_combination(
                &catalogue.generation,
                &id,
                Some(previous.version),
                without_fixed_terms.clone(),
                None,
                None
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let catalogue = store.managed_combinations().unwrap().unwrap();
    let previous = catalogue
        .combinations
        .iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(previous.draft, without_fixed_terms);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_fixed_combination_books_offline_and_online_with_the_same_review() {
    use sob_core::booking::BookingTerms;
    use sob_core::intake::IntakeSelection;

    let device = proxy_device();
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let client = ops::create_client(&mut browser.store, "Combination rehearsal", None).unwrap();
    browser.sync();
    let services = ["First fixed session", "Second fixed session"].map(|name| {
        browser.rest_post(
            "/admin/services",
            json!({
                "name": name, "durationMinutes": 30, "priceCents": 3500,
                "currency": "EUR", "staffIds": [catalog.other_staff]
            }),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    let combination = browser.rest_post(
        "/admin/services/combinations",
        json!({
            "idempotencyKey": uuid::Uuid::now_v7(), "name": "Centre-only treatment sequence",
            "description": null, "serviceIds": services, "active": true,
            "fixedTerms": {
                "pricesCents": [1790, 1210], "staffIds": [catalog.staff], "onlineBooking": false
            }
        }),
    );
    let combination_id = combination["id"].as_str().unwrap();
    browser.sync();
    let starts = free_slot(&browser, &catalog.staff);
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("offline-combinations.sqlite");
    let mut store = Store::open(&file).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let offer = store
        .booking_combinations()
        .unwrap()
        .unwrap()
        .combinations
        .into_iter()
        .find(|row| row.id == combination_id)
        .unwrap();
    let review = offer.booking_review(&store.services().unwrap()).unwrap();
    let booking = |starts_at| NewAppointment {
        last_service_minutes: None,
        overbook: false,
        staff_id: catalog.staff.clone(),
        service_ids: services.to_vec(),
        starts_at,
        client_id: client.clone(),
        notes: None,
        override_notice: false,
        client_message: None,
    };
    let terms =
        BookingTerms::prepare_reviewed(&store, booking(starts), None, Some(&review)).unwrap();
    let timezone = salon_tz(&store).unwrap();
    let availability = device
        .transport
        .combination_slots(
            combination_id,
            &catalog.staff,
            starts.with_timezone(&timezone).date_naive(),
            &services,
        )
        .unwrap();
    assert!(availability.contains(&starts));
    store
        .set_meta("calendar_scope", &catalog.other_staff)
        .unwrap();
    assert!(matches!(
        BookingTerms::prepare_reviewed(&store, booking(starts), None, Some(&review)),
        Err(sob_core::error::CoreError::AppointmentScopeDenied)
    ));
    assert!(store.outbox(1).unwrap().is_empty());
    store.set_meta("calendar_scope", "all").unwrap();
    let quote = device.transport.booking_peak_price(&terms).unwrap();
    assert!(terms.matches_price_quote(&quote));
    assert_eq!(quote.combination, Some(review.clone()));
    let id =
        ops::create_combination_appointment(&mut store, booking(starts), None, &review).unwrap();
    drop(store);
    let mut store = Store::open(&file).unwrap();
    let check = |appointment: Appointment, time| {
        assert_eq!(appointment.staff_id, catalog.staff);
        assert_eq!(appointment.combination_id.as_deref(), Some(combination_id));
        assert_eq!(
            appointment.combination_staff_ids,
            Some(vec![catalog.staff.clone()])
        );
        assert_eq!(appointment.starts_at, time);
        assert_eq!(
            appointment
                .services
                .iter()
                .map(|service| service.price_cents)
                .collect::<Vec<_>>(),
            [1790, 1210]
        );
    };
    check(
        calendar::effective_appointment(&store, &id)
            .unwrap()
            .unwrap(),
        starts,
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    browser.sync();
    check(store.appointment(&id).unwrap().unwrap(), starts);
    let cursor = store.cursor().unwrap();
    let legacy = rusqlite::Connection::open(&file).unwrap();
    legacy.execute("UPDATE appointment SET json = json_remove(json, '$.combinationId', '$.combinationStaffIds') WHERE id = ?1", [&id]).unwrap();
    legacy
        .execute(
            "DELETE FROM meta WHERE key = 'booked_combination_terms_generation'",
            [],
        )
        .unwrap();
    drop(legacy);
    assert!(store.booking_combinations().unwrap().is_some());
    assert!(
        store
            .appointment(&id)
            .unwrap()
            .unwrap()
            .combination_id
            .is_none()
    );
    sync::pull_all(&mut store, &*device.transport).unwrap();
    assert_eq!(store.cursor().unwrap(), cursor);
    check(store.appointment(&id).unwrap().unwrap(), starts);

    let online_start = free_slot(&browser, &catalog.staff);
    let online =
        BookingTerms::prepare_reviewed(&store, booking(online_start), None, Some(&review)).unwrap();
    let intake = device
        .transport
        .direct_booking_requirements(&online)
        .unwrap();
    assert!(intake.forms.is_empty());
    let receipt = device
        .transport
        .create_reviewed_booking(&online.reviewed(intake.review_hash, IntakeSelection::default()))
        .unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    check(
        store.appointment(&receipt.id).unwrap().unwrap(),
        online_start,
    );

    let view = store.managed_combinations().unwrap().unwrap();
    let mut archived = offer.draft;
    archived.active = false;
    store
        .queue_combination(
            &view.generation,
            combination_id,
            Some(offer.version),
            archived,
            None,
            None,
        )
        .unwrap();
    assert!(matches!(
        ops::create_combination_appointment(&mut store, booking(online_start), None, &review),
        Err(sob_core::error::CoreError::CatalogueEditPending)
    ));
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(
        store
            .booking_combinations()
            .unwrap()
            .unwrap()
            .combinations
            .iter()
            .all(|row| row.id != combination_id)
    );
    assert!(matches!(
        ops::create_combination_appointment(&mut store, booking(online_start), None, &review),
        Err(sob_core::error::CoreError::CombinationBookingChanged)
    ));
    browser.sync();
    let moved_to = free_slot(&browser, &catalog.staff);
    assert!(
        ops::reschedule_appointment(&mut store, &id, Some(moved_to), Some(&catalog.other_staff))
            .is_err()
    );
    ops::reschedule_appointment(&mut store, &id, Some(moved_to), None).unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    check(store.appointment(&id).unwrap().unwrap(), moved_to);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_resource_requirements_reopen_and_rebase_through_the_proxy() {
    use sob_core::service_resources::{
        LIVE_TOPIC, PendingServiceResources, ResourceDraft, SelectionMode,
    };
    let device = proxy_device();
    let web = Device::sign_in();
    let pool = |name| {
        web.rest_post(
            "/admin/resources",
            json!({
                "name":name,"kind":"room","capacity":2,"idempotencyKey":uuid::Uuid::now_v7()
            }),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let local_room = pool("Synthetic Desktop resource requirement");
    let cloud_room = pool("Synthetic Cloud resource requirement");
    let service = web.rest_post(
        "/admin/services",
        json!({
            "name":"Synthetic resource-backed service", "durationMinutes":35, "priceCents":2200
        }),
    );
    let id = service["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("resources.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let baseline_marker = store.live_view_revision(LIVE_TOPIC).unwrap();
    let revision = store.resource_catalogue_revision().unwrap();
    let baseline = device.transport.service_resources(id).unwrap();
    assert!(baseline.service.requirements.is_empty());
    store
        .remember_service_resources(&baseline, revision)
        .unwrap();
    let baseline = store.reviewed_service_resources(id).unwrap().unwrap();
    let mut local = ResourceDraft::from(&baseline.service);
    local.quantities.insert(local_room.clone(), 1);
    assert!(
        store
            .queue_service_resources(&baseline, &local, None)
            .unwrap()
    );
    drop(store);

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!(
        "{}{prefix}/admin/services/{id}/resources",
        web.base
    ))
    .header("Cookie", &web.cookie)
    .header("Origin", &web.base)
    .content_type("application/json")
    .send(
        json!({"version":baseline.service.version,"selectionMode":"one_of",
            "requirements":[{"resourceId":cloud_room,"quantity":1}]})
        .to_string(),
    )
    .unwrap();
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        store
            .pending_service_resources(id)
            .unwrap()
            .unwrap()
            .edit
            .proposal(),
        local
    );
    assert_eq!(
        store.reviewed_service_resources(id).unwrap(),
        Some(baseline.clone())
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    assert!(store.live_view_revision(LIVE_TOPIC).unwrap() > baseline_marker);
    let conflict = store.conflicts().unwrap().pop().unwrap();
    assert_eq!(conflict.reason, "conflict");
    let saved: PendingServiceResources = serde_json::from_value(conflict.payload).unwrap();
    let revision = store.resource_catalogue_revision().unwrap();
    let latest = device.transport.service_resources(id).unwrap();
    assert_eq!(latest.service.selection_mode, SelectionMode::OneOf);
    store.remember_service_resources(&latest, revision).unwrap();
    let latest = store.reviewed_service_resources(id).unwrap().unwrap();
    let revised =
        saved
            .proposal()
            .review(&saved.reviewed, &ResourceDraft::from(&latest.service), true);
    assert!(
        store
            .queue_service_resources(&latest, &revised, Some(&conflict.mutation_id))
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let published = device.transport.service_resources(id).unwrap();
    assert_eq!(
        ResourceDraft::from(&published.service),
        ResourceDraft {
            mode: SelectionMode::OneOf,
            quantities: [(local_room, 1), (cloud_room, 1)].into()
        }
    );
    assert!(store.pending_service_resources(id).unwrap().is_none());
    let cached = store.reviewed_service_resources(id).unwrap().unwrap();
    assert_eq!(cached.service.version, published.service.version);
    assert_eq!(
        ResourceDraft::from(&cached.service),
        ResourceDraft::from(&published.service)
    );
    assert!(store.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_extra_eligibility_preserves_concurrent_edits_through_the_proxy() {
    let device = proxy_device();
    let web = Device::sign_in();
    let parent = |name| {
        web.rest_post(
            "/admin/services",
            json!({"name":name,"durationMinutes":30,"priceCents":2500,"currency":"EUR"}),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let first = parent("Synthetic original compatible service");
    let local = parent("Synthetic Desktop compatible service");
    let cloud = parent("Synthetic Cloud compatible service");
    let created = web.rest_post("/admin/services", json!({
        "name":"Synthetic editable extra", "durationMinutes":0,"priceCents":350,"currency":"EUR",
        "catalog":{"kind":"addon","allowedServiceIds":[&first]}
    }));
    let id = created["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("option-replica.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let original = store.reviewed_catalogue().unwrap();
    let base = original.services.iter().find(|row| row.id == id).unwrap();
    let mut foreign = base.details.clone();
    foreign.currency = "CHF".into();
    assert!(
        store
            .queue_service_edit(
                &original.generation,
                base,
                &foreign,
                &base.staff_ids,
                base.catalog.as_ref(),
                None
            )
            .is_err()
    );
    assert!(store.pending_service_edits().unwrap().is_empty());
    let proposed = ServiceOption::Addon {
        allowed_service_ids: [first.clone(), local.clone()].into(),
    };
    store
        .queue_service_edit(
            &original.generation,
            base,
            &base.details,
            &base.staff_ids,
            Some(&proposed),
            None,
        )
        .unwrap();
    drop(store);

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!("{}{prefix}/admin/services/{id}/catalog", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(
            json!({"kind":"addon","version":base.version,"allowedServiceIds":[&cloud]}).to_string(),
        )
        .unwrap();
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        store.pending_service_edits().unwrap()[0]
            .options_proposal()
            .unwrap(),
        Some(proposed)
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let rejection = store.conflicts().unwrap().pop().unwrap();
    let current = store.reviewed_catalogue().unwrap();
    let updated = current.services.iter().find(|row| row.id == id).unwrap();
    assert_eq!(
        updated.catalog,
        Some(ServiceOption::Addon {
            allowed_service_ids: [cloud.clone()].into()
        })
    );
    let reviewed = ServiceOption::Addon {
        allowed_service_ids: [cloud, local].into(),
    };
    store
        .queue_service_edit(
            &current.generation,
            updated,
            &updated.details,
            &updated.staff_ids,
            Some(&reviewed),
            Some(&rejection.mutation_id),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let saved = store.reviewed_catalogue().unwrap();
    assert_eq!(
        saved
            .services
            .iter()
            .find(|row| row.id == id)
            .unwrap()
            .catalog,
        Some(reviewed)
    );
    assert!(store.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_catalogue_creation_replays_an_assigned_variant_through_the_proxy() {
    use sob_core::http::ServiceCreation;
    let device = proxy_device();
    let mut web = Device::sign_in();
    web.sync();
    let original = catalog(&web);
    let work = tempfile::tempdir().unwrap();
    let path = work.path().join("catalogue.db");
    let mut store = Store::open(&path).unwrap();
    sync::sync_cycle(&mut store, &*device.transport).unwrap();
    let generation = store.refresh_reviewed_generation().unwrap();
    let id = uuid::Uuid::now_v7().to_string();
    let creation: ServiceCreation = serde_json::from_value(json!({
        "id": id,
        "service": {
            "name": "Synthetic offline variant", "durationMinutes": 35, "bufferMinutes": 5,
            "currency": "ARS", "priceCents": 2750, "sortOrder": 0, "onlineBooking": true,
            "active": true, "staffIds": [original.staff],
            "catalog": { "kind": "variant", "parentServiceId": original.haircut, "optionLabel": "Long" }
        }
    })).unwrap();
    store
        .queue_service_creation(&generation, &creation, None)
        .unwrap();
    let wire = store.outbox(10).unwrap().pop().unwrap().to_wire();
    drop(store);
    let mut restored = Store::open(&path).unwrap();
    assert_eq!(restored.pending_service_creations().unwrap(), [creation]);
    let response = sync::sync_cycle(&mut restored, &*device.transport).unwrap();
    assert_eq!(response.push.applied, 1);
    assert!(restored.pending_service_creations().unwrap().is_empty());
    let replay = device
        .transport
        .push(&PushRequest {
            device_id: "native-catalogue-test".into(),
            generation: Some(generation),
            mutations: vec![wire],
        })
        .unwrap();
    assert!(matches!(
        replay.results.first(),
        Some(MutationResult::Applied { replayed: true, .. })
    ));
    let response = web.rest_get("/admin/services");
    let matches = response["services"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|service| service["id"] == id)
        .collect::<Vec<_>>();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["catalog"]["parentServiceId"], original.haircut);
    assert_eq!(matches[0]["staffIds"], json!([original.staff]));
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_catalogue_edit_requires_explicit_review_through_the_proxy() {
    use sob_core::store::PendingServiceEdit;

    let device = proxy_device();
    let web = Device::sign_in();
    let created = web.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic catalogue conflict", "durationMinutes": 30, "priceCents": 2000,
        }),
    );
    let id = created["id"].as_str().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("catalogue-replica.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::sync_cycle(&mut store, &*device.transport).unwrap();
    let staff = store.staff().unwrap();
    let proposed_staff = [staff[0].id.clone()].into();
    let remote_staff = staff[1].id.clone();
    let base = store.reviewed_catalogue().unwrap();
    let row = base.services.iter().find(|row| row.id == id).unwrap();
    let mut proposed = row.details.clone();
    proposed.price_cents = 3200;
    store
        .queue_service_edit(
            &base.generation,
            row,
            &proposed,
            &proposed_staff,
            None,
            None,
        )
        .unwrap();
    drop(store);

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::patch(&format!("{}{prefix}/admin/services/{id}", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(json!({"description":"Cloud changed the description","priceCents":2900}).to_string())
        .unwrap();
    ureq::put(&format!("{}{prefix}/admin/services/{id}/staff", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(json!({"staffIds":[&remote_staff]}).to_string())
        .unwrap();
    let mut reopened = Store::open(&path).unwrap();
    assert_eq!(
        reopened.pending_service_edits().unwrap()[0]
            .proposal()
            .unwrap(),
        proposed
    );
    let first = sync::sync_cycle(&mut reopened, &*device.transport).unwrap();
    assert_eq!(first.push.rejected, 1);
    let rejected = reopened.conflicts().unwrap().pop().unwrap();
    assert_eq!(rejected.reason, "conflict");
    let saved: PendingServiceEdit = serde_json::from_value(rejected.payload).unwrap();
    let current = reopened.reviewed_catalogue().unwrap();
    let row = current.services.iter().find(|row| row.id == id).unwrap();
    assert_eq!(row.details.price_cents, 2900);
    assert_eq!(row.staff_ids, [remote_staff.clone()].into());
    let mut review = row.details.clone();
    review.price_cents = saved.proposal().unwrap().price_cents;
    let team = saved.assignment.unwrap();
    assert_eq!(team.staff_ids, proposed_staff);
    let reviewed_team =
        ServiceAssignment::reapply(&team.reviewed_staff_ids, &team.staff_ids, &row.staff_ids);
    reopened
        .queue_service_edit(
            &current.generation,
            row,
            &review,
            &reviewed_team,
            None,
            Some(&rejected.mutation_id),
        )
        .unwrap();
    let next = sync::sync_cycle(&mut reopened, &*device.transport).unwrap();
    assert_eq!(next.push.applied, 1);
    let approved = reopened.reviewed_catalogue().unwrap();
    let row = approved.services.iter().find(|row| row.id == id).unwrap();
    assert_eq!(row.details, review);
    assert_eq!(row.staff_ids, [staff[0].id.clone(), remote_staff].into());
    assert!(reopened.pending_service_edits().unwrap().is_empty());
    assert!(reopened.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_catalogue_edits_reach_web_and_respect_newer_values_through_the_proxy() {
    let device = proxy_device();
    let mut web = Device::sign_in();
    web.sync();
    let catalogue = catalog(&web);
    let created = web.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic native catalogue review", "durationMinutes": 30,
            "priceCents": 2500, "currency": "EUR", "staffIds": [catalogue.staff]
        }),
    );
    let id = created["id"].as_str().unwrap();
    web.sync();
    let revision = web.store.catalog_revision().unwrap();
    let review = device.transport.reviewed_catalog().unwrap();
    let original = review.services.iter().find(|row| row.id == id).unwrap();
    let mut changes = original.details.clone();
    changes.price_cents = 3200;
    changes.color = Some("#336699".into());
    let saved = device
        .transport
        .save_reviewed_service(&review.generation, original, &changes)
        .unwrap();
    assert_eq!(saved.details, changes);
    let current = web.rest_get("/admin/services");
    let row = current["services"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap();
    assert_eq!(row["priceCents"], 3200);
    assert_eq!(row["staffIds"], created["staffIds"]);
    web.sync();
    assert!(web.store.catalog_revision().unwrap() > revision);
    assert_eq!(
        web.store
            .services()
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
            .price_cents,
        3200
    );
    changes.price_cents = 100;
    assert!(
        device
            .transport
            .save_reviewed_service(&review.generation, original, &changes)
            .is_err()
    );
    assert!(
        device
            .transport
            .save_reviewed_service("previous-centre", &saved, &changes)
            .is_err()
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_email_delivery_uses_the_owner_revision_through_the_proxy() {
    use sob_core::http::email_delivery::{
        EmailProvider, LIVE_TOPIC, SaveError, UpdateEmailDelivery,
    };

    let device = proxy_device();
    let mut browser = Device::sign_in();
    browser.sync();
    let observed = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let original = device.transport.email_delivery().unwrap();
    let capabilities = browser.rest_get("/admin/email-delivery?capabilities=1");
    let smtp = capabilities["smtpAvailable"].as_bool();
    assert_eq!(original.smtp_available, smtp);
    assert_eq!(original.settings, EmailProvider::Inherit);
    assert!(!original.has_secret);
    let synthetic_secret = "re_smoke_provider_credential";
    let change = UpdateEmailDelivery {
        revision: original.revision.clone(),
        settings: EmailProvider::Resend {
            from_email: "bookings@example.com".into(),
            from_name: "Synthetic smoke centre".into(),
        },
        secret: Some(synthetic_secret.into()),
    };
    let saved = device.transport.save_email_delivery(&change).unwrap();
    assert_eq!(saved.smtp_available, smtp);
    assert_eq!(saved.settings, change.settings);
    assert!(saved.has_secret);
    let web = browser.rest_get("/admin/email-delivery");
    assert!(web.get("smtpAvailable").is_none());
    assert_eq!(web["settings"]["provider"], "resend");
    assert_eq!(web["revision"], json!(saved.revision));
    assert!(!web.to_string().contains(synthetic_secret));
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > observed);
    assert!(matches!(
        device.transport.save_email_delivery(&change),
        Err(SaveError::Conflict)
    ));
    assert!(matches!(
        device.transport.test_email_delivery(original.revision),
        Err(SaveError::Conflict)
    ));

    let disable = UpdateEmailDelivery {
        revision: saved.revision,
        settings: EmailProvider::Disabled,
        secret: None,
    };
    let disabled = browser.transport.save_email_delivery(&disable).unwrap();
    assert_eq!(
        device.transport.email_delivery().unwrap().revision,
        disabled.revision
    );
    assert!(matches!(
        device.transport.test_email_delivery(disabled.revision.clone()),
        Err(SaveError::Transport(TransportError::BadRequest(message)))
            if message == "Email delivery is disabled"
    ));
    let restore = UpdateEmailDelivery {
        revision: disabled.revision,
        settings: original.settings,
        secret: None,
    };
    let restored = device.transport.save_email_delivery(&restore).unwrap();
    assert_eq!(restored.settings, EmailProvider::Inherit);
    device.disconnect_and_check("/api/admin/email-delivery");
    assert!(matches!(
        device.transport.email_delivery(),
        Err(TransportError::Unauthorized)
    ));
}

#[test]
#[ignore = "requires SMOKE_EMAIL with an isolated SMTP sink"]
fn native_sends_a_reviewed_email_test_through_the_proxy() {
    let device = proxy_device();
    let settings = device.transport.email_delivery().unwrap();
    assert_eq!(
        settings.settings,
        sob_core::http::email_delivery::EmailProvider::Inherit
    );
    assert!(settings.server_email_enabled);
    device
        .transport
        .test_email_delivery(settings.revision)
        .unwrap();
}

#[test]
#[ignore = "needs the synthetic WhatsApp history behind the web gateway"]
fn native_whatsapp_desk_reads_private_delivery_status_through_the_proxy() {
    use sob_core::http::whatsapp::{Event, LIVE_TOPIC, ReviewedOutcome, RulesChange, Status};

    let device = proxy_device();
    let mut browser = Device::sign_in();
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > 0);
    let desk = device.transport.whatsapp_desk().unwrap();
    assert!(!desk.configured);
    let connection = desk.connection.unwrap();
    assert_eq!(connection.phone, "+34 611 000 000");
    assert!(connection.coexistence);
    assert_eq!(connection.rules[0].template_name, "smoke_confirmation");
    assert_eq!(connection.rules[0].kind, Event::Confirmation);
    assert!(desk.deliveries.iter().any(|row| {
        row.kind == Event::Confirmation && row.displayed_status() == Some(Status::Read)
    }));
    let revision = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let update = RulesChange {
        revision: connection.revision.expect("reviewed synthetic sender"),
        rules: vec![],
    };
    assert_eq!(
        device.transport.save_whatsapp_rules(&update).unwrap(),
        ReviewedOutcome::Applied
    );
    let web = browser.rest_get("/admin/whatsapp");
    assert_eq!(web["connection"]["rules"], json!([]));
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > revision);
    assert_eq!(
        device.transport.save_whatsapp_rules(&update).unwrap(),
        ReviewedOutcome::Conflict
    );
    assert_eq!(
        device
            .transport
            .disconnect_whatsapp(&update.revision)
            .unwrap(),
        ReviewedOutcome::Conflict
    );
    let before_disconnect = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let current = device
        .transport
        .whatsapp_desk()
        .unwrap()
        .connection
        .unwrap();
    assert_eq!(
        device
            .transport
            .disconnect_whatsapp(&current.revision.unwrap())
            .unwrap(),
        ReviewedOutcome::Applied
    );
    let disconnected = device.transport.whatsapp_desk().unwrap();
    assert!(disconnected.connection.is_none());
    assert!(
        disconnected
            .deliveries
            .iter()
            .any(|row| row.kind == Event::Confirmation
                && row.displayed_status() == Some(Status::Read))
    );
    assert!(browser.rest_get("/admin/whatsapp")["connection"].is_null());
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > before_disconnect);
    device.disconnect_and_check("/api/admin/whatsapp/desk");
    assert!(matches!(
        device.transport.whatsapp_desk(),
        Err(TransportError::Unauthorized)
    ));
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_policy_changes_reach_cloud_and_reject_old_reviews_through_the_proxy() {
    use sob_core::booking_policy::{LIVE_TOPIC, PolicyWriteError};

    let device = proxy_device();
    let mut browser = Device::sign_in();
    browser.sync();
    let revision = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let original = device.transport.booking_policy().unwrap();
    let mut draft = original.clone();
    draft.policy.hold_minutes = if original.policy.hold_minutes == 25 {
        20
    } else {
        25
    };
    let saved = device.transport.write_booking_policy(&draft).unwrap();
    assert_eq!(saved.policy.version, original.policy.version + 1);
    assert_eq!(
        browser.rest_get("/admin/settings/booking-policy/reviewed")["policy"]["holdMinutes"],
        json!(draft.policy.hold_minutes)
    );
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > revision);
    assert!(matches!(
        device.transport.write_booking_policy(&draft),
        Err(PolicyWriteError::Conflict)
    ));
    let mut undo = original;
    undo.policy.version = saved.policy.version;
    assert_eq!(
        device
            .transport
            .write_booking_policy(&undo)
            .unwrap()
            .policy
            .hold_minutes,
        undo.policy.hold_minutes
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_service_assignments_replay_and_keep_concurrent_cloud_changes_through_the_proxy() {
    let device = proxy_device();
    let browser = Device::sign_in();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("assignments.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let staff = store.staff().unwrap();
    let first = staff[0].id.clone();
    let second = staff[1].id.clone();
    let service = browser.rest_post(
        "/admin/services",
        json!({"name": "Synthetic shared service", "durationMinutes": 20,
               "priceCents": 500, "currency": "EUR", "staffIds": [&first]}),
    );
    let id = service["id"].as_str().unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();

    let base = store.service_assignment(id).unwrap();
    let draft = ServiceAssignment {
        id: id.into(),
        reviewed_staff_ids: base.staff_ids,
        staff_ids: [second.clone()].into(),
    };
    store
        .queue_service_assignment(&base.generation, &draft, None)
        .unwrap();
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        sync::push_outbox(&mut store, &*device.transport)
            .unwrap()
            .applied,
        1
    );
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        store.service_assignment(id).unwrap().work,
        AssignmentWork::Pending(draft)
    );
    assert_eq!(
        sync::push_outbox(&mut store, &*device.transport)
            .unwrap()
            .applied,
        0
    );
    let cloud = browser.rest_get("/admin/services");
    let changed = cloud["services"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id)
        .unwrap();
    assert_eq!(changed["staffIds"], json!([&second]));
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let saved = store.service_assignment(id).unwrap();
    assert_eq!(saved.work, AssignmentWork::Idle);
    assert_eq!(saved.staff_ids, [second.clone()].into());
    store
        .queue_service_assignment(
            &saved.generation,
            &ServiceAssignment {
                id: id.into(),
                reviewed_staff_ids: saved.staff_ids,
                staff_ids: Default::default(),
            },
            None,
        )
        .unwrap();

    let connected_path = directory.path().join("connected.sqlite");
    let mut connected_replica = Store::open(&connected_path).unwrap();
    let status: SharedStatus = Default::default();
    let runner = SyncRunner::spawn(RunnerCore::new(
        Store::open(&connected_path).unwrap(),
        device.transport.clone(),
        status.clone(),
    ));
    let live = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = spawn_stream_listener(
        device.transport.clone(),
        runner.sender(),
        live.clone(),
        stop.clone(),
    );
    wait(
        Duration::from_secs(10),
        "the native assignment stream",
        || {
            status.lock().unwrap().connectivity == Connectivity::Online
                && live.load(Ordering::SeqCst)
        },
    );
    // The UI opened before the runner learned the restored server's generation.
    // Review its first snapshot before observing subsequent assignment changes.
    connected_replica.refresh_reviewed_generation().unwrap();
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!(
        "{}{prefix}/admin/services/{id}/staff",
        browser.base
    ))
    .header("Cookie", &browser.cookie)
    .header("Origin", &browser.base)
    .content_type("application/json")
    .send(json!({"staffIds": [&first, &second]}).to_string())
    .unwrap();
    let web_team = [first.clone(), second.clone()].into();
    wait(
        Duration::from_secs(4),
        "web assignment edit in Desktop",
        || {
            connected_replica
                .service_assignment(id)
                .is_ok_and(|view| view.staff_ids == web_team)
        },
    );
    stop.store(true, Ordering::SeqCst);
    runner.stop();
    drop(listener);
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let current = store.service_assignment(id).unwrap();
    let AssignmentWork::Conflict {
        id: mutation,
        change,
    } = current.work
    else {
        panic!("expected a retained assignment edit");
    };
    assert_eq!(current.staff_ids, web_team);
    let reviewed = ServiceAssignment {
        staff_ids: change.proposed_on(&current.staff_ids),
        reviewed_staff_ids: current.staff_ids,
        ..change
    };
    assert_eq!(reviewed.staff_ids, [first].into());
    store
        .queue_service_assignment(&current.generation, &reviewed, Some(&mutation))
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert_eq!(
        store.service_assignment(id).unwrap().staff_ids,
        reviewed.staff_ids
    );
}

#[test]
#[ignore = "needs the isolated production smoke stack behind the web gateway (see README)"]
fn native_document_numbering_uses_the_reviewed_connection_through_the_proxy() {
    use sob_core::http::InventoryNumberingSeries::Orders;

    let device = proxy_device();
    let browser = Device::sign_in();
    let mut replica = Store::open_in_memory().unwrap();
    sync::sync_cycle(&mut replica, &*device.transport).unwrap();
    let prior_commerce = replica.live_view_revision("commerce").unwrap();
    let salon = device.transport.salon_configuration().unwrap();
    let initial = device.transport.inventory_numbering().unwrap();
    let base = initial.review(Orders).unwrap();
    let next = initial.orders.next_number.unwrap() + 10;
    let updated = device
        .transport
        .advance_inventory_numbering(&base, next)
        .unwrap();
    assert_eq!(updated.next_number, Some(next));
    assert_eq!(
        updated.last_issued_number,
        initial.orders.last_issued_number
    );
    let refreshed = browser.rest_get("/admin/settings/inventory-numbering");
    assert_eq!(refreshed["orders"]["nextNumber"], next);
    assert!(matches!(
        device.transport.advance_inventory_numbering(&base, next + 1),
        Err(TransportError::BadRequest(message)) if message.contains("The series changed")
    ));
    sync::sync_cycle(&mut replica, &*device.transport).unwrap();
    assert!(replica.live_view_revision("commerce").unwrap() > prior_commerce);
    assert_eq!(
        device.transport.salon_configuration().unwrap().revision,
        salon.revision
    );
}

#[test]
#[ignore = "needs the isolated production smoke stack behind the web gateway (see README)"]
fn native_recovers_reviews_and_sends_a_private_staff_photo_through_the_proxy() {
    use sob_core::http::PortraitUpdate;
    use sob_core::staff_portrait_image::prepare_photo;
    use uuid::Uuid;

    let device = proxy_device();
    let directory = tempfile::tempdir().unwrap();
    let raster = directory.path().join("staff-photo.png");
    image::RgbImage::from_pixel(64, 32, image::Rgb([54, 92, 107]))
        .save(&raster)
        .unwrap();
    let jpeg = prepare_photo(&raster).unwrap();
    let path = directory.path().join("replica.db");
    let team = device.transport.portrait_directory().unwrap();
    assert!(team.can_edit);
    let staff_id = team.staff.iter().find(|row| row.active).unwrap().id.clone();
    let id = Uuid::now_v7();
    {
        let store = Store::open(&path).unwrap();
        assert!(
            store
                .reserve_staff_portrait_draft(id, staff_id.parse().unwrap(), &jpeg)
                .unwrap()
        );
    }
    let store = Store::open(&path).unwrap();
    let recovered = store.staff_portrait_draft().unwrap().unwrap();
    assert_eq!(recovered.id, id);
    assert_eq!(recovered.jpeg, jpeg);
    let claim = store.claim_staff_portrait_draft(id).unwrap().unwrap();
    assert!(
        device
            .transport
            .set_staff_portrait(
                &staff_id,
                PortraitUpdate::Upload {
                    version: Some(Uuid::now_v7().to_string()),
                    jpeg: recovered.jpeg.clone(),
                }
            )
            .is_err()
    );
    drop(claim);
    assert_eq!(store.staff_portrait_draft().unwrap().unwrap().jpeg, jpeg);

    let latest = device.transport.portrait_directory().unwrap();
    let reviewed = latest.staff.iter().find(|row| row.id == staff_id).unwrap();
    let claim = store.claim_staff_portrait_draft(id).unwrap().unwrap();
    device
        .transport
        .set_staff_portrait(
            &staff_id,
            PortraitUpdate::Upload {
                version: reviewed.upload_version().map(str::to_owned),
                jpeg: recovered.jpeg,
            },
        )
        .unwrap();
    claim.confirm().unwrap();
    drop(store);
    assert!(
        Store::open(&path)
            .unwrap()
            .staff_portrait_draft()
            .unwrap()
            .is_none()
    );
    let refreshed = device.transport.portrait_directory().unwrap();
    let updated = refreshed
        .staff
        .iter()
        .find(|row| row.id == staff_id)
        .unwrap();
    assert_ne!(updated.portrait_version, reviewed.portrait_version);
    assert!(!updated.portrait_published);
    let private_version = updated.portrait_version.as_deref().unwrap();
    assert!(
        device
            .transport
            .staff_portrait(&staff_id, private_version)
            .unwrap()
            .starts_with(&[255, 216, 255])
    );
    let public_agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into();
    let public_status = |version| {
        let url = device
            .base
            .join(&format!("/api/staff/{staff_id}/portrait/{version}"))
            .unwrap();
        public_agent
            .get(url.as_str())
            .call()
            .unwrap()
            .status()
            .as_u16()
    };
    assert_eq!(public_status(private_version), 404);
    device
        .transport
        .set_staff_portrait(
            &staff_id,
            PortraitUpdate::Publish {
                version: private_version.into(),
                published: true,
            },
        )
        .unwrap();
    let published = device.transport.portrait_directory().unwrap();
    let published = published
        .staff
        .iter()
        .find(|row| row.id == staff_id)
        .unwrap();
    assert!(published.portrait_published);
    let public_version = published.portrait_version.as_deref().unwrap();
    assert_eq!(public_status(public_version), 200);
    device
        .transport
        .set_staff_portrait(
            &staff_id,
            PortraitUpdate::Publish {
                version: public_version.into(),
                published: false,
            },
        )
        .unwrap();
    assert_eq!(public_status(public_version), 404);
}

#[test]
#[ignore = "needs the isolated production smoke stack behind the web gateway (see README)"]
fn native_profile_images_use_the_reviewed_connection_through_the_proxy() {
    use sob_core::http::{ProfileImageAction, ProfileImageKind};
    use sob_core::staff_portrait_image::prepare_photo;

    let device = proxy_device();
    let browser = Device::sign_in();
    let initial = device.transport.profile_images().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let raster = directory.path().join("profile-photo.png");
    image::RgbImage::from_pixel(64, 32, image::Rgb([120, 64, 90]))
        .save(&raster)
        .unwrap();
    let upload = ProfileImageAction::Upload {
        kind: ProfileImageKind::Gallery,
        replace_id: None,
        alt: format!("Synthetic room {}", uuid::Uuid::now_v7()),
        jpeg: prepare_photo(&raster).unwrap(),
    };
    let draft = device
        .transport
        .update_profile_image(&initial, upload.clone())
        .unwrap();
    assert!(
        device
            .transport
            .update_profile_image(&initial, upload)
            .is_err()
    );
    let asset = draft
        .images
        .iter()
        .find(|image| !initial.images.iter().any(|old| old.id == image.id))
        .unwrap();
    assert!(!asset.published);
    let jpeg = device.transport.profile_image(asset).unwrap();
    assert!(jpeg.starts_with(&[255, 216, 255]));
    let browser_state = browser.rest_get("/admin/settings/profile/images");
    assert!(
        browser_state["images"]
            .as_array()
            .unwrap()
            .iter()
            .any(|image| image["id"] == asset.id.to_string())
    );
    let saved = device
        .transport
        .update_profile_image(
            &draft,
            ProfileImageAction::Publish {
                id: asset.id,
                published: true,
            },
        )
        .unwrap();
    assert!(
        saved
            .images
            .iter()
            .find(|image| image.id == asset.id)
            .unwrap()
            .published
    );
    assert!(device.transport.profile_image(asset).is_err());
    let removed = device
        .transport
        .update_profile_image(&saved, ProfileImageAction::Remove { id: asset.id })
        .unwrap();
    assert!(removed.images.iter().all(|image| image.id != asset.id));
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_salon_settings_resume_after_restart_and_preserve_cloud_changes_through_the_proxy() {
    let device = proxy_device();
    let browser = Device::sign_in();
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let patch = |lead: Option<u32>| {
        ureq::patch(&format!("{}{prefix}/admin/settings", browser.base))
            .header("Cookie", &browser.cookie)
            .header("Origin", &browser.base)
            .content_type("application/json")
            .send(json!({"reminderSecondLeadMinutes":lead}).to_string())
            .unwrap();
    };
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("salon-settings.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let initial = store.cached_salon_configuration().unwrap().unwrap();
    assert_eq!(initial, device.transport.salon_configuration().unwrap());
    let original = initial.settings.reminder_second_lead_minutes;
    let edited = Some(if original == Some(30) { 45 } else { 30 });
    let mut draft = initial.settings.clone();
    draft.reminder_second_lead_minutes = edited;
    assert!(
        store
            .queue_salon_configuration(&initial, &draft, None)
            .unwrap()
    );
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert!(matches!(
        store.salon_configuration_work().unwrap(),
        SalonConfigurationWork::Pending(Some(_))
    ));
    assert_eq!(
        sync::push_outbox(&mut store, &*device.transport)
            .unwrap()
            .applied,
        1
    );
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert!(matches!(
        store.salon_configuration_work().unwrap(),
        SalonConfigurationWork::Pending(Some(_))
    ));
    assert_eq!(
        sync::push_outbox(&mut store, &*device.transport)
            .unwrap()
            .applied,
        0
    );
    sync::pull_all(&mut store, &*device.transport).unwrap();
    assert_eq!(
        store.salon_configuration_work().unwrap(),
        SalonConfigurationWork::Idle
    );
    let saved = store.cached_salon_configuration().unwrap().unwrap();
    assert_eq!(saved.settings.reminder_second_lead_minutes, edited);
    assert_eq!(
        browser.rest_get("/admin/settings")["reminderSecondLeadMinutes"],
        json!(edited)
    );

    let mut stale = saved.settings.clone();
    stale.reminder_second_lead_minutes = Some(60);
    assert!(
        store
            .queue_salon_configuration(&saved, &stale, None)
            .unwrap()
    );
    patch(original);
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let SalonConfigurationWork::Conflict { write, .. } = store.salon_configuration_work().unwrap()
    else {
        panic!("Expected a settings conflict after the Cloud edit");
    };
    let current = store.cached_salon_configuration().unwrap().unwrap();
    assert_eq!(current.settings.reminder_second_lead_minutes, original);
    assert_eq!(write.review_against(&current.settings).unwrap(), stale);
    assert_eq!(
        browser.rest_get("/admin/settings")["reminderSecondLeadMinutes"],
        json!(original)
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_administers_a_form_through_the_proxy() {
    use sob_core::intake::{FormDefinition, FormWrite, FormWriteError};
    let device = proxy_device();
    let browser = Device::sign_in();
    let transport = &device.transport;
    let definition: FormDefinition = serde_json::from_value(json!({
        "kind": "intake",
        "title": "Synthetic admin questionnaire",
        "description": "First paragraph\n\nSecond paragraph",
        "allServices": true,
        "requiredAtBooking": false,
        "allowTeamResponses": true,
        "fields": [{
            "id": uuid::Uuid::now_v7(),
            "label": "Count",
            "help": "",
            "required": false,
            "kind": "number",
            "minimum": 0,
            "maximum": 5
        }]
    }))
    .unwrap();
    let create = FormWrite::Create {
        key: uuid::Uuid::now_v7().to_string(),
        definition,
    };
    let saved = transport.write_intake_form(&create, None).unwrap();
    assert_eq!(
        transport.write_intake_form(&create, None).unwrap().id,
        saved.id
    );
    let summary = transport
        .intake_forms()
        .unwrap()
        .into_iter()
        .find(|row| row.id == saved.id)
        .unwrap();
    assert_eq!(summary.title, saved.draft.title);
    assert_eq!(summary.published_number, None);
    let read = transport.intake_form(&saved.id).unwrap();
    assert_eq!(read.draft, saved.draft);
    let publish = FormWrite::Publish {
        id: saved.id.clone(),
        version: saved.version,
    };
    let published = transport.write_intake_form(&publish, None).unwrap();
    assert!(published.active);
    assert!(!published.can_publish());
    assert!(matches!(
        transport.write_intake_form(&publish, None),
        Err(FormWriteError::Conflict)
    ));
    assert_eq!(
        transport
            .write_intake_form(&publish, Some(&saved))
            .unwrap()
            .version,
        published.version
    );
    let cloud = browser.rest_get("/admin/intake-forms");
    assert!(
        cloud["forms"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == saved.id && item["published"]["number"] == 1)
    );
    let archive = FormWrite::Archive {
        id: saved.id.clone(),
        version: published.version,
    };
    let archived = transport.write_intake_form(&archive, None).unwrap();
    assert!(!archived.active);
    assert_eq!(archived.published.unwrap().number, 1);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_records_and_reads_private_intake_through_the_proxy() {
    use sob_core::intake::{
        FORM_LIVE_TOPIC, FormDefinition, FormWrite, RECORD_LIVE_TOPIC, RecordError, RecordResponse,
        ResponseSource,
    };
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let client =
        ops::create_client(&mut browser.store, "Synthetic response subject", None).unwrap();
    let other = ops::create_client(&mut browser.store, "Synthetic other subject", None).unwrap();
    browser.sync();
    let device = proxy_device();
    let transport = &device.transport;
    let replica_dir = tempfile::tempdir().unwrap();
    let path = replica_dir.path().join("intake.sqlite");
    let status: SharedStatus = Default::default();
    let runner = SyncRunner::spawn(RunnerCore::new(
        Store::open(&path).unwrap(),
        device.transport.clone(),
        status.clone(),
    ));
    let live = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = spawn_stream_listener(
        device.transport.clone(),
        runner.sender(),
        live.clone(),
        stop.clone(),
    );
    wait(Duration::from_secs(10), "the native intake stream", || {
        status.lock().unwrap().connectivity == Connectivity::Online && live.load(Ordering::SeqCst)
    });
    let replica = Store::open(&path).unwrap();
    let initial_form_revision = replica.live_view_revision(FORM_LIVE_TOPIC).unwrap();
    let initial_response_revision = replica.live_view_revision(RECORD_LIVE_TOPIC).unwrap();
    let question = uuid::Uuid::now_v7().to_string();
    let definition: FormDefinition = serde_json::from_value(json!({
        "title": "Synthetic frozen response history",
        "description": "",
        "allServices": false,
        "serviceIds": [catalog.haircut.clone()],
        "requiredAtBooking": false,
        "allowTeamResponses": true,
        "fields": [{
            "id": question,
            "label": "Applicable?",
            "help": "",
            "required": true,
            "kind": "boolean"
        }]
    }))
    .unwrap();
    let form = transport
        .write_intake_form(
            &FormWrite::Create {
                key: uuid::Uuid::now_v7().to_string(),
                definition,
            },
            None,
        )
        .unwrap();
    let published = transport
        .write_intake_form(
            &FormWrite::Publish {
                id: form.id.clone(),
                version: form.version,
            },
            None,
        )
        .unwrap();
    wait(
        Duration::from_secs(5),
        "the form publication marker",
        || replica.live_view_revision(FORM_LIVE_TOPIC).unwrap() > initial_form_revision,
    );
    assert!(
        transport
            .client_recording_catalog(&client)
            .unwrap()
            .get(&catalog.haircut)
            .is_some()
    );
    let terms = transport
        .client_recording_forms(&client, &[catalog.haircut])
        .unwrap();
    let required = terms
        .forms
        .iter()
        .find(|form| form.definition.title == "Synthetic frozen response history")
        .unwrap();
    let response = required
        .definition
        .team_response(
            &required.id,
            true,
            [(question.clone(), Answer::Boolean(false))]
                .into_iter()
                .collect(),
        )
        .unwrap();
    let packet = RecordResponse::new(&client, response).unwrap();
    transport.record_client_response(&packet).unwrap();
    transport.record_client_response(&packet).unwrap();
    let history = transport.client_response_history(&client, None).unwrap();
    assert_eq!(history.submissions.len(), 1);
    let summary = &history.submissions[0];
    let record = transport
        .client_recorded_response(&client, &summary.id)
        .unwrap();
    assert_eq!(record.revision.id, required.id);
    assert!(record.source == ResponseSource::Team);
    assert!(matches!(
        record.answers.get(&question),
        Some(Answer::Boolean(false))
    ));
    assert!(matches!(
        transport.client_recorded_response(&other, &summary.id),
        Err(RecordError::Missing)
    ));
    let cloud = browser.rest_get(&format!("/intake/submissions/{}", summary.id));
    assert_eq!(cloud["answers"][&question], false);
    wait(Duration::from_secs(5), "the native response marker", || {
        replica.live_view_revision(RECORD_LIVE_TOPIC).unwrap() > initial_response_revision
    });
    let before_web = replica.live_view_revision(RECORD_LIVE_TOPIC).unwrap();
    let web = browser.rest_post(
        &format!("/admin/clients/{client}/intake"),
        json!({
            "idempotencyKey": uuid::Uuid::now_v7(),
            "revisionId": required.id,
            "confirmation": true,
            "answers": { (&question): true }
        }),
    );
    wait(
        Duration::from_secs(5),
        "the web response marker reaching another native session",
        || replica.live_view_revision(RECORD_LIVE_TOPIC).unwrap() > before_web,
    );
    assert!(
        transport
            .client_response_history(&client, None)
            .unwrap()
            .submissions
            .iter()
            .any(|entry| entry.id == web["id"])
    );
    transport
        .write_intake_form(
            &FormWrite::Archive {
                id: published.id,
                version: published.version,
            },
            None,
        )
        .unwrap();
    assert_eq!(
        transport
            .client_recorded_response(&client, &summary.id)
            .unwrap()
            .revision
            .id,
        required.id
    );
    stop.store(true, Ordering::SeqCst);
    listener.join().unwrap();
    runner.stop();
    browser.sync();
    assert!(browser.store.outbox(20).unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn desktop_opens_the_exact_receipt_and_observes_its_browser_payment_through_the_proxy() {
    let device = proxy_device();
    let receipt = device
        .transport
        .create_walk_in_sale(&WalkInSale {
            idempotency_key: uuid::Uuid::now_v7(),
            client_id: None,
            staff_id: None,
            use_client_discount: None,
            lines: vec![SaleItem::Custom {
                description: "Synthetic receipt handoff".into(),
                unit_amount_cents: 1800,
                quantity: 1,
                staff_id: None,
            }],
            discount_cents: 0,
            tip_cents: 0,
        })
        .unwrap();
    assert_eq!(receipt.status, "open");
    let cookie = device.browser_receipt_cookie(receipt.id.parse().unwrap());

    let profile = tempfile::tempdir().unwrap();
    let store_path = profile.path().join("receipt.sqlite");
    let replica = Store::open(&store_path).unwrap();
    let status: SharedStatus = Default::default();
    let runner = SyncRunner::spawn(RunnerCore::new(
        Store::open(&store_path).unwrap(),
        device.transport.clone(),
        status.clone(),
    ));
    let live = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = spawn_stream_listener(
        device.transport.clone(),
        runner.sender(),
        live.clone(),
        stop.clone(),
    );
    wait(Duration::from_secs(5), "native receipt watcher", || {
        status.lock().unwrap().connectivity == Connectivity::Online && live.load(Ordering::SeqCst)
    });
    let before = replica.live_view_revision("commerce").unwrap();
    device.pay_receipt_from_browser(receipt.id.parse().unwrap(), 1800, &cookie);
    wait(
        Duration::from_secs(3),
        "browser payment to reach native",
        || replica.live_view_revision("commerce").unwrap() > before,
    );
    let paid = device.transport.refresh_checkout(&receipt).unwrap();
    assert_eq!(paid.status, "paid");
    assert_eq!(paid.paid_cents, 1800);
    stop.store(true, Ordering::SeqCst);
    runner.stop();
    drop(listener);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_dated_shift_commits_and_replays_through_the_proxy() {
    let mut observer = Device::sign_in();
    observer.sync();
    let staff = catalog(&observer).staff;
    let date = free_slot(&observer, &staff)
        .with_timezone(&salon_tz(&observer.store).unwrap())
        .date_naive();
    let device = proxy_device();
    let before = device.transport.dated_shift(&staff, date).unwrap();
    assert!(before.ranges.is_none());
    let review = |ranges| {
        device
            .transport
            .review_dated_shifts(
                &staff,
                DatedShiftSelection::Edit {
                    changes: [DatedShiftEdit { date, ranges }],
                },
            )
            .unwrap()
    };
    let close = review(Some(Vec::new()));
    assert_eq!(close.review.changes[0].previous, before);
    let closed = device
        .transport
        .commit_dated_shifts(&close)
        .unwrap()
        .unwrap()
        .remove(0);
    assert_eq!(closed.ranges, Some(Vec::new()));
    assert_eq!(closed.version, before.version + 1);
    assert_eq!(
        device.transport.commit_dated_shifts(&close).unwrap(),
        Some(vec![closed.clone()])
    );
    observer.sync();
    assert!(observer.store.date_shifts().unwrap().iter().any(|shift| {
        shift.staff_id == staff
            && shift.date == date.to_string()
            && shift.ranges == Some(Vec::new())
    }));

    let restore = review(None);
    let stale = review(Some(vec![DateShiftRange {
        start_time: "09:00".into(),
        end_time: "18:00".into(),
    }]));
    let restored = device
        .transport
        .commit_dated_shifts(&restore)
        .unwrap()
        .unwrap()
        .remove(0);
    assert!(restored.ranges.is_none());
    assert_eq!(restored.effective_ranges, before.effective_ranges);
    assert_eq!(restored.version, closed.version + 1);
    assert!(
        device
            .transport
            .commit_dated_shifts(&stale)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        device.transport.dated_shift(&staff, date).unwrap(),
        restored
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_dated_shift_copy_reviews_and_syncs_all_target_dates_through_the_proxy() {
    let mut observer = Device::sign_in();
    observer.sync();
    let catalog = catalog(&observer);
    let staff = &catalog.staff;
    let timezone = salon_tz(&observer.store).unwrap();
    let overrides = observer.store.date_shifts().unwrap();
    // This scenario closes the source and writes four target days. A free source
    // slot can still correspond to a busy target after earlier scenarios ran.
    let source_slot = free_slot_matching(&observer, staff, |candidate| {
        let source = candidate.with_timezone(&timezone).date_naive();
        [0, 1, 7, 8, 14, 15].into_iter().all(|offset| {
            let date = source + chrono::Days::new(offset);
            if overrides.iter().any(|shift| {
                &shift.staff_id == staff && shift.date == date.to_string() && shift.ranges.is_some()
            }) {
                return false;
            }
            let (from, to) = calendar::local_day_range(timezone, date);
            let from = from.timestamp_millis();
            let to = to.timestamp_millis();
            !observer
                .store
                .appointments_between(from, to)
                .unwrap()
                .iter()
                .any(|visit| {
                    &visit.staff_id == staff && visit.status != AppointmentStatus::Cancelled
                })
                && !observer
                    .store
                    .time_off_between(from, to)
                    .unwrap()
                    .iter()
                    .any(|block| &block.staff_id == staff)
        })
    })
    .with_timezone(&timezone);
    let source = source_slot.date_naive();
    let target = source + chrono::Days::new(7);
    let target_slot = timezone
        .from_local_datetime(&target.and_time(source_slot.time()))
        .single()
        .unwrap()
        .with_timezone(&Utc);
    let client = ops::create_client(&mut observer.store, "Synthetic shift review", None).unwrap();
    let appointment = ops::create_appointment(
        &mut observer.store,
        booking(&catalog, staff, &client, target_slot),
    )
    .unwrap();
    observer.sync();
    let original_appointment = observer.store.appointment(&appointment).unwrap().unwrap();
    let device = proxy_device();
    let copy = || DatedShiftSelection::Copy(DatedShiftCopy::new(source, 2, target, 2).unwrap());
    let dates = [0, 1, 7, 8].map(|offset| target + chrono::Days::new(offset));
    let base = device.transport.dated_shift(staff, source).unwrap();
    assert!(!base.effective_ranges.is_empty());
    let draft = device.transport.review_dated_shifts(staff, copy()).unwrap();
    assert!(
        draft
            .review
            .changes
            .iter()
            .map(|change| change.date)
            .eq(dates)
    );
    assert_eq!(
        draft.review.changes[0].next.ranges,
        Some(base.effective_ranges.clone())
    );

    let edit_source = |ranges| {
        device
            .transport
            .review_dated_shifts(
                staff,
                DatedShiftSelection::Edit {
                    changes: [DatedShiftEdit {
                        date: source,
                        ranges,
                    }],
                },
            )
            .unwrap()
    };
    assert!(
        device
            .transport
            .commit_dated_shifts(&edit_source(Some(vec![])))
            .unwrap()
            .is_some()
    );
    assert_eq!(device.transport.commit_dated_shifts(&draft).unwrap(), None);
    let closed_review = device.transport.review_dated_shifts(staff, copy()).unwrap();
    assert!(closed_review.review.conflicts.iter().any(|conflict| {
        conflict.appointment_id.to_string() == appointment
            && conflict.client_id.to_string() == client
            && conflict.starts_at == target_slot
    }));
    for change in &draft.review.changes {
        assert_eq!(
            device.transport.dated_shift(staff, change.date).unwrap(),
            change.previous
        );
    }
    assert!(
        device
            .transport
            .commit_dated_shifts(&edit_source(base.ranges))
            .unwrap()
            .is_some()
    );

    let review = device.transport.review_dated_shifts(staff, copy()).unwrap();
    let saved = device
        .transport
        .commit_dated_shifts(&review)
        .unwrap()
        .unwrap();
    assert!(saved.iter().map(|day| day.date).eq(dates));
    assert_eq!(
        device.transport.commit_dated_shifts(&review).unwrap(),
        Some(saved.clone())
    );
    observer.sync();
    let current_appointment = observer.store.appointment(&appointment).unwrap().unwrap();
    assert_eq!(current_appointment.status, original_appointment.status);
    assert_eq!(
        current_appointment.starts_at,
        original_appointment.starts_at
    );
    assert_eq!(current_appointment.ends_at, original_appointment.ends_at);
    let local = observer.store.date_shifts().unwrap();
    for day in saved {
        assert_eq!(day.ranges.as_ref(), Some(&day.effective_ranges));
        assert!(local.iter().any(|shift| &shift.staff_id == staff
            && shift.date == day.date.to_string()
            && shift.ranges == day.ranges));
    }
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_weekly_hours_save_sync_and_reject_stale_replay_through_the_proxy() {
    let mut observer = Device::sign_in();
    observer.sync();
    let catalog = catalog(&observer);
    let staff = &catalog.staff;
    let starts_at = free_slot(&observer, staff);
    let date = starts_at
        .with_timezone(&salon_tz(&observer.store).unwrap())
        .date_naive();
    let weekday = date.weekday().num_days_from_sunday() as u8;
    let client =
        ops::create_client(&mut observer.store, "Synthetic schedule conflict", None).unwrap();
    let appointment = ops::create_appointment(
        &mut observer.store,
        booking(&catalog, staff, &client, starts_at),
    )
    .unwrap();
    observer.sync();

    let owner = proxy_device();
    assert!(
        owner
            .transport
            .dated_shift(staff, date)
            .unwrap()
            .ranges
            .is_none()
    );
    let initial = owner.transport.weekly_hours(staff).unwrap();
    let changed: Vec<_> = initial
        .hours
        .iter()
        .filter(|range| range.weekday != weekday)
        .cloned()
        .collect();
    let saved = owner
        .transport
        .save_weekly_hours(&initial, &changed)
        .unwrap()
        .unwrap();
    assert_eq!(saved.hours, changed);
    assert!(
        saved
            .conflicts
            .iter()
            .any(|row| row.appointment_id.to_string() == appointment)
    );
    assert!(
        owner
            .transport
            .save_weekly_hours(&initial, &changed)
            .unwrap()
            .is_some()
    );
    observer.sync();
    assert!(
        observer
            .store
            .working_hours()
            .unwrap()
            .iter()
            .all(|range| &range.staff_id != staff || range.weekday != i64::from(weekday))
    );
    ops::cancel_appointment(&mut observer.store, &appointment).unwrap();
    assert_eq!(
        observer.store.appointment_edit_sync(&appointment).unwrap(),
        AppointmentEditSync::Pending
    );
    observer.sync();
    assert_eq!(
        observer.store.appointment_edit_sync(&appointment).unwrap(),
        AppointmentEditSync::Settled
    );
    assert!(
        owner
            .transport
            .weekly_hours(staff)
            .unwrap()
            .conflicts
            .iter()
            .all(|row| row.appointment_id.to_string() != appointment)
    );

    let restored = owner
        .transport
        .save_weekly_hours(&saved, &initial.hours)
        .unwrap()
        .unwrap();
    assert_eq!(restored.hours, initial.hours);
    assert!(
        owner
            .transport
            .save_weekly_hours(&initial, &changed)
            .unwrap()
            .is_none()
    );
}

#[test]
#[ignore = "needs the private SMTP fixture from the production smoke test"]
fn native_review_requests_queue_and_replay_a_real_invitation_through_the_proxy() {
    let id = env("SOB_TEST_REVIEW_APPOINTMENT");
    let device = proxy_device();
    let page = device
        .transport
        .review_requests(1, " Smoke Client ")
        .unwrap();
    let visit = page
        .visits
        .iter()
        .find(|visit| visit.appointment_id == id)
        .unwrap();
    assert!(visit.can_email);
    assert_eq!(visit.email_status, None);
    assert!(page.email_enabled);
    assert_eq!(
        visit.link.as_deref(),
        Some(
            device
                .base
                .join(&format!("/account/reviews?appointmentId={id}"))
                .unwrap()
                .as_str()
        ),
    );
    assert_eq!(
        device.transport.request_review_email(&id).unwrap(),
        EmailStatus::Pending
    );
    let replay = device.transport.request_review_email(&id).unwrap();
    assert!(replay.is_pending() || replay == EmailStatus::Sent);

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let page = device.transport.review_requests(1, "Smoke Client").unwrap();
        let visit = page
            .visits
            .iter()
            .find(|visit| visit.appointment_id == id)
            .unwrap();
        let status = visit.email_status.unwrap();
        if status == EmailStatus::Sent {
            break;
        }
        assert!(
            status.is_pending(),
            "review invitation failed with {status:?}"
        );
        assert!(
            Instant::now() < deadline,
            "SMTP did not deliver the review invitation"
        );
        std::thread::sleep(Duration::from_millis(500));
    }
    assert_eq!(
        device.transport.request_review_email(&id).unwrap(),
        EmailStatus::Sent
    );
    device.disconnect_and_check("/api/admin/reviews/requests");
    assert!(matches!(
        device.transport.review_requests(1, "Smoke Client"),
        Err(TransportError::Unauthorized)
    ));
}

struct Device {
    store: Store,
    transport: Arc<HttpTransport>,
    base: String,
    cookie: String,
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
}

#[test]
#[ignore = "needs the synthetic review from the production smoke test"]
fn native_moderation_publishes_replies_and_hides_through_the_proxy() {
    let id = env("SOB_TEST_MANAGED_REVIEW");
    let device = proxy_device();
    let page = device
        .transport
        .managed_reviews(Some(ReviewStatus::Pending), None)
        .unwrap();
    let review = page.reviews.iter().find(|review| review.id == id).unwrap();
    assert_eq!(review.body.as_deref(), Some("Synthetic desktop review"));
    let published = device
        .transport
        .update_managed_review(&id, review.version, ModerationCommand::Publish)
        .unwrap();
    assert_eq!(published.status, ReviewStatus::Published);
    let stale_reply = "Old draft";
    let rejected = device.transport.update_managed_review(
        &id,
        review.version,
        ModerationCommand::Reply(Some(stale_reply)),
    );
    assert!(matches!(rejected, Err(TransportError::BadRequest(_))));

    device.assert_stale_reply(&id, review.version, stale_reply);
    let reply = "Thanks for visiting.\nWe hope to see you soon.";
    let answered = device
        .transport
        .update_managed_review(
            &id,
            published.version,
            ModerationCommand::Reply(Some(reply)),
        )
        .unwrap();
    assert_eq!(answered.reply.as_deref(), Some(reply));
    let current = device.public_reviews();
    assert!(
        current["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .any(|review| review["id"] == id && review["reply"] == reply)
    );
    let cleared = device
        .transport
        .update_managed_review(&id, answered.version, ModerationCommand::Reply(None))
        .unwrap();
    assert!(cleared.reply.is_none());
    let reason = "Synthetic moderation control";
    let hidden = device
        .transport
        .update_managed_review(&id, cleared.version, ModerationCommand::Hide(reason))
        .unwrap();
    assert_eq!(hidden.status, ReviewStatus::Hidden);
    assert_eq!(hidden.moderation_reason.as_deref(), Some(reason));
    assert!(
        device.public_reviews()["reviews"]
            .as_array()
            .unwrap()
            .iter()
            .all(|review| review["id"] != id)
    );
    device.disconnect_and_check("/api/admin/reviews");
    assert!(matches!(
        device.transport.managed_reviews(None, None),
        Err(TransportError::Unauthorized)
    ));
}

#[test]
#[ignore = "needs the synthetic production proxy"]
fn native_inventory_documents_survive_restart_and_rebase_a_concurrent_cloud_delivery() {
    use sob_core::inventory_documents::{
        Delivery, DeliveryLine, DeliveryReview, DeliveryReviewRequest, DocumentProposal, Supplier,
    };
    let device = proxy_device();
    let web = Device::sign_in();
    let actor = web.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let left = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native document fixture A", "priceCents": 1000, "openingStock": 3,
            "idempotencyKey": uuid::Uuid::now_v7().to_string(),
        }),
    );
    let right = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native document fixture B", "priceCents": 1000, "openingStock": 1,
            "idempotencyKey": uuid::Uuid::now_v7().to_string(),
        }),
    );
    let left_id = left["id"].as_str().unwrap().parse().unwrap();
    let right_id = right["id"].as_str().unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("inventory-documents.db");
    let mut store = Store::open(&file).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let mut supplier = Supplier::new();
    supplier.fields.name = "Native document supplier".into();
    supplier.fields.email = Some("inventory@example.org".into());
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Supplier(supplier.clone()),
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&file).unwrap();
    assert_eq!(
        store.pending_inventory_documents().unwrap()[0].id(),
        supplier.id
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let supplier_page = device
        .transport
        .inventory_suppliers("Native document supplier", Some(true), 1)
        .unwrap();
    assert!(
        supplier_page
            .suppliers
            .iter()
            .any(|row| row.id == supplier.id)
    );
    store.cache_supplier_page(&supplier_page).unwrap();
    let current = device
        .transport
        .inventory_supplier(supplier.id)
        .unwrap()
        .unwrap();
    assert_eq!(current.value.fields, supplier.fields);
    let left = device.transport.inventory_product(left_id).unwrap();
    let right = device.transport.inventory_product(right_id).unwrap();
    for product in [&left, &right] {
        store.remember_reviewed_product(product).unwrap();
    }
    let id = uuid::Uuid::now_v7();
    let mut receipt = Delivery {
        warehouse_id: None,
        purchase_order: None,
        id,
        received_on: "2026-01-30".into(),
        supplier_id: Some(supplier.id),
        invoice_reference: Some("Native-123".into()),
        notes: Some("Receipt fixture".into()),
        actor_user_id: actor.clone(),
        lines: vec![
            DeliveryLine::reviewed(&left, "2", &generation).unwrap(),
            DeliveryLine::reviewed(&right, "4", &generation).unwrap(),
        ],
    };
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Receipt(receipt.clone()),
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&file).unwrap();
    assert_eq!(store.pending_inventory_documents().unwrap()[0].id(), id);
    web.rest_post(
        "/admin/inventory/receipts",
        json!({
            "actorUserId": actor, "generation": generation, "receivedOn": "2026-01-29",
            "supplierId": null, "invoiceReference": null, "notes": null,
            "idempotencyKey": uuid::Uuid::now_v7().to_string(),
            "lines": [{ "productId": left_id, "version": left.version, "quantity": 5 }],
        }),
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    assert_eq!(
        device
            .transport
            .inventory_product(right_id)
            .unwrap()
            .stock_on_hand,
        1
    );
    let conflict = store
        .conflicts()
        .unwrap()
        .into_iter()
        .find(|row| row.entity_id == id.to_string())
        .unwrap();
    let request = DeliveryReviewRequest {
        warehouse_id: None,
        purchase_order: None,
        id,
        supplier_id: Some(supplier.id),
        product_ids: vec![left_id, right_id],
    };
    let DeliveryReview::Current {
        products,
        supplier: Some(reviewed_supplier),
        ..
    } = device.transport.review_delivery(&request).unwrap()
    else {
        panic!("a rejected receipt must remain available for review");
    };
    store
        .cache_reviewed_supplier(&reviewed_supplier.value, &reviewed_supplier.generation)
        .unwrap();
    for (line, product) in receipt.lines.iter_mut().zip(products) {
        let product = product.unwrap();
        store.remember_reviewed_product(&product).unwrap();
        *line = DeliveryLine::reviewed(&product, &line.quantity.to_string(), &generation).unwrap();
    }
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Receipt(receipt.clone()),
            Some(&conflict.mutation_id),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.pending_inventory_documents().unwrap().is_empty());
    let DeliveryReview::Recorded(document) = device.transport.review_delivery(&request).unwrap()
    else {
        panic!("an existing receipt should be recovered by its original identity");
    };
    assert_eq!(document.generation, generation);
    assert_eq!(document.value.header.id, id);
    assert_eq!(document.value.header.line_count, 2);
    assert_eq!(
        document.value.header.invoice_reference.as_deref(),
        Some("Native-123")
    );
    let page = device.transport.inventory_receipts(1).unwrap();
    assert!(page.value.receipts.iter().any(|row| row.id == id));
    store
        .cache_receipt_page(&page.value, &page.generation)
        .unwrap();
    store.cache_receipt(&document.value, &generation).unwrap();
    assert_eq!(
        store.cached_receipt(id).unwrap().unwrap().header.number,
        document.value.header.number
    );
    assert_eq!(
        device
            .transport
            .inventory_product(left_id)
            .unwrap()
            .stock_on_hand,
        10
    );
    assert_eq!(
        device
            .transport
            .inventory_product(right_id)
            .unwrap()
            .stock_on_hand,
        5
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_portfolio_keeps_drafts_private_and_rechecks_publication_versions() {
    use sob_core::http::{
        PORTFOLIO_LIVE_TOPIC, PortfolioEdit, PortfolioPublication, PortfolioStatus,
        QueuedPortfolioUpload,
    };
    use sob_core::staff_portrait_image::prepare_photo;
    use uuid::Uuid;

    let desktop = proxy_device();
    let mut web = Device::sign_in();
    web.sync();
    let revision = web.store.live_view_revision(PORTFOLIO_LIVE_TOPIC).unwrap();
    let service = desktop
        .transport
        .reviewed_catalog()
        .unwrap()
        .services
        .into_iter()
        .find(|service| service.details.active)
        .unwrap();
    let service_id = service.id.parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fixture.png");
    image::RgbImage::from_pixel(64, 32, image::Rgb([120, 64, 90]))
        .save(&path)
        .unwrap();
    let jpeg = prepare_photo(&path).unwrap();
    let input = PortfolioEdit {
        caption: format!("Synthetic treatment {}", Uuid::now_v7()),
        alt: "Synthetic raster".into(),
        service_id: Some(service_id),
    };
    let key = Uuid::now_v7();
    let replica = dir.path().join("gallery.sqlite");
    let mut store = Store::open(&replica).unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let upload = QueuedPortfolioUpload::new(key, &input, &jpeg).unwrap();
    store
        .queue_portfolio_upload(&generation, &upload, None)
        .unwrap();
    let packet = store.outbox(1).unwrap().pop().unwrap().to_wire();
    drop(store);
    let mut store = Store::open(&replica).unwrap();
    assert_eq!(
        store.pending_portfolio_captions(service_id).unwrap(),
        std::slice::from_ref(&input.caption)
    );
    assert!(
        desktop
            .transport
            .portfolio()
            .unwrap()
            .photos
            .iter()
            .all(|photo| photo.caption != input.caption)
    );
    // Simulate a committed upload whose acknowledgement was lost before Desktop could record it.
    let response = desktop
        .transport
        .push(&PushRequest {
            device_id: "native-portfolio-fixture".into(),
            generation: Some(generation.clone()),
            mutations: vec![packet],
        })
        .unwrap();
    assert!(matches!(
        response.results.first(),
        Some(MutationResult::Applied { .. })
    ));
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(
        store
            .pending_portfolio_captions(service_id)
            .unwrap()
            .is_empty()
    );
    let photos: Vec<_> = desktop
        .transport
        .portfolio()
        .unwrap()
        .photos
        .into_iter()
        .filter(|photo| photo.caption == input.caption)
        .collect();
    assert_eq!(photos.len(), 1);
    let photo = photos.into_iter().next().unwrap();
    web.sync();
    assert!(web.store.live_view_revision(PORTFOLIO_LIVE_TOPIC).unwrap() > revision);
    assert_eq!(photo.status, PortfolioStatus::Draft);
    assert_eq!(photo.service_id, Some(service_id));
    assert_eq!(
        desktop
            .transport
            .upload_portfolio_photo(&generation, key, &input, &jpeg)
            .unwrap()
            .id,
        photo.id
    );
    assert!(
        !desktop
            .transport
            .portfolio_photo(photo.id)
            .unwrap()
            .is_empty()
    );
    let is_public = || {
        web.rest_get(&format!("/portfolio?serviceId={service_id}"))["photos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == json!(photo.id))
    };
    assert!(!is_public());

    let published = desktop
        .transport
        .set_portfolio_publication(&generation, &photo, PortfolioPublication::ConfirmedPublish)
        .unwrap();
    assert!(is_public());
    let unchanged = desktop
        .transport
        .edit_portfolio_photo(&generation, &published, &input)
        .unwrap();
    assert_eq!(unchanged.status, PortfolioStatus::Published);
    assert_eq!(unchanged.version, published.version);
    assert_eq!(
        desktop
            .transport
            .set_portfolio_publication(
                "wrong-fixture-generation",
                &published,
                PortfolioPublication::Unpublish,
            )
            .unwrap_err(),
        TransportError::ReplicaGenerationChanged,
    );
    assert!(is_public());
    assert!(
        desktop
            .transport
            .set_portfolio_publication(&generation, &photo, PortfolioPublication::Unpublish)
            .is_err()
    );
    let edited = desktop
        .transport
        .edit_portfolio_photo(
            &generation,
            &published,
            &PortfolioEdit {
                caption: "Reviewed update".into(),
                ..input
            },
        )
        .unwrap();
    assert_eq!(edited.status, PortfolioStatus::Draft);
    assert!(!is_public());
    desktop
        .transport
        .remove_portfolio_photo(&generation, &edited)
        .unwrap();
    assert!(desktop.transport.portfolio_photo(photo.id).is_err());
}

#[test]
#[ignore = "needs the synthetic product from the production smoke test"]
fn native_product_photo_replays_after_restart_and_checks_the_current_photo_version() {
    use sob_core::product_editor::ProductPhotoProposal;
    use sob_core::staff_portrait_image::prepare_photo;

    let device = proxy_device();
    let web = Device::sign_in();
    let product = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native photo fixture", "priceCents": 950, "openingStock": 3,
            "idempotencyKey": uuid::Uuid::now_v7().to_string(),
        }),
    );
    let id: uuid::Uuid = product["id"].as_str().unwrap().parse().unwrap();
    let temporary = tempfile::tempdir().unwrap();
    let raster = temporary.path().join("fixture.png");
    image::RgbImage::from_pixel(64, 32, image::Rgb([120, 64, 90]))
        .save(&raster)
        .unwrap();
    let jpeg = prepare_photo(&raster).unwrap();
    let path = temporary.path().join("product-photo.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    store
        .queue_product_photo(
            &generation,
            ProductPhotoProposal::new(id, None, Some(&jpeg)).unwrap(),
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert!(store.pending_product_photo(id).unwrap());
    assert_eq!(
        store
            .queued_product_photo(id)
            .unwrap()
            .unwrap()
            .image()
            .unwrap(),
        Some(jpeg.clone())
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let confirmed = device.transport.inventory_product(id).unwrap();
    let first = confirmed.photo_version.unwrap();
    assert!(
        !device
            .transport
            .inventory_product_photo(id, first)
            .unwrap()
            .is_empty()
    );
    assert_eq!(confirmed.stock_on_hand, 3);
    assert_eq!(confirmed.version, 1);
    assert!(!store.pending_product_photo(id).unwrap());
    assert!(store.queued_product_photo(id).unwrap().is_none());
    store
        .queue_product_photo(
            &generation,
            ProductPhotoProposal::new(id, Some(first), None).unwrap(),
            None,
        )
        .unwrap();

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let mut replacement =
        serde_json::to_value(ProductPhotoProposal::new(id, Some(first), Some(&jpeg)).unwrap())
            .unwrap();
    replacement.as_object_mut().unwrap().remove("id");
    ureq::put(&format!(
        "{}{prefix}/admin/inventory/products/{id}/photo",
        web.base
    ))
    .header("Cookie", &web.cookie)
    .header("Origin", &web.base)
    .content_type("application/json")
    .send(replacement.to_string())
    .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store.conflicts().unwrap().pop().unwrap();
    assert_eq!(conflict.reason, "conflict");
    let latest = device
        .transport
        .inventory_product(id)
        .unwrap()
        .photo_version
        .unwrap();
    assert_ne!(latest, first);
    assert!(device.transport.inventory_product_photo(id, first).is_err());
    store
        .queue_product_photo(
            &generation,
            ProductPhotoProposal::new(id, Some(latest), None).unwrap(),
            Some(&conflict.mutation_id),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let removed = device.transport.inventory_product(id).unwrap();
    assert!(removed.photo_version.is_none());
    assert_eq!(removed.stock_on_hand, 3);
    assert_eq!(removed.version, 1);
    assert_eq!(
        device
            .transport
            .inventory_movements(id, 1)
            .unwrap()
            .pagination
            .total,
        1
    );
}

#[test]
#[ignore = "needs the synthetic product from the production smoke test"]
fn native_product_creation_and_edits_resume_without_touching_stock_history() {
    use sob_core::product_editor::{ProductDraft, ProductProposal, ProductReview};

    let device = proxy_device();
    let web = Device::sign_in();
    let temporary = tempfile::tempdir().unwrap();
    let path = temporary.path().join("product-catalogue.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    assert!(store.can_queue_product_edits());
    let generation = store.verified_reviewed_generation().unwrap();
    let id = uuid::Uuid::now_v7();
    let original = ProductDraft {
        name: "Native offline product".into(),
        opening_stock: 7,
        price_cents: 1290,
        description: Some("First line\nSecond line".into()),
        ..Default::default()
    };
    assert!(
        store
            .queue_product_edit(&generation, id, None, original.clone(), None)
            .unwrap()
    );
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(store.pending_product_edits().unwrap()[0].fields, original);
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let confirmed = device.transport.inventory_product(id).unwrap();
    assert_eq!(confirmed.stock_on_hand, 7);
    assert_eq!(confirmed.description, original.description);
    store.remember_reviewed_product(&confirmed).unwrap();
    drop(store);
    let mut store = Store::open(&path).unwrap();
    let cached = store.reviewed_products().unwrap().remove(0);
    assert_eq!(cached.id, id);
    assert_eq!(cached.stock_on_hand, 7);
    let review = ProductReview::new(&confirmed).unwrap();
    let renamed = ProductDraft {
        name: "Native offline rename".into(),
        ..review.fields.clone()
    };
    assert!(
        store
            .queue_product_edit(&generation, id, Some(&review), renamed.clone(), None)
            .unwrap()
    );
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::patch(&format!(
        "{}{prefix}/admin/inventory/products/{id}",
        web.base
    ))
    .header("Cookie", &web.cookie)
    .header("Origin", &web.base)
    .content_type("application/json")
    .send(json!({"version":review.version, "brand":"Cloud brand", "priceCents":1500}).to_string())
    .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store.conflicts().unwrap().pop().unwrap();
    let proposal: ProductProposal = serde_json::from_value(conflict.payload).unwrap();
    let latest = ProductReview::new(&device.transport.inventory_product(id).unwrap()).unwrap();
    let rebased = proposal
        .fields
        .rebase(&proposal.reviewed.unwrap().fields, &latest.fields, false)
        .unwrap();
    assert!(
        store
            .queue_product_edit(
                &generation,
                id,
                Some(&latest),
                rebased,
                Some(&conflict.mutation_id)
            )
            .unwrap()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let result = web.rest_get(&format!("/admin/inventory/products/{id}"));
    assert_eq!(result["name"], renamed.name);
    assert_eq!(result["brand"], "Cloud brand");
    assert_eq!(result["priceCents"], 1500);
    assert_eq!(result["stockOnHand"], 7);
    let movements = device.transport.inventory_movements(id, 1).unwrap();
    assert_eq!(movements.pagination.total, 1);
    assert_eq!(movements.movements[0].kind, StockKind::Opening);
    assert!(store.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the synthetic product from the production smoke test"]
fn native_inventory_filters_match_totals_and_the_full_csv_through_the_proxy() {
    use sob_core::inventory::{ProductActivity, ProductPageSize, ProductSort};

    let device = proxy_device();
    let web = Device::sign_in();
    let prefix = format!("Proxy inventory {}", uuid::Uuid::now_v7());
    let category = format!("{prefix} category");
    for number in 1..=22 {
        web.rest_post(
            "/admin/inventory/products",
            json!({
                "name": format!("{prefix} {number:02}"),
                "category": category,
                "brand": "Native catalogue QA",
                "openingStock": number,
                "lowStockThreshold": 21,
                "costCents": 123,
                "priceCents": 246,
                "resellable": number != 22,
                "idempotencyKey": uuid::Uuid::now_v7().to_string(),
            }),
        );
    }

    let mut query = ProductQuery::new(&prefix, false).unwrap();
    query.category = Some(category.clone());
    query.brand = Some("Native catalogue QA".into());
    query.resellable = Some(true);
    query.low_stock = true;
    query.sort = ProductSort::NameDescending;
    let facets = device.transport.inventory_facets().unwrap();
    assert!(facets.categories.contains(&category));
    assert!(facets.brands.contains(&"Native catalogue QA".into()));
    let first = device.transport.inventory_products(&query, 1).unwrap();
    assert_eq!(first.pagination.total, 21);
    assert_eq!(first.products.len(), 20);
    assert_eq!(first.products[0].name, format!("{prefix} 21"));
    assert_eq!(first.products[0].stock_on_hand, 21);
    let second = device.transport.inventory_products(&query, 2).unwrap();
    assert_eq!(second.products[0].name, format!("{prefix} 01"));
    let report = device.transport.inventory_report(&query).unwrap();
    assert_eq!(report.products, 21);
    assert_eq!(report.low_stock_products, 21);
    assert_eq!(report.on_hand, (1..=21).sum::<u64>());
    assert_eq!(
        report.valuation.unwrap().known_cost_cents,
        ((1..=21).sum::<u64>() * 123).to_string()
    );
    let mut bytes = Vec::new();
    device
        .transport
        .write_inventory_products_csv(&query, &mut bytes)
        .unwrap();
    let csv = String::from_utf8(bytes).unwrap();
    assert_eq!(csv.lines().count(), 22);
    assert!(
        csv.find(&format!("{prefix} 21")).unwrap() < csv.find(&format!("{prefix} 01")).unwrap()
    );
    assert!(!csv.contains(&format!("{prefix} 22")));

    query.page_size = ProductPageSize::Fifty;
    assert_eq!(
        device
            .transport
            .inventory_products(&query, 1)
            .unwrap()
            .products
            .len(),
        21
    );
    query.activity = ProductActivity::Archived;
    assert_eq!(
        device.transport.inventory_report(&query).unwrap().products,
        0
    );
}

#[test]
#[ignore = "needs the synthetic product from the production smoke test"]
fn native_inventory_round_trips_pack_and_stock_through_the_proxy() {
    let id = env("SOB_TEST_INVENTORY_PRODUCT").parse().unwrap();
    let device = proxy_device();
    let browser = Device::sign_in();
    let query = ProductQuery::new(" SMOKE-PHOTO ", false).unwrap();
    let page = device.transport.inventory_products(&query, 1).unwrap();
    assert_eq!(page.products.len(), 1);
    assert_eq!(page.products[0].id, id);
    let product = device.transport.inventory_product(id).unwrap();
    assert!(product.can_manage);
    assert!(product.package_content.is_none());
    let mut replica = Store::open_in_memory().unwrap();
    sync::pull_all(&mut replica, device.transport.as_ref()).unwrap();
    let previous = replica.live_view_revision(INVENTORY_TOPIC).unwrap();

    let pack = PackageContent::parse("12,50", "ml").unwrap().unwrap();
    let saved = device
        .transport
        .update_inventory_content(id, product.version, Some(&pack))
        .unwrap();
    assert_eq!(saved.stock_on_hand, product.stock_on_hand);
    assert_eq!(saved.stock_reserved, product.stock_reserved);
    let path = format!("/admin/inventory/products/{id}");
    assert_eq!(
        browser.rest_get(&path)["packageContent"],
        json!({"quantity": "12.5", "unit": "ml"})
    );
    sync::pull_all(&mut replica, device.transport.as_ref()).unwrap();
    assert!(replica.live_view_revision(INVENTORY_TOPIC).unwrap() > previous);
    assert!(matches!(
        device
            .transport
            .update_inventory_content(id, product.version, None),
        Err(ContentWriteError::Conflict)
    ));

    let mut change = ureq::patch(&format!("{}/api{path}", browser.base))
        .header("Cookie", &browser.cookie)
        .header("Origin", &browser.base)
        .content_type("application/json")
        .send(
            json!({"version": saved.version, "packageContent": {"quantity":"3","unit":"pzs."}})
                .to_string(),
        )
        .unwrap();
    assert_eq!(change.status().as_u16(), 200);
    let _ = change.body_mut().read_to_string().unwrap();
    let refreshed = device.transport.inventory_product(id).unwrap();
    assert_eq!(
        refreshed.package_content,
        PackageContent::parse("3", "pzs.").unwrap()
    );
    assert_eq!(refreshed.stock_on_hand, product.stock_on_hand);
    assert_eq!(refreshed.stock_reserved, product.stock_reserved);
    let cleared = device
        .transport
        .update_inventory_content(id, refreshed.version, None)
        .unwrap();
    assert!(cleared.package_content.is_none());
    assert!(browser.rest_get(&path)["packageContent"].is_null());
    device.assert_inventory_patch_scope(&path, cleared.version);

    let delivery =
        PendingStock::prepare(&cleared, StockKind::Receive, "3", "Desktop delivery").unwrap();
    let stale_count =
        PendingStock::prepare(&cleared, StockKind::Count, "1", "Stale stock count").unwrap();
    let pending_dir = tempfile::tempdir().unwrap();
    let pending_path = pending_dir.path().join("inventory.sqlite");
    let local = Store::open(&pending_path).unwrap();
    assert!(local.reserve_pending_stock(&delivery).unwrap());
    assert!(!local.reserve_pending_stock(&stale_count).unwrap());
    let first = device.transport.move_inventory_stock(&delivery).unwrap();
    assert_eq!(first.stock_on_hand, cleared.stock_on_hand + 3);
    drop(local); // The server may have committed, but the app has not acknowledged its response.

    let local = Store::open(&pending_path).unwrap();
    let recovered = local.pending_stock(id).unwrap().unwrap();
    assert_eq!(recovered, delivery);
    assert_eq!(
        device
            .transport
            .move_inventory_stock(&recovered)
            .unwrap()
            .version,
        first.version
    );
    assert!(local.clear_pending_stock(&recovered).unwrap());

    assert!(matches!(
        device.transport.move_inventory_stock(&stale_count),
        Err(StockWriteError::Conflict)
    ));
    let mut obsolete =
        PendingStock::prepare(&first, StockKind::Count, "1", "Previous history count").unwrap();
    obsolete.command.generation = format!("old-{}", uuid::Uuid::now_v7());
    assert!(matches!(
        device.transport.move_inventory_stock(&obsolete),
        Err(StockWriteError::Transport(
            TransportError::ReplicaGenerationChanged
        ))
    ));

    let usage = PendingStock::prepare(&first, StockKind::Consume, "1", "Desktop usage").unwrap();
    let used = device.transport.move_inventory_stock(&usage).unwrap();
    let count =
        PendingStock::prepare(&used, StockKind::Count, "1", "Confirmed physical count").unwrap();
    assert_eq!(
        device
            .transport
            .move_inventory_stock(&count)
            .unwrap()
            .stock_on_hand,
        1
    );
    assert_eq!(browser.rest_get(&path)["stockOnHand"], 1);
    let movements = device.transport.inventory_movements(id, 1).unwrap();
    assert_eq!(
        movements
            .movements
            .iter()
            .filter(|entry| entry.reason == "Desktop delivery")
            .count(),
        1
    );
    assert_eq!(
        movements
            .movements
            .iter()
            .filter(|entry| matches!(
                entry.kind,
                StockKind::Receive | StockKind::Consume | StockKind::Count
            ))
            .count(),
        3
    );
    assert!(local.reserve_pending_stock(&count).unwrap());
    assert!(!local.clear_pending_stock(&recovered).unwrap());
    assert_eq!(local.pending_stock(id).unwrap(), Some(count));
    let ledger_path = "/admin/inventory/movements";
    let query =
        LedgerQuery::new(" Desktop ", Some(LedgerKind::Movement(StockKind::Receive))).unwrap();
    let ledger = device.transport.inventory_ledger(&query, 1).unwrap();
    let web_ledger = browser.rest_get(&format!("{ledger_path}?search=Desktop&kind=receive"));
    assert_eq!(ledger.pagination.total, 1);
    assert_eq!(
        ledger.pagination.total,
        web_ledger["pagination"]["total"].as_u64().unwrap()
    );
    let [delivery] = ledger.movements.as_slice() else {
        panic!("expected one delivery after replay");
    };
    assert_eq!(
        delivery.movement.id.to_string(),
        web_ledger["movements"][0]["id"].as_str().unwrap()
    );
    assert_eq!(delivery.movement.product_id, id);
    assert_eq!(delivery.sku, "SMOKE-PHOTO");
    let mut anchored_query = query.clone();
    let anchor = ledger
        .anchor
        .expect("the ledger should anchor the filtered page");
    assert_eq!(web_ledger["anchor"].as_str().unwrap(), anchor);
    anchored_query.anchor = Some(anchor);
    let current = device.transport.inventory_product(id).unwrap();
    let newer =
        PendingStock::prepare(&current, StockKind::Receive, "1", "Newer desktop delivery").unwrap();
    device.transport.move_inventory_stock(&newer).unwrap();
    let pinned = device
        .transport
        .inventory_ledger(&anchored_query, 1)
        .unwrap();
    assert_eq!(pinned.pagination.total, 1);
    assert!(pinned.has_newer);
    assert_eq!(pinned.movements[0].movement.id, delivery.movement.id);
    assert_eq!(
        device
            .transport
            .inventory_ledger(&query, 1)
            .unwrap()
            .pagination
            .total,
        2
    );
    let mut csv = Vec::new();
    device
        .transport
        .write_inventory_ledger_csv(&anchored_query, &mut csv)
        .unwrap();
    let csv = String::from_utf8(csv).unwrap();
    assert_eq!(csv.lines().count(), 2);
    assert!(csv.contains("Desktop delivery") && csv.contains("unit_cost_cents"));
    assert!(!csv.contains("Desktop usage"));
    assert!(!csv.contains("Newer desktop delivery"));
    device.assert_inventory_ledger_is_read_only();
    device.disconnect_and_check(&format!("/api{ledger_path}"));
    assert!(matches!(
        device.transport.inventory_ledger(&query, 1),
        Err(TransportError::Unauthorized),
    ));
}

impl Device {
    fn sign_in() -> Self {
        let base = env("SOB_TEST_API_URL");
        let auth = Arc::new(BetterAuthSession::new(&base));
        // Each replica still has its own SQLite file, device ID and transport. Reuse the
        // owner's session so adding scenarios does not exhaust the production login limit.
        static SESSION: OnceLock<sob_core::auth::Session> = OnceLock::new();
        let session = SESSION
            .get_or_init(|| {
                auth.sign_in(&Credentials {
                    email: env("SOB_TEST_EMAIL"),
                    password: env("SOB_TEST_PASSWORD"),
                })
                .expect("sign in against the real API")
            })
            .clone();
        let cookie = session.cookie.clone();
        let handle: SessionHandle = Arc::new(RwLock::new(Some(session)));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("replica.db");
        Self {
            store: Store::open(&path).unwrap(),
            transport: Arc::new(HttpTransport::new(&base, handle, auth)),
            base,
            cookie,
            _dir: dir,
            path,
        }
    }

    /// A replica signed in as another account (its own session, not the shared owner one).
    fn sign_in_as(email: &str, password: &str) -> Self {
        let base = env("SOB_TEST_API_URL");
        let auth = Arc::new(BetterAuthSession::new(&base));
        let session = auth
            .sign_in(&Credentials {
                email: email.to_string(),
                password: password.to_string(),
            })
            .expect("sign in as the second account");
        let cookie = session.cookie.clone();
        let handle: SessionHandle = Arc::new(RwLock::new(Some(session)));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("replica.db");
        Self {
            store: Store::open(&path).unwrap(),
            transport: Arc::new(HttpTransport::new(&base, handle, auth)),
            base,
            cookie,
            _dir: dir,
            path,
        }
    }

    fn sync(&mut self) -> sync::CycleReport {
        sync::sync_cycle(&mut self.store, &*self.transport)
            .expect("sync cycle against the real API")
    }

    fn rest_get(&self, path: &str) -> serde_json::Value {
        let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
        let mut resp = ureq::get(&format!("{}{prefix}{path}", self.base))
            .header("Cookie", &self.cookie)
            .call()
            .unwrap();
        serde_json::from_str(&resp.body_mut().read_to_string().unwrap()).unwrap()
    }

    #[track_caller]
    fn rest_post(&self, path: &str, body: serde_json::Value) -> serde_json::Value {
        let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
        let mut resp = ureq::post(&format!("{}{prefix}{path}", self.base))
            .header("Cookie", &self.cookie)
            .header("Content-Type", "application/json")
            .send(body.to_string())
            .unwrap();
        serde_json::from_str(&resp.body_mut().read_to_string().unwrap()).unwrap()
    }
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn the_native_team_week_matches_the_server_after_sync_and_reopens_offline() {
    let mut desktop = Device::sign_in();
    desktop.sync();
    let staff = catalog(&desktop).staff;
    let timezone = salon_tz(&desktop.store).unwrap();
    let date = Utc::now().with_timezone(&timezone).date_naive() + Span::days(19);
    let path = format!("/admin/staff/{staff}/date-shifts");
    let selection = json!({"mode":"edit", "changes":[{"date":date.to_string(), "ranges":[{"startTime":"11:00", "endTime":"16:00"}]}]});
    let review = desktop.rest_post(&format!("{path}/preview"), selection.clone());
    desktop.rest_post(&path, json!({"selection":selection, "reviewHash":review["reviewHash"], "idempotencyKey":uuid::Uuid::now_v7().to_string()}));
    let (start, end) = calendar::local_day_range(timezone, date);
    desktop.rest_post(&format!("/admin/staff/{staff}/time-off"), json!({"startsAt":start.to_rfc3339(), "endsAt":end.to_rfc3339(), "reason":"Synthetic private reason"}));
    desktop.sync();

    let reopened = Store::open(&desktop.path).unwrap();
    let offline = sob_core::team_shifts::team_week(&reopened, date).unwrap();
    let published = desktop.rest_get(&format!("/admin/staff/team-shifts?week={}", offline.week));
    let column = date.weekday().num_days_from_monday() as usize;
    let native = offline
        .members
        .iter()
        .find(|member| member.id == staff)
        .unwrap();
    let web = published["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["id"] == staff)
        .unwrap();
    assert_eq!(native.days[column].ranges[0].start_time, "11:00");
    assert_eq!(
        native.days[column].ranges[0].start_time,
        web["days"][column]["ranges"][0]["startTime"]
            .as_str()
            .unwrap()
    );
    assert!(native.days[column].custom && native.days[column].absences[0].full_day);
    assert!(!native.days[column].absences[0].pending);
    assert_eq!(web["days"][column]["absences"][0]["fullDay"], true);
}

struct Catalog {
    staff: String,
    other_staff: String,
    haircut: String,
}

fn catalog(d: &Device) -> Catalog {
    // The seeded stylists by name: scenarios add team members, such as the inbox receptionist.
    let all = d.store.staff().unwrap();
    let seeded = |name: &str| {
        all.iter()
            .find(|member| member.display_name == name)
            .unwrap_or_else(|| panic!("the seed has {name}, got {all:?}"))
            .clone()
    };
    let staff = [seeded("Stylist A"), seeded("Stylist B")];
    let haircut = d
        .store
        .services()
        .unwrap()
        .into_iter()
        .find(|s| s.name == "Corte de pelo")
        .expect("seeded Corte de pelo");
    Catalog {
        staff: staff[0].id.clone(),
        other_staff: staff[1].id.clone(),
        haircut: haircut.id,
    }
}

fn jitter(modulo: u64) -> u64 {
    let b = uuid::Uuid::now_v7().into_bytes();
    u64::from_le_bytes(b[8..16].try_into().unwrap()) % modulo
}

/// A free 60-minute slot, with 2 more free hours after it, inside the staff member's working
/// hours, a few days from now (after the minimum-notice window, before the advance limit).
fn free_slot(d: &Device, staff_id: &str) -> DateTime<Utc> {
    free_slot_matching(d, staff_id, |_| true)
}

fn free_slot_matching(
    d: &Device,
    staff_id: &str,
    matches_fixture: impl Fn(DateTime<Utc>) -> bool,
) -> DateTime<Utc> {
    let tz = salon_tz(&d.store).unwrap();
    let hours = d.store.working_hours().unwrap();
    // Earlier scenarios leave real date overrides behind. This helper picks weekly hours only.
    let overrides: std::collections::HashSet<_> = d
        .store
        .date_shifts()
        .unwrap()
        .into_iter()
        .filter(|shift| shift.staff_id == staff_id && shift.ranges.is_some())
        .map(|shift| shift.date)
        .collect();
    for _ in 0..200 {
        let day = (Utc::now() + Span::days(4 + jitter(40) as i64))
            .with_timezone(&tz)
            .date_naive();
        if overrides.contains(&day.to_string()) {
            continue;
        }
        let weekday = day.weekday().num_days_from_sunday() as i64;
        let Some(h) = hours
            .iter()
            .find(|h| h.staff_id == staff_id && h.weekday == weekday)
        else {
            continue;
        };
        let start = NaiveTime::parse_from_str(&h.start_time[..5], "%H:%M").unwrap();
        let end = NaiveTime::parse_from_str(&h.end_time[..5], "%H:%M").unwrap();
        let room_min = (end - start).num_minutes() - 180;
        if room_min < 0 {
            continue;
        }
        let at = start + Span::minutes(15 * jitter(room_min as u64 / 15 + 1) as i64);
        let t = tz
            .from_local_datetime(&day.and_time(at))
            .single()
            .unwrap()
            .with_timezone(&Utc);
        let busy = d
            .store
            .appointments_between(
                (t - Span::hours(1)).timestamp_millis(),
                (t + Span::hours(3)).timestamp_millis(),
            )
            .unwrap()
            .iter()
            .any(|a| a.staff_id == staff_id && a.status != AppointmentStatus::Cancelled);
        if !busy && matches_fixture(t) {
            return t;
        }
    }
    panic!("no free slot found; clean the test database");
}

fn booking(c: &Catalog, staff: &str, client: &str, at: DateTime<Utc>) -> NewAppointment {
    NewAppointment {
        last_service_minutes: None,
        overbook: false,
        staff_id: staff.into(),
        service_ids: vec![c.haircut.clone()],
        starts_at: at,
        client_id: client.into(),
        notes: Some("headless sync test".into()),
        override_notice: false,
        client_message: None,
    }
}

fn day_items(d: &Device, at: DateTime<Utc>, staff: &str) -> Vec<calendar::CalendarItem> {
    let tz = salon_tz(&d.store).unwrap();
    let view = calendar::day_view(&d.store, at.with_timezone(&tz).date_naive()).unwrap();
    view.columns
        .into_iter()
        .find(|c| c.staff.id == staff)
        .map(|c| c.items)
        .unwrap_or_default()
}

fn eur_booking(desk: &mut Device, price: u32, discount: Option<u32>) -> Appointment {
    desk.sync();
    let catalog = catalog(desk);
    let starts_at = free_slot(desk, &catalog.staff);
    let client = if let Some(discount) = discount {
        let id = uuid::Uuid::now_v7().to_string();
        let saved = desk.rest_post(
            "/admin/clients",
            json!({
                "id": id, "name": "Synthetic cash client",
                "contactDetails": { "discountBasisPoints": discount },
            }),
        );
        assert_eq!(saved["id"], id);
        id
    } else {
        ops::create_client(&mut desk.store, "Synthetic settlement", None).unwrap()
    };
    let service = desk.rest_post(
        "/admin/services",
        json!({
            "name": "Settlement fixture",
            "durationMinutes": 45,
            "bufferMinutes": 15,
            "priceCents": price,
            "currency": "EUR",
            "staffIds": [catalog.staff],
        }),
    );
    let mut input = booking(&catalog, &catalog.staff, &client, starts_at);
    input.service_ids = vec![service["id"].as_str().unwrap().to_owned()];
    desk.sync();
    let id = ops::create_appointment(&mut desk.store, input).unwrap();
    desk.sync();
    desk.store.appointment(&id).unwrap().unwrap()
}

fn imported_eur_booking(desk: &mut Device, price: u32) -> Appointment {
    let appointment = eur_booking(desk, price, None);
    let id = appointment.id;
    let annotations = json!({
        "rows": [{
            "appointmentId": id,
            "appointmentVersion": appointment.version,
            "contextVersion": 0,
            "servicePosition": 0,
            "requestedStaffId": appointment.staff_id,
            "internalNote": "Synthetic private internal note",
            "customerComment": "Synthetic private customer comment",
            "invoiced": true,
            "paid": true,
            "sourceRef": format!("synthetic-{id}"),
        }],
    });
    let review = desk.rest_post("/appointments/booksy-context/preview", annotations.clone());
    desk.rest_post(
        "/appointments/booksy-context/import",
        json!({ "input": annotations, "reviewHash": review["reviewHash"] }),
    );
    desk.sync();
    desk.store.appointment(&id).unwrap().unwrap()
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_walk_in_sale_replays_and_updates_web_stock_through_the_proxy() {
    let browser = Device::sign_in();
    let client_id = uuid::Uuid::now_v7();
    let other_client_id = uuid::Uuid::now_v7();
    for (id, name) in [
        (client_id, "Synthetic receipt client"),
        (other_client_id, "Synthetic unrelated client"),
    ] {
        let client = browser.rest_post("/admin/clients", json!({ "id": id, "name": name }));
        assert_eq!(client["id"], id.to_string());
    }
    let product = browser.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Synthetic walk-in product",
            "sku": "SMOKE-WALK-IN",
            "idempotencyKey": uuid::Uuid::now_v7(),
            "openingStock": 3,
            "priceCents": 2100,
            "unitLabel": "unit",
            "resellable": true,
        }),
    );
    let product_id = uuid::Uuid::parse_str(product["id"].as_str().unwrap()).unwrap();
    let device = proxy_device();
    let query = ProductQuery::new("SMOKE-WALK-IN", false).unwrap();
    assert!(
        device
            .transport
            .products_for_sale(&query, 1)
            .unwrap()
            .products
            .iter()
            .any(|p| p.id == product_id)
    );
    let before = device.transport.inventory_product(product_id).unwrap();
    assert!(device.transport.can_assign_walk_in_sales().unwrap());
    let reviewed_base = device
        .transport
        .walk_in_catalog_price(sob_core::billing::SaleCatalogKind::Product, product_id)
        .unwrap();
    assert_eq!(reviewed_base, 2100);
    let mut staff_lookup = Device::sign_in();
    staff_lookup.sync();
    let staff_id: uuid::Uuid = catalog(&staff_lookup).staff.parse().unwrap();
    let sale = WalkInSale {
        idempotency_key: uuid::Uuid::now_v7(),
        client_id: Some(client_id),
        staff_id: Some(staff_id),
        use_client_discount: None,
        lines: vec![
            SaleItem::Product {
                product_id,
                quantity: 2,
                catalog_price_review: Some(sob_core::billing::CatalogPriceReview {
                    expected_unit_amount_cents: reviewed_base,
                    unit_amount_cents: 2000,
                    reason: "Agreed stock price".into(),
                }),
                staff_id: None,
            },
            SaleItem::Custom {
                description: "Synthetic extra".into(),
                unit_amount_cents: 500,
                quantity: 1,
                staff_id: None,
            },
        ],
        discount_cents: 400,
        tip_cents: 100,
    };
    let mut stale = sale.clone();
    if let SaleItem::Product {
        catalog_price_review: Some(review),
        ..
    } = &mut stale.lines[0]
    {
        review.expected_unit_amount_cents -= 1;
    }
    assert!(matches!(
        device.transport.create_walk_in_sale(&stale),
        Err(sob_core::billing::WalkInSaleError::PriceChanged)
    ));
    let receipt = device.transport.create_walk_in_sale(&sale).unwrap();
    assert!(receipt.appointment_id.is_none());
    assert_eq!(receipt.total_cents, 4200);
    assert_eq!(
        device.transport.create_walk_in_sale(&sale).unwrap().id,
        receipt.id
    );
    let paid = device
        .transport
        .record_checkout_payment(
            &receipt,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 4200),
        )
        .unwrap();
    assert_eq!(paid.status, "paid");
    let web = browser.rest_get(&format!("/admin/commerce/checkouts/{}", receipt.id));
    assert_eq!(web["paidCents"], 4200);
    assert_eq!(web["staffId"], staff_id.to_string());
    let mut filters = sob_core::billing::CheckoutHistoryFilters {
        search: "Synthetic walk-in product".into(),
        status: Some("paid"),
        method: Some("external_card"),
        group_by: Some(sob_core::billing::CheckoutHistoryGroup::Day),
        ..Default::default()
    };
    let unscoped = device.transport.checkout_history(&filters, 1).unwrap();
    assert!(
        unscoped
            .checkouts
            .iter()
            .any(|sale| sale.id.to_string() == receipt.id)
    );
    filters.client_id = Some(client_id);
    let history = device.transport.checkout_history(&filters, 1).unwrap();
    let totals = history.group_totals.as_ref().unwrap();
    let web_history = browser.rest_get(&format!(
        "/admin/commerce/checkouts?clientId={client_id}&search=Synthetic%20walk-in%20product&status=paid&method=external_card&groupBy=day",
    ));
    assert_eq!(history.total, 1);
    let unrelated = device
        .transport
        .checkout_history(
            &sob_core::billing::CheckoutHistoryFilters {
                client_id: Some(other_client_id),
                group_by: Some(sob_core::billing::CheckoutHistoryGroup::Day),
                ..Default::default()
            },
            1,
        )
        .unwrap();
    assert_eq!(unrelated.total, 0);
    assert!(unrelated.checkouts.is_empty() && unrelated.group_totals.unwrap().rows.is_empty());
    assert_eq!(web_history["groupTotals"]["timezone"], totals.timezone);
    let row = totals.rows.first().unwrap();
    assert_eq!(row.paid_cents, 4200);
    assert_eq!(row.refunded_cents, 0);
    assert_eq!(row.receipts, 1);
    assert_eq!(
        web_history["groupTotals"]["rows"][0]["paidCents"],
        row.paid_cents
    );
    let saved = history
        .checkouts
        .iter()
        .find(|sale| sale.id.to_string() == receipt.id)
        .unwrap();
    assert_eq!(saved.status, "paid");
    assert_eq!(
        device
            .transport
            .open_saved_checkout(saved.id)
            .unwrap()
            .paid_cents,
        4200
    );
    let after = device.transport.inventory_product(product_id).unwrap();
    assert_eq!(after.stock_on_hand, before.stock_on_hand - 2);
    assert_eq!(after.stock_reserved, 0);

    let unpaid = WalkInSale {
        idempotency_key: uuid::Uuid::now_v7(),
        lines: vec![SaleItem::Product {
            product_id,
            quantity: 1,
            catalog_price_review: None,
            staff_id: None,
        }],
        discount_cents: 0,
        tip_cents: 0,
        ..sale.clone()
    };
    let open = device.transport.create_walk_in_sale(&unpaid).unwrap();
    assert_eq!(
        device
            .transport
            .inventory_product(product_id)
            .unwrap()
            .stock_reserved,
        1
    );
    let voided = device.transport.void_checkout(&open).unwrap();
    assert_eq!(voided.status, "void");
    assert_eq!(device.transport.void_checkout(&open).unwrap().id, voided.id);
    assert_eq!(
        device
            .transport
            .inventory_product(product_id)
            .unwrap()
            .stock_reserved,
        0
    );

    let payment = paid.recordable_refunds_available().next().unwrap();
    let refund = sob_core::billing::RefundAttempt::new(1200, "Synthetic partial return").unwrap();
    let updated = device
        .transport
        .record_checkout_refund(&paid, payment.id, &refund)
        .unwrap();
    assert_eq!(updated.status, "partially_refunded");
    assert_eq!(
        updated
            .recordable_refunds_available()
            .next()
            .unwrap()
            .available,
        3000
    );
    let replayed = device
        .transport
        .record_checkout_refund(&paid, payment.id, &refund)
        .unwrap();
    assert_eq!(replayed.refunds.len(), 1);
    let web = browser.rest_get(&format!("/admin/commerce/checkouts/{}", receipt.id));
    assert_eq!(web["refundedCents"], 1200);
    assert_eq!(
        device
            .transport
            .inventory_product(product_id)
            .unwrap()
            .stock_on_hand,
        before.stock_on_hand - 2
    );
    let line = updated.returnable_products().next().unwrap();
    let actor = browser.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let attempt = updated
        .stock_return(line.id, 1, "Synthetic returned product", actor)
        .unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let replica = scratch.path().join("stock-return.db");
    let receipt_id = updated.id.parse().unwrap();
    let actor_id = browser.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        Store::open(&replica)
            .unwrap()
            .reserve_stock_return(&attempt)
            .unwrap()
    );
    // The first write may commit before Desktop can record its acknowledgement.
    device.transport.return_inventory_stock(&attempt).unwrap();
    let persisted = Store::open(&replica).unwrap();
    assert!(!persisted.reserve_stock_return(&attempt).unwrap());
    let attempt = persisted
        .pending_stock_return(receipt_id, &actor_id)
        .unwrap()
        .unwrap();
    let stock = device.transport.return_inventory_stock(&attempt).unwrap();
    assert_eq!(stock.stock_on_hand, before.stock_on_hand - 1);
    assert_eq!(
        device
            .transport
            .return_inventory_stock(&attempt)
            .unwrap()
            .stock_on_hand,
        stock.stock_on_hand
    );
    persisted.clear_stock_return(&attempt).unwrap();
    assert!(
        persisted
            .pending_stock_return(receipt_id, &actor_id)
            .unwrap()
            .is_none()
    );
    let current = browser.rest_get(&format!("/admin/commerce/checkouts/{}", receipt.id));
    assert_eq!(current["refundedCents"], 1200);
    let cloud_stock = browser.rest_get(&format!("/admin/inventory/products/{product_id}"));
    assert_eq!(cloud_stock["stockOnHand"], before.stock_on_hand - 1);
}

#[test]
#[ignore = "needs the isolated web gateway with synthetic Redsys and Bizum configured"]
fn native_prepares_card_and_bizum_then_reopens_same_bank_order_through_the_proxy() {
    let mut browser = Device::sign_in();
    browser.sync();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let device = proxy_device();
    let base = env("SOB_TEST_API_URL");
    for (method, name) in [
        (ReceiptTender::OnlineCard, "online_card"),
        (ReceiptTender::OnlineBizum, "online_bizum"),
    ] {
        let receipt = device
            .transport
            .create_walk_in_sale(&WalkInSale {
                idempotency_key: uuid::Uuid::now_v7(),
                client_id: None,
                staff_id: None,
                use_client_discount: None,
                lines: vec![SaleItem::Custom {
                    description: "Synthetic Redsys handoff".into(),
                    unit_amount_cents: 4200,
                    quantity: 1,
                    staff_id: None,
                }],
                discount_cents: 0,
                tip_cents: 0,
            })
            .unwrap();
        let attempt = PaymentAttempt::for_bank(method, 1500, &receipt, &generation).unwrap();
        for _ in 0..2 {
            let (pending, handoff) = device
                .transport
                .record_checkout_payment_with_handoff(&receipt, &attempt)
                .unwrap();
            assert_eq!(handoff, pending.hosted_bank_payment_id());
            assert_eq!(pending.paid_cents, 0);
            assert!(pending.has_hosted_bank_payment());
        }
        let endpoint = format!("/admin/commerce/checkouts/{}", receipt.id);
        let web = browser.rest_get(&endpoint);
        assert_eq!(web["payments"].as_array().unwrap().len(), 1);
        let pending = &web["payments"][0];
        assert_eq!(pending["method"], name);
        assert_eq!(pending["amountCents"], 1500);
        let payment = pending["id"].as_str().unwrap();
        let cookie = device
            .browser_bank_payment_cookie(receipt.id.parse().unwrap(), payment.parse().unwrap());
        let mut response = ureq::post(&format!("{base}/api{endpoint}/payments/{payment}/continue"))
            .header("Origin", &base)
            .header("Cookie", cookie)
            .content_type("application/json")
            .send("{}")
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        let form: serde_json::Value =
            serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
        assert_eq!(
            form["action"],
            "https://sis-t.redsys.es:25443/sis/realizarPago"
        );
        assert_eq!(form["fields"]["Ds_SignatureVersion"], "HMAC_SHA512_V2");
        assert_eq!(browser.rest_get(&endpoint)["payments"], web["payments"]);
    }
}

#[test]
#[ignore = "requires smoke stack"]
fn native_gift_card_redeems_and_refunds_once_through_the_proxy() {
    use sob_core::billing::{SaleItem, WalkInSale};
    use sob_core::http::gift_cards::{GiftPurchase, GiftStatus};

    let mut browser = Device::sign_in();
    browser.sync();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let device = proxy_device();
    let purchase = GiftPurchase {
        eligible_service_ids: Vec::new(),
        amount_cents: 2000,
        purchase_price_cents: Some(1700),
        label: format!("Synthetic native gift {}", uuid::Uuid::now_v7()),
        buyer_client_id: None,
        expires_at: None,
        idempotency_key: uuid::Uuid::now_v7(),
        generation,
    };
    let mut wrong_generation = purchase.clone();
    wrong_generation.generation = "restored-history".into();
    assert!(matches!(
        device.transport.purchase_gift_card(&wrong_generation),
        Err(sob_core::sync::TransportError::ReplicaGenerationChanged)
    ));
    let gift = device.transport.purchase_gift_card(&purchase).unwrap();
    let gift_id = gift.card.id;
    assert!(gift.card.balance.status == GiftStatus::Pending);
    let repeated = device.transport.purchase_gift_card(&purchase).unwrap();
    assert_eq!(repeated.card.id, gift_id);
    assert_eq!(repeated.checkout.id, gift.checkout.id);
    let cloud = browser.rest_get(&format!("/admin/gift-cards/{gift_id}"));
    assert_eq!(cloud["checkoutId"], gift.checkout.id);
    assert_eq!(cloud["purchasePriceCents"], 1700);
    assert_eq!(gift.checkout.total_cents, 1700);
    assert_eq!(gift.card.amount_cents, 2000);
    let paid_gift = device
        .transport
        .record_checkout_payment(
            &gift.checkout,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 1700),
        )
        .unwrap();
    assert_eq!(paid_gift.status, "paid");
    browser.sync();
    let fence = browser.store.gift_cache_scope().unwrap().unwrap();
    let saved = device
        .transport
        .gift_catalogue(&fence.scope, &fence.generation)
        .unwrap();
    assert_eq!(
        saved
            .card(gift_id, Utc::now())
            .unwrap()
            .balance
            .available_cents,
        2000
    );
    let actor = browser.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        browser
            .store
            .save_gift_catalogue(&fence, &actor, saved)
            .unwrap()
    );
    let reopened = Store::open(&browser.path).unwrap();
    assert_eq!(
        reopened
            .gift_catalogue(&actor)
            .unwrap()
            .unwrap()
            .card(gift_id, Utc::now())
            .unwrap()
            .balance
            .available_cents,
        2000
    );
    let listed = device
        .transport
        .gift_cards(1, &purchase.label, Some(GiftStatus::Active))
        .unwrap();
    assert_eq!(listed.pagination.total, 1);
    assert_eq!(listed.cards[0].id, gift_id);
    assert!(device.transport.can_manage_gift_cards().unwrap());
    let revealed = device.transport.reveal_gift_card(gift_id).unwrap();
    let expiry = chrono::Utc::now() + chrono::Duration::days(2);
    let revised = device
        .transport
        .change_gift_card_expiry(
            gift_id,
            revealed.card.version,
            "Synthetic new expiry",
            Some(expiry),
            &purchase.generation,
        )
        .unwrap();
    assert_eq!(
        revised.balance.expires_at.unwrap().timestamp_millis(),
        expiry.timestamp_millis()
    );
    assert!(
        device
            .transport
            .reissue_gift_card(
                gift_id,
                revealed.card.version,
                "Synthetic stale reissue",
                &purchase.generation,
            )
            .is_err()
    );
    device
        .transport
        .reissue_gift_card(
            gift_id,
            revised.version,
            "Synthetic reviewed reissue",
            &purchase.generation,
        )
        .unwrap();
    assert!(device.transport.check_gift_card(&revealed.code).is_err());
    let recovered = device.transport.reveal_gift_card(gift_id).unwrap();
    assert_eq!(
        device
            .transport
            .check_gift_card(&recovered.code)
            .unwrap()
            .available_cents,
        2000
    );
    let attempt = PaymentAttempt::with_gift_card(1200, &recovered.code.to_lowercase()).unwrap();
    let receipt = device
        .transport
        .create_walk_in_sale(&WalkInSale {
            idempotency_key: uuid::Uuid::now_v7(),
            client_id: None,
            staff_id: None,
            use_client_discount: None,
            lines: vec![SaleItem::Custom {
                description: "Synthetic gift card redemption".into(),
                unit_amount_cents: 1800,
                quantity: 1,
                staff_id: None,
            }],
            discount_cents: 0,
            tip_cents: 0,
        })
        .unwrap();
    let updated = device
        .transport
        .record_checkout_payment(&receipt, &attempt)
        .unwrap();
    assert_eq!(updated.paid_cents, 1200);
    assert_eq!(updated.collectible_cents(), 600);
    assert_eq!(
        device
            .transport
            .record_checkout_payment(&receipt, &attempt)
            .unwrap()
            .paid_cents,
        1200
    );
    let paid = device
        .transport
        .record_checkout_payment(
            &updated,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 600),
        )
        .unwrap();
    assert_eq!(paid.status, "paid");
    let cloud = browser.rest_get(&format!("/admin/gift-cards/{gift_id}"));
    assert_eq!(cloud["balanceCents"], 800);
    let cloud = browser.rest_get(&format!("/admin/commerce/checkouts/{}", receipt.id));
    assert_eq!(cloud["payments"].as_array().unwrap().len(), 2);
    assert_eq!(cloud["paidCents"], 1800);
    let gift_payment = paid
        .recordable_refunds_available()
        .find(|payment| {
            payment.tender == sob_core::billing::RefundTender::Manual(ReceiptTender::GiftCard)
        })
        .unwrap();
    let refund = sob_core::billing::RefundAttempt::new(300, "Synthetic gift card refund").unwrap();
    let returned = device
        .transport
        .record_checkout_refund(&paid, gift_payment.id, &refund)
        .unwrap();
    assert_eq!(returned.status, "partially_refunded");
    assert_eq!(
        device
            .transport
            .record_checkout_refund(&paid, gift_payment.id, &refund)
            .unwrap()
            .refunds
            .len(),
        1
    );
    let cloud = browser.rest_get(&format!("/admin/gift-cards/{gift_id}"));
    assert_eq!(cloud["balanceCents"], 1100);
    let native = device.transport.gift_card(gift_id).unwrap();
    assert_eq!(native.balance.available_cents, 1100);
    let history = device.transport.gift_card_movements(gift_id, 1).unwrap();
    assert_eq!(history.pagination.total, 3);
}

#[test]
#[ignore = "requires smoke stack"]
fn native_reviews_gift_templates_through_the_proxy() {
    use sob_core::http::gift_cards::{GiftOffer, GiftOfferReview, GiftOfferTerms, GiftOfferTheme};

    let mut browser = Device::sign_in();
    browser.sync();
    let device = proxy_device();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let id = uuid::Uuid::now_v7();
    let original_desk = device.transport.gift_offers().unwrap();
    assert_eq!(generation, original_desk.generation);
    let reviewed = GiftOfferReview {
        generation,
        catalogue_revision: original_desk.catalogue_revision,
        proposal: GiftOffer {
            id,
            version: 0,
            terms: GiftOfferTerms {
                name: "\u{feff}Synthetic native gift template".into(),
                description: "Reviewed preview".into(),
                theme: GiftOfferTheme::Sage,
                amount_cents: 3000,
                price_cents: 2500,
                validity_days: Some(30),
                eligible_service_ids: Vec::new(),
                published: false,
            },
        },
    };
    let mut wrong_generation = reviewed.clone();
    wrong_generation.generation = "older-history".into();
    assert!(matches!(
        device.transport.save_gift_offer(&wrong_generation),
        Err(sob_core::sync::TransportError::ReplicaGenerationChanged)
    ));
    let draft = device.transport.save_gift_offer(&reviewed).unwrap();
    assert_eq!(draft.version, 1);
    assert_eq!(
        device.transport.save_gift_offer(&reviewed).unwrap().version,
        1
    );
    let web = browser.rest_get("/admin/gift-cards/offers");
    assert!(
        web["offers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["id"] == id.to_string()
                && offer["version"] == 1
                && offer["published"] == false)
    );

    let mut publish = reviewed.clone();
    publish.proposal = draft;
    publish.proposal.terms.published = true;
    let published = device.transport.save_gift_offer(&publish).unwrap();
    assert_eq!(published.version, 2);
    assert_eq!(
        device.transport.save_gift_offer(&publish).unwrap().version,
        2
    );
    let visible = browser.rest_get("/gift-offers");
    assert!(
        visible["offers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["id"] == id.to_string()
                && offer["priceCents"] == 2500
                && offer["amountCents"] == 3000)
    );

    let mut stale = publish.clone();
    stale.proposal.terms.price_cents = 900;
    assert!(device.transport.save_gift_offer(&stale).is_err());
    let mut archive = publish;
    archive.proposal = published;
    archive.proposal.terms.published = false;
    assert_eq!(
        device.transport.save_gift_offer(&archive).unwrap().version,
        3
    );
    assert!(
        device
            .transport
            .gift_offers()
            .unwrap()
            .offers
            .iter()
            .any(|offer| offer.id == id && !offer.terms.published && offer.version == 3)
    );
    assert!(
        !browser.rest_get("/gift-offers")["offers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["id"] == id.to_string())
    );
}

#[test]
#[ignore = "requires smoke stack"]
fn native_gift_card_preserves_restrictions_through_the_proxy() {
    use sob_core::billing::{SaleItem, WalkInSale};
    use sob_core::http::gift_cards::GiftPurchase;

    let mut browser = Device::sign_in();
    browser.sync();
    let staff = catalog(&browser).staff;
    let treatment = browser.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic eligible gift treatment",
            "durationMinutes": 30,
            "priceCents": 1800,
            "currency": "EUR",
            "staffIds": [staff],
        }),
    );
    let service_id: uuid::Uuid = treatment["id"].as_str().unwrap().parse().unwrap();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let device = proxy_device();
    assert!(
        device
            .transport
            .gift_eligible_services()
            .unwrap()
            .iter()
            .any(|service| service.id == service_id)
    );
    let draft = GiftPurchase::review(
        "30",
        "",
        "Synthetic restricted gift",
        None,
        None,
        generation,
        Utc::now(),
    )
    .unwrap()
    .restrict_to(&[service_id])
    .unwrap();
    let purchase = device.transport.purchase_gift_card(&draft).unwrap();
    let terms = &purchase.card.balance.eligible_services;
    assert_eq!(terms.len(), 1);
    assert_eq!(terms[0].id, service_id);
    device
        .transport
        .record_checkout_payment(
            &purchase.checkout,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 3000),
        )
        .unwrap();
    let code = device
        .transport
        .reveal_gift_card(purchase.card.id)
        .unwrap()
        .code;
    let receipt = device
        .transport
        .create_walk_in_sale(&WalkInSale {
            idempotency_key: uuid::Uuid::now_v7(),
            client_id: None,
            staff_id: None,
            use_client_discount: None,
            lines: vec![
                SaleItem::Service {
                    service_id,
                    quantity: 1,
                    catalog_price_review: None,
                    staff_id: None,
                },
                SaleItem::Custom {
                    description: "Synthetic unrelated charge".into(),
                    unit_amount_cents: 900,
                    quantity: 1,
                    staff_id: None,
                },
            ],
            discount_cents: 0,
            tip_cents: 0,
        })
        .unwrap();
    let over = PaymentAttempt::with_gift_card(1801, &code).unwrap();
    assert!(
        device
            .transport
            .record_checkout_payment(&receipt, &over)
            .is_err()
    );
    let eligible = PaymentAttempt::with_gift_card(1800, &code).unwrap();
    let paid = device
        .transport
        .record_checkout_payment(&receipt, &eligible)
        .unwrap();
    assert_eq!(paid.balance_cents, 900);

    browser.sync();
    let fence = browser.store.gift_cache_scope().unwrap().unwrap();
    let cache = device
        .transport
        .gift_catalogue(&fence.scope, &fence.generation)
        .unwrap();
    let actor = browser.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        browser
            .store
            .save_gift_catalogue(&fence, &actor, cache)
            .unwrap()
    );
    let reopened = Store::open(&browser.path).unwrap();
    let saved = reopened.gift_catalogue(&actor).unwrap().unwrap();
    let card = saved.card(purchase.card.id, Utc::now()).unwrap();
    assert_eq!(card.balance.eligible_services[0].id, service_id);
    assert_eq!(card.balance.available_cents, 1200);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_redeems_and_restores_a_pass_visit_once_through_the_proxy() {
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let slot = free_slot(&browser, &catalog.staff);
    let client = ops::create_client(&mut browser.store, "Synthetic pass customer", None).unwrap();
    let service = browser.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic service eligible for the pass",
            "durationMinutes": 30,
            "priceCents": 3500,
            "currency": "EUR",
            "staffIds": [catalog.staff],
        }),
    );
    let service_id = service["id"].as_str().unwrap();
    browser.sync();
    let plan = browser.rest_post(
        "/admin/benefit-plans",
        json!({
            "name": "Synthetic three visits",
            "kind": "package",
            "priceCents": 3000,
            "includedUses": 3,
            "serviceIds": [service_id],
            "idempotencyKey": uuid::Uuid::now_v7(),
        }),
    );
    let purchase = browser.rest_post(
        "/admin/passes",
        json!({
            "planId": plan["id"],
            "clientId": client,
            "idempotencyKey": uuid::Uuid::now_v7(),
        }),
    );
    let purchase_id = purchase["checkout"]["id"].as_str().unwrap();
    browser.rest_post(
        &format!("/admin/commerce/checkouts/{purchase_id}/payments"),
        json!({"method":"external_card","amountCents":3000,"idempotencyKey":uuid::Uuid::now_v7()}),
    );
    let mut input = booking(&catalog, &catalog.staff, &client, slot);
    input.service_ids = vec![service_id.to_owned()];
    let appointment = ops::create_appointment(&mut browser.store, input).unwrap();
    browser.sync();
    let linked = proxy_device();
    let checkout = linked
        .transport
        .open_appointment_checkout(&appointment, None)
        .unwrap();
    let choices = linked
        .transport
        .eligible_checkout_passes(&checkout)
        .unwrap();
    let [choice] = choices.as_slice() else {
        panic!("expected one eligible service and pass, got {choices:?}");
    };
    assert_eq!(choice.kind, ReceiptTender::Package);
    assert_eq!(choice.amount_cents, checkout.collectible_cents());
    let attempt = PaymentAttempt::for_pass(choice);
    let paid = linked
        .transport
        .record_checkout_payment(&checkout, &attempt)
        .unwrap();
    assert_eq!(paid.status, "paid");
    assert_eq!(
        linked
            .transport
            .record_checkout_payment(&checkout, &attempt)
            .unwrap()
            .id,
        paid.id
    );
    let pass = browser.rest_get(&format!(
        "/admin/passes/{}",
        purchase["pass"]["id"].as_str().unwrap()
    ));
    assert_eq!(pass["periods"][0]["availableUses"], 2);
    assert_eq!(pass["periods"][0]["usedUses"], 1);

    let payment = paid.recordable_refunds_available().next().unwrap();
    assert!(payment.is_full_visit());
    let invalid =
        sob_core::billing::RefundAttempt::new(payment.available - 1, "Partial pass refund")
            .unwrap();
    assert!(matches!(
        linked
            .transport
            .record_checkout_refund(&paid, payment.id, &invalid),
        Err(TransportError::BadRequest(_))
    ));
    let refund =
        sob_core::billing::RefundAttempt::new(payment.available, "Restore visit to pass").unwrap();
    let refunded = linked
        .transport
        .record_checkout_refund(&paid, payment.id, &refund)
        .unwrap();
    assert_eq!(refunded.status, "refunded");
    assert_eq!(
        linked
            .transport
            .record_checkout_refund(&paid, payment.id, &refund)
            .unwrap()
            .refunds
            .len(),
        1
    );
    let pass = browser.rest_get(&format!(
        "/admin/passes/{}",
        purchase["pass"]["id"].as_str().unwrap()
    ));
    assert_eq!(pass["periods"][0]["availableUses"], 3);
    assert_eq!(pass["periods"][0]["usedUses"], 0);

    let receipt = linked
        .transport
        .open_saved_checkout(purchase_id.parse().unwrap())
        .unwrap();
    let payment = receipt.recordable_refunds_available().next().unwrap();
    let quote = linked
        .transport
        .quote_pass_refund(&receipt, payment.id, 2)
        .unwrap();
    assert_eq!(quote.amount_cents, 2000);
    let attempt = sob_core::billing::RefundAttempt::from_pass_quote(
        &quote,
        "Return two unused visits",
        payment.pass_period_id.unwrap(),
        receipt.refund_review_generation.clone().unwrap(),
    )
    .unwrap();
    let result = linked
        .transport
        .record_checkout_refund(&receipt, payment.id, &attempt)
        .unwrap();
    assert_eq!(result.refunded_cents, 2000);
    assert_eq!(
        linked
            .transport
            .record_checkout_refund(&receipt, payment.id, &attempt)
            .unwrap()
            .refunds
            .len(),
        1
    );
    let pass = browser.rest_get(&format!(
        "/admin/passes/{}",
        purchase["pass"]["id"].as_str().unwrap()
    ));
    assert_eq!(pass["periods"][0]["availableUses"], 1);
    assert_eq!(pass["periods"][0]["returnedUses"], 2);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_finalizes_a_pending_service_price_through_the_proxy() {
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let starts_at = free_slot(&browser, &catalog.staff);
    let client = ops::create_client(&mut browser.store, "Synthetic pricing client", None).unwrap();
    let service = browser.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic service with minimum price",
            "durationMinutes": 45,
            "priceType": "from",
            "priceCents": 3000,
            "currency": "EUR",
            "staffIds": [catalog.staff],
        }),
    );
    browser.sync();
    let mut input = booking(&catalog, &catalog.staff, &client, starts_at);
    input.service_ids = vec![service["id"].as_str().unwrap().to_owned()];
    let id = ops::create_appointment(&mut browser.store, input).unwrap();
    browser.sync();

    let device = proxy_device();
    let receipt = device
        .transport
        .open_appointment_checkout(&id, None)
        .unwrap();
    assert!(receipt.can_review_prices());
    assert_eq!(receipt.collectible_cents(), 0);
    let line = receipt
        .lines
        .iter()
        .find(|line| line.price_pending)
        .unwrap();
    assert_eq!(line.minimum_unit_amount_cents, 3000);
    let reviewed = CheckoutFinalPrice {
        id: line.id,
        unit_amount_cents: 7550,
    };
    let below_minimum = CheckoutFinalPrice {
        id: line.id,
        unit_amount_cents: 2999,
    };
    assert!(matches!(
        device
            .transport
            .finalize_checkout_prices(&receipt, &[below_minimum]),
        Err(TransportError::BadRequest(_))
    ));
    let prices = std::slice::from_ref(&reviewed);
    let confirmed = device
        .transport
        .finalize_checkout_prices(&receipt, prices)
        .unwrap();
    assert_eq!(confirmed.collectible_cents(), 7550);
    assert!(!confirmed.can_review_prices());
    assert!(matches!(
        device.transport.finalize_checkout_prices(&receipt, prices),
        Err(TransportError::BadRequest(_))
    ));
    let paid = device
        .transport
        .record_checkout_payment(
            &confirmed,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 7550),
        )
        .unwrap();
    assert_eq!(paid.status, "paid");
    let web = browser.rest_get(&format!("/admin/commerce/checkouts/{}", paid.id));
    assert_eq!(web["paidCents"], 7550);
    assert_eq!(web["lines"][0]["pricePending"], false);
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn native_appointment_receipt_applies_the_profile_discount_and_records_split_tenders() {
    let mut desk = Device::sign_in();
    let booking = eur_booking(&mut desk, 10000, Some(1250));
    let receipt = desk
        .transport
        .open_appointment_checkout(&booking.id, None)
        .unwrap();
    assert_eq!(receipt.discount_cents, 1250);
    assert_eq!(receipt.total_cents, 8750);
    assert_eq!(receipt.collectible_cents(), 8750);
    let open = CashCommand::open(5000);
    let register = desk.transport.update_cash_session(&open).unwrap();
    assert_eq!(
        desk.transport.update_cash_session(&open).unwrap().id,
        register.id
    );
    let cash = PaymentAttempt::new(ReceiptTender::Cash, 3000);
    let adjusted = desk
        .transport
        .record_checkout_payment(&receipt, &cash)
        .unwrap();
    assert_eq!(adjusted.paid_cents, 3000);
    assert_eq!(adjusted.collectible_cents(), 5750);
    assert_eq!(
        desk.transport
            .record_checkout_payment(&receipt, &cash)
            .unwrap()
            .paid_cents,
        3000
    );
    let card = PaymentAttempt::new(ReceiptTender::ExternalCard, 5750);
    let paid = desk
        .transport
        .record_checkout_payment(&adjusted, &card)
        .unwrap();
    assert_eq!(paid.status, "paid");
    assert_eq!(paid.paid_cents, 8750);
    assert!(
        desk.transport
            .update_cash_session(&CashCommand::close(&register, 5000))
            .is_err()
    );
    let current = desk.transport.current_cash_session().unwrap().unwrap();
    assert_eq!(current.expected_cents, 8000);
    let deposit = CashCommand::adjust(
        &current,
        CashAdjustment::Deposit,
        1000,
        "Synthetic float".into(),
    );
    let deposited = desk.transport.update_cash_session(&deposit).unwrap();
    assert_eq!(deposited.expected_cents, 9000);
    assert_eq!(
        desk.transport
            .update_cash_session(&deposit)
            .unwrap()
            .expected_cents,
        9000
    );
    let withdrawal = CashCommand::adjust(
        &deposited,
        CashAdjustment::Withdrawal,
        300,
        "Synthetic withdrawal".into(),
    );
    let remaining = desk.transport.update_cash_session(&withdrawal).unwrap();
    assert_eq!(remaining.expected_cents, 8700);
    let counted = desk
        .transport
        .update_cash_session(&CashCommand::close(&remaining, 8600))
        .unwrap();
    assert_eq!(counted.expected_cents, 8700);
    assert_eq!(counted.difference_cents, Some(-100));
    let from_web = desk.rest_get("/admin/commerce/cash-sessions/current");
    assert_eq!(from_web["session"]["id"], counted.id.to_string());
    assert_eq!(from_web["session"]["differenceCents"], -100);
    assert_eq!(
        from_web["session"]["movements"].as_array().unwrap().len(),
        3
    );
    assert_eq!(desk.store.outbox_len().unwrap(), 0);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_reviews_appointment_costs_and_exports_margin_through_the_proxy() {
    use sob_core::reports::financial::ReviewAppointmentCosts;

    let mut web = Device::sign_in();
    let booking = eur_booking(&mut web, 10000, None);
    let device = proxy_device();
    let receipt = device
        .transport
        .open_appointment_checkout(&booking.id, None)
        .unwrap();
    device
        .transport
        .record_checkout_payment(
            &receipt,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 10000),
        )
        .unwrap();
    let today = Utc::now().date_naive();
    let query = ReportQuery {
        from: today - Span::days(1),
        to: today + Span::days(1),
        staff_id: None,
        currency: None,
    };
    let read = || {
        device
            .transport
            .appointment_profitability(&query, Some(&booking.client_id), 1, None)
            .unwrap()
    };
    let unreviewed = read();
    assert_eq!(unreviewed.pagination.total, 1);
    let net_sales = i64::from(10000 - receipt.tax_cents);
    assert_eq!(unreviewed.rows[0].net_sales_cents, Some(net_sales));
    assert!(unreviewed.rows[0].margin_cents.is_none());
    let id = booking.id.parse().unwrap();
    let review = ReviewAppointmentCosts {
        generation: unreviewed.generation,
        version: None,
        labour_cents: Some(0),
        materials_cents: Some(2500),
    };
    let first = device
        .transport
        .save_appointment_costs(id, &review)
        .unwrap();
    assert_eq!(first.version, 1);
    assert_eq!(
        device
            .transport
            .save_appointment_costs(id, &review)
            .unwrap()
            .version,
        1
    );
    let reviewed = read();
    let row = &reviewed.rows[0];
    assert_eq!(
        row.margin_cents,
        Some(net_sales - 2500 - row.commission_cents)
    );
    assert_eq!(row.direct_costs.as_ref().unwrap().labour_cents, Some(0));
    let mut csv = Vec::new();
    device
        .transport
        .write_appointment_profitability_csv(&query, Some(&booking.client_id), &mut csv)
        .unwrap();
    let csv = String::from_utf8(csv).unwrap();
    assert!(csv.contains(&format!(
        "\"{}\",\"0\",\"2500\",\"{}\",\"\",\"EUR\"",
        row.commission_cents,
        net_sales - 2500 - row.commission_cents
    )));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn imported_settlement_replays_safely_and_reopens_offline() {
    let mut desk = Device::sign_in();
    let price = 3650;
    let before = imported_eur_booking(&mut desk, price);
    let id = before.id.clone();
    assert!(!before.externally_settled);
    assert!(
        before
            .billing_review_reasons
            .contains(&BillingReviewReason::PaidInBooksy)
    );
    let status = desk.transport.imported_settlement_status(&id).unwrap();
    assert_eq!(status.appointment_version, before.version);
    assert!(status.settlement.is_none());
    let payload = ImportedSettlement {
        appointment_version: status.appointment_version,
        amount_cents: price,
        reference: "Synthetic verified external receipt".to_owned(),
    };
    assert_eq!(
        desk.transport
            .confirm_imported_settlement(&id, &payload)
            .unwrap(),
        price
    );
    assert_eq!(
        desk.transport
            .confirm_imported_settlement(&id, &payload)
            .unwrap(),
        price
    );
    assert_eq!(desk.store.outbox_len().unwrap(), 0);
    desk.sync();
    let wire = desk.rest_get("/sync/pull?since=0&limit=500");
    assert!(!wire.to_string().contains(&payload.reference));

    let offline = Store::open(&desk.path).unwrap();
    let settled = offline.appointment(&id).unwrap().unwrap();
    assert!(settled.externally_settled);
    assert_eq!(settled.version, before.version + 1);
    assert!(
        !serde_json::to_string(&settled)
            .unwrap()
            .contains(&payload.reference)
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_unpaid_appointments_are_available_through_the_proxy() {
    let mut owner = Device::sign_in();
    let appointment = imported_eur_booking(&mut owner, 10000);
    let zone = salon_tz(&owner.store).unwrap();
    let date = appointment.starts_at.with_timezone(&zone).date_naive();
    let device = proxy_device();
    let rows = device.transport.unpaid_appointments(date, zone).unwrap();
    assert!(rows.billing_review.iter().any(|item| {
        item.row.id.to_string() == appointment.id
            && item.reasons.contains(&BillingReviewReason::PaidInBooksy)
    }));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn imported_partial_payment_preserves_the_original_total_and_opens_only_the_balance() {
    let mut desk = Device::sign_in();
    let before = imported_eur_booking(&mut desk, 10000);
    let id = &before.id;
    let zone = salon_tz(&desk.store).unwrap();
    let date = before.starts_at.with_timezone(&zone).date_naive();
    let queue = || desk.transport.unpaid_appointments(date, zone).unwrap();
    let belongs_to_appointment = |row_id: uuid::Uuid| row_id.to_string() == *id;
    assert!(
        queue()
            .billing_review
            .iter()
            .any(|item| belongs_to_appointment(item.row.id))
    );
    assert!(before.imported_from_booksy);
    let annotations = desk.transport.appointment_annotations(id).unwrap();
    assert_eq!(annotations.rows.len(), 1);
    assert_eq!(annotations.rows[0].service_position, 0);
    assert_eq!(
        annotations.rows[0].internal_note.as_deref(),
        Some("Synthetic private internal note")
    );
    assert_eq!(
        annotations.rows[0].customer_comment.as_deref(),
        Some("Synthetic private customer comment")
    );
    let ImportedPartialPaymentPreview::Ready(terms) =
        desk.transport.imported_partial_payment_preview(id).unwrap()
    else {
        panic!("expected unreviewed Booksy terms");
    };
    assert_eq!(terms.appointment_version, before.version);
    assert_eq!(terms.original_total_cents, 10000);
    let payload = ImportedSettlement {
        appointment_version: terms.appointment_version,
        amount_cents: 3500,
        reference: "Synthetic partial payment proof".to_owned(),
    };
    let record = || {
        desk.transport
            .confirm_imported_partial_payment(id, &payload, 10000)
            .unwrap()
    };
    let balance = record();
    assert_eq!(record(), balance);
    assert_eq!(balance.paid_in_booksy_cents, 3500);
    assert_eq!(balance.due_in_citame_cents, 6500);
    let pending = queue();
    assert!(
        !pending
            .billing_review
            .iter()
            .any(|item| belongs_to_appointment(item.row.id))
    );
    assert_eq!(
        pending
            .appointments
            .iter()
            .find(|item| belongs_to_appointment(item.row.id))
            .and_then(|item| item.external_balance),
        Some(balance)
    );
    assert_eq!(desk.store.outbox_len().unwrap(), 0);
    desk.sync();
    let saved = Store::open(&desk.path)
        .unwrap()
        .appointment(id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.external_balance, Some(balance));
    assert_eq!(saved.version, before.version + 1);
    assert_eq!(saved.services[0].price_cents, 10000);
    assert!(
        !serde_json::to_string(&saved)
            .unwrap()
            .contains("Synthetic private")
    );
    assert_eq!(
        saved.service_badges,
        [CalendarServiceBadge {
            service_position: 0,
            requested: true,
            invoiced: true,
            paid: false,
            billing_source: Some(CalendarBillingSource::Booksy),
            internal_note: true,
            customer_comment: true,
        }]
    );
    let wire = desk.rest_get("/sync/pull?since=0&limit=500");
    assert!(!wire.to_string().contains(&payload.reference));
    assert!(!wire.to_string().contains("Synthetic private"));

    let checkout = desk
        .transport
        .open_appointment_checkout(id, Some(balance))
        .unwrap();
    assert_eq!(checkout.total_cents, 6500);
    assert_eq!(checkout.balance_cents, 6500);
    assert_eq!(checkout.paid_cents, 0);
    assert_eq!(checkout.collectible_cents(), 6500);
    let initial_payment = PaymentAttempt::new(ReceiptTender::ExternalCard, 2000);
    desk.transport
        .record_checkout_payment(&checkout, &initial_payment)
        .unwrap();
    let listed = desk.transport.unpaid_appointments(date, zone).unwrap();
    let listed_balance = listed
        .appointments
        .iter()
        .find(|row| belongs_to_appointment(row.row.id))
        .and_then(|row| row.receipt_balance)
        .expect("confirmed partial payment appears in To collect");
    assert_eq!(listed_balance.id.to_string(), checkout.id);
    assert_eq!(listed_balance.confirmed_cents, 2000);
    assert_eq!(listed_balance.balance_cents, Some(4500));
    assert!(!listed_balance.payment_in_progress);
    let checkout = desk
        .transport
        .open_saved_checkout(listed_balance.id)
        .unwrap();
    assert_eq!(checkout.balance_cents, 4500);
    let request = PaymentAttempt::new(ReceiptTender::ExternalCard, 4500);
    let record = || {
        desk.transport
            .record_checkout_payment(&checkout, &request)
            .unwrap()
    };
    let receipt = record();
    assert_eq!(receipt.status, "paid");
    assert_eq!(receipt.paid_cents, 6500);
    assert_eq!(receipt.balance_cents, 0);
    assert_eq!(receipt.collectible_cents(), 0);
    assert_eq!(record().paid_cents, 6500);
    assert!(
        !desk
            .transport
            .unpaid_appointments(date, zone)
            .unwrap()
            .appointments
            .iter()
            .any(|item| belongs_to_appointment(item.row.id))
    );
    assert_eq!(
        desk.transport
            .open_appointment_checkout(id, Some(balance))
            .unwrap()
            .id,
        checkout.id
    );
    assert_eq!(desk.store.outbox_len().unwrap(), 0);
    desk.sync();
    let paid = desk.store.appointment(id).unwrap().unwrap();
    assert_eq!(paid.version, saved.version);
    assert!(paid.service_badges[0].paid);
    assert_eq!(
        paid.service_badges[0].billing_source,
        Some(CalendarBillingSource::Citame)
    );

    let current = desk.transport.appointment_annotations(id).unwrap();
    assert_eq!(current.appointment_version, Some(paid.version));
    let updated_note = UpdateServiceAnnotations {
        appointment_version: current.appointment_version.unwrap(),
        service_position: 0,
        version: current.rows[0].version,
        requested: None,
        internal_note: "New private note\nSecond line".to_owned(),
    };
    let confirmed = desk
        .transport
        .update_service_annotations(id, &updated_note)
        .unwrap()
        .unwrap();
    assert_eq!(confirmed.appointment_version, Some(paid.version + 1));
    assert_eq!(
        confirmed.rows[0].internal_note.as_deref(),
        Some(updated_note.internal_note.as_str())
    );
    assert_eq!(
        confirmed.rows[0].customer_comment,
        annotations.rows[0].customer_comment
    );
    assert!(
        desk.transport
            .update_service_annotations(id, &updated_note)
            .unwrap()
            .is_none()
    );
    desk.sync();
    let replicated = desk.store.appointment(id).unwrap().unwrap();
    assert!(replicated.service_badges[0].requested);
    assert!(replicated.service_badges[0].internal_note);
    assert!(
        !serde_json::to_string(&replicated)
            .unwrap()
            .contains("New private note")
    );
    let cleared = desk
        .transport
        .update_service_annotations(
            id,
            &UpdateServiceAnnotations {
                appointment_version: confirmed.appointment_version.unwrap(),
                version: confirmed.rows[0].version,
                requested: Some(false),
                ..updated_note
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(cleared.rows[0].requested_staff_id, None);
    assert_eq!(
        cleared.rows[0].internal_note,
        confirmed.rows[0].internal_note
    );
    assert_eq!(
        cleared.rows[0].customer_comment,
        confirmed.rows[0].customer_comment
    );
    desk.sync();
    let replica = desk.store.appointment(id).unwrap().unwrap();
    assert!(!replica.service_badges[0].requested);
    assert!(replica.service_badges[0].internal_note);
    let requested = desk
        .transport
        .update_service_annotations(
            id,
            &UpdateServiceAnnotations {
                appointment_version: cleared.appointment_version.unwrap(),
                service_position: 0,
                version: cleared.rows[0].version,
                requested: Some(true),
                internal_note: cleared.rows[0].internal_note.clone().unwrap(),
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        requested.rows[0].requested_staff_id.as_deref(),
        Some(replica.staff_id.as_str())
    );
    desk.sync();
    assert!(desk.store.appointment(id).unwrap().unwrap().service_badges[0].requested);
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn offline_time_off_syncs_and_rejects_a_stale_delete_without_touching_the_booking() {
    let mut a = Device::sign_in();
    let mut b = Device::sign_in();
    a.sync();
    assert_eq!(
        a.store.get_meta("time_off_scope").unwrap().as_deref(),
        Some("all")
    );
    let c = catalog(&a);
    let at = free_slot(&a, &c.staff);
    let end = at + Span::hours(1);
    let client = ops::create_client(&mut a.store, "Block sync fixture", None).unwrap();
    let appt = ops::create_appointment(&mut a.store, booking(&c, &c.staff, &client, at)).unwrap();
    assert_eq!(a.sync().push.applied, 2);

    let id = ops::create_time_off(&mut a.store, &c.staff, at, end, "First").unwrap();
    let read = |device: &Device| {
        calendar::effective_time_off(&device.store, at, end)
            .unwrap()
            .into_iter()
            .find(|block| block.time_off.id == id)
    };
    let created = read(&a).unwrap();
    assert!(created.pending);
    assert!(ops::create_appointment(&mut a.store, booking(&c, &c.staff, &client, at)).is_err());
    ops::update_time_off(&mut a.store, &created.time_off, at, end, "Reviewed").unwrap();
    assert_eq!(a.sync().push.applied, 2);
    b.sync();
    let old = read(&b).unwrap();
    assert!(!old.pending);
    assert_eq!(old.time_off.reason.as_deref(), Some("Reviewed"));
    let current = read(&a).unwrap().time_off;
    ops::update_time_off(&mut a.store, &current, at, end, "Remote edit").unwrap();
    assert_eq!(a.sync().push.applied, 1);

    ops::delete_time_off(&mut b.store, &old.time_off).unwrap();
    assert!(read(&b).is_none());
    let report = b.sync();
    assert_eq!(report.push.rejected, 1, "{report:?}");
    let fresh = read(&b).unwrap();
    assert_eq!(fresh.time_off.reason.as_deref(), Some("Remote edit"));
    let conflict = b.store.conflicts().unwrap().remove(0);
    let review = ops::review_time_off_conflict(&b.store, &conflict.mutation_id).unwrap();
    assert_eq!(review.saved, fresh.time_off);
    assert!(review.proposal.is_none());
    ops::retry_reviewed_time_off(&mut b.store, &conflict.mutation_id, &review.saved, None).unwrap();
    assert_eq!(b.sync().push.applied, 1);
    assert!(b.store.conflicts().unwrap().is_empty());
    a.sync();
    assert!(read(&a).is_none());
    assert!(day_items(&a, at, &c.staff).iter().any(|item| {
        item.appointment.id == appt && item.appointment.status == AppointmentStatus::Booked
    }));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn an_appointment_created_offline_reaches_the_server_and_other_devices() {
    let mut a = Device::sign_in();
    let mut b = Device::sign_in();
    a.sync();
    b.sync();
    let c = catalog(&a);
    let at = free_slot(&a, &c.staff);

    // Offline on device A: no sync call happens between the user's actions and the assertions.
    let client = ops::create_client(&mut a.store, "Offline Lucia", Some("1155550101")).unwrap();
    let appt = ops::create_appointment(&mut a.store, booking(&c, &c.staff, &client, at)).unwrap();
    let items = day_items(&a, at, &c.staff);
    assert!(
        items.iter().any(|i| i.appointment.id == appt && i.pending),
        "shown as pending sync"
    );
    assert_eq!(a.store.outbox_len().unwrap(), 2);

    // Reconnect just long enough to receive the push receipt, then reopen before pulling.
    let pushed = sync::push_outbox(&mut a.store, &*a.transport).unwrap();
    assert_eq!(pushed.applied, 2, "{pushed:?}");
    a.store = Store::open(&a.path).unwrap();
    assert!(a.store.appointment(&appt).unwrap().is_none());
    assert!(day_items(&a, at, &c.staff).iter().any(|item| {
        item.appointment.id == appt && item.pending && item.client_name == "Offline Lucia"
    }));
    assert_eq!(a.sync().push.applied, 0);
    assert_eq!(a.store.outbox_len().unwrap(), 0);
    let items = day_items(&a, at, &c.staff);
    let mine = items
        .iter()
        .find(|i| i.appointment.id == appt)
        .expect("appointment mirrored after the pull");
    assert!(!mine.pending);
    assert_eq!(mine.appointment.version, 1);
    assert_eq!(mine.client_name, "Offline Lucia");

    // The server really has it: REST, and a second device's pull.
    let from = (at - Span::hours(1)).to_rfc3339();
    let to = (at + Span::hours(3)).to_rfc3339();
    let rest = a.rest_get(&format!(
        "/appointments?from={}&to={}",
        urlenc(&from),
        urlenc(&to)
    ));
    assert!(
        rest["appointments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == json!(appt)),
        "{rest}"
    );
    b.sync();
    assert!(
        day_items(&b, at, &c.staff)
            .iter()
            .any(|i| i.appointment.id == appt && !i.pending)
    );

    // Move then cancel offline on device A. The cancellation waits for the move receipt.
    ops::reschedule_appointment(&mut a.store, &appt, Some(at + Span::hours(2)), None).unwrap();
    ops::cancel_appointment(&mut a.store, &appt).unwrap();
    let report = a.sync();
    assert_eq!(report.push.batches, 2);
    assert_eq!(a.store.outbox_len().unwrap(), 0);
    assert!(a.store.conflicts().unwrap().is_empty());
    b.sync();
    assert_eq!(
        b.store.appointment(&appt).unwrap().unwrap().status,
        AppointmentStatus::Cancelled
    );
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn general_appointment_notes_round_trip_between_native_and_web_with_conflict_review() {
    let mut desktop = Device::sign_in();
    desktop.sync();
    let catalog = catalog(&desktop);
    let start = free_slot(&desktop, &catalog.staff);
    let client = ops::create_client(&mut desktop.store, "Appointment note fixture", None).unwrap();
    let id = ops::create_appointment(
        &mut desktop.store,
        booking(&catalog, &catalog.staff, &client, start),
    )
    .unwrap();
    assert_eq!(desktop.sync().push.applied, 2);
    let current = |desktop: &Device| desktop.store.appointment(&id).unwrap().unwrap();
    let before = current(&desktop);
    let original = before.notes.as_deref().unwrap_or_default();
    let desktop_note = "Native draft\nConfirm shade on arrival";
    ops::queue_appointment_notes(&mut desktop.store, &id, original, desktop_note, None).unwrap();
    desktop.store = Store::open(&desktop.path).unwrap();
    let pending = calendar::effective_appointment(&desktop.store, &id)
        .unwrap()
        .unwrap();
    assert_eq!(pending.notes.as_deref(), Some(desktop_note));
    assert_eq!(desktop.sync().push.applied, 1);

    let web = Device::sign_in();
    let query = format!(
        "/appointments?from={}&to={}",
        urlenc(&(start - Span::hours(1)).to_rfc3339()),
        urlenc(&(start + Span::hours(2)).to_rfc3339()),
    );
    let get_web = || {
        web.rest_get(&query)["appointments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|appointment| appointment["id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(get_web()["notes"], desktop_note);
    let web_version = get_web()["version"].as_i64().unwrap();
    let revised = "Desktop note entered offline";
    ops::queue_appointment_notes(&mut desktop.store, &id, desktop_note, revised, None).unwrap();
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let web_note = "Newer note saved from Web";
    ureq::patch(&format!("{}{prefix}/appointments/{id}", web.base))
        .header("Cookie", &web.cookie)
        .content_type("application/json")
        .send(json!({ "version": web_version, "notes": web_note }).to_string())
        .unwrap();

    assert_eq!(desktop.sync().push.rejected, 1);
    assert_eq!(current(&desktop).notes.as_deref(), Some(web_note));
    let conflict = desktop.store.conflicts().unwrap().remove(0);
    assert_eq!(conflict.payload["notes"], revised);
    ops::queue_appointment_notes(
        &mut desktop.store,
        &id,
        web_note,
        revised,
        Some(&conflict.mutation_id),
    )
    .unwrap();
    assert_eq!(desktop.sync().push.applied, 1);
    assert!(desktop.store.conflicts().unwrap().is_empty());
    assert_eq!(get_web()["notes"], revised);
    assert_eq!(current(&desktop).starts_at, start);
}

fn urlenc(s: &str) -> String {
    s.replace('+', "%2B").replace(':', "%3A")
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn a_web_move_stays_visible_before_a_stale_desktop_cancel_is_reconciled() {
    let mut a = Device::sign_in();
    a.sync();
    let c = catalog(&a);
    let start = free_slot(&a, &c.staff);
    let client = ops::create_client(&mut a.store, "Synthetic calendar race", None).unwrap();
    let id = ops::create_appointment(&mut a.store, booking(&c, &c.staff, &client, start)).unwrap();
    a.sync();
    let current = a.store.appointment(&id).unwrap().unwrap();
    ops::cancel_appointment(&mut a.store, &id).unwrap();
    let moved = start + Span::hours(1);
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let response = ureq::patch(&format!("{}{prefix}/appointments/{id}", a.base))
        .header("Cookie", &a.cookie)
        .content_type("application/json")
        .send(json!({ "version": current.version, "startsAt": moved }).to_string())
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);

    let page = a.transport.pull(a.store.cursor().unwrap(), 100).unwrap();
    a.store.apply_page(&page.changes, page.next_cursor).unwrap();
    let projected = calendar::appointment_view(&a.store, &id).unwrap();
    assert!(projected.stale_edits);
    assert_eq!(projected.appointment.as_ref().unwrap().starts_at, moved);
    assert!(
        day_items(&a, moved, &c.staff)
            .iter()
            .any(|item| item.appointment.id == id && !item.pending)
    );
    assert_eq!(a.store.outbox_len().unwrap(), 1);
    assert_eq!(a.sync().push.rejected, 1);
    assert_eq!(a.store.conflicts().unwrap()[0].kind, "appointment.cancel");
    assert_eq!(
        a.store.appointment(&id).unwrap().unwrap().status,
        AppointmentStatus::Booked
    );
    let conflict = a.store.conflicts().unwrap().remove(0);
    let review = ops::review_appointment_conflict(&a.store, &conflict.mutation_id).unwrap();
    let expected = ops::ReviewedAppointment::from(&review.appointment);
    assert_eq!(review.action, ops::AppointmentConflictAction::Cancel);
    assert!(matches!(
        ops::queue_reviewed_appointment_edit(
            &mut a.store,
            &id,
            &expected,
            ops::AppointmentEdit::Move {
                starts_at: Some(start),
                staff_id: None
            },
            Some(&conflict.mutation_id),
        ),
        Err(sob_core::error::CoreError::AppointmentConflictActionMismatch)
    ));
    assert!(a.store.conflict(&conflict.mutation_id).unwrap().is_some());
    ops::queue_reviewed_appointment_edit(
        &mut a.store,
        &id,
        &expected,
        ops::AppointmentEdit::Cancel(Default::default()),
        Some(&conflict.mutation_id),
    )
    .unwrap();
    assert_eq!(a.sync().push.applied, 1);
    assert_eq!(
        a.store.appointment(&id).unwrap().unwrap().status,
        AppointmentStatus::Cancelled
    );
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn a_slot_taken_while_offline_becomes_a_resolvable_conflict() {
    let mut a = Device::sign_in();
    let mut b = Device::sign_in();
    a.sync();
    b.sync();
    let c = catalog(&a);
    let at = free_slot(&a, &c.staff);
    let client_a = ops::create_client(&mut a.store, "Offline Ana", None).unwrap();
    let client_b = ops::create_client(&mut b.store, "Online Bea", None).unwrap();

    // Device A books offline; meanwhile device B books the same staff and time and syncs first.
    let mine = ops::create_appointment(&mut a.store, booking(&c, &c.staff, &client_a, at)).unwrap();
    let theirs =
        ops::create_appointment(&mut b.store, booking(&c, &c.staff, &client_b, at)).unwrap();
    b.sync();

    // A reconnects: its client is created, its booking is rejected.
    let report = a.sync();
    assert_eq!(report.push.applied, 1, "{report:?}");
    assert_eq!(report.push.rejected, 1, "{report:?}");
    let conflicts = a.store.conflicts().unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].reason, "slot_taken");
    assert_eq!(conflicts[0].entity_id, mine);
    assert_eq!(a.store.outbox_len().unwrap(), 0);
    let items = day_items(&a, at, &c.staff);
    assert!(
        items.iter().any(|i| i.appointment.id == theirs),
        "the winner is on the calendar"
    );
    assert!(
        !items.iter().any(|i| i.appointment.id == mine),
        "the loser is not"
    );

    // Resolve by rescheduling two hours later (a different time, same staff): it now applies.
    ops::resolve_conflict(
        &mut a.store,
        &conflicts[0].mutation_id,
        Resolution::Reschedule {
            starts_at: at + Span::hours(2),
            staff_id: None,
        },
    )
    .unwrap();
    let report = a.sync();
    assert_eq!(report.push.applied, 1, "{report:?}");
    assert!(a.store.conflicts().unwrap().is_empty());
    let moved = a
        .store
        .appointment(&mine)
        .unwrap()
        .expect("booked after resolution");
    assert_eq!(moved.starts_at, at + Span::hours(2));

    // Clean up so reruns find the slots free again.
    for id in [&mine, &theirs] {
        ops::cancel_appointment(&mut a.store, id).unwrap();
    }
    a.sync();
    assert!(a.store.conflicts().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn resending_a_mutation_is_idempotent_and_deletes_arrive_as_tombstones() {
    let mut a = Device::sign_in();
    let mut b = Device::sign_in();
    a.sync();
    b.sync();
    let c = catalog(&a);

    // Idempotent replay of the exact same wire mutation.
    let id = uuid::Uuid::now_v7().to_string();
    let req = PushRequest {
        generation: Some(a.store.verified_reviewed_generation().unwrap()),
        device_id: a.store.device_id().unwrap(),
        mutations: vec![WireMutation {
            mutation_id: uuid::Uuid::now_v7().to_string(),
            created_at: Utc::now().to_rfc3339(),
            kind: "client.create".into(),
            payload: json!({"id": id, "name": "Replay Rosa"}),
            operator_staff_id: None,
        }],
    };
    let first = a.transport.push(&req).unwrap();
    let second = a.transport.push(&req).unwrap();
    assert!(
        matches!(
            first.results[0],
            MutationResult::Applied {
                replayed: false,
                ..
            }
        ),
        "{first:?}"
    );
    assert!(
        matches!(
            second.results[0],
            MutationResult::Applied { replayed: true, .. }
        ),
        "{second:?}"
    );

    // Time off created on A reaches B; its deletion reaches B as a tombstone.
    let off = uuid::Uuid::now_v7().to_string();
    let from = Utc::now() + Span::days(80);
    a.store
        .enqueue(
            "time_off.create",
            &off,
            json!({"id": off, "staffId": c.other_staff, "startsAt": from.to_rfc3339(), "endsAt": (from + Span::hours(3)).to_rfc3339(), "reason": "test"}),
        )
        .unwrap();
    a.sync();
    b.sync();
    let window = |d: &Device| {
        d.store
            .time_off_between(
                from.timestamp_millis() - 1,
                (from + Span::hours(4)).timestamp_millis(),
            )
            .unwrap()
    };
    assert!(window(&b).iter().any(|t| t.id == off));
    a.store
        .enqueue(
            "time_off.delete",
            &off,
            json!({"id": off, "staffId": c.other_staff}),
        )
        .unwrap();
    a.sync();
    b.sync();
    assert!(!window(&b).iter().any(|t| t.id == off), "tombstone applied");
    assert!(b.store.cursor().unwrap() >= a.store.cursor().unwrap().min(b.store.cursor().unwrap()));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn manual_calendar_reload_recovers_imported_badges_without_creating_notices() {
    let mut device = Device::sign_in();
    let saved = imported_eur_booking(&mut device, 5000);
    assert!(saved.service_badges[0].internal_note);
    assert!(saved.service_badges[0].customer_comment);
    let cursor = device.store.cursor().unwrap();
    let notice_head = device.store.booking_notice_head().unwrap();
    rusqlite::Connection::open(&device.path)
        .unwrap()
        .execute(
            "UPDATE appointment SET json = json_set(json, '$.serviceBadges[0].internalNote', 42)
             WHERE id = ?1",
            [&saved.id],
        )
        .unwrap();
    assert!(device.store.appointment(&saved.id).is_err());

    let runner = SyncRunner::spawn(RunnerCore::new(
        Store::open(&device.path).unwrap(),
        device.transport.clone(),
        Default::default(),
    ));
    wait(Duration::from_secs(10), "the initial sync", || {
        let status = runner.status();
        status.connectivity == Connectivity::Online && !status.syncing
    });
    assert!(device.store.appointment(&saved.id).is_err());
    runner.wake(Wake::RepairCalendar);
    wait(Duration::from_secs(10), "repairing the appointment", || {
        device
            .store
            .appointment(&saved.id)
            .is_ok_and(|row| row.is_some())
    });
    runner.stop();
    assert_eq!(device.store.appointment(&saved.id).unwrap(), Some(saved));
    assert_eq!(device.store.cursor().unwrap(), cursor);
    assert_eq!(device.store.booking_notice_head().unwrap(), notice_head);
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn the_stream_nudge_makes_the_runner_pull_without_polling() {
    let mut a = Device::sign_in();
    a.sync();
    let catalogue = catalog(&a);
    let b = Device::sign_in();
    let status: SharedStatus = Default::default();
    let core = RunnerCore::new(
        Store::open(&b.path).unwrap(),
        b.transport.clone(),
        status.clone(),
    );
    let runner = SyncRunner::spawn(core);
    let live = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = spawn_stream_listener(
        b.transport.clone(),
        runner.sender(),
        live.clone(),
        stop.clone(),
    );

    wait(
        Duration::from_secs(10),
        "the first sync and the SSE connection",
        || {
            status.lock().unwrap().connectivity == Connectivity::Online
                && live.load(Ordering::SeqCst)
        },
    );
    let reader = Store::open(&b.path).unwrap();
    assert!(reader.booking_notices_after(0).unwrap().is_empty());

    // A writes; B's runner must wake on the stream well before the safety poll.
    let name = format!("Nudge {}", uuid::Uuid::now_v7());
    let client_id = ops::create_client(&mut a.store, &name, None).unwrap();
    let starts_at = free_slot(&a, &catalogue.staff);
    let appointment_id = ops::create_appointment(
        &mut a.store,
        booking(&catalogue, &catalogue.staff, &client_id, starts_at),
    )
    .unwrap();
    a.sync();
    assert!(a.store.booking_notices_after(0).unwrap().is_empty());
    wait(Duration::from_secs(10), "the nudged pull", || {
        reader.appointment(&appointment_id).unwrap().is_some()
    });
    assert!(reader.clients().unwrap().iter().any(|c| c.name == name));
    let notices = reader.booking_notices_after(0).unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].1, CalendarNoticeKind::New);
    assert_eq!(notices[0].2.id, appointment_id);
    assert_eq!(notices[0].2.client_name.as_deref(), Some(name.as_str()));

    let initial = b
        .transport
        .appointment_annotations(&appointment_id)
        .unwrap();
    let appointment_version = initial.appointment_version.unwrap();
    let note = "Synthetic private note sent during the live stream";
    let original_edit = UpdateServiceAnnotations {
        appointment_version,
        service_position: 0,
        version: 0,
        requested: None,
        internal_note: note.into(),
    };
    let published = a
        .transport
        .update_service_annotations(&appointment_id, &original_edit)
        .unwrap()
        .unwrap();
    let published_version = published.appointment_version.unwrap();
    wait(
        Duration::from_secs(3),
        "the new note revision to reach native",
        || {
            reader
                .appointment(&appointment_id)
                .unwrap()
                .is_some_and(|appointment| appointment.version == published_version)
        },
    );
    let latest = b
        .transport
        .appointment_annotations(&appointment_id)
        .unwrap();
    assert_eq!(latest.rows[0].internal_note.as_deref(), Some(note));
    let path = format!("/appointments/{appointment_id}/context");
    assert_eq!(a.rest_get(&path)["rows"][0]["internalNote"], note);
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let web_note = "Synthetic private note edited through the web API";
    let mut response = ureq::patch(&format!("{}{prefix}{path}", a.base))
        .header("Cookie", &a.cookie)
        .content_type("application/json")
        .send(
            json!({
                "appointmentVersion": published_version,
                "servicePosition": 0,
                "version": latest.rows[0].version,
                "internalNote": web_note,
            })
            .to_string(),
        )
        .unwrap();
    let web_edit: AppointmentAnnotations =
        serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
    let web_version = web_edit.appointment_version.unwrap();
    wait(
        Duration::from_secs(3),
        "web note revision to reach native",
        || {
            reader
                .appointment(&appointment_id)
                .unwrap()
                .is_some_and(|appointment| {
                    appointment.version == web_version
                        && appointment.service_badges[0].internal_note
                })
        },
    );
    let latest = b
        .transport
        .appointment_annotations(&appointment_id)
        .unwrap();
    assert_eq!(latest.rows[0].internal_note.as_deref(), Some(web_note));
    let replica = reader.appointment(&appointment_id).unwrap().unwrap();
    assert!(!serde_json::to_string(&replica).unwrap().contains(web_note));
    assert_eq!(reader.booking_notices_after(0).unwrap().len(), 1);
    assert!(
        b.transport
            .update_service_annotations(&appointment_id, &original_edit)
            .unwrap()
            .is_none()
    );
    assert_eq!(a.rest_get(&path)["rows"][0]["internalNote"], web_note);

    stop.store(true, Ordering::SeqCst);
    runner.stop();
    drop(listener); // the thread exits at the next ping or reconnect; not joined on purpose
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn cash_updates_are_visible_to_the_connected_native_replica_and_web_api() {
    let mut browser = Device::sign_in();
    browser.sync();
    let native = Device::sign_in();
    let status: SharedStatus = Default::default();
    let runner = SyncRunner::spawn(RunnerCore::new(
        Store::open(&native.path).unwrap(),
        native.transport.clone(),
        status.clone(),
    ));
    let live = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = spawn_stream_listener(
        native.transport.clone(),
        runner.sender(),
        live.clone(),
        stop.clone(),
    );
    wait(Duration::from_secs(5), "native startup", || {
        status.lock().unwrap().connectivity == Connectivity::Online && live.load(Ordering::SeqCst)
    });
    let replica = Store::open(&native.path).unwrap();
    let before = replica.live_view_revision("commerce").unwrap();
    let start = Instant::now();
    let opened = browser.rest_post(
        "/admin/commerce/cash-sessions",
        json!({"openingCents": 2300}),
    );
    wait(
        Duration::from_secs(3),
        "web cash opening to reach native",
        || replica.live_view_revision("commerce").unwrap() > before,
    );
    let native_session = native.transport.current_cash_session().unwrap().unwrap();
    assert_eq!(
        native_session.id.to_string(),
        opened["id"].as_str().unwrap()
    );
    eprintln!(
        "Web to native cash state: {} ms",
        start.elapsed().as_millis()
    );

    let start = Instant::now();
    let movement = CashCommand::adjust(
        &native_session,
        CashAdjustment::Deposit,
        125,
        "Realtime synthetic deposit".into(),
    );
    eprintln!(
        "Native cash request at {} ms since epoch",
        Utc::now().timestamp_millis()
    );
    let adjusted = native.transport.update_cash_session(&movement).unwrap();
    assert_eq!(adjusted.expected_cents, 2425);
    let web = browser.rest_get("/admin/commerce/cash-sessions/current");
    assert_eq!(web["session"]["expectedCents"], 2425);
    let day = native_session.opened_at.date_naive();
    let report = ReportQuery {
        from: day - Span::days(1),
        to: day + Span::days(1),
        staff_id: None,
        currency: None,
    };
    eprintln!(
        "Native to web API cash state: {} ms",
        start.elapsed().as_millis()
    );
    native
        .transport
        .update_cash_session(&CashCommand::close(&adjusted, 2425))
        .unwrap();
    let ledger = native.transport.financial_report(&report).unwrap();
    let closed = ledger
        .cash_sessions
        .iter()
        .find(|session| session.id == native_session.id)
        .unwrap();
    assert!(closed.closed_at.is_some());
    assert_eq!(closed.opening_cents, 2300);
    assert_eq!(closed.expected_cents, Some(2425));
    assert_eq!(closed.difference_cents, Some(0));

    let item_name = format!("Synthetic settled item {}", uuid::Uuid::now_v7());
    let checkout = browser.rest_post(
        "/admin/commerce/checkouts",
        json!({
            "lines": [{ "kind": "custom", "description": item_name, "quantity": 2, "unitAmountCents": 600 }],
            "idempotencyKey": uuid::Uuid::now_v7()
        }),
    );
    browser.rest_post(
        &format!("/admin/commerce/checkouts/{}/payments", checkout["id"].as_str().unwrap()),
        json!({ "method": "external_card", "amountCents": 1200, "idempotencyKey": uuid::Uuid::now_v7() }),
    );
    let ledger = native.transport.financial_report(&report).unwrap();
    let item = ledger
        .settled_by_item
        .as_ref()
        .unwrap()
        .iter()
        .find(|row| row.name.as_deref() == Some(&item_name))
        .expect("settled line reaches native report");
    assert_eq!(item.family.descriptor().0, "custom");
    assert_eq!(
        (item.quantity, item.amount_cents, item.tax_cents),
        (Some(2), 1200, 0)
    );
    assert!(ledger.to_csv().contains(&format!(
        "\"custom\",\"\",\"{item_name}\",\"2\",\"1200\",\"0\",\"EUR\""
    )));

    stop.store(true, Ordering::SeqCst);
    runner.stop();
    drop(listener);
}

fn wait(max: Duration, what: &str, mut f: impl FnMut() -> bool) {
    let start = Instant::now();
    while start.elapsed() < max {
        if f() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn native_calendar_inbox_reads_lifecycle_and_archives_a_notice() {
    // The inbox hides what the viewer did themselves, so a receptionist account makes the
    // changes and the owner's replicas read them.
    let owner = Device::sign_in();
    let mut observer = Device::sign_in();
    let email = format!("inbox-{}@desktop.test", uuid::Uuid::now_v7());
    let password = "synthetic inbox receptionist";
    let created = owner.rest_post(
        "/admin/staff-accounts",
        // Sorts after the seeded stylists, so scenarios that take the first professional keep
        // getting one with working hours.
        json!({
            "name": "Inbox receptionist",
            "displayName": "Zz inbox receptionist",
            "email": email,
            "password": password
        }),
    );
    let staff_id = created["staffId"].as_str().expect("staff account created");
    let reviewed = owner.rest_get(&format!("/admin/staff/{staff_id}/access/reviewed"));
    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    ureq::put(&format!(
        "{}{prefix}/admin/staff/{staff_id}/access/reviewed",
        owner.base
    ))
    .header("Cookie", &owner.cookie)
    .header("Content-Type", "application/json")
    .send(
        json!({
            "preset": "receptionist",
            "generation": reviewed["generation"],
            "accountId": reviewed["accountId"],
            "version": reviewed["access"]["version"],
        })
        .to_string(),
    )
    .expect("receptionist access");
    let mut device = Device::sign_in_as(&email, password);
    device.sync();
    observer.sync();
    let catalogue = catalog(&observer);
    let starts_at = free_slot(&observer, &catalogue.staff);
    let client = ops::create_client(&mut device.store, "Native inbox test", None).unwrap();
    let id = ops::create_appointment(
        &mut device.store,
        booking(&catalogue, &catalogue.staff, &client, starts_at),
    )
    .unwrap();
    device.sync();
    let notice_cursor = observer.store.booking_notice_head().unwrap();
    observer.sync();
    let notices = observer.store.booking_notices_after(notice_cursor).unwrap();
    assert_eq!(
        (notices[0].1, notices[0].2.id.as_str()),
        (CalendarNoticeKind::New, id.as_str())
    );
    let notice_cursor = notices[0].0;
    ops::reschedule_appointment(
        &mut device.store,
        &id,
        Some(starts_at + Span::hours(1)),
        None,
    )
    .unwrap();
    device.sync();
    observer.sync();
    let notices = observer.store.booking_notices_after(notice_cursor).unwrap();
    assert_eq!(
        (notices[0].1, notices[0].2.id.as_str()),
        (CalendarNoticeKind::Rescheduled, id.as_str())
    );
    assert!(
        device
            .store
            .booking_notices_after(0)
            .unwrap()
            .iter()
            .all(|(_, _, row)| row.id != id)
    );
    assert_eq!(notices[0].2.starts_at, starts_at + Span::hours(1));
    let notice_cursor = notices[0].0;
    ops::cancel_appointment(&mut device.store, &id).unwrap();
    device.sync();
    observer.sync();
    let notices = observer.store.booking_notices_after(notice_cursor).unwrap();
    assert_eq!(
        (notices[0].1, notices[0].2.id.as_str()),
        (CalendarNoticeKind::Cancelled, id.as_str())
    );
    assert!(
        !device
            .store
            .booking_notices_after(0)
            .unwrap()
            .iter()
            .any(|(_, _, appointment)| appointment.id == id)
    );

    let inbox = observer.transport.calendar_inbox(false, None, 1).unwrap();
    let notices = inbox
        .entries
        .iter()
        .filter(|notice| notice.appointment_id == id)
        .collect::<Vec<_>>();
    assert_eq!(notices.len(), 3);
    assert_eq!(notices[0].kind, CalendarNoticeKind::Cancelled);
    assert_eq!(notices[1].kind, CalendarNoticeKind::Rescheduled);
    assert_eq!(notices[2].kind, CalendarNoticeKind::New);
    assert_eq!(notices[2].starts_at, starts_at);
    assert_eq!(notices[2].appointment_starts_at, starts_at + Span::hours(1));

    let cancelled = observer
        .transport
        .calendar_inbox(false, Some(CalendarNoticeKind::Cancelled), 1)
        .unwrap();
    assert!(
        cancelled
            .entries
            .iter()
            .all(|entry| entry.kind == CalendarNoticeKind::Cancelled)
    );
    assert!(
        cancelled
            .entries
            .iter()
            .any(|entry| entry.id == notices[0].id)
    );
    let notice_ids = [notices[0].id.clone(), notices[1].id.clone()];
    let inbox_revision = observer.store.live_view_revision("inbox").unwrap();
    owner
        .transport
        .set_calendar_notices_archived(&notice_ids, true)
        .unwrap();
    observer.sync();
    assert!(observer.store.live_view_revision("inbox").unwrap() > inbox_revision);
    assert!(
        !owner
            .transport
            .calendar_inbox(false, None, 1)
            .unwrap()
            .entries
            .iter()
            .any(|n| notice_ids.contains(&n.id))
    );
    let archived = observer.transport.calendar_inbox(true, None, 1).unwrap();
    assert!(
        notice_ids
            .iter()
            .all(|id| archived.entries.iter().any(|n| &n.id == id))
    );
    owner
        .transport
        .set_calendar_notices_archived(&notice_ids, false)
        .unwrap();
    let active = observer.transport.calendar_inbox(false, None, 1).unwrap();
    assert!(
        notice_ids
            .iter()
            .all(|id| active.entries.iter().any(|n| &n.id == id))
    );
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn native_waitlist_uses_the_same_request_and_cancellation_rules_as_web() {
    let mut desk = Device::sign_in();
    desk.sync();
    let catalog = catalog(&desk);
    let date = free_slot(&desk, &catalog.staff)
        .with_timezone(&salon_tz(&desk.store).unwrap())
        .date_naive();
    let range = WaitlistRange {
        from: date,
        to: date,
    };
    let later = date + chrono::Duration::days(2);
    let other = WaitlistRange {
        from: later,
        to: later,
    };
    let policy = desk
        .transport
        .waitlist(1, WaitlistView::Active)
        .unwrap()
        .policy;
    if !policy.enabled {
        let updated = desk
            .transport
            .update_waitlist_policy(&WaitlistPolicy {
                enabled: true,
                ..policy.clone()
            })
            .unwrap();
        assert!(updated.enabled);
        assert_eq!(updated.version, policy.version + 1);
        assert!(desk.transport.update_waitlist_policy(&policy).is_err());
    }
    let client = ops::create_client(&mut desk.store, "Native waitlist test", None).unwrap();
    desk.sync();
    let visible_before = desk.transport.waitlist_count(range).unwrap();
    let other_before = desk.transport.waitlist_count(other).unwrap();
    let draft = WaitlistRequest {
        client_id: client,
        staff_id: Some(catalog.staff),
        service_ids: vec![catalog.haircut],
        from_date: date,
        to_date: date,
        from_time: "00:01".into(),
        to_time: "00:02".into(),
        imported_entry_id: None,
        idempotency_key: WaitlistRequest::new_key(),
    };
    let created = desk.transport.join_waitlist(&draft).unwrap();
    assert_eq!(created.state, WaitlistState::Waiting);
    assert_eq!(desk.transport.join_waitlist(&draft).unwrap().id, created.id);
    assert_eq!(
        desk.transport.waitlist_count(range).unwrap(),
        visible_before + 1
    );
    assert_eq!(desk.transport.waitlist_count(other).unwrap(), other_before);
    let ranged = desk
        .transport
        .waitlist(1, WaitlistView::Calendar(range))
        .unwrap();
    assert_eq!(ranged.total, visible_before + 1);
    assert!(ranged.entries.iter().any(|row| row.id == created.id));
    let waiting = desk
        .transport
        .waitlist(1, WaitlistView::State(WaitlistState::Waiting))
        .unwrap();
    assert!(waiting.entries.iter().any(|row| row.id == created.id));
    assert!(
        waiting
            .entries
            .iter()
            .all(|row| row.state == WaitlistState::Waiting)
    );
    assert!(
        desk.transport
            .waitlist(1, WaitlistView::Active)
            .unwrap()
            .entries
            .iter()
            .any(|row| row.id == created.id)
    );
    assert_eq!(
        desk.transport
            .cancel_waitlist(&created.id, created.version)
            .unwrap()
            .state,
        WaitlistState::Cancelled
    );
    assert_eq!(
        desk.transport.waitlist_count(range).unwrap(),
        visible_before
    );
    let cancelled = desk
        .transport
        .waitlist(1, WaitlistView::State(WaitlistState::Cancelled))
        .unwrap();
    assert!(cancelled.entries.iter().any(|row| row.id == created.id));
    assert!(
        cancelled
            .entries
            .iter()
            .all(|row| row.state == WaitlistState::Cancelled)
    );
    assert!(
        !desk
            .transport
            .waitlist(1, WaitlistView::Active)
            .unwrap()
            .entries
            .iter()
            .any(|row| row.id == created.id)
    );
    assert!(
        desk.transport
            .waitlist(1, WaitlistView::History)
            .unwrap()
            .entries
            .iter()
            .any(|row| row.id == created.id && row.state == WaitlistState::Cancelled)
    );
}

#[test]
#[ignore = "needs the synthetic imported request from the production smoke test"]
fn native_imported_waitlist_follows_the_web_policy_through_the_proxy() {
    let import_id = env("SOB_TEST_IMPORTED_WAITLIST");
    let device = proxy_device();
    let mut browser = Device::sign_in();
    browser.sync();
    let haircut = catalog(&browser).haircut;
    let list = device.transport.waitlist(1, WaitlistView::Active).unwrap();
    let source = list
        .imported
        .iter()
        .find(|row| row.id == import_id)
        .expect("the fixture request is available to the linked client");
    let web_list = || -> WaitlistPage {
        serde_json::from_value(browser.rest_get("/admin/waitlist?active=true")).unwrap()
    };
    assert!(web_list().imported.contains(source));
    let set_offers = |policy: &WaitlistPolicy, enabled| {
        let update = WaitlistPolicy {
            enabled,
            ..policy.clone()
        };
        let mut reply = ureq::put(&format!("{}/api/admin/waitlist/policy", browser.base))
            .header("Cookie", &browser.cookie)
            .header("Origin", &browser.base)
            .content_type("application/json")
            .send(serde_json::to_string(&update).unwrap())
            .unwrap();
        serde_json::from_str::<WaitlistPolicy>(&reply.body_mut().read_to_string().unwrap()).unwrap()
    };
    let enabled = set_offers(&list.policy, true);
    let draft = WaitlistRequest {
        client_id: source.client_id.clone(),
        staff_id: None,
        service_ids: vec![haircut],
        from_date: source.requested_date,
        to_date: source.requested_date,
        // The fixture must never match an offer even after the policy is enabled.
        from_time: "00:01".into(),
        to_time: "00:02".into(),
        imported_entry_id: Some(import_id.clone()),
        idempotency_key: WaitlistRequest::new_key(),
    };
    assert!(matches!(
        device.transport.join_waitlist(&draft),
        Err(TransportError::BadRequest(message)) if message.contains("Pause automatic offers")
    ));
    let refresh = device.transport.waitlist(1, WaitlistView::Active).unwrap();
    assert_eq!(refresh.policy.version, enabled.version);
    assert!(refresh.imported.iter().any(|row| row == source));

    let paused = set_offers(&enabled, false);
    assert!(
        !device
            .transport
            .waitlist(1, WaitlistView::Active)
            .unwrap()
            .policy
            .enabled
    );
    device.assert_import_requires_staff_preference(&draft);
    let saved = device.transport.join_waitlist(&draft).unwrap();
    assert_eq!(saved.state, WaitlistState::Waiting);
    assert_eq!(saved.staff_id, None);
    assert_eq!(saved.client_id, source.client_id);
    assert_eq!(saved.from_date, source.requested_date);
    assert_eq!(saved.to_date, source.requested_date);
    assert_eq!(saved.service_ids, draft.service_ids);
    assert!(saved.offer.is_none());

    let assert_linked_entry = || {
        for refreshed in [
            device.transport.waitlist(1, WaitlistView::Active).unwrap(),
            web_list(),
        ] {
            assert!(!refreshed.imported.iter().any(|row| row.id == import_id));
            let client_entries = refreshed
                .entries
                .iter()
                .filter(|row| row.client_id == source.client_id)
                .collect::<Vec<_>>();
            assert_eq!(client_entries, vec![&saved]);
        }
    };
    assert_linked_entry();
    let reenabled = set_offers(&paused, true);
    assert!(reenabled.enabled);
    let replay = device.transport.join_waitlist(&draft).unwrap();
    assert_eq!(replay.id, saved.id);
    assert!(replay.offer.is_none());
    assert_linked_entry();
    assert_eq!(
        device
            .transport
            .cancel_waitlist(&saved.id, replay.version)
            .unwrap()
            .state,
        WaitlistState::Cancelled
    );
    if !list.policy.enabled {
        assert!(!set_offers(&reenabled, false).enabled);
    }
    device.disconnect_and_check("/api/admin/waitlist/desk");
}

#[test]
#[ignore = "needs the real waitlist worker (see README)"]
fn native_waitlist_reviews_accepts_and_requeues_real_offers() {
    use sob_core::model::CatalogPrice;

    let mut desk = Device::sign_in();
    desk.sync();
    let catalog = catalog(&desk);
    let starts_at = free_slot(&desk, &catalog.staff);
    let service = desk.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic waitlist service with intake", "durationMinutes": 30,
            "priceCents": 1500, "currency": "EUR", "staffIds": [catalog.staff],
            "priceType": "from", "clientInstructions": "Please arrive ten minutes early.",
        }),
    );
    let service_id = service["id"].as_str().unwrap();
    let tz = salon_tz(&desk.store).unwrap();
    let policy = desk
        .transport
        .waitlist(1, WaitlistView::Active)
        .unwrap()
        .policy;
    if !policy.enabled {
        desk.transport
            .update_waitlist_policy(&WaitlistPolicy {
                enabled: true,
                ..policy
            })
            .unwrap();
    }
    let clients = ["Offer accept test", "Offer requeue test"]
        .map(|name| ops::create_client(&mut desk.store, name, None).unwrap());
    desk.sync();
    let entries = clients
        .into_iter()
        .enumerate()
        .map(|(i, client_id)| {
            let start = (starts_at + Span::hours(i as i64)).with_timezone(&tz);
            desk.transport
                .join_waitlist(&WaitlistRequest {
                    client_id,
                    staff_id: Some(catalog.staff.clone()),
                    service_ids: vec![service_id.to_owned()],
                    from_date: start.date_naive(),
                    to_date: start.date_naive(),
                    from_time: start.format("%H:%M").to_string(),
                    to_time: (start + Span::hours(1)).format("%H:%M").to_string(),
                    imported_entry_id: None,
                    idempotency_key: WaitlistRequest::new_key(),
                })
                .unwrap()
        })
        .collect::<Vec<_>>();
    let mut offers = vec![];
    let mut next_probe = Instant::now();
    wait(
        Duration::from_secs(70),
        "the waitlist worker offering both slots",
        || {
            if Instant::now() < next_probe {
                return false;
            }
            next_probe = Instant::now() + Duration::from_secs(1);
            offers = desk
                .transport
                .waitlist(1, WaitlistView::Active)
                .unwrap()
                .entries
                .into_iter()
                .filter(|row| entries.iter().any(|entry| row.id == entry.id) && row.offer.is_some())
                .collect();
            offers.len() == 2
        },
    );
    let accepted = offers
        .iter()
        .find(|offer| offer.id == entries[0].id)
        .unwrap();
    let requeued = offers
        .iter()
        .find(|offer| offer.id == entries[1].id)
        .unwrap();
    let linked =
        (std::env::var("SOB_TEST_REST_PREFIX").as_deref() == Ok("/api")).then(proxy_device);
    let transport = linked
        .as_ref()
        .map_or(&desk.transport, |device| &device.transport);
    let (initial, can_waive) = transport.waitlist_offer_requirements(accepted).unwrap();
    assert!(initial.forms.is_empty() && can_waive);
    let yes_no = uuid::Uuid::now_v7().to_string();
    let note = uuid::Uuid::now_v7().to_string();
    let draft = desk.rest_post("/admin/intake-forms", json!({
        "idempotencyKey": uuid::Uuid::now_v7(), "definition": {
            "title": "Synthetic offer review", "requiredAtBooking": true, "allowTeamResponses": true,
            "allServices": false, "serviceIds": [service_id], "fields": [
                {"id": yes_no, "label": "Is this answer yes?", "kind": "boolean", "required": true},
                {"id": note, "label": "Multiline notes", "kind": "textarea", "required": true},
            ],
        }
    }));
    let form_id = draft["id"].as_str().unwrap();
    desk.rest_post(
        &format!("/admin/intake-forms/{form_id}/publish"),
        json!({"version": draft["version"]}),
    );
    let (requirements, _) = transport.waitlist_offer_requirements(accepted).unwrap();
    let form = &requirements.forms[0];
    let offer = accepted.offer.as_ref().unwrap();
    assert_eq!(offer.total_price_type(), CatalogPrice::From);
    assert_eq!(offer.services[0].price_type, CatalogPrice::From);
    assert_eq!(
        offer.services[0].client_instructions.as_deref(),
        Some("Please arrive ten minutes early.")
    );
    let input = AcceptOffer {
        version: accepted.version,
        offer_id: offer.id.clone(),
        expected_total_cents: offer.price_cents,
        idempotency_key: WaitlistRequest::new_key(),
        intake_review_hash: requirements.review_hash,
        intake_submission_ids: Vec::new(),
        intake_responses: vec![
            form.definition
                .team_response(
                    &form.id,
                    true,
                    [
                        (yes_no.clone(), Answer::Boolean(false)),
                        (note.clone(), Answer::Text("First line\nSecond line".into())),
                    ]
                    .into(),
                )
                .unwrap(),
        ],
        protection_waiver_reason: None,
    };
    assert!(matches!(
        transport.accept_waitlist_offer(
            &accepted.id,
            &AcceptOffer {
                intake_review_hash: initial.review_hash,
                intake_responses: Vec::new(),
                ..input.clone()
            }
        ),
        Err(sob_core::waitlist::AcceptOfferError::IntakeChanged)
    ));
    assert!(
        transport
            .accept_waitlist_offer(
                &accepted.id,
                &AcceptOffer {
                    expected_total_cents: input.expected_total_cents + 1,
                    ..input.clone()
                }
            )
            .is_err()
    );
    let booked = transport
        .accept_waitlist_offer(&accepted.id, &input)
        .unwrap()
        .appointment;
    assert_eq!(booked.starts_at, offer.starts_at);
    let refreshed = AcceptOffer {
        intake_review_hash: "a".repeat(64),
        intake_responses: vec![
            form.definition
                .team_response(
                    &form.id,
                    true,
                    [
                        (yes_no.clone(), Answer::Boolean(false)),
                        (
                            note.clone(),
                            Answer::Text("  First line\nSecond line  ".into()),
                        ),
                    ]
                    .into(),
                )
                .unwrap(),
        ],
        ..input.clone()
    };
    assert_eq!(
        transport
            .accept_waitlist_offer(&accepted.id, &refreshed)
            .unwrap()
            .appointment
            .id,
        booked.id
    );
    assert!(
        transport
            .accept_waitlist_offer(
                &accepted.id,
                &AcceptOffer {
                    intake_responses: vec![
                        form.definition
                            .team_response(
                                &form.id,
                                true,
                                [
                                    (yes_no.clone(), Answer::Boolean(true)),
                                    (note.clone(), Answer::Text("First line\nSecond line".into())),
                                ]
                                .into()
                            )
                            .unwrap()
                    ],
                    ..input.clone()
                }
            )
            .is_err()
    );
    let responses = desk.rest_get(&format!("/admin/clients/{}/intake", accepted.client_id));
    let rows = responses["submissions"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["appointmentId"], booked.id);
    assert_eq!(rows[0]["source"], "team");
    let detail = desk.rest_get(&format!(
        "/intake/submissions/{}",
        rows[0]["id"].as_str().unwrap()
    ));
    assert_eq!(detail["answers"][&yes_no], false);
    assert_eq!(detail["answers"][&note], "First line\nSecond line");
    let requeue = desk
        .transport
        .requeue_waitlist_offer(
            &requeued.id,
            requeued.version,
            &requeued.offer.as_ref().unwrap().id,
        )
        .unwrap();
    assert_eq!(requeue.state, WaitlistState::Waiting);
    assert!(requeue.offer.is_none());
    desk.sync();
    assert!(desk.store.appointment(&booked.id).unwrap().is_some());
}

#[test]
#[ignore = "requires a running, seeded stack"]
fn native_directory_replays_contacts_and_preserves_newer_edits() {
    use sob_core::http::client_controls::{BookingAccess, ClientControlsUpdate};
    let mut first = Device::sign_in();
    let mut second = Device::sign_in();
    first.sync();
    assert!(first.store.client_directory_enabled().unwrap());
    let email = format!("native-{}@example.test", uuid::Uuid::now_v7());
    let id = ops::create_directory_client(
        &mut first.store,
        "Native Directory",
        "+34 600 100 200",
        &email,
        "First notes",
    )
    .unwrap();
    let read = |device: &Device| {
        calendar::directory_clients(&device.store)
            .unwrap()
            .clients
            .into_iter()
            .find(|client| client.id == id)
            .unwrap()
    };
    assert_eq!(read(&first).email.as_deref(), Some(email.as_str()));
    first.sync();
    second.sync();
    let original = read(&second);
    let first_snapshot = read(&first);
    assert!(first_snapshot.email_editable);
    ops::update_directory_client(
        &mut first.store,
        &first_snapshot,
        "Reviewed name",
        "",
        Some("reviewed-contact@example.test"),
        "Saved by first device",
    )
    .unwrap();
    assert_eq!(read(&first).name, "Reviewed name");
    assert!(read(&first).phone.is_none());
    assert_eq!(
        read(&first).email.as_deref(),
        Some("reviewed-contact@example.test")
    );
    first.sync();
    ops::update_directory_client(
        &mut second.store,
        &original,
        "Stale name",
        "12345",
        Some("stale-contact@example.test"),
        "Saved by second device",
    )
    .unwrap();
    second.sync();
    assert_eq!(read(&second).name, "Reviewed name");
    assert!(read(&second).phone.is_none());
    assert_eq!(
        read(&second).email.as_deref(),
        Some("reviewed-contact@example.test")
    );
    assert!(second.store.conflicts().unwrap().iter().any(|conflict| {
        conflict.entity_id == id
            && conflict.kind == "client.update"
            && conflict.reason == "conflict"
    }));

    let reviewed_contact = read(&second);
    let initial = first.transport.client_controls(&id).unwrap();
    let change = ClientControlsUpdate {
        version: initial.version,
        tags: Some(vec![" VIP ".into()]),
        booking_access: Some(BookingAccess::Trusted),
        reason: Some("Reviewed centre contact".into()),
    };
    let saved = first
        .transport
        .save_client_controls(&id, &change)
        .unwrap()
        .unwrap();
    assert_eq!(saved.tags, ["vip"]);
    assert!(
        second
            .transport
            .save_client_controls(&id, &change)
            .unwrap()
            .is_none()
    );
    second.sync();
    let synced_client = read(&second);
    assert_eq!(synced_client.controls_version, Some(saved.version));
    assert_eq!(synced_client.group_names, Some(vec!["vip".to_owned()]));
    assert_eq!(
        second
            .transport
            .client_controls(&id)
            .unwrap()
            .booking_access,
        BookingAccess::Trusted
    );
    ops::update_directory_client(
        &mut second.store,
        &reviewed_contact,
        "Contact after controls",
        "",
        Some(""),
        "Unchanged booking access",
    )
    .unwrap();
    second.sync();
    assert_eq!(read(&second).name, "Contact after controls");
    assert!(read(&second).email.is_none());
    assert_eq!(
        second.transport.client_controls(&id).unwrap().version,
        saved.version
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_reviews_future_campaign_delivery_and_cancels_through_the_proxy() {
    use sob_core::http::marketing::{
        Audience, CampaignAction, Channel, Draft, DraftRevision, DraftWrite, EmailBlock,
        EmailEmphasis, EmailLayout, LIVE_TOPIC, MutationError, Status, Trigger,
    };

    let mut browser = Device::sign_in();
    browser.sync();
    let previous = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    let id = uuid::Uuid::now_v7().to_string();
    let name = format!("Synthetic Desk Marketing {id}");
    let device = proxy_device();
    let generation = browser.store.verified_reviewed_generation().unwrap();
    let layout = EmailLayout {
        header_image: None,
        heading: "Campaign news".into(),
        preheader: "Browse our availability".into(),
        blocks: vec![
            EmailBlock::Paragraph {
                text: "Synthetic body".into(),
                emphasis: EmailEmphasis::Strong,
            },
            EmailBlock::Booking {
                label: "Book now".into(),
            },
        ],
    };
    let mut create = DraftWrite {
        generation: "old-generation".into(),
        revision: DraftRevision::Create { id: id.clone() },
        draft: Draft {
            name: name.clone(),
            channel: Channel::Email,
            trigger: Trigger::Birthday,
            subject: "Synthetic test subject".into(),
            email_body: layout.plain_text(),
            email_layout: Some(Some(Box::new(layout.clone()))),
            sms_body: String::new(),
            delay_minutes: 0,
            birthday_lead_days: 0,
            audience: Audience {
                tags: vec!["synthetic-desk".into()],
                inactive_days: None,
                no_future_appointments: false,
                selected_client_ids: None,
                filter: None,
                client_ids: None,
            },
            annual_rule: None,
            send_window: None,
        },
    };
    assert!(matches!(
        device.transport.save_campaign_draft(&create),
        Err(MutationError::Transport(
            sob_core::sync::TransportError::ReplicaGenerationChanged
        ))
    ));
    create.generation = generation.clone();
    let created = device.transport.save_campaign_draft(&create).unwrap();
    assert_eq!(created.status, Status::Draft);
    assert_eq!(created.email_body, create.draft.email_body);
    assert_eq!(created.email_layout, Some(layout.clone()));
    assert_eq!(
        device.transport.save_campaign_draft(&create).unwrap().id,
        created.id
    );
    browser.sync();
    let after_create = browser.store.live_view_revision(LIVE_TOPIC).unwrap();
    assert!(after_create > previous);
    let mut update = DraftWrite {
        revision: DraftRevision::Edit {
            id: id.clone(),
            version: created.version,
        },
        ..create
    };
    update.draft.birthday_lead_days = 5;
    let updated = device.transport.save_campaign_draft(&update).unwrap();
    assert_eq!(updated.version, created.version + 1);
    assert_eq!(updated.birthday_lead_days, 5);
    let replayed = device.transport.save_campaign_draft(&update).unwrap();
    assert_eq!(replayed.version, updated.version);
    let noop = DraftWrite {
        revision: DraftRevision::Edit {
            id: id.clone(),
            version: updated.version,
        },
        ..update.clone()
    };
    assert_eq!(
        device.transport.save_campaign_draft(&noop).unwrap().version,
        updated.version
    );
    update.draft.birthday_lead_days = 4;
    assert!(matches!(
        device.transport.save_campaign_draft(&update),
        Err(MutationError::Changed)
    ));
    browser.sync();
    assert!(browser.store.live_view_revision(LIVE_TOPIC).unwrap() > after_create);
    let found = device
        .transport
        .marketing_campaigns(1, &name, Some(Status::Draft))
        .unwrap();
    assert_eq!(found.campaigns.first().unwrap().id, id);
    let campaign = device.transport.marketing_campaign(&id).unwrap();
    assert_eq!(campaign.email_layout, Some(layout.clone()));
    let web_campaign = browser.rest_get(&format!("/admin/marketing/campaigns/{id}?emailLayout=1"));
    assert_eq!(
        web_campaign["emailLayout"],
        serde_json::to_value(&layout).unwrap()
    );
    let preview = device.transport.marketing_preview(&id).unwrap();
    let capabilities = device.transport.marketing_capabilities().unwrap();
    assert_eq!(preview.campaign_id, campaign.id);
    assert!(found.booking_invitations);
    let contact = browser.rest_post(
        "/admin/clients",
        json!({"id": uuid::Uuid::now_v7(), "name": "Synthetic invited client"}),
    );
    let contact_id = contact["id"].as_str().unwrap();
    let invite_id = uuid::Uuid::now_v7().to_string();
    let mut invite = Draft::from_template(
        Trigger::Manual,
        "Synthetic booking invitation",
        "Book with us",
        "Your next visit: {{booking_url}}",
    );
    invite.audience.selected_client_ids = Some(vec![contact_id.to_owned()]);
    let invitation = device
        .transport
        .save_campaign_draft(&DraftWrite {
            generation: generation.clone(),
            revision: DraftRevision::Create {
                id: invite_id.clone(),
            },
            draft: invite,
        })
        .unwrap();
    assert_eq!(invitation.selected_contacts[0].id, contact_id);
    assert_eq!(
        invitation.selected_contacts[0].name,
        "Synthetic invited client"
    );
    let web_invite = browser.rest_get(&format!("/admin/marketing/campaigns/{invite_id}"));
    assert_eq!(
        web_invite["audience"]["selectedClientIds"],
        json!([contact_id])
    );
    let invitation_preview = device.transport.marketing_preview(&invite_id).unwrap();
    assert_eq!(invitation_preview.eligible, 0);
    assert_eq!(invitation_preview.excluded, 1);
    assert!(
        device
            .transport
            .marketing_deliveries(&id, 1)
            .unwrap()
            .deliveries
            .is_empty()
    );
    if !capabilities.can_deliver(campaign.channel) {
        return;
    }
    let scheduled = DateTime::from_timestamp((Utc::now() + Span::days(2)).timestamp(), 0).unwrap();
    let command =
        CampaignAction::queue(&campaign, &preview, generation.clone(), Some(scheduled)).unwrap();
    let updated = device.transport.act_on_campaign(&command).unwrap();
    assert_eq!(updated.scheduled_for, Some(scheduled));
    assert_eq!(updated.status, Status::Active);
    let replay = device.transport.act_on_campaign(&command).unwrap();
    assert_eq!(replay.version, updated.version);
    let cancel = CampaignAction::cancel(&updated, generation).unwrap();
    assert_eq!(
        device.transport.act_on_campaign(&cancel).unwrap().status,
        Status::Cancelled
    );
    assert_eq!(
        device.transport.act_on_campaign(&cancel).unwrap().status,
        Status::Cancelled
    );
    assert!(
        device
            .transport
            .marketing_deliveries(&id, 1)
            .unwrap()
            .deliveries
            .is_empty()
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_reviews_and_books_the_whole_itinerary_through_the_proxy() {
    use sob_core::booking::visit::{
        VisitConfirmation, VisitPartReview, VisitPartSelection, VisitSelection, VisitTerms,
    };
    use sob_core::intake::IntakeSelection;

    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let currency = browser
        .store
        .services()
        .unwrap()
        .into_iter()
        .find(|service| service.id == catalog.haircut)
        .unwrap()
        .currency;
    let next_service = browser.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic itinerary treatment", "durationMinutes": 30, "priceCents": 2100,
            "currency": currency, "staffIds": [catalog.other_staff],
        }),
    );
    let next_service = next_service["id"].as_str().unwrap();
    let client = ops::create_client(&mut browser.store, "Synthetic itinerary guest", None).unwrap();
    browser.sync();
    let device = proxy_device();
    let note = format!("Synthetic itinerary {}", uuid::Uuid::now_v7());
    let (reviewed, starts) = (0..16)
        .find_map(|_| {
            let starts = free_slot(&browser, &catalog.staff);
            let visit = VisitTerms::prepare(
                &browser.store,
                VisitSelection {
                    client_id: client.clone(),
                    starts_at: starts,
                    notes: Some(note.clone()),
                    parts: vec![
                        VisitPartSelection {
                            staff_id: catalog.staff.clone(),
                            service_ids: vec![catalog.haircut.clone()],
                        },
                        VisitPartSelection {
                            staff_id: catalog.other_staff.clone(),
                            service_ids: vec![next_service.to_owned()],
                        },
                    ],
                },
            )
            .unwrap();
            let selection = visit
                .parts()
                .iter()
                .map(|part| VisitPartReview {
                    intake_hash: device
                        .transport
                        .direct_booking_requirements(part)
                        .unwrap()
                        .review_hash,
                    intake: IntakeSelection::default(),
                    protection_waiver_reason: None,
                })
                .collect();
            let packet = visit.packet(selection).unwrap();
            let preview = device.transport.preview_visit(&packet).unwrap();
            packet
                .confirmable(&preview)
                .ok()
                .map(|confirmed| (confirmed, starts))
        })
        .expect("a free multi-professional itinerary");
    let notice_head = browser.store.booking_notice_head().unwrap();
    reviewed.mark_local_dispatch(&mut browser.store).unwrap();
    assert_eq!(
        device.transport.create_reviewed_visit(&reviewed).unwrap(),
        VisitConfirmation::Booked(starts)
    );
    assert_eq!(
        device.transport.create_reviewed_visit(&reviewed).unwrap(),
        VisitConfirmation::Booked(starts)
    );
    browser.sync();
    let appointments = browser
        .store
        .appointments_between(
            starts.timestamp_millis(),
            (starts + Span::hours(4)).timestamp_millis(),
        )
        .unwrap()
        .into_iter()
        .filter(|a| a.notes.as_deref() == Some(note.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(appointments.len(), 2);
    assert_eq!(appointments[0].staff_id, catalog.staff);
    assert_eq!(appointments[1].staff_id, catalog.other_staff);
    assert_eq!(appointments[0].ends_at, appointments[1].starts_at);
    assert!(appointments.iter().all(|a| a.client_id == client));
    assert!(appointments[0].itinerary_id.is_some());
    assert_eq!(appointments[0].itinerary_id, appointments[1].itinerary_id);
    assert_eq!(
        sob_core::calendar::related_visit_appointments(&browser.store, &appointments[0]).unwrap()
            [0]
        .id,
        appointments[1].id
    );
    assert!(
        browser
            .store
            .booking_notices_after(notice_head)
            .unwrap()
            .iter()
            .all(|(_, _, notice)| appointments.iter().all(|a| a.id != notice.id))
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_reviews_a_recurring_series_and_retries_the_same_request_through_the_proxy() {
    use sob_core::booking::{
        BookingAttempt, BookingConfirmation, BookingTerms, Cadence, Recurrence,
    };
    use sob_core::intake::IntakeSelection;

    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let device = proxy_device();
    let note = format!("Synthetic series {}", uuid::Uuid::now_v7());
    let (packet, preview) = (0..12)
        .find_map(|_| {
            let start = free_slot(&browser, &catalog.staff);
            let terms = BookingTerms::prepare(
                &browser.store,
                NewAppointment {
                    last_service_minutes: None,
                    overbook: false,
                    staff_id: catalog.staff.clone(),
                    service_ids: vec![catalog.haircut.clone()],
                    starts_at: start,
                    client_id: String::new(),
                    notes: Some(note.clone()),
                    override_notice: false,
                    client_message: None,
                },
                Some(ops::InlineClient::new("Synthetic recurring client", None)),
            )
            .unwrap();
            let intake = device
                .transport
                .direct_booking_requirements(&terms)
                .unwrap();
            let packet = terms
                .reviewed(intake.review_hash, IntakeSelection::default())
                .series(Recurrence {
                    cadence: Cadence::Weekly,
                    interval: 1,
                    count: 2,
                });
            let preview = device.transport.preview_booking_series(&packet).unwrap();
            preview
                .occurrences
                .iter()
                .all(|visit| visit.available)
                .then_some((packet, preview))
        })
        .expect("a free two-visit series");
    let first = preview.occurrences[0].starts_at;
    let second = preview.occurrences[1].starts_at;
    let origin_notice = browser.store.booking_notice_head().unwrap();
    let request = BookingAttempt::Series(packet.review(&preview));
    request.check_before_dispatch(&mut browser.store).unwrap();
    assert_eq!(
        device.transport.create_booking_attempt(&request).unwrap(),
        BookingConfirmation::Booked(first)
    );
    assert_eq!(
        device.transport.create_booking_attempt(&request).unwrap(),
        BookingConfirmation::Booked(first)
    );
    browser.sync();
    let visits = browser
        .store
        .appointments_between(
            first.timestamp_millis(),
            (second + Span::hours(2)).timestamp_millis(),
        )
        .unwrap()
        .into_iter()
        .filter(|appointment| appointment.notes.as_deref() == Some(&note))
        .collect::<Vec<_>>();
    assert_eq!(visits.len(), 2);
    assert_eq!(visits[0].client_id, visits[1].client_id);
    assert_eq!([visits[0].starts_at, visits[1].starts_at], [first, second]);
    assert!(
        browser
            .store
            .booking_notices_after(origin_notice)
            .unwrap()
            .iter()
            .all(|(_, _, notice)| visits.iter().all(|visit| notice.id != visit.id))
    );
    let moved = free_slot_matching(&browser, &catalog.staff, |slot| {
        slot != first && slot != second
    });
    ops::reschedule_appointment(&mut browser.store, &visits[0].id, Some(moved), None).unwrap();
    browser.sync();
    assert_eq!(
        browser
            .store
            .appointment(&visits[0].id)
            .unwrap()
            .unwrap()
            .starts_at,
        moved
    );
    assert_eq!(
        device.transport.create_booking_attempt(&request).unwrap(),
        BookingConfirmation::SeriesChanged
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_books_with_current_intake_and_an_inline_client_through_the_proxy() {
    use sob_core::booking::{BookingError, BookingTerms};
    use sob_core::intake::IntakeSelection;

    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let start = free_slot(&browser, &catalog.staff);
    let service = browser.rest_post(
        "/admin/services",
        json!({
            "name": "Synthetic agenda service", "durationMinutes": 30, "priceCents": 1500,
            "currency": "EUR", "staffIds": [catalog.staff],
        }),
    );
    let service_id = service["id"].as_str().unwrap();
    let household_contact = ops::create_client(
        &mut browser.store,
        "A different synthetic client on the same phone",
        Some("+34 600 000 222"),
    )
    .unwrap();
    browser.sync();
    let device = proxy_device();
    let terms = BookingTerms::prepare(
        &browser.store,
        NewAppointment {
            last_service_minutes: None,
            overbook: false,
            staff_id: catalog.staff,
            client_id: String::new(),
            service_ids: vec![service_id.into()],
            starts_at: start,
            notes: Some("Synthetic appointment note".into()),
            override_notice: false,
            client_message: None,
        },
        Some(ops::InlineClient::new(
            "Synthetic client with reviewed intake",
            Some("+34 600 000 222"),
        )),
    )
    .unwrap();
    let initial = device
        .transport
        .direct_booking_requirements(&terms)
        .unwrap();
    assert_eq!(
        initial.desktop_generation.as_deref(),
        Some(terms.generation())
    );
    let answer_id = uuid::Uuid::now_v7().to_string();
    let draft = browser.rest_post("/admin/intake-forms", json!({
        "idempotencyKey": uuid::Uuid::now_v7(), "definition": {
            "title": "Synthetic agenda intake", "requiredAtBooking": true, "allowTeamResponses": true,
            "allServices": false, "serviceIds": [service_id], "fields": [
                {"id": answer_id, "label": "Is this statement true?", "kind": "boolean", "required": true},
            ],
        }
    }));
    let form_id = draft["id"].as_str().unwrap();
    browser.rest_post(
        &format!("/admin/intake-forms/{form_id}/publish"),
        json!({"version": draft["version"]}),
    );
    let stale = terms.reviewed(initial.review_hash, IntakeSelection::default());
    assert!(matches!(
        device.transport.create_reviewed_booking(&stale),
        Err(BookingError::IntakeChanged)
    ));
    assert!(browser.store.outbox(50).unwrap().is_empty());
    let current = device
        .transport
        .direct_booking_requirements(&terms)
        .unwrap();
    let form = &current.forms[0];
    let answer = form
        .definition
        .team_response(
            &form.id,
            true,
            [(answer_id.clone(), Answer::Boolean(false))].into(),
        )
        .unwrap();
    let request = terms.reviewed(
        current.review_hash,
        IntakeSelection {
            saved: vec![],
            inline: vec![answer],
        },
    );
    let origin_notice = browser.store.booking_notice_head().unwrap();
    request.mark_local_dispatch(&mut browser.store).unwrap();
    request.mark_local_dispatch(&mut browser.store).unwrap();
    let appointment = device.transport.create_reviewed_booking(&request).unwrap();
    assert_eq!(
        device
            .transport
            .create_reviewed_booking(&request)
            .unwrap()
            .id,
        appointment.id
    );
    browser.sync();
    assert!(
        browser
            .store
            .booking_notices_after(origin_notice)
            .unwrap()
            .iter()
            .all(|(_, _, notice)| notice.id != appointment.id)
    );
    let local = browser.store.appointment(&appointment.id).unwrap().unwrap();
    assert_ne!(local.client_id, household_contact);
    let unrelated = browser.rest_get(&format!("/admin/clients/{household_contact}/intake"));
    assert_eq!(unrelated["submissions"].as_array().unwrap().len(), 0);
    let rows = browser.rest_get(&format!("/admin/clients/{}/intake", local.client_id));
    let responses = rows["submissions"].as_array().unwrap();
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0]["appointmentId"], appointment.id);
    assert_eq!(responses[0]["source"], "team");
    let detail = browser.rest_get(&format!(
        "/intake/submissions/{}",
        responses[0]["id"].as_str().unwrap()
    ));
    assert_eq!(detail["answers"][&answer_id], false);
    assert!(browser.store.outbox(50).unwrap().is_empty());
    assert!(
        serde_json::to_value(local)
            .unwrap()
            .get("intakeResponses")
            .is_none()
    );
}

#[test]
#[ignore = "needs the real API, OAuth, Postgres and Valkey (see README)"]
fn native_purchase_orders_survive_restart_and_rebase_a_concurrent_cloud_delivery() {
    use sob_core::inventory_documents::{
        Delivery, DeliveryLine, DeliveryReview, DeliveryReviewRequest, DocumentProposal, Supplier,
    };
    use sob_core::purchase_orders::{
        PurchaseOrderAction, PurchaseOrderFields, PurchaseOrderLink, PurchaseOrderProposal,
        PurchaseOrderStatus, RequestedProduct,
    };
    use sob_core::warehouses::WarehouseEdit;
    use uuid::Uuid;

    let desktop = proxy_device();
    let web = Device::sign_in();
    let actor = web.rest_get("/me")["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let product = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native purchase order fixture", "priceCents": 1000, "openingStock": 0,
            "idempotencyKey": Uuid::now_v7(),
        }),
    );
    let product_id = product["id"].as_str().unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("orders.db");
    let mut store = Store::open(&file).unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let mut supplier = Supplier::new();
    supplier.fields.name = "Purchase order offline supplier".into();
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Supplier(supplier.clone()),
            None,
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let current = desktop
        .transport
        .inventory_supplier(supplier.id)
        .unwrap()
        .unwrap();
    store
        .cache_reviewed_supplier(&current.value, &current.generation)
        .unwrap();
    let product = desktop.transport.inventory_product(product_id).unwrap();
    store.remember_reviewed_product(&product).unwrap();
    let id = Uuid::now_v7();
    let order_path = format!("/admin/inventory/orders/{id}");
    let initial_revision = store.live_view_revision("commerce").unwrap();
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::PurchaseOrder(PurchaseOrderProposal {
                id,
                version: 0,
                action: PurchaseOrderAction::Save(PurchaseOrderFields {
                    supplier_id: supplier.id,
                    supplier_reference: Some("OFFLINE-ORDER".into()),
                    expected_on: None,
                    notes: None,
                    lines: vec![RequestedProduct {
                        product_id,
                        quantity: 6,
                        unit_cost_cents: None,
                    }],
                }),
            }),
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&file).unwrap();
    assert_eq!(store.pending_inventory_documents().unwrap()[0].id(), id);
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.live_view_revision("commerce").unwrap() > initial_revision);
    assert!(store.pending_inventory_documents().unwrap().is_empty());
    assert_eq!(web.rest_get(&order_path)["status"], "draft");
    assert_eq!(
        desktop
            .transport
            .inventory_product(product_id)
            .unwrap()
            .stock_on_hand,
        0
    );
    let current = desktop
        .transport
        .inventory_purchase_order(id)
        .unwrap()
        .unwrap();
    store
        .cache_purchase_order(&current.value, &current.generation)
        .unwrap();
    let page = desktop
        .transport
        .inventory_purchase_orders("OFFLINE-ORDER", Some(PurchaseOrderStatus::Draft), 1)
        .unwrap();
    assert!(page.orders.iter().any(|row| row.id == id));
    store.cache_purchase_order_page(&page).unwrap();

    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::PurchaseOrder(PurchaseOrderProposal {
                id,
                version: current.value.header.version,
                action: PurchaseOrderAction::Order,
            }),
            None,
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let current = desktop
        .transport
        .inventory_purchase_order(id)
        .unwrap()
        .unwrap();
    assert_eq!(current.value.header.status, PurchaseOrderStatus::Ordered);
    store
        .cache_purchase_order(&current.value, &current.generation)
        .unwrap();
    let warehouse = Uuid::now_v7();
    let locations = desktop.transport.inventory_warehouses().unwrap();
    store.cache_warehouse_list(&locations).unwrap();
    store
        .queue_warehouse_edit(
            &generation,
            WarehouseEdit {
                id: warehouse,
                name: "Native order delivery stockroom".into(),
                active: true,
                version: 0,
            },
            None,
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let locations = desktop.transport.inventory_warehouses().unwrap();
    store.cache_warehouse_list(&locations).unwrap();
    let receipt_id = Uuid::now_v7();
    let link = PurchaseOrderLink {
        id,
        version: current.value.header.version,
    };
    let mut delivery = Delivery {
        warehouse_id: Some(warehouse),
        id: receipt_id,
        supplier_id: Some(supplier.id),
        received_on: "2026-01-29".into(),
        notes: None,
        invoice_reference: Some("OFFLINE-DOC".into()),
        actor_user_id: actor.clone(),
        lines: vec![DeliveryLine::reviewed(&product, "2", &generation).unwrap()],
        purchase_order: Some(link),
    };
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Receipt(delivery.clone()),
            None,
        )
        .unwrap();
    let cloud = web.rest_post(
        "/admin/inventory/receipts",
        json!({
            "actorUserId": actor, "generation": generation, "receivedOn": "2026-01-29",
            "supplierId": supplier.id, "invoiceReference": null, "notes": null,
            "idempotencyKey": Uuid::now_v7(), "purchaseOrder": link,
            "lines": [{ "productId": product_id, "version": product.version, "quantity": 1 }],
        }),
    );
    assert_eq!(cloud["purchaseOrderId"], id.to_string());
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store
        .conflicts()
        .unwrap()
        .into_iter()
        .find(|row| row.entity_id == receipt_id.to_string())
        .unwrap();
    let DeliveryReview::Current {
        products,
        supplier,
        order: Some(order),
        warehouses: Some(locations),
    } = desktop
        .transport
        .review_delivery(&DeliveryReviewRequest {
            warehouse_id: Some(warehouse),
            id: receipt_id,
            supplier_id: delivery.supplier_id,
            product_ids: vec![product_id],
            purchase_order: Some(link),
        })
        .unwrap()
    else {
        panic!("order and stock versions remain available for manual review");
    };
    store.cache_warehouse_list(&locations).unwrap();
    assert_eq!(order.value.lines[0].remaining(), 5);
    store
        .cache_delivery_review(&generation, &[product_id], &products, supplier.as_ref())
        .unwrap();
    store
        .cache_purchase_order(&order.value, &order.generation)
        .unwrap();
    delivery.purchase_order = Some(PurchaseOrderLink {
        id,
        version: order.value.header.version,
    });
    delivery.lines =
        vec![DeliveryLine::reviewed(products[0].as_ref().unwrap(), "2", &generation).unwrap()];
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Receipt(delivery),
            Some(&conflict.mutation_id),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert_eq!(
        desktop
            .transport
            .warehouse_product(Some(warehouse), product_id)
            .unwrap()
            .products[0]
            .on_hand,
        2
    );
    assert_eq!(
        desktop
            .transport
            .inventory_receipt(receipt_id)
            .unwrap()
            .unwrap()
            .value
            .header
            .warehouse_id,
        Some(warehouse)
    );
    assert_eq!(web.rest_get(&order_path)["lines"][0]["receivedQuantity"], 3);
    assert_eq!(
        desktop
            .transport
            .inventory_product(product_id)
            .unwrap()
            .stock_on_hand,
        3
    );
    assert_eq!(
        desktop
            .transport
            .inventory_receipt(receipt_id)
            .unwrap()
            .unwrap()
            .value
            .header
            .purchase_order_id,
        Some(id)
    );
    drop(store);
    let reopened = Store::open(&file).unwrap();
    assert_eq!(
        reopened
            .cached_purchase_order(id)
            .unwrap()
            .unwrap()
            .header
            .id,
        id
    );
    assert!(reopened.pending_inventory_documents().unwrap().is_empty());
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_warehouse_transfers_survive_restart_and_reject_stale_stock() {
    use sob_core::inventory_documents::{Delivery, DeliveryLine, DocumentProposal};
    use sob_core::warehouses::{TransferLine, WarehouseEdit, WarehouseTransfer};
    use uuid::Uuid;

    let desktop = proxy_device();
    let web = Device::sign_in();
    let product = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native warehouse fixture", "sku": "NATIVE-WAREHOUSE", "priceCents": 100,
            "openingStock": 12, "idempotencyKey": Uuid::now_v7(),
        }),
    );
    let product_id = product["id"].as_str().unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("warehouse.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let list = desktop.transport.inventory_warehouses().unwrap();
    let main = desktop
        .transport
        .inventory_warehouse_stock(None, "NATIVE-WAREHOUSE", 1)
        .unwrap();
    let warehouse = Uuid::now_v7();
    store
        .cache_warehouses(&list, &main, "NATIVE-WAREHOUSE")
        .unwrap();
    store
        .queue_warehouse_edit(
            &generation,
            WarehouseEdit {
                id: warehouse,
                name: "Native test stockroom".into(),
                active: true,
                version: 0,
            },
            None,
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let list = desktop.transport.inventory_warehouses().unwrap();
    store
        .cache_warehouses(&list, &main, "NATIVE-WAREHOUSE")
        .unwrap();
    let balance = main
        .products
        .iter()
        .find(|row| row.product_id == product_id)
        .unwrap();
    let transfer = WarehouseTransfer {
        id: Uuid::now_v7(),
        source_id: None,
        destination_id: Some(warehouse),
        reason: "Offline transfer".into(),
        lines: vec![TransferLine {
            product_id,
            quantity: 4,
            version: balance.version,
        }],
    };
    let before = store.live_view_revision("commerce").unwrap();
    store
        .queue_warehouse_transfer(&generation, transfer.clone(), None)
        .unwrap();
    assert!(matches!(
        store.queue_warehouse_transfer(&generation, transfer.clone(), None),
        Err(sob_core::error::CoreError::CatalogueEditPending)
    ));
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert!(
        store
            .cached_warehouse_stock(None, "NATIVE-WAREHOUSE", 1)
            .unwrap()
            .is_some()
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.live_view_revision("commerce").unwrap() > before);
    let remote = web.rest_get(&format!("/admin/inventory/transfers/{}", transfer.id));
    assert_eq!(remote["lines"][0]["quantity"], 4);
    let mut query = LedgerQuery::new("Offline transfer", Some(LedgerKind::Transfer)).unwrap();
    query.warehouse = Some(sob_core::warehouses::WarehouseLocation(Some(warehouse)));
    let history = desktop.transport.inventory_ledger(&query, 1).unwrap();
    assert_eq!(history.movements.len(), 1);
    assert_eq!(history.movements[0].movement.transfer_id, Some(transfer.id));
    assert_eq!(history.movements[0].movement.warehouse_id, Some(warehouse));
    assert_eq!(history.movements[0].movement.quantity_delta, 4);
    query.anchor = history.anchor;
    let mut csv = Vec::new();
    desktop
        .transport
        .write_inventory_ledger_csv(&query, &mut csv)
        .unwrap();
    let csv = String::from_utf8(csv).unwrap();
    assert_eq!(csv.matches("Offline transfer").count(), 1);
    assert!(csv.contains("Native test stockroom"));

    let main = desktop
        .transport
        .inventory_warehouse_stock(None, "NATIVE-WAREHOUSE", 1)
        .unwrap();
    let secondary = desktop
        .transport
        .inventory_warehouse_stock(Some(warehouse), "NATIVE-WAREHOUSE", 1)
        .unwrap();
    assert_eq!(main.products[0].on_hand, 8);
    assert_eq!(secondary.products[0].on_hand, 4);
    store
        .cache_warehouses(&list, &main, "NATIVE-WAREHOUSE")
        .unwrap();
    let stale = WarehouseTransfer {
        id: Uuid::now_v7(),
        lines: vec![TransferLine {
            version: main.products[0].version,
            ..transfer.lines[0].clone()
        }],
        ..transfer
    };
    store
        .queue_warehouse_transfer(&generation, stale.clone(), None)
        .unwrap();
    web.rest_post(
        &format!("/admin/inventory/products/{product_id}/movements"),
        json!({
            "kind": "receive", "quantity": 1, "reason": "Concurrent Cloud delivery", "warehouseId": "main",
            "version": main.products[0].version, "generation": generation, "idempotencyKey": Uuid::now_v7(),
        }),
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store
        .conflicts()
        .unwrap()
        .into_iter()
        .find(|conflict| conflict.entity_id == stale.id.to_string())
        .unwrap();
    assert_eq!(conflict.reason, "conflict");
    assert!(
        desktop
            .transport
            .inventory_recorded_transfer(stale.id)
            .unwrap()
            .is_none()
    );
    let secondary = desktop
        .transport
        .inventory_warehouse_stock(Some(warehouse), "NATIVE-WAREHOUSE", 1)
        .unwrap();
    assert_eq!(secondary.products[0].on_hand, 4);
    let refreshed = desktop
        .transport
        .warehouse_product(None, product_id)
        .unwrap();
    let mut reviewed = stale;
    reviewed.lines[0].version = refreshed.products[0].version;
    store.cache_warehouse_review(&list, &[refreshed]).unwrap();
    store
        .queue_warehouse_transfer(&generation, reviewed.clone(), Some(&conflict.mutation_id))
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.conflict(&conflict.mutation_id).unwrap().is_none());
    let document = desktop
        .transport
        .inventory_recorded_transfer(reviewed.id)
        .unwrap()
        .unwrap();
    assert!(document.matches(&reviewed));
    let secondary = desktop
        .transport
        .warehouse_product(Some(warehouse), product_id)
        .unwrap();
    assert_eq!(secondary.products[0].on_hand, 8);

    // A receipt prepared offline must arrive in the selected location after reopening SQLite.
    let product = desktop.transport.inventory_product(product_id).unwrap();
    store.remember_reviewed_product(&product).unwrap();
    let receipt = Delivery {
        id: Uuid::now_v7(),
        received_on: "2026-01-29".into(),
        supplier_id: None,
        warehouse_id: Some(warehouse),
        invoice_reference: None,
        notes: Some("Native warehouse delivery".into()),
        actor_user_id: web.rest_get("/me")["user"]["id"].as_str().unwrap().into(),
        lines: vec![DeliveryLine::reviewed(&product, "3", &generation).unwrap()],
        purchase_order: None,
    };
    store
        .queue_inventory_document(
            &generation,
            DocumentProposal::Receipt(receipt.clone()),
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let recorded = desktop
        .transport
        .inventory_receipt(receipt.id)
        .unwrap()
        .unwrap();
    assert!(recorded.value.matches_delivery(&receipt));
    let redirected = Delivery {
        warehouse_id: None,
        ..receipt.clone()
    };
    assert!(!recorded.value.matches_delivery(&redirected));
    let mut old_cache = serde_json::to_value(&recorded.value).unwrap();
    let cached_fields = old_cache.as_object_mut().unwrap();
    for field in [
        "warehouseId",
        "warehouseName",
        "warehouseConfirmed",
        "supplierId",
    ] {
        cached_fields.remove(field);
    }
    let old_cache: sob_core::inventory_documents::Receipt =
        serde_json::from_value(old_cache).unwrap();
    assert!(!old_cache.header.warehouse_confirmed);
    assert!(!old_cache.matches_delivery(&redirected));
    assert_eq!(recorded.value.header.warehouse_id, Some(warehouse));
    assert_eq!(
        recorded.value.header.warehouse_name.as_deref(),
        Some("Native test stockroom")
    );
    let secondary = desktop
        .transport
        .warehouse_product(Some(warehouse), product_id)
        .unwrap();
    assert_eq!(secondary.products[0].on_hand, 11);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_stock_adjustment_to_an_empty_warehouse_replays_and_reviews_after_restart() {
    use sob_core::warehouses::{WarehouseAdjustment, WarehouseEdit, WarehouseLocation};
    use uuid::Uuid;

    let desktop = proxy_device();
    let web = Device::sign_in();
    let name = "ADJUST-BOX";
    let product = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native warehouse adjustment fixture", "sku": name, "priceCents": 100,
            "openingStock": 6, "idempotencyKey": Uuid::now_v7(),
        }),
    );
    let product_id: Uuid = product["id"].as_str().unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("adjustments.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let list = desktop.transport.inventory_warehouses().unwrap();
    store.cache_warehouse_list(&list).unwrap();
    let warehouse = Uuid::now_v7();
    store
        .queue_warehouse_edit(
            &generation,
            WarehouseEdit {
                id: warehouse,
                name: "Warehouse for physical count".into(),
                active: true,
                version: 0,
            },
            None,
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let list = desktop.transport.inventory_warehouses().unwrap();
    let empty = desktop
        .transport
        .inventory_warehouse_stock(Some(warehouse), name, 1)
        .unwrap();
    assert_eq!(empty.products.len(), 1);
    let balance = &empty.products[0];
    assert_eq!(balance.on_hand, 0);
    store.cache_warehouses(&list, &empty, name).unwrap();
    let received = WarehouseAdjustment {
        id: Uuid::now_v7(),
        warehouse_id: WarehouseLocation(Some(warehouse)),
        product_id,
        kind: StockKind::Receive,
        quantity: 5,
        version: balance.version,
        reviewed_on_hand: balance.on_hand,
        reason: "Offline stock intake".into(),
        reason_code: None,
        client_id: None,
        staff_id: None,
    };
    store
        .queue_warehouse_adjustment(&generation, received.clone(), None)
        .unwrap();
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let movement = desktop
        .transport
        .inventory_recorded_adjustment(received.id)
        .unwrap()
        .unwrap();
    assert!(received.matches(&movement));
    let initial = desktop
        .transport
        .warehouse_product(Some(warehouse), product_id)
        .unwrap();
    assert_eq!(initial.products[0].on_hand, 5);
    store
        .cache_warehouse_review(&list, std::slice::from_ref(&initial))
        .unwrap();
    let over_consumption = WarehouseAdjustment {
        id: Uuid::now_v7(),
        kind: StockKind::Consume,
        quantity: 6,
        version: initial.products[0].version,
        reviewed_on_hand: initial.products[0].on_hand,
        ..received.clone()
    };
    assert!(matches!(
        store.queue_warehouse_adjustment(&generation, over_consumption, None),
        Err(sob_core::error::CoreError::Invalid(_))
    ));
    let mut counted = WarehouseAdjustment {
        id: Uuid::now_v7(),
        kind: StockKind::Count,
        quantity: 2,
        version: initial.products[0].version,
        reviewed_on_hand: 5,
        reason: "Physical count".into(),
        ..received
    };
    store
        .queue_warehouse_adjustment(&generation, counted.clone(), None)
        .unwrap();
    web.rest_post(
        &format!("/admin/inventory/products/{product_id}/movements"),
        json!({
            "kind": "consume", "quantity": 1, "reason": "Concurrent use",
            "warehouseId": warehouse, "version": counted.version,
            "generation": generation, "idempotencyKey": Uuid::now_v7(),
        }),
    );
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    assert!(
        desktop
            .transport
            .inventory_recorded_adjustment(counted.id)
            .unwrap()
            .is_none()
    );
    let conflict = store
        .conflicts()
        .unwrap()
        .into_iter()
        .find(|row| row.entity_id == counted.id.to_string())
        .unwrap();
    assert_eq!(conflict.reason, "conflict");
    let refreshed = desktop
        .transport
        .warehouse_product(Some(warehouse), product_id)
        .unwrap();
    assert_eq!(refreshed.products[0].on_hand, 4);
    counted.version = refreshed.products[0].version;
    counted.reviewed_on_hand = refreshed.products[0].on_hand;
    store.cache_warehouse_review(&list, &[refreshed]).unwrap();
    store
        .queue_warehouse_adjustment(&generation, counted.clone(), Some(&conflict.mutation_id))
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let movement = desktop
        .transport
        .inventory_recorded_adjustment(counted.id)
        .unwrap()
        .unwrap();
    assert!(counted.matches(&movement));
    let different_count = WarehouseAdjustment {
        quantity: 3,
        reviewed_on_hand: counted.reviewed_on_hand + 1,
        ..counted
    };
    assert!(!different_count.matches(&movement));
    let secondary = desktop
        .transport
        .warehouse_product(Some(warehouse), product_id)
        .unwrap();
    let main = desktop
        .transport
        .warehouse_product(None, product_id)
        .unwrap();
    assert_eq!(secondary.products[0].on_hand, 2);
    assert_eq!(main.products[0].on_hand, 6);
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_brand_logo_replays_after_restart_and_requires_review_after_a_cloud_write() {
    use sob_core::inventory_classifications::{
        BrandLogoProposal, Classification, ClassificationKind,
    };
    use sob_core::staff_portrait_image::prepare_photo;
    use uuid::Uuid;

    let device = proxy_device();
    let web = Device::sign_in();
    let temporary = tempfile::tempdir().unwrap();
    let raster = temporary.path().join("logo.png");
    image::RgbImage::from_pixel(64, 32, image::Rgb([120, 64, 90]))
        .save(&raster)
        .unwrap();
    let jpeg = prepare_photo(&raster).unwrap();
    let path = temporary.path().join("brand-logo.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*device.transport).unwrap();
    let generation = store.verified_reviewed_generation().unwrap();
    let id = Uuid::now_v7();
    let brand = Classification {
        id,
        kind: ClassificationKind::Brand,
        parent_id: None,
        name: format!("Native brand {id}"),
        active: true,
        position: 0,
        version: 0,
        logo: None,
    };
    let refresh = |store: &mut Store| {
        let catalogue = device.transport.inventory_classifications().unwrap();
        store
            .remember_inventory_classifications(&catalogue)
            .unwrap();
        catalogue.entries.into_iter().find(|row| row.id == id)
    };
    refresh(&mut store);
    store
        .queue_inventory_classification(&generation, brand.clone(), None)
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(brand.acknowledged_by(&refresh(&mut store).unwrap()));
    store
        .queue_inventory_brand_logo(
            &generation,
            BrandLogoProposal::new(id, None, Some(&jpeg)).unwrap(),
            None,
        )
        .unwrap();
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert!(store.pending_brand_logo(id).unwrap());
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(!store.pending_brand_logo(id).unwrap());
    let first = refresh(&mut store).unwrap().logo.unwrap();
    assert!(first.present);
    assert!(
        !device
            .transport
            .inventory_brand_logo(id, first.version)
            .unwrap()
            .is_empty()
    );
    store
        .queue_inventory_brand_logo(
            &generation,
            BrandLogoProposal::new(id, Some(first.version), None).unwrap(),
            None,
        )
        .unwrap();

    let prefix = std::env::var("SOB_TEST_REST_PREFIX").unwrap_or_default();
    let request_path = format!("/admin/inventory/classifications/{id}/logo");
    let mut replacement =
        serde_json::to_value(BrandLogoProposal::new(id, Some(first.version), Some(&jpeg)).unwrap())
            .unwrap();
    replacement.as_object_mut().unwrap().remove("id");
    replacement["generation"] = json!(generation);
    ureq::put(&format!("{}{prefix}{request_path}", web.base))
        .header("Cookie", &web.cookie)
        .header("Origin", &web.base)
        .content_type("application/json")
        .send(replacement.to_string())
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .rejected,
        1
    );
    let conflict = store.conflicts().unwrap().pop().unwrap();
    assert_eq!(conflict.reason, "conflict");
    assert!(
        store
            .inventory_brand_logo_conflict(&conflict.mutation_id)
            .unwrap()
            .is_some()
    );
    let current = refresh(&mut store).unwrap().logo.unwrap();
    assert_ne!(first.version, current.version);
    assert!(
        device
            .transport
            .inventory_brand_logo(id, first.version)
            .is_err()
    );
    store
        .queue_inventory_brand_logo(
            &generation,
            BrandLogoProposal::new(id, Some(current.version), None).unwrap(),
            Some(&conflict.mutation_id),
        )
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*device.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let final_brand = refresh(&mut store).unwrap();
    assert_eq!(final_brand.version, 1);
    let tombstone = final_brand.logo.unwrap();
    assert!(!tombstone.present);
    assert_ne!(current.version, tombstone.version);
    assert!(
        device
            .transport
            .inventory_brand_logo(id, current.version)
            .is_err()
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_classifications_replay_after_restart_and_keep_legacy_product_stock() {
    use sob_core::inventory_classifications::{
        Classification, ClassificationKind, ClassificationMove,
    };
    use sob_core::product_editor::ProductReview;
    use uuid::Uuid;

    let desktop = proxy_device();
    let web = Device::sign_in();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("classification.sqlite");
    let mut store = Store::open(&path).unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let list = desktop.transport.inventory_classifications().unwrap();
    let generation = list.generation.clone();
    store.remember_inventory_classifications(&list).unwrap();
    let parent_id = Uuid::now_v7();
    let parent = Classification {
        id: parent_id,
        kind: ClassificationKind::Category,
        parent_id: None,
        name: format!("Native classification {parent_id}"),
        position: 2,
        active: true,
        version: 0,
        logo: None,
    };
    store
        .queue_inventory_classification(&generation, parent.clone(), None)
        .unwrap();
    let subcategory = Classification {
        id: Uuid::now_v7(),
        parent_id: Some(parent.id),
        name: "Native child".into(),
        ..parent.clone()
    };
    store
        .queue_inventory_classification(&generation, subcategory.clone(), None)
        .unwrap();
    assert_eq!(
        store
            .inventory_classification_choices()
            .unwrap()
            .unwrap()
            .entries
            .len(),
        list.entries.len() + 2,
    );
    let product_id = web.rest_post(
        "/admin/inventory/products",
        json!({
            "name": "Native classification item", "brand": "Legacy detail",
            "priceCents": 1500, "openingStock": 5, "idempotencyKey": Uuid::now_v7(),
        }),
    )["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let product = desktop.transport.inventory_product(product_id).unwrap();
    let review = ProductReview::new(&product).unwrap();
    let mut fields = review.fields.clone();
    let assignment = fields.classification.get_or_insert_default();
    assignment.category_id = Some(parent.id);
    assignment.subcategory_id = Some(subcategory.id);
    assert!(
        store
            .queue_product_edit(&generation, product_id, Some(&review), fields, None)
            .unwrap()
    );
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert_eq!(store.pending_inventory_classifications().unwrap().len(), 2);
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        3
    );
    let list = desktop.transport.inventory_classifications().unwrap();
    assert!(list.entries.iter().any(|row| parent.acknowledged_by(row)));
    assert!(
        list.entries
            .iter()
            .any(|row| subcategory.acknowledged_by(row))
    );
    let product = desktop.transport.inventory_product(product_id).unwrap();
    assert_eq!(product.stock_on_hand, 5);
    assert_eq!(product.category.as_deref(), Some(parent.name.as_str()));
    assert_eq!(product.brand.as_deref(), Some("Legacy detail"));
    assert_eq!(
        product.classification.unwrap().subcategory_id,
        Some(subcategory.id)
    );
    store.remember_inventory_classifications(&list).unwrap();
    let other = Classification {
        id: Uuid::now_v7(),
        position: 3,
        name: "Another native child".into(),
        ..subcategory.clone()
    };
    store
        .queue_inventory_classification(&generation, other.clone(), None)
        .unwrap();
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    let list = desktop.transport.inventory_classifications().unwrap();
    store.remember_inventory_classifications(&list).unwrap();
    let order = list
        .reviewed_order(other.id)
        .unwrap()
        .move_to(other.id, subcategory.id, false)
        .unwrap();
    store
        .queue_inventory_order(
            &generation,
            ClassificationMove {
                source: other.id,
                anchor: subcategory.id,
                after: false,
            },
            &order,
            None,
        )
        .unwrap();
    drop(store);

    let mut store = Store::open(&path).unwrap();
    assert_eq!(store.pending_inventory_orders().unwrap()[0].order, order);
    assert_eq!(
        sync::sync_cycle(&mut store, &*desktop.transport)
            .unwrap()
            .push
            .applied,
        1
    );
    assert!(store.pending_inventory_orders().unwrap().is_empty());
    let cached = store.inventory_classifications().unwrap().unwrap();
    assert_eq!(
        cached
            .reviewed_order(other.id)
            .unwrap()
            .entries
            .iter()
            .map(|entry| entry.id)
            .collect::<Vec<_>>(),
        [other.id, subcategory.id]
    );
    let remote = web.rest_get("/admin/inventory/classifications");
    let visible = remote["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["parentId"] == parent.id.to_string())
        .map(|row| row["id"].as_str().unwrap().parse::<Uuid>().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(visible, [other.id, subcategory.id]);
    let product = desktop.transport.inventory_product(product_id).unwrap();
    assert_eq!(product.stock_on_hand, 5);
    assert_eq!(
        product.classification.unwrap().subcategory_id,
        Some(subcategory.id)
    );
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn a_rust_offline_peak_quote_is_accepted_and_an_outdated_one_becomes_a_conflict() {
    use sob_core::booking::{BookingTerms, PeakPriceRule};

    let mut offline = Device::sign_in();
    let mut cloud = Device::sign_in();
    offline.sync();
    cloud.sync();
    let c = catalog(&offline);
    let client = ops::create_client(&mut offline.store, "Peak review fixture", None).unwrap();
    assert_eq!(offline.sync().push.applied, 1);

    let baseline = cloud.transport.peak_price_policy().unwrap();
    let mut draft = baseline.clone();
    draft.rules = (1..=7)
        .map(|weekday| PeakPriceRule {
            weekday,
            start_minute: 0,
            end_minute: 1440,
            increase_basis_points: 2500,
            service_ids: vec![c.haircut.clone()],
        })
        .collect();
    let mut saved = cloud.transport.write_peak_price_policy(&draft).unwrap();

    offline.sync();
    let at = free_slot(&offline, &c.staff);
    let input = || booking(&c, &c.staff, &client, at);
    let local = ops::offline_peak_quote(&offline.store, at, &input().service_ids, None)
        .unwrap()
        .unwrap();
    let terms = BookingTerms::prepare(&offline.store, input(), None).unwrap();
    let remote = cloud.transport.booking_peak_price(&terms).unwrap();
    assert_eq!(local.review, remote.review);
    let reviewed_price = local.services[0].price_cents;
    assert!(local.services[0].surcharge_cents > 0);
    let reviewed =
        ops::create_appointment_reviewed(&mut offline.store, input(), local.review.as_deref())
            .unwrap();
    assert_eq!(offline.sync().push.applied, 1);
    cloud.sync();
    assert_eq!(
        cloud
            .store
            .appointment(&reviewed)
            .unwrap()
            .unwrap()
            .services[0]
            .price_cents,
        reviewed_price
    );

    let later = free_slot(&offline, &c.staff);
    let outdated = booking(&c, &c.staff, &client, later);
    let local = ops::offline_peak_quote(&offline.store, later, &outdated.service_ids, None)
        .unwrap()
        .unwrap();
    let rejected =
        ops::create_appointment_reviewed(&mut offline.store, outdated, local.review.as_deref())
            .unwrap();
    for rule in &mut saved.rules {
        rule.increase_basis_points = 3500;
    }
    let mut updated = cloud.transport.write_peak_price_policy(&saved).unwrap();
    assert_eq!(offline.sync().push.rejected, 1);
    assert!(offline.store.appointment(&rejected).unwrap().is_none());
    assert!(
        offline
            .store
            .conflicts()
            .unwrap()
            .iter()
            .any(|conflict| conflict.entity_id == rejected && conflict.reason == "conflict")
    );
    updated.rules = baseline.rules;
    cloud.transport.write_peak_price_policy(&updated).unwrap();
}

#[test]
#[ignore = "requires the real proxy, OAuth and fixture database (see README)"]
fn native_staff_work_report_matches_cloud_through_the_proxy() {
    let desktop = proxy_device();
    let mut store = Store::open_in_memory().unwrap();
    sync::pull_all(&mut store, &*desktop.transport).unwrap();
    let professional = store.staff().unwrap().remove(0);
    let today = Utc::now()
        .with_timezone(&salon_tz(&store).unwrap())
        .date_naive();
    let end = today + Span::days(2);
    let query = ReportQuery {
        staff_id: Some(professional.id.clone()),
        from: today,
        to: end,
        currency: None,
    };
    let native = desktop.transport.staff_work_report(&query).unwrap();
    assert_eq!(native.staff_id, professional.id);
    assert_eq!(native.selected.days.len(), 3);
    assert_eq!(native.upcoming.days.len(), 14);
    assert_eq!(native.upcoming.from, today);
    assert_eq!(
        native.selected.totals.scheduled_minutes,
        native
            .selected
            .days
            .iter()
            .map(|day| day.occupancy.scheduled_minutes)
            .sum::<u64>(),
    );
    assert!(native.selected.to_csv().contains(&format!("{today},")));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn an_offline_cash_payment_is_registered_once_when_the_connection_returns() {
    use sob_core::store::offline_payments::{
        OfflinePaymentState, OfflineTender, ReviewReason, settle_pending,
    };

    let mut desk = Device::sign_in();
    let booking = eur_booking(&mut desk, 4550, None);
    // Start with the register closed.
    if let Some(open) = desk.transport.current_cash_session().unwrap()
        && open.closed_at.is_none()
    {
        let expected = u32::try_from(open.expected_cents).unwrap();
        desk.transport
            .update_cash_session(&CashCommand::close(&open, expected))
            .unwrap();
    }

    // Taken while offline.
    let payment = desk
        .store
        .record_offline_payment(&booking.id, OfflineTender::Cash, 4550, Utc::now())
        .unwrap();

    // Back online with the register closed: kept for the desk, nothing recorded.
    assert_eq!(
        settle_pending(&mut desk.store, &*desk.transport).unwrap(),
        1
    );
    let review = desk.store.offline_payment(&payment.id).unwrap().unwrap();
    assert_eq!(review.state, OfflinePaymentState::Review);
    assert_eq!(review.reason, Some(ReviewReason::RegisterClosed));

    // The desk opens the register and retries.
    desk.rest_post("/admin/commerce/cash-sessions", json!({"openingCents": 0}));
    desk.store.retry_offline_payment(&payment.id).unwrap();
    assert_eq!(
        settle_pending(&mut desk.store, &*desk.transport).unwrap(),
        1
    );
    let sent = desk.store.offline_payment(&payment.id).unwrap().unwrap();
    assert_eq!(sent.state, OfflinePaymentState::Sent);
    let receipt = sent.checkout_id.clone().unwrap();

    // A resend after a lost answer replays the same payment instead of charging again.
    let replay = desk.transport.settle_offline_payment(&sent).unwrap();
    assert_eq!(replay.checkout_id, receipt);
    assert_eq!(replay.remaining_cents, 0);
    let web = desk.rest_get(&format!("/admin/commerce/checkouts/{receipt}"));
    assert_eq!(web["status"], "paid");
    assert_eq!(web["payments"].as_array().unwrap().len(), 1);
    assert_eq!(web["payments"][0]["amountCents"], 4550);
    assert_eq!(web["payments"][0]["method"], "cash");
    let register = desk.transport.current_cash_session().unwrap().unwrap();
    assert_eq!(register.expected_cents, 4550);
    desk.transport
        .update_cash_session(&CashCommand::close(&register, 4550))
        .unwrap();
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn a_stale_cancellation_is_merged_with_a_note_written_on_another_device() {
    let mut desk = Device::sign_in();
    let booking = eur_booking(&mut desk, 3000, None);
    let mut web = Device::sign_in();
    web.sync();

    // The desk cancels while offline; meanwhile the note changes on another device.
    ops::cancel_appointment(&mut desk.store, &booking.id).unwrap();
    let reviewed = booking.notes.clone().unwrap_or_default();
    ops::queue_appointment_notes(
        &mut web.store,
        &booking.id,
        &reviewed,
        "Written on the web",
        None,
    )
    .unwrap();
    web.sync();
    assert_eq!(web.store.outbox_len().unwrap(), 0);

    // Reconnecting merges the cancellation onto the new version instead of asking the desk.
    desk.sync();
    assert!(desk.store.conflicts().unwrap().is_empty());
    assert_eq!(desk.store.outbox_len().unwrap(), 0);
    let merged = desk.store.appointment(&booking.id).unwrap().unwrap();
    assert_eq!(merged.status, AppointmentStatus::Cancelled);
    assert_eq!(merged.notes.as_deref(), Some("Written on the web"));
    web.sync();
    let seen = web.store.appointment(&booking.id).unwrap().unwrap();
    assert_eq!(seen.status, AppointmentStatus::Cancelled);
    assert_eq!(seen.notes.as_deref(), Some("Written on the web"));
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn the_theme_chosen_on_the_web_reaches_the_native_replica() {
    let device = Device::sign_in();
    let choose = |theme: &str| {
        ureq::put(&format!("{}/me/appearance", device.base))
            .header("Cookie", &device.cookie)
            .header("Content-Type", "application/json")
            .send(json!({ "themeId": theme }).to_string())
            .unwrap();
    };
    choose("medianoche");
    assert_eq!(device.transport.appearance().as_deref(), Some("medianoche"));

    // The same path the app runs: a sync cycle keeps the choice in the replica.
    let store = Store::open(&device.path).unwrap();
    let status: SharedStatus = Default::default();
    let mut core = RunnerCore::new(store, device.transport.clone(), status);
    core.run_cycle();
    let saved = Store::open(&device.path)
        .unwrap()
        .get_meta(sync::THEME_META)
        .unwrap();
    choose("citame");
    assert_eq!(saved.as_deref(), Some("medianoche"));
}

#[test]
#[ignore = "needs the real API (see README)"]
fn a_professional_price_set_on_the_desktop_reaches_the_web_and_prices_their_bookings() {
    let mut desk = Device::sign_in();
    let mut other = Device::sign_in();
    desk.sync();
    let c = catalog(&desk);
    let review = desk.store.reviewed_catalogue().unwrap();
    let base = review
        .services
        .iter()
        .find(|row| row.id == c.haircut)
        .unwrap()
        .clone();
    assert!(
        base.staff_ids.contains(&c.staff),
        "the seed assigns Haircut"
    );
    let own = base.details.price_cents + 700;
    let prices = [(c.staff.clone(), own)].into();
    assert!(
        desk.store
            .queue_priced_service_edit(
                &review.generation,
                &base,
                &base.details,
                &base.staff_ids,
                &prices,
                None,
                None,
            )
            .unwrap()
    );
    assert_eq!(desk.sync().push.applied, 1);

    let web = desk.rest_get("/admin/services");
    let row = web["services"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == c.haircut.as_str())
        .unwrap();
    assert_eq!(
        row["staffPrices"],
        json!([{"staffId": c.staff, "priceCents": own}])
    );

    other.sync();
    let haircut = other
        .store
        .services()
        .unwrap()
        .into_iter()
        .find(|row| row.id == c.haircut)
        .unwrap();
    assert_eq!(haircut.price_with(Some(&c.staff)), i64::from(own));
    assert_eq!(
        haircut.price_with(Some(&c.other_staff)),
        i64::from(base.details.price_cents)
    );

    // Booked offline with that professional, the appointment carries their price.
    let client = ops::create_client(&mut other.store, "Own price fixture", None).unwrap();
    let at = free_slot(&other, &c.staff);
    let review = ops::offline_peak_quote(
        &other.store,
        at,
        std::slice::from_ref(&c.haircut),
        Some(&c.staff),
    )
    .unwrap()
    .and_then(|quote| quote.review);
    let booked = ops::create_appointment_reviewed(
        &mut other.store,
        booking(&c, &c.staff, &client, at),
        review.as_deref(),
    )
    .unwrap();
    assert!(other.sync().push.applied >= 2);
    desk.sync();
    let line = &desk.store.appointment(&booked).unwrap().unwrap().services[0];
    assert!(line.price_cents >= i64::from(own));

    // Back to the catalogue price, so other tests see the seeded catalogue.
    desk.sync();
    let review = desk.store.reviewed_catalogue().unwrap();
    let current = review
        .services
        .iter()
        .find(|row| row.id == c.haircut)
        .unwrap()
        .clone();
    assert!(
        desk.store
            .queue_priced_service_edit(
                &review.generation,
                &current,
                &current.details,
                &current.staff_ids,
                &Default::default(),
                None,
                None,
            )
            .unwrap()
    );
    assert_eq!(desk.sync().push.applied, 1);
}

#[test]
#[ignore = "needs the real API, Postgres and Valkey (see README)"]
fn the_desktop_sets_up_invoicing_and_a_settled_sale_gets_its_invoices() {
    use sob_core::http::fiscal::{FiscalEnvironment, FiscalRecipient, FiscalSettingsDraft};
    let mut desk = Device::sign_in();
    desk.sync();
    let staff: uuid::Uuid = catalog(&desk).staff.parse().unwrap();
    let settings = desk.transport.fiscal_settings().unwrap();
    assert!(settings.can_manage);
    let mut draft = FiscalSettingsDraft::from_settings(&settings);
    draft.enabled = true;
    draft.legal_name = "Salón Sintético SL".into();
    draft.tax_id = "b-1234567-4".into();
    draft.address = "Calle Mayor 1, Madrid".into();
    draft.environment = FiscalEnvironment::Test;
    let saved = desk
        .transport
        .update_fiscal_settings(&draft.normalized().unwrap())
        .unwrap();
    assert!(saved.enabled);
    assert_eq!(saved.tax_id, "B12345674");

    let sale = WalkInSale {
        idempotency_key: uuid::Uuid::now_v7(),
        client_id: None,
        staff_id: Some(staff),
        use_client_discount: None,
        lines: vec![SaleItem::Custom {
            description: "Synthetic invoiced service".into(),
            unit_amount_cents: 3630,
            quantity: 1,
            staff_id: None,
        }],
        discount_cents: 0,
        tip_cents: 0,
    };
    let receipt = desk.transport.create_walk_in_sale(&sale).unwrap();
    let paid = desk
        .transport
        .record_checkout_payment(
            &receipt,
            &PaymentAttempt::new(ReceiptTender::ExternalCard, 3630),
        )
        .unwrap();
    assert_eq!(paid.status, "paid");

    let invoices = desk.transport.checkout_invoices(&receipt.id).unwrap();
    assert!(invoices.enabled && invoices.can_issue_full && !invoices.pending);
    let simplified = invoices.invoices.last().expect("a simplified invoice");
    assert_eq!(simplified.total_cents, 3630);
    assert!(simplified.recipient.is_none());

    let full = desk
        .transport
        .issue_full_invoice(
            &receipt.id,
            &FiscalRecipient {
                name: "Empresa Sintética SL".into(),
                tax_id: "12345678z".into(),
                address: "Gran Vía 2, Madrid".into(),
            }
            .normalized()
            .unwrap(),
        )
        .unwrap();
    let replacement = full
        .invoices
        .iter()
        .find(|invoice| invoice.kind.is_full())
        .expect("a full invoice");
    assert_eq!(
        replacement.corrects.as_deref(),
        Some(simplified.number.as_str())
    );
    assert_eq!(replacement.recipient.as_ref().unwrap().tax_id, "12345678Z");
    assert!(!full.can_issue_full);

    let register = desk.transport.fiscal_invoices(1).unwrap();
    assert!(register.chain_valid);
    for number in [&simplified.number, &replacement.number] {
        assert!(
            register
                .invoices
                .iter()
                .any(|invoice| &invoice.number == number)
        );
    }
    // The register is printable: the AEAT code and both parties are in the page.
    assert!(
        sob_core::receipt_print::ReceiptPreview::invoice(replacement, sob_core::i18n::Locale::Es)
            .is_ok()
    );
}

#[test]
#[ignore = "needs the real API behind the web gateway (see README)"]
fn native_creates_and_edits_a_pass_plan_through_the_proxy() {
    use sob_core::http::benefit_plans::{PlanDraft, PlanKind};
    let mut browser = Device::sign_in();
    browser.sync();
    let catalog = catalog(&browser);
    let linked = proxy_device();
    let mut draft = PlanDraft::new(None);
    draft.name = "Synthetic desktop package".into();
    draft.price = "60".into();
    draft.uses = "4".into();
    draft.service_ids = vec![catalog.haircut.clone()];
    let key = uuid::Uuid::now_v7();
    let terms = draft.terms().unwrap();
    let created = linked
        .transport
        .create_benefit_plan(PlanKind::Package, &terms, key)
        .unwrap();
    let replayed = linked
        .transport
        .create_benefit_plan(PlanKind::Package, &terms, key)
        .unwrap();
    assert_eq!(replayed.id, created.id);
    let mut edit = PlanDraft::new(Some(&created));
    edit.active = false;
    let saved = linked
        .transport
        .update_benefit_plan(created.id, &edit.terms().unwrap(), created.version)
        .unwrap();
    assert!(!saved.active);
    assert!(
        linked
            .transport
            .update_benefit_plan(created.id, &edit.terms().unwrap(), created.version)
            .is_err(),
        "a stale version is refused"
    );
    let listed = linked.transport.benefit_plans().unwrap();
    assert!(
        listed
            .iter()
            .any(|plan| plan.id == created.id && !plan.active)
    );
}
