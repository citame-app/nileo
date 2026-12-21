//! Online back-office screens of the counter: cash drawers (several open, per professional,
//! reopening a closed one), provider payouts and the bank file reconciliation, the monthly
//! message counter, internal consumption of products and the team's public profile. The server
//! owns all of it, so nothing here is queued offline.
use super::*;
use sob_core::billing::{CashCommand, CashSession, parse_reviewed_amount};
use sob_core::http::PortraitStaff;
use sob_core::http::operations::{
    CapacityError, CashDrawers, InternalUseLine, MessageUsage, PayoutTransaction, ProviderPayouts,
    STAFF_CAPACITY_MAX, SettlementReconciliation, StaffCapacity, StaffProfileEdit, valid_month,
};
use sob_core::inventory::{Product, ProductQuery};
use sob_core::sync::TransportError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Tab {
    Drawers,
    Payouts,
    Usage,
    InternalUse,
    Team,
}

impl Tab {
    const ALL: [Self; 5] = [
        Self::Drawers,
        Self::Payouts,
        Self::Usage,
        Self::InternalUse,
        Self::Team,
    ];

    fn label(self) -> Key {
        match self {
            Self::Drawers => Key::OpsDrawers,
            Self::Payouts => Key::OpsPayouts,
            Self::Usage => Key::OpsUsage,
            Self::InternalUse => Key::OpsInternalUse,
            Self::Team => Key::OpsTeam,
        }
    }
}

enum DrawerForm {
    Open {
        name: Entity<TextField>,
        amount: Entity<TextField>,
    },
    Close {
        id: uuid::Uuid,
        expected_cents: i64,
        reopen_count: u32,
        amount: Entity<TextField>,
    },
    Reopen {
        id: uuid::Uuid,
        reason: Entity<TextField>,
    },
}

struct ProfileForm {
    staff_id: uuid::Uuid,
    name: String,
    title: Entity<TextField>,
    bio: Entity<TextField>,
    calendar_visible: bool,
    online_bookable: bool,
    /// What the server holds; None while it loads or when it could not be read.
    capacity: Option<StaffCapacity>,
    capacity_failed: bool,
    chosen_capacity: Option<u8>,
    confirm_capacity: bool,
}

pub(super) struct Desk {
    tab: Tab,
    loading: Option<Arc<()>>,
    busy: bool,
    error: Option<Key>,
    notice: Option<Key>,
    drawers: Option<CashDrawers>,
    drawer_form: Option<DrawerForm>,
    payouts: Option<ProviderPayouts>,
    transactions: Option<(String, Vec<PayoutTransaction>)>,
    reconciliation: Option<SettlementReconciliation>,
    usage: Option<MessageUsage>,
    month: Option<String>,
    search: Entity<TextField>,
    products: Vec<Product>,
    lines: Vec<(Product, u32)>,
    reason: Entity<TextField>,
    use_staff: Option<String>,
    use_key: uuid::Uuid,
    team: Option<Vec<PortraitStaff>>,
    profile: Option<ProfileForm>,
    /// A team member to open once the team loads, as a search result links to them.
    focus_member: Option<String>,
}

impl Desk {
    pub(super) fn is_busy(&self) -> bool {
        self.busy
    }
}

enum Loaded {
    Drawers(Result<CashDrawers, TransportError>),
    Payouts(Result<ProviderPayouts, TransportError>),
    Transactions(String, Result<Vec<PayoutTransaction>, TransportError>),
    Usage(Result<MessageUsage, TransportError>),
    Products(Result<Vec<Product>, TransportError>),
    Team(Result<Vec<PortraitStaff>, TransportError>),
}

enum Write {
    OpenDrawer(u32, String),
    Close(CashCommand),
    Reopen(uuid::Uuid, String),
    Reconcile(String),
    InternalUse(Vec<InternalUseLine>, String, Option<uuid::Uuid>, uuid::Uuid),
    Profile(uuid::Uuid, StaffProfileEdit),
    Capacity(uuid::Uuid, u32, u8),
}

enum Written {
    Drawer(Result<CashSession, TransportError>),
    Reconciled(Result<SettlementReconciliation, TransportError>),
    Used(Result<serde_json::Value, TransportError>),
    Profile(Result<(), TransportError>),
    Capacity(Result<StaffCapacity, CapacityError>),
}

/// The month before or after a `YYYY-MM` month.
pub(super) fn shift_month(month: &str, forward: bool) -> Option<String> {
    if !valid_month(month) {
        return None;
    }
    let year: i32 = month[..4].parse().ok()?;
    let number: i32 = month[5..].parse().ok()?;
    let index = year * 12 + number - 1 + if forward { 1 } else { -1 };
    Some(format!(
        "{:04}-{:02}",
        index.div_euclid(12),
        index.rem_euclid(12) + 1
    ))
}

fn text_field(placeholder: &'static str, value: &str, cx: &mut Context<Root>) -> Entity<TextField> {
    let field = cx.new(|cx| {
        let mut field = TextField::new(placeholder, false, cx);
        field.set_text(value, cx);
        field
    });
    cx.observe(&field, |_, _, cx| cx.notify()).detach();
    field
}

fn failure(error: &TransportError) -> Key {
    match error {
        TransportError::Forbidden(_) | TransportError::Unauthorized => Key::OpsRestricted,
        TransportError::Offline(_) => Key::OpsOffline,
        TransportError::BadRequest(_) => Key::OpsRejected,
        _ => Key::OpsFailed,
    }
}

/// A lower limit that doesn't fit keeps the choice on screen; a stale one is reloaded.
fn capacity_failure(error: &CapacityError) -> Key {
    match error {
        CapacityError::Occupied => Key::OpsCapacityOccupied,
        CapacityError::Changed => Key::OpsCapacityChanged,
        CapacityError::Transport(error) => failure(error),
    }
}

impl Root {
    pub(super) fn open_operations(&mut self, tab: Tab, cx: &mut Context<Self>) {
        let search = text_field(self.t(Key::OpsProductSearch), "", cx);
        let reason = text_field(self.t(Key::OpsInternalReason), "", cx);
        cx.subscribe(&search, |root: &mut Root, _, event, cx| {
            if matches!(event, FieldEvent::Submit) {
                root.load_operations(cx);
            }
        })
        .detach();
        self.overlay = Overlay::Operations(Box::new(Desk {
            tab,
            loading: None,
            busy: false,
            error: None,
            notice: None,
            drawers: None,
            drawer_form: None,
            payouts: None,
            transactions: None,
            reconciliation: None,
            usage: None,
            month: None,
            search,
            products: Vec::new(),
            lines: Vec::new(),
            reason,
            use_staff: None,
            use_key: uuid::Uuid::now_v7(),
            team: None,
            profile: None,
            focus_member: None,
        }));
        self.load_operations(cx);
        cx.notify();
    }

    fn operations(&mut self) -> Option<&mut Desk> {
        match &mut self.overlay {
            Overlay::Operations(desk) => Some(desk),
            _ => None,
        }
    }

    fn choose_operations_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        if desk.busy || desk.tab == tab {
            return;
        }
        desk.tab = tab;
        desk.error = None;
        desk.notice = None;
        desk.drawer_form = None;
        desk.profile = None;
        self.load_operations(cx);
    }

    fn load_operations(&mut self, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(transport) = transport else {
            desk.error = Some(Key::OpsOffline);
            cx.notify();
            return;
        };
        let request = Arc::new(());
        desk.loading = Some(request.clone());
        desk.error = None;
        let tab = desk.tab;
        let month = desk.month.clone();
        let query = ProductQuery::new(desk.search.read(cx).text(), false);
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let loaded = cx
                .background_executor()
                .spawn(async move {
                    match tab {
                        Tab::Drawers => Loaded::Drawers(transport.cash_drawers()),
                        Tab::Payouts => Loaded::Payouts(transport.provider_payouts(None)),
                        Tab::Usage => Loaded::Usage(transport.message_usage(month.as_deref())),
                        Tab::InternalUse => Loaded::Products(match query {
                            Some(query) => transport
                                .inventory_products(&query, 1)
                                .map(|page| page.products),
                            None => Ok(Vec::new()),
                        }),
                        Tab::Team => Loaded::Team(
                            transport
                                .portrait_directory()
                                .map(|directory| directory.staff),
                        ),
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                root.apply_operations_load(&request, loaded, cx);
            });
        })
        .detach();
    }

    fn apply_operations_load(&mut self, request: &Arc<()>, loaded: Loaded, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        if !desk
            .loading
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, request))
        {
            return;
        }
        desk.loading = None;
        let error = match loaded {
            Loaded::Drawers(result) => result.map(|drawers| desk.drawers = Some(drawers)).err(),
            Loaded::Payouts(result) => result.map(|payouts| desk.payouts = Some(payouts)).err(),
            Loaded::Transactions(id, result) => result
                .map(|rows| desk.transactions = Some((id, rows)))
                .err(),
            Loaded::Usage(result) => result
                .map(|usage| {
                    desk.month = Some(usage.month.clone());
                    desk.usage = Some(usage);
                })
                .err(),
            Loaded::Products(result) => result.map(|rows| desk.products = rows).err(),
            Loaded::Team(result) => result.map(|team| desk.team = Some(team)).err(),
        };
        desk.error = error.as_ref().map(failure);
        let focus = desk.focus_member.take().and_then(|id| {
            desk.team
                .as_ref()?
                .iter()
                .position(|member| member.id == id)
        });
        if let Some(index) = focus {
            self.edit_staff_profile(index, cx);
        }
        cx.notify();
    }

    /// The team tab opened on one member's profile.
    pub(super) fn open_team_member(&mut self, id: String, cx: &mut Context<Self>) {
        self.open_operations(Tab::Team, cx);
        let Some(desk) = self.operations() else {
            return;
        };
        if let Some(index) = desk
            .team
            .as_ref()
            .and_then(|team| team.iter().position(|member| member.id == id))
        {
            self.edit_staff_profile(index, cx);
        } else {
            desk.focus_member = Some(id);
        }
    }

    fn load_payout_transactions(&mut self, id: String, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(transport) = transport else {
            return;
        };
        let request = Arc::new(());
        desk.loading = Some(request.clone());
        desk.transactions = None;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let payout = id.clone();
            let result = cx
                .background_executor()
                .spawn(async move { transport.payout_transactions(&payout) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if Arc::ptr_eq(&session, &root.svc.session) {
                    root.apply_operations_load(&request, Loaded::Transactions(id, result), cx);
                }
            });
        })
        .detach();
    }

    fn run_operation(&mut self, write: Write, cx: &mut Context<Self>) {
        let transport = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online);
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(transport) = transport else {
            desk.error = Some(Key::OpsOffline);
            cx.notify();
            return;
        };
        if desk.busy {
            return;
        }
        desk.busy = true;
        desk.error = None;
        desk.notice = None;
        let session = self.svc.session.clone();
        cx.notify();
        cx.spawn(async move |root, cx| {
            let written = cx
                .background_executor()
                .spawn(async move {
                    match write {
                        Write::OpenDrawer(cents, name) => {
                            Written::Drawer(transport.open_cash_drawer(cents, Some(name.as_str())))
                        }
                        Write::Close(command) => {
                            Written::Drawer(transport.update_cash_session(&command))
                        }
                        Write::Reopen(id, reason) => {
                            Written::Drawer(transport.reopen_cash_session(id, &reason))
                        }
                        Write::Reconcile(csv) => {
                            Written::Reconciled(transport.reconcile_settlement(&csv))
                        }
                        Write::InternalUse(lines, reason, staff, key) => Written::Used(
                            transport.record_internal_use(&lines, &reason, staff, key),
                        ),
                        Write::Profile(id, edit) => {
                            Written::Profile(transport.update_staff_profile(id, &edit))
                        }
                        Write::Capacity(id, version, value) => {
                            Written::Capacity(transport.set_staff_capacity(id, version, value))
                        }
                    }
                })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                let Some(desk) = root.operations() else {
                    return;
                };
                desk.busy = false;
                let mut stale_capacity = None;
                let (notice, error, reload) = match written {
                    Written::Drawer(Ok(_)) => {
                        desk.drawer_form = None;
                        (Some(Key::OpsDrawerSaved), None, true)
                    }
                    Written::Reconciled(Ok(result)) => {
                        desk.reconciliation = Some(result);
                        (None, None, false)
                    }
                    Written::Used(Ok(_)) => {
                        desk.lines.clear();
                        desk.use_key = uuid::Uuid::now_v7();
                        (Some(Key::OpsInternalSaved), None, true)
                    }
                    Written::Profile(Ok(())) => {
                        desk.profile = None;
                        (Some(Key::OpsProfileSaved), None, true)
                    }
                    Written::Capacity(Ok(capacity)) => {
                        if let Some(form) = &mut desk.profile
                            && form.staff_id == capacity.staff_id
                        {
                            form.capacity = Some(capacity);
                            form.chosen_capacity = None;
                            form.confirm_capacity = false;
                        }
                        (Some(Key::OpsCapacitySaved), None, false)
                    }
                    Written::Capacity(Err(error)) => {
                        if let Some(form) = &mut desk.profile {
                            form.confirm_capacity = false;
                            if matches!(error, CapacityError::Changed) {
                                // The reviewed value is gone: show the saved one again.
                                form.chosen_capacity = None;
                                form.capacity = None;
                                stale_capacity = Some(form.staff_id);
                            }
                        }
                        (None, Some(capacity_failure(&error)), false)
                    }
                    Written::Drawer(Err(error)) | Written::Profile(Err(error)) => {
                        if let Some(form) = &mut desk.profile {
                            form.confirm_capacity = false;
                        }
                        (None, Some(failure(&error)), false)
                    }
                    Written::Reconciled(Err(error)) => (None, Some(failure(&error)), false),
                    Written::Used(Err(error)) => {
                        // A rejected request may be sent again with a new key once corrected.
                        if matches!(error, TransportError::BadRequest(_)) {
                            desk.use_key = uuid::Uuid::now_v7();
                        }
                        (None, Some(failure(&error)), false)
                    }
                };
                desk.notice = notice;
                desk.error = error;
                if let Some(staff_id) = stale_capacity {
                    root.load_staff_capacity(staff_id, cx);
                }
                if reload {
                    root.load_operations(cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn start_drawer_form(&mut self, form: DrawerForm, cx: &mut Context<Self>) {
        if let Some(desk) = self.operations()
            && !desk.busy
        {
            desk.drawer_form = Some(form);
            desk.error = None;
            cx.notify();
        }
    }

    fn confirm_drawer_form(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        let write = match &desk.drawer_form {
            Some(DrawerForm::Open { name, amount }) => {
                parse_reviewed_amount(amount.read(cx).text())
                    .map(|cents| Write::OpenDrawer(cents, name.read(cx).text().trim().to_owned()))
            }
            Some(DrawerForm::Close {
                id,
                expected_cents,
                reopen_count,
                amount,
            }) => parse_reviewed_amount(amount.read(cx).text()).map(|counted| {
                Write::Close(CashCommand::Close {
                    id: *id,
                    counted_cents: counted,
                    reviewed_expected_cents: *expected_cents,
                    reopen_count: *reopen_count,
                })
            }),
            Some(DrawerForm::Reopen { id, reason }) => {
                let reason = reason.read(cx).text().trim().to_owned();
                (3..=300)
                    .contains(&reason.chars().count())
                    .then_some(Write::Reopen(*id, reason))
            }
            None => return,
        };
        match write {
            Some(write) => self.run_operation(write, cx),
            None => {
                desk.error = Some(Key::OpsInvalid);
                cx.notify();
            }
        }
    }

    fn pick_settlement_file(&mut self, cx: &mut Context<Self>) {
        if self.operations().is_none_or(|desk| desk.busy) {
            return;
        }
        let picker = cx.prompt_for_paths(gpui::PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(self.t(Key::OpsSettlementChoose).into()),
        });
        cx.spawn(async move |root, cx| {
            let Ok(Ok(Some(paths))) = picker.await else {
                return;
            };
            let Some(path) = paths.into_iter().next() else {
                return;
            };
            let csv = cx
                .background_executor()
                .spawn(async move {
                    std::fs::read(&path)
                        .ok()
                        .filter(|bytes| {
                            bytes.len() <= sob_core::http::operations::SETTLEMENT_CSV_MAX
                        })
                        .and_then(|bytes| String::from_utf8(bytes).ok())
                })
                .await;
            let _ = root.update(cx, |root, cx| match csv {
                Some(csv) if !csv.trim().is_empty() => {
                    root.run_operation(Write::Reconcile(csv), cx)
                }
                _ => {
                    if let Some(desk) = root.operations() {
                        desk.error = Some(Key::OpsSettlementBadFile);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn change_usage_month(&mut self, forward: bool, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(month) = desk.month.as_deref().and_then(|m| shift_month(m, forward)) else {
            return;
        };
        desk.month = Some(month);
        self.load_operations(cx);
    }

    fn add_internal_line(&mut self, product: Product, delta: i32, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        match desk
            .lines
            .iter()
            .position(|(line, _)| line.id == product.id)
        {
            Some(index) => {
                let quantity = desk.lines[index].1 as i32 + delta;
                if quantity <= 0 {
                    desk.lines.remove(index);
                } else {
                    desk.lines[index].1 = quantity as u32;
                }
            }
            None if delta > 0 && desk.lines.len() < 50 => desk.lines.push((product, 1)),
            None => {}
        }
        cx.notify();
    }

    fn save_internal_use(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        if desk.lines.is_empty() {
            desk.error = Some(Key::OpsInvalid);
            cx.notify();
            return;
        }
        let lines = desk
            .lines
            .iter()
            .map(|(product, quantity)| InternalUseLine {
                product_id: product.id,
                quantity: *quantity,
            })
            .collect();
        let reason = desk.reason.read(cx).text().trim().to_owned();
        if reason.chars().count() > 300 {
            desk.error = Some(Key::OpsInvalid);
            cx.notify();
            return;
        }
        let staff = desk
            .use_staff
            .as_deref()
            .and_then(|id| id.parse::<uuid::Uuid>().ok());
        let key = desk.use_key;
        self.run_operation(Write::InternalUse(lines, reason, staff, key), cx);
    }

    fn edit_staff_profile(&mut self, member: usize, cx: &mut Context<Self>) {
        let Some(member) = self
            .operations()
            .and_then(|desk| desk.team.as_ref()?.get(member))
            .map(|member| {
                (
                    member.id.clone(),
                    member.display_name.clone(),
                    member.job_title.clone().unwrap_or_default(),
                    member.bio.clone().unwrap_or_default(),
                    member.calendar_visible.unwrap_or(true),
                    member.online_bookable.unwrap_or(true),
                )
            })
        else {
            return;
        };
        let (id, name, title, bio, calendar_visible, online_bookable) = member;
        let Ok(staff_id) = id.parse::<uuid::Uuid>() else {
            return;
        };
        let title = text_field(self.t(Key::OpsJobTitle), &title, cx);
        let bio = text_field(self.t(Key::OpsBio), &bio, cx);
        if let Some(desk) = self.operations() {
            desk.profile = Some(ProfileForm {
                staff_id,
                name,
                title,
                bio,
                calendar_visible,
                online_bookable,
                capacity: None,
                capacity_failed: false,
                chosen_capacity: None,
                confirm_capacity: false,
            });
            desk.notice = None;
            desk.error = None;
        }
        self.load_staff_capacity(staff_id, cx);
        cx.notify();
    }

    fn load_staff_capacity(&mut self, staff_id: uuid::Uuid, cx: &mut Context<Self>) {
        let Some(transport) = self
            .svc
            .transport()
            .filter(|_| self.status.connectivity == Connectivity::Online)
        else {
            return;
        };
        let session = self.svc.session.clone();
        cx.spawn(async move |root, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { transport.staff_capacity(staff_id) })
                .await;
            let _ = root.update(cx, |root, cx| {
                if !Arc::ptr_eq(&session, &root.svc.session) {
                    return;
                }
                if let Some(desk) = root.operations()
                    && let Some(form) = &mut desk.profile
                    && form.staff_id == staff_id
                {
                    match result {
                        Ok(capacity) => form.capacity = Some(capacity),
                        Err(_) => form.capacity_failed = true,
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn choose_staff_capacity(&mut self, value: u8, cx: &mut Context<Self>) {
        if let Some(desk) = self.operations()
            && !desk.busy
            && let Some(form) = &mut desk.profile
        {
            form.chosen_capacity =
                (form.capacity.map(|saved| saved.max_concurrent) != Some(value)).then_some(value);
            form.confirm_capacity = false;
            cx.notify();
        }
    }

    fn save_staff_capacity(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(form) = &mut desk.profile else {
            return;
        };
        let (Some(saved), Some(value)) = (form.capacity, form.chosen_capacity) else {
            return;
        };
        if !form.confirm_capacity {
            form.confirm_capacity = true;
            cx.notify();
            return;
        }
        let id = form.staff_id;
        self.run_operation(Write::Capacity(id, saved.version, value), cx);
    }

    fn save_staff_profile(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.operations() else {
            return;
        };
        let Some(form) = &desk.profile else {
            return;
        };
        let Some(edit) = StaffProfileEdit::new(
            form.title.read(cx).text(),
            form.bio.read(cx).text(),
            form.calendar_visible,
            form.online_bookable,
        ) else {
            desk.error = Some(Key::OpsInvalid);
            cx.notify();
            return;
        };
        let id = form.staff_id;
        self.run_operation(Write::Profile(id, edit), cx);
    }

    pub(super) fn render_operations(
        &self,
        desk: &Desk,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let width = (viewport.width - px(32.)).clamp(px(280.), px(760.));
        let height = (viewport.height - px(32.)).clamp(px(200.), px(760.));
        let (width, height) = self.page_size_or((width, height));
        let online = self.status.connectivity == Connectivity::Online;
        let tabs = div()
            .flex()
            .flex_wrap()
            .gap_2()
            .children(Tab::ALL.map(|tab| {
                self.chip(
                    ("operations-tab", tab as usize),
                    self.t(tab.label()),
                    desk.tab == tab,
                    cx.listener(move |root, _, _, cx| root.choose_operations_tab(tab, cx)),
                )
            }));
        let body = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .child(self.t(desk.tab.label())),
            )
            .child(tabs)
            .when_some(desk.notice, |view, key| {
                view.child(div().text_color(theme::online()).child(self.t(key)))
            })
            .when_some(desk.error, |view, key| {
                view.child(div().text_color(theme::conflict_fg()).child(self.t(key)))
            })
            .when(desk.loading.is_some() || desk.busy, |view| {
                view.child(
                    div()
                        .text_color(theme::muted())
                        .child(self.t(Key::OpsLoading)),
                )
            });
        let body = match desk.tab {
            Tab::Drawers => body.child(self.render_drawers(desk, online, cx)),
            Tab::Payouts => body.child(self.render_payouts(desk, online, cx)),
            Tab::Usage => body.child(self.render_usage(desk, cx)),
            Tab::InternalUse => body.child(self.render_internal_use(desk, online, cx)),
            Tab::Team => body.child(self.render_team_profiles(desk, online, cx)),
        };
        let footer = div()
            .flex()
            .justify_end()
            .gap_2()
            .when(online && !desk.busy, |row| {
                row.child(self.button(
                    "operations-reload",
                    self.t(Key::CashRefresh),
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.load_operations(cx)),
                ))
            })
            .child(self.button(
                "operations-close",
                self.t(Key::Close),
                Kind::Ghost,
                cx.listener(|root, _, _, cx| root.dismiss_overlay(cx)),
            ));
        self.modal_with_height(
            div()
                .flex()
                .flex_col()
                .gap_3()
                .min_h_0()
                .child(
                    div()
                        .id("operations-content")
                        .overflow_y_scroll()
                        .min_h_0()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .child(body),
                )
                .child(footer),
            width,
            height,
            Some(cx),
        )
    }

    fn drawer_line(&self, session: &CashSession) -> String {
        let name = session
            .name
            .clone()
            .or_else(|| session.staff_name.clone())
            .unwrap_or_else(|| self.t(Key::OpsMainDrawer).to_owned());
        let mut parts = vec![
            name,
            self.date_time_label(session.opened_at),
            format!(
                "{}: {}",
                self.t(Key::CashExpected),
                self.amount_label(session.expected_cents, "EUR")
            ),
        ];
        if let Some(staff) = session
            .staff_name
            .as_deref()
            .filter(|_| session.name.is_some())
        {
            parts.push(staff.to_owned());
        }
        if session.reopen_count > 0 {
            parts.push(format!(
                "{}: {}",
                self.t(Key::CashReopened),
                session.reopen_count
            ));
        }
        parts.join(" · ")
    }

    fn render_drawers(&self, desk: &Desk, online: bool, cx: &mut Context<Self>) -> gpui::Div {
        let view = div().flex().flex_col().gap_2();
        let Some(drawers) = &desk.drawers else {
            return view;
        };
        let ready = online && !desk.busy;
        if let Some(form) = &desk.drawer_form {
            let (title, fields): (Key, Vec<(Key, Entity<TextField>)>) = match form {
                DrawerForm::Open { name, amount } => (
                    Key::OpsOpenDrawer,
                    vec![
                        (Key::CashDrawerName, name.clone()),
                        (Key::CashOpening, amount.clone()),
                    ],
                ),
                DrawerForm::Close { amount, .. } => {
                    (Key::CashClose, vec![(Key::CashCounted, amount.clone())])
                }
                DrawerForm::Reopen { reason, .. } => (
                    Key::OpsReopenDrawer,
                    vec![(Key::OpsReopenReason, reason.clone())],
                ),
            };
            return view
                .child(div().font_weight(FontWeight::SEMIBOLD).child(self.t(title)))
                .children(fields.into_iter().map(|(label, field)| {
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(self.label(label))
                        .child(field)
                }))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(self.button(
                            "drawer-form-back",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                if let Some(desk) = root.operations()
                                    && !desk.busy
                                {
                                    desk.drawer_form = None;
                                    cx.notify();
                                }
                            }),
                        ))
                        .when(ready, |row| {
                            row.child(self.button(
                                "drawer-form-confirm",
                                self.t(title),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.confirm_drawer_form(cx)),
                            ))
                        }),
                );
        }
        let can_open = drawers.sessions.len() < drawers.max_open as usize;
        view.child(div().text_sm().text_color(theme::muted()).child(i18n::fill(
            self.t(if drawers.per_staff {
                Key::OpsDrawersPerStaff
            } else {
                Key::OpsDrawersShared
            }),
            &[
                ("open", &drawers.sessions.len().to_string()),
                ("max", &drawers.max_open.to_string()),
            ],
        )))
        .when(drawers.sessions.is_empty(), |view| {
            view.child(self.t(Key::CashNoSession))
        })
        .children(drawers.sessions.iter().map(|session| {
            let id = session.id;
            let expected = session.expected_cents;
            let reopen_count = session.reopen_count;
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap_2()
                .p_2()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(theme::line())
                .child(div().text_sm().child(self.drawer_line(session)))
                .when(ready, |row| {
                    row.child(self.button(
                        SharedString::from(format!("drawer-close-{id}")),
                        self.t(Key::CashClose),
                        Kind::Ghost,
                        cx.listener(move |root, _, _, cx| {
                            let amount = text_field(root.t(Key::CashAmountPlaceholder), "", cx);
                            root.start_drawer_form(
                                DrawerForm::Close {
                                    id,
                                    expected_cents: expected,
                                    reopen_count,
                                    amount,
                                },
                                cx,
                            )
                        }),
                    ))
                })
        }))
        .when(ready && can_open, |view| {
            view.child(self.button(
                "drawer-open",
                self.t(Key::OpsOpenDrawer),
                Kind::Primary,
                cx.listener(|root, _, _, cx| {
                    let name = text_field(root.t(Key::OpsDrawerNamePlaceholder), "", cx);
                    let amount = text_field(root.t(Key::CashAmountPlaceholder), "", cx);
                    root.start_drawer_form(DrawerForm::Open { name, amount }, cx)
                }),
            ))
        })
        .when(!can_open, |view| {
            view.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::OpsDrawersFull)),
            )
        })
        .when(!drawers.closed.is_empty(), |view| {
            view.child(
                div()
                    .pt_2()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::OpsClosedDrawers)),
            )
            .children(drawers.closed.iter().map(|session| {
                let id = session.id;
                let mut line = self.drawer_line(session);
                if let Some(cents) = session.difference_cents {
                    line.push_str(&format!(
                        " · {}: {}",
                        self.t(Key::CashDifference),
                        self.amount_label(cents, "EUR")
                    ));
                }
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(div().text_sm().child(line))
                    .when(ready && drawers.can_reopen, |row| {
                        row.child(self.button(
                            SharedString::from(format!("drawer-reopen-{id}")),
                            self.t(Key::OpsReopenDrawer),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                let reason = text_field(root.t(Key::CashReasonPlaceholder), "", cx);
                                root.start_drawer_form(DrawerForm::Reopen { id, reason }, cx)
                            }),
                        ))
                    })
            }))
        })
    }

    fn render_payouts(&self, desk: &Desk, online: bool, cx: &mut Context<Self>) -> gpui::Div {
        let view = div().flex().flex_col().gap_2();
        let Some(payouts) = &desk.payouts else {
            return view;
        };
        let money = |cents: i64, currency: &str| self.amount_label(cents, &currency.to_uppercase());
        let view = match payouts.mode.as_str() {
            "none" => view.child(self.t(Key::OpsPayoutsNone)),
            "manual" => {
                view.child(self.t(Key::OpsPayoutsManual))
                    .when(online && !desk.busy, |view| {
                        view.child(self.button(
                            "payouts-settlement-file",
                            self.t(Key::OpsSettlementChoose),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.pick_settlement_file(cx)),
                        ))
                    })
            }
            _ => view
                .when_some(payouts.balance.as_ref(), |view, balance| {
                    view.child(format!(
                        "{}: {} · {}: {}",
                        self.t(Key::OpsBalanceAvailable),
                        money(balance.available_cents, "EUR"),
                        self.t(Key::OpsBalancePending),
                        money(balance.pending_cents, "EUR"),
                    ))
                })
                .when(payouts.payouts.is_empty(), |view| {
                    view.child(self.t(Key::OpsPayoutsEmpty))
                })
                .children(payouts.payouts.iter().map(|payout| {
                    let id = payout.id.clone();
                    let open = desk
                        .transactions
                        .as_ref()
                        .is_some_and(|(shown, _)| *shown == payout.id);
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .p_2()
                        .rounded(crate::theme::radius_md())
                        .border_1()
                        .border_color(theme::line())
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .justify_between()
                                .items_center()
                                .gap_2()
                                .child(div().text_sm().child(format!(
                                    "{} · {} · {}",
                                    money(payout.amount_cents, &payout.currency),
                                    payout_status(self.locale, &payout.status),
                                    payout.arrival_date.as_deref().unwrap_or(
                                        &payout.created_at[..10.min(payout.created_at.len())]
                                    ),
                                )))
                                .when(online && !open, |row| {
                                    row.child(self.button(
                                        SharedString::from(format!("payout-{id}")),
                                        self.t(Key::OpsPayoutDetails),
                                        Kind::Ghost,
                                        cx.listener(move |root, _, _, cx| {
                                            root.load_payout_transactions(id.clone(), cx)
                                        }),
                                    ))
                                }),
                        )
                        .when(open, |view| {
                            let rows = desk
                                .transactions
                                .as_ref()
                                .map(|(_, rows)| rows.as_slice())
                                .unwrap_or_default();
                            view.children(rows.iter().map(|row| {
                                div().text_xs().text_color(theme::muted()).child(format!(
                                    "{} · {} · {} {} · {} {}",
                                    row.kind,
                                    row.description
                                        .as_deref()
                                        .or(row.order.as_deref())
                                        .unwrap_or(&row.id),
                                    self.t(Key::OpsGross),
                                    money(row.amount_cents, &payout.currency),
                                    self.t(Key::OpsNet),
                                    money(row.net_cents, &payout.currency),
                                ))
                            }))
                        })
                })),
        };
        view.when_some(desk.reconciliation.as_ref(), |view, result| {
            view.child(
                div()
                    .pt_2()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(i18n::fill(
                        self.t(Key::OpsSettlementSummary),
                        &[
                            ("matched", &result.matched.to_string()),
                            ("mismatched", &result.mismatched.to_string()),
                            ("missing", &result.not_found.to_string()),
                            ("total", &money(result.total_cents, "EUR")),
                        ],
                    )),
            )
            .children(
                result
                    .rows
                    .iter()
                    .filter(|row| row.status != "matched")
                    .take(100)
                    .map(|row| {
                        div().text_sm().child(format!(
                            "{} {} · {} · {} · {}",
                            self.t(Key::OpsSettlementLine),
                            row.line,
                            row.order,
                            row.amount_cents
                                .map_or_else(|| "—".to_owned(), |cents| money(cents, "EUR")),
                            self.t(if row.status == "amount_mismatch" {
                                Key::OpsSettlementMismatch
                            } else {
                                Key::OpsSettlementNotFound
                            }),
                        ))
                    }),
            )
            .when(!result.missing.is_empty(), |view| {
                view.child(
                    div()
                        .pt_1()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::OpsSettlementMissing)),
                )
                .children(result.missing.iter().take(100).map(|row| {
                    div().text_sm().child(format!(
                        "{} · {} · {}",
                        row.order,
                        money(row.amount_cents, "EUR"),
                        &row.created_at[..10.min(row.created_at.len())]
                    ))
                }))
            })
        })
    }

    fn render_usage(&self, desk: &Desk, cx: &mut Context<Self>) -> gpui::Div {
        let view = div().flex().flex_col().gap_2();
        let Some(usage) = &desk.usage else {
            return view;
        };
        let channel = |name: &str| match name {
            "email" => self.t(Key::OpsChannelEmail),
            "sms" => self.t(Key::OpsChannelSms),
            "whatsapp" => self.t(Key::OpsChannelWhatsapp),
            _ => self.t(Key::OpsChannelOther),
        };
        view.child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(self.button(
                    "usage-previous",
                    "‹",
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.change_usage_month(false, cx)),
                ))
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(usage.month.clone()),
                )
                .child(self.button(
                    "usage-next",
                    "›",
                    Kind::Ghost,
                    cx.listener(|root, _, _, cx| root.change_usage_month(true, cx)),
                )),
        )
        .child(i18n::fill(
            self.t(Key::OpsUsageTotal),
            &[("count", &usage.total().to_string())],
        ))
        .children(usage.channels.iter().map(|row| {
            div().text_sm().child(i18n::fill(
                self.t(Key::OpsUsageChannel),
                &[
                    ("channel", channel(&row.channel)),
                    ("count", &row.current.to_string()),
                    ("previous", &row.previous.to_string()),
                    ("month", &usage.previous_month),
                ],
            ))
        }))
        .when(!usage.sources.is_empty(), |view| {
            view.child(
                div()
                    .pt_2()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::OpsUsageSources)),
            )
            .children(usage.sources.iter().map(|source| {
                let name = source.name.clone().unwrap_or_else(|| {
                    self.t(match source.kind.as_str() {
                        "campaign" => Key::OpsSourceCampaign,
                        "automation" => Key::OpsSourceAutomation,
                        _ => Key::OpsSourceNotices,
                    })
                    .to_owned()
                });
                div().text_sm().child(format!(
                    "{name} · {} · {}",
                    channel(&source.channel),
                    source.count
                ))
            }))
        })
    }

    fn render_internal_use(&self, desk: &Desk, online: bool, cx: &mut Context<Self>) -> gpui::Div {
        let ready = online && !desk.busy;
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::OpsInternalHelp)),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(div().flex_1().child(desk.search.clone()))
                    .child(self.button(
                        "internal-search",
                        self.t(Key::OpsSearch),
                        Kind::Ghost,
                        cx.listener(|root, _, _, cx| root.load_operations(cx)),
                    )),
            )
            .children(
                desk.products
                    .iter()
                    .take(20)
                    .enumerate()
                    .map(|(index, product)| {
                        let chosen = product.clone();
                        self.button(
                            ("internal-product", index),
                            format!(
                                "{} · {} {}",
                                product.name,
                                self.t(Key::OpsInStock),
                                product.stock_on_hand
                            ),
                            Kind::Ghost,
                            cx.listener(move |root, _, _, cx| {
                                root.add_internal_line(chosen.clone(), 1, cx)
                            }),
                        )
                    }),
            )
            .when(!desk.lines.is_empty(), |view| {
                view.child(
                    div()
                        .pt_2()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::OpsInternalLines)),
                )
                .children(
                    desk.lines
                        .iter()
                        .enumerate()
                        .map(|(index, (product, quantity))| {
                            let less = product.clone();
                            let more = product.clone();
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(div().flex_1().text_sm().child(product.name.clone()))
                                .child(self.button(
                                    ("internal-less", index),
                                    "−",
                                    Kind::Ghost,
                                    cx.listener(move |root, _, _, cx| {
                                        root.add_internal_line(less.clone(), -1, cx)
                                    }),
                                ))
                                .child(div().text_sm().child(quantity.to_string()))
                                .child(self.button(
                                    ("internal-more", index),
                                    "+",
                                    Kind::Ghost,
                                    cx.listener(move |root, _, _, cx| {
                                        root.add_internal_line(more.clone(), 1, cx)
                                    }),
                                ))
                        }),
                )
                .child(self.label(Key::OpsInternalStaff))
                .child(
                    div().flex().flex_wrap().gap_2().children(
                        std::iter::once(None)
                            .chain(
                                self.staff
                                    .iter()
                                    .filter(|member| member.active)
                                    .map(|member| {
                                        Some((member.id.clone(), member.display_name.clone()))
                                    }),
                            )
                            .enumerate()
                            .map(|(index, member)| {
                                let id = member.as_ref().map(|(id, _)| id.clone());
                                let selected = desk.use_staff == id;
                                let label = member.map_or_else(
                                    || self.t(Key::OpsNobody).to_owned(),
                                    |(_, name)| name,
                                );
                                self.chip(
                                    ("internal-staff", index),
                                    label,
                                    selected,
                                    cx.listener(move |root, _, _, cx| {
                                        if let Some(desk) = root.operations() {
                                            desk.use_staff = id.clone();
                                            cx.notify();
                                        }
                                    }),
                                )
                            }),
                    ),
                )
                .child(self.label(Key::OpsInternalReason))
                .child(desk.reason.clone())
                .when(ready, |view| {
                    view.child(self.button(
                        "internal-save",
                        self.t(Key::OpsInternalSave),
                        Kind::Primary,
                        cx.listener(|root, _, _, cx| root.save_internal_use(cx)),
                    ))
                })
            })
    }

    fn render_team_profiles(&self, desk: &Desk, online: bool, cx: &mut Context<Self>) -> gpui::Div {
        let view = div().flex().flex_col().gap_2();
        if let Some(form) = &desk.profile {
            let switch = |id: &'static str, label: Key, on: bool, visible: bool| {
                self.chip(
                    id,
                    self.t(label),
                    on,
                    cx.listener(move |root, _, _, cx| {
                        if let Some(desk) = root.operations()
                            && let Some(form) = &mut desk.profile
                        {
                            if visible {
                                form.calendar_visible = !form.calendar_visible;
                            } else {
                                form.online_bookable = !form.online_bookable;
                            }
                            cx.notify();
                        }
                    }),
                )
            };
            return view
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(form.name.clone()),
                )
                .child(self.label(Key::OpsJobTitle))
                .child(form.title.clone())
                .child(self.label(Key::OpsBio))
                .child(form.bio.clone())
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(switch(
                            "profile-calendar-visible",
                            Key::OpsCalendarVisible,
                            form.calendar_visible,
                            true,
                        ))
                        .child(switch(
                            "profile-online-bookable",
                            Key::OpsOnlineBookable,
                            form.online_bookable,
                            false,
                        )),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::OpsProfileHelp)),
                )
                .child(self.render_staff_capacity(form, desk.busy, online, cx))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(self.button(
                            "profile-back",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| {
                                if let Some(desk) = root.operations()
                                    && !desk.busy
                                {
                                    desk.profile = None;
                                    cx.notify();
                                }
                            }),
                        ))
                        .when(online && !desk.busy, |row| {
                            row.child(self.button(
                                "profile-save",
                                self.t(Key::OpsProfileSave),
                                Kind::Primary,
                                cx.listener(|root, _, _, cx| root.save_staff_profile(cx)),
                            ))
                        }),
                );
        }
        let Some(team) = &desk.team else {
            return view;
        };
        view.children(team.iter().enumerate().map(|(index, member)| {
            let mut parts = vec![member.display_name.clone()];
            if let Some(title) = &member.job_title {
                parts.push(title.clone());
            }
            if member.calendar_visible == Some(false) {
                parts.push(self.t(Key::OpsHiddenInAgenda).to_owned());
            }
            if member.online_bookable == Some(false) {
                parts.push(self.t(Key::OpsNotBookableOnline).to_owned());
            }
            if !member.active {
                parts.push(self.t(Key::StaffPortraitInactive).to_owned());
            }
            self.button(
                ("team-profile", index),
                parts.join(" · "),
                Kind::Ghost,
                cx.listener(move |root, _, _, cx| root.edit_staff_profile(index, cx)),
            )
        }))
    }
}

impl Root {
    fn render_staff_capacity(
        &self,
        form: &ProfileForm,
        busy: bool,
        online: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let view = div()
            .flex()
            .flex_col()
            .gap_2()
            .pt_2()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::OpsCapacityTitle)),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::OpsCapacityHelp)),
            );
        let Some(saved) = form.capacity else {
            return view.child(div().text_sm().child(self.t(if form.capacity_failed {
                Key::OpsCapacityUnavailable
            } else {
                Key::InventoryLoading
            })));
        };
        let shown = form.chosen_capacity.unwrap_or(saved.max_concurrent);
        let can_edit = online && !busy;
        view.child(
            div()
                .flex()
                .flex_wrap()
                .gap_2()
                .children((1..=STAFF_CAPACITY_MAX).map(|value| {
                    self.chip(
                        ("profile-capacity", usize::from(value)),
                        value.to_string(),
                        shown == value,
                        cx.listener(move |root, _, _, cx| {
                            if can_edit {
                                root.choose_staff_capacity(value, cx)
                            }
                        }),
                    )
                })),
        )
        .when(form.confirm_capacity, |view| {
            view.child(div().text_sm().child(self.t(Key::OpsCapacityConfirm)))
        })
        .when(form.chosen_capacity.is_some() && can_edit, |view| {
            view.child(self.button(
                "profile-capacity-save",
                self.t(if form.confirm_capacity {
                    Key::OpsCapacityConfirmSave
                } else {
                    Key::OpsCapacitySave
                }),
                if form.confirm_capacity {
                    Kind::Danger
                } else {
                    Kind::Primary
                },
                cx.listener(|root, _, _, cx| root.save_staff_capacity(cx)),
            ))
        })
    }
}

fn payout_status(locale: Locale, status: &str) -> &'static str {
    let key = match status {
        "paid" => Key::OpsPayoutPaid,
        "pending" => Key::OpsPayoutPending,
        "in_transit" => Key::OpsPayoutInTransit,
        "canceled" | "cancelled" => Key::OpsPayoutCanceled,
        "failed" => Key::OpsPayoutFailed,
        _ => Key::OpsPayoutOther,
    };
    i18n::t(locale, key)
}

#[cfg(test)]
mod tests {
    use super::shift_month;

    #[gpui::test]
    async fn clients_at_once_changes_only_after_a_second_confirmation(
        cx: &mut gpui::TestAppContext,
    ) {
        use super::*;
        let (_dir, window) = crate::root::tests::open(cx);
        window
            .update(cx, |root, _, cx| {
                root.svc.stop_sync();
                root.open_operations(Tab::Team, cx);
                let staff_id = uuid::Uuid::now_v7();
                let title = text_field("title", "", cx);
                let bio = text_field("bio", "", cx);
                root.operations().unwrap().profile = Some(ProfileForm {
                    staff_id,
                    name: "Ana".into(),
                    title,
                    bio,
                    calendar_visible: true,
                    online_bookable: true,
                    capacity: Some(StaffCapacity {
                        staff_id,
                        version: 3,
                        max_concurrent: 1,
                    }),
                    capacity_failed: false,
                    chosen_capacity: None,
                    confirm_capacity: false,
                });
                root.choose_staff_capacity(1, cx);
                assert_eq!(
                    root.operations()
                        .unwrap()
                        .profile
                        .as_ref()
                        .unwrap()
                        .chosen_capacity,
                    None
                );
                root.choose_staff_capacity(2, cx);
                root.save_staff_capacity(cx);
                let desk = root.operations().unwrap();
                let form = desk.profile.as_ref().unwrap();
                assert_eq!(form.chosen_capacity, Some(2));
                assert!(form.confirm_capacity);
                assert!(!desk.busy);
                root.choose_staff_capacity(3, cx);
                assert!(
                    !root
                        .operations()
                        .unwrap()
                        .profile
                        .as_ref()
                        .unwrap()
                        .confirm_capacity
                );
            })
            .unwrap();
    }

    #[test]
    fn months_move_across_years() {
        assert_eq!(shift_month("2026-12", true).as_deref(), Some("2027-01"));
        assert_eq!(shift_month("2026-01", false).as_deref(), Some("2025-12"));
        assert_eq!(shift_month("2026-06", true).as_deref(), Some("2026-07"));
        assert_eq!(shift_month("2026-13", true), None);
    }
}
