//! Client care record ("Ficha clínica"): a 3D body that turns all the way round to pin notes on
//! (tattoos, moles, precautions…), skin and hair profile, IPL sessions per area with their next
//! date, and the treatment history with next-visit recommendations.
//!
//! Everything reads from the local replica and edits go through the outbox, so the record works
//! without a connection. The body is drawn by `sob_core::body::render` into an image.

use std::cell::Cell;
use std::ops::Sub;
use std::rc::Rc;

use gpui::{
    Bounds, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, ScrollEvent,
};
use sob_core::body::render::{self as body_render, Camera, Palette, Pin};
use sob_core::body::{BodyType, Mesh, Region, Vec3};
use sob_core::care::{
    self, CareRecord, Due, HairColor, IplInput, IplReaction, MarkInput, MarkKind, ProfileInput,
    Recommendation,
};

use super::*;

/// Logical size of the body view at its largest.
const VIEW_W: f32 = 320.;
const VIEW_H: f32 = 500.;
/// Pointer travel (px) before a press becomes a drag rather than a click.
const DRAG_SLOP: f32 = 4.;
/// How close (px) a click must be to a pin to select it.
const PIN_REACH: f32 = 14.;

type BodyImage = Entity<Arc<gpui::RenderImage>>;
type EditorAction = fn(&mut Root, &mut Context<Root>);

pub(super) struct Desk {
    client_id: String,
    client_name: String,
    record: Option<CareRecord>,
    visits: Vec<Appointment>,
    camera: Camera,
    view: (f32, f32),
    /// Pixels per point of the window the body was last drawn for.
    scale: f32,
    image: Option<BodyImage>,
    bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    drag: Option<Drag>,
    placing: bool,
    selected: Option<String>,
    editor: Option<Editor>,
    profile: ProfileDraft,
    confirm_remove: bool,
    error: Option<String>,
    notice: Option<Key>,
}

#[derive(Clone, Copy)]
struct Drag {
    start: Point<Pixels>,
    camera: Camera,
    moved: bool,
}

struct ProfileDraft {
    fitzpatrick: Option<u8>,
    hair: Option<HairColor>,
    alerts: Entity<TextField>,
}

enum Editor {
    Mark(MarkDraft),
    Ipl(Box<IplDraft>),
}

struct MarkDraft {
    id: Option<String>,
    region: Region,
    point: Vec3,
    kind: Option<MarkKind>,
    label: Entity<TextField>,
    note: Entity<TextField>,
    avoid: bool,
    /// The team changed the IPL flag; picking a kind no longer resets it.
    avoid_chosen: bool,
}

struct IplDraft {
    id: Option<String>,
    appointment_id: Option<String>,
    region: Region,
    date: Entity<TextField>,
    fitzpatrick: Option<u8>,
    hair: Option<HairColor>,
    filter: Entity<TextField>,
    fluence: Entity<TextField>,
    pulse: Entity<TextField>,
    shots: Entity<TextField>,
    next_weeks: Entity<TextField>,
    reaction: IplReaction,
    notes: Entity<TextField>,
    prefilled: bool,
}

impl Desk {
    fn highlighted(&self) -> Option<Region> {
        match &self.editor {
            Some(Editor::Mark(draft)) => Some(draft.region),
            Some(Editor::Ipl(draft)) => Some(draft.region),
            None => None,
        }
    }

    fn body(&self) -> BodyType {
        self.record
            .as_ref()
            .map_or(BodyType::Female, |record| record.profile.body_type)
    }

    fn editable(&self) -> bool {
        self.record.as_ref().is_some_and(|record| record.editable)
    }
}

fn rgb(c: [u8; 3]) -> gpui::Rgba {
    gpui::rgb((u32::from(c[0]) << 16) | (u32::from(c[1]) << 8) | u32::from(c[2]))
}

fn region_key(region: Region) -> Key {
    match region {
        Region::Scalp => Key::CareRegionScalp,
        Region::Face => Key::CareRegionFace,
        Region::Neck => Key::CareRegionNeck,
        Region::Chest => Key::CareRegionChest,
        Region::Abdomen => Key::CareRegionAbdomen,
        Region::UpperBack => Key::CareRegionUpperBack,
        Region::LowerBack => Key::CareRegionLowerBack,
        Region::Groin => Key::CareRegionGroin,
        Region::Buttocks => Key::CareRegionButtocks,
        Region::UnderarmLeft => Key::CareRegionUnderarmLeft,
        Region::UnderarmRight => Key::CareRegionUnderarmRight,
        Region::UpperArmLeft => Key::CareRegionUpperArmLeft,
        Region::UpperArmRight => Key::CareRegionUpperArmRight,
        Region::ForearmLeft => Key::CareRegionForearmLeft,
        Region::ForearmRight => Key::CareRegionForearmRight,
        Region::HandLeft => Key::CareRegionHandLeft,
        Region::HandRight => Key::CareRegionHandRight,
        Region::ThighLeft => Key::CareRegionThighLeft,
        Region::ThighRight => Key::CareRegionThighRight,
        Region::LowerLegLeft => Key::CareRegionLowerLegLeft,
        Region::LowerLegRight => Key::CareRegionLowerLegRight,
        Region::FootLeft => Key::CareRegionFootLeft,
        Region::FootRight => Key::CareRegionFootRight,
    }
}

fn kind_key(kind: MarkKind) -> Key {
    match kind {
        MarkKind::Tattoo => Key::CareKindTattoo,
        MarkKind::Mole => Key::CareKindMole,
        MarkKind::Scar => Key::CareKindScar,
        MarkKind::Pigmentation => Key::CareKindPigmentation,
        MarkKind::Precaution => Key::CareKindPrecaution,
        MarkKind::Other => Key::CareKindOther,
    }
}

fn hair_key(hair: Option<HairColor>) -> Key {
    match hair {
        None => Key::CareHairNone,
        Some(HairColor::Black) => Key::CareHairBlack,
        Some(HairColor::DarkBrown) => Key::CareHairDarkBrown,
        Some(HairColor::LightBrown) => Key::CareHairLightBrown,
        Some(HairColor::Blond) => Key::CareHairBlond,
        Some(HairColor::Red) => Key::CareHairRed,
        Some(HairColor::GreyWhite) => Key::CareHairGreyWhite,
    }
}

fn fitzpatrick_key(value: Option<u8>) -> Key {
    match value {
        Some(1) => Key::CareFitzpatrick1,
        Some(2) => Key::CareFitzpatrick2,
        Some(3) => Key::CareFitzpatrick3,
        Some(4) => Key::CareFitzpatrick4,
        Some(5) => Key::CareFitzpatrick5,
        Some(6) => Key::CareFitzpatrick6,
        _ => Key::CareFitzpatrickNone,
    }
}

fn reaction_key(reaction: IplReaction) -> Key {
    match reaction {
        IplReaction::None => Key::CareReactionNone,
        IplReaction::Erythema => Key::CareReactionErythema,
        IplReaction::PerifollicularEdema => Key::CareReactionEdema,
        IplReaction::Intense => Key::CareReactionIntense,
        IplReaction::Burn => Key::CareReactionBurn,
    }
}

fn due_key(due: Due) -> Key {
    match due {
        Due::Overdue => Key::CareDueOverdue,
        Due::Soon => Key::CareDueSoon,
        Due::Later => Key::CareDueLater,
        Due::Booked => Key::CareDueBooked,
    }
}

/// The yaw that shows a point straight on.
fn facing(point: Vec3) -> f32 {
    point.x.atan2(point.z).rem_euclid(std::f32::consts::TAU)
}

/// Reads `dd/mm/yyyy` (or `yyyy-mm-dd`).
fn parse_date(text: &str) -> Option<NaiveDate> {
    let text = text.trim();
    NaiveDate::parse_from_str(text, "%d/%m/%Y")
        .or_else(|_| NaiveDate::parse_from_str(text, "%Y-%m-%d"))
        .ok()
}

impl Root {
    fn care_desk(&mut self) -> Option<&mut Desk> {
        match &mut self.overlay {
            Overlay::Directory(directory) => directory.care.as_mut(),
            _ => None,
        }
    }

    fn care_field(
        &self,
        placeholder: Key,
        text: &str,
        cx: &mut Context<Self>,
    ) -> Entity<TextField> {
        let placeholder = self.t(placeholder);
        let text = text.to_owned();
        cx.new(|cx| {
            let mut field = TextField::new(placeholder, false, cx);
            field.set_text(&text, cx);
            field
        })
    }

    fn care_today(&self) -> NaiveDate {
        Utc::now().with_timezone(&self.tz).date_naive()
    }

    fn care_date(&self, date: NaiveDate) -> String {
        i18n::date_label(self.locale, date)
    }

    fn care_decimal(&self, value: f64) -> String {
        care::format_decimal(value, self.locale == Locale::Es)
    }

    pub(super) fn open_client_care(&mut self, subject: (String, String), cx: &mut Context<Self>) {
        let (client_id, client_name) = subject;
        let alerts = self.care_field(Key::CareAlerts, "", cx);
        let Overlay::Directory(directory) = &mut self.overlay else {
            return;
        };
        directory.care = Some(Desk {
            client_id,
            client_name,
            record: None,
            visits: vec![],
            camera: Camera::default(),
            view: (VIEW_W, VIEW_H),
            scale: 2.0,
            image: None,
            bounds: Rc::new(Cell::new(None)),
            drag: None,
            placing: false,
            selected: None,
            editor: None,
            profile: ProfileDraft {
                fitzpatrick: None,
                hair: None,
                alerts,
            },
            confirm_remove: false,
            error: None,
            notice: None,
        });
        self.refresh_client_care(true, cx);
    }

    pub(super) fn close_client_care(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        if desk.confirm_remove {
            desk.confirm_remove = false;
        } else if desk.placing {
            desk.placing = false;
        } else if desk.editor.is_some() {
            desk.editor = None;
            desk.selected = None;
            desk.error = None;
            self.redraw_care_body(None, cx);
        } else if let Overlay::Directory(directory) = &mut self.overlay {
            directory.care = None;
        }
        cx.notify();
    }

    /// Reloads the record after a sync or an edit. `reset_profile` also replaces the skin and
    /// hair draft, which otherwise keeps what is being typed.
    pub(super) fn refresh_client_care(&mut self, reset_profile: bool, cx: &mut Context<Self>) {
        let Some(client_id) = self.care_desk().map(|desk| desk.client_id.clone()) else {
            return;
        };
        let record = self.svc.store.client_care(&client_id).ok().flatten();
        let visits = self.svc.store.client_visits(&client_id).unwrap_or_default();
        let Some(desk) = self.care_desk() else {
            return;
        };
        let first = desk.record.is_none();
        if let Some(record) = &record {
            let draft_matches = desk.record.as_ref().is_some_and(|previous| {
                previous.profile.alerts == desk.profile.alerts.read(cx).text()
                    && previous.profile.fitzpatrick == desk.profile.fitzpatrick
                    && previous.profile.hair_color == desk.profile.hair
            });
            if reset_profile || first || draft_matches {
                desk.profile.fitzpatrick = record.profile.fitzpatrick;
                desk.profile.hair = record.profile.hair_color;
                let alerts = record.profile.alerts.clone();
                desk.profile
                    .alerts
                    .update(cx, |field, cx| field.set_text(&alerts, cx));
            }
            if let Some(id) = &desk.selected
                && record.mark(id).is_none()
                && matches!(&desk.editor, Some(Editor::Mark(draft)) if draft.id.as_deref() == Some(id))
            {
                // Someone deleted the note being looked at.
                desk.editor = None;
                desk.selected = None;
            }
        }
        desk.record = record;
        desk.visits = visits;
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    pub(super) fn redraw_client_care_sharp(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.redraw_care_body(Some(window.scale_factor()), cx);
    }

    /// Draws the body for the current camera. `scale` is the screen density; None keeps the
    /// last one. A drag draws at 1× for speed and sharpens on release.
    fn redraw_care_body(&mut self, scale: Option<f32>, cx: &mut Context<Self>) {
        let viewport = self.modal_viewport;
        let height = VIEW_H.min(f32::from(viewport.height) - 250.).max(300.);
        let width = (height * VIEW_W / VIEW_H).round();
        let Some(desk) = self.care_desk() else {
            return;
        };
        desk.view = (width, height);
        if let Some(scale) = scale {
            desk.scale = scale.clamp(1.0, 3.0);
        }
        let scale = if desk.drag.is_some_and(|drag| drag.moved) {
            1.0
        } else {
            desk.scale
        };
        let Some(record) = &desk.record else {
            desk.image = None;
            return;
        };
        let mesh = Mesh::bundled(desk.body());
        let mut pins: Vec<Pin> = record
            .marks
            .iter()
            .map(|mark| Pin {
                point: mesh.snap(Vec3::new(mark.x, mark.y, mark.z)).0,
                color: mark.kind.color(),
                selected: desk.selected.as_deref() == Some(mark.id.as_str()),
            })
            .collect();
        if let Some(Editor::Mark(draft)) = &desk.editor
            && draft.id.is_none()
        {
            pins.push(Pin {
                point: draft.point,
                color: draft.kind.unwrap_or(MarkKind::Other).color(),
                selected: true,
            });
        }
        let highlight = desk.highlighted().map(Region::id);
        let palette = if theme::is_dark() {
            Palette::DARK
        } else {
            Palette::LIGHT
        };
        let frame = body_render::render_scaled(
            mesh,
            &desk.camera,
            (width * scale) as usize,
            (height * scale) as usize,
            scale,
            palette,
            &|region| Some(region) == highlight,
            &pins,
        );
        let Ok(image) = gpui::Image::from_bytes(gpui::ImageFormat::Bmp, frame.to_bmp())
            .to_image_data(cx.svg_renderer())
        else {
            return;
        };
        let image = cx.new(|cx| {
            cx.on_release(|image: &mut Arc<gpui::RenderImage>, app| {
                app.drop_image(image.clone(), None)
            })
            .detach();
            image
        });
        if let Some(desk) = self.care_desk() {
            desk.image = Some(image);
        }
    }

    fn turn_care_body(&mut self, camera: Camera, cx: &mut Context<Self>) {
        if let Some(desk) = self.care_desk() {
            desk.camera = camera;
        }
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    fn care_local(&mut self, position: Point<Pixels>) -> Option<(f32, f32)> {
        let desk = self.care_desk()?;
        let bounds = desk.bounds.get()?;
        bounds.contains(&position).then(|| {
            (
                f32::from(position.x - bounds.origin.x),
                f32::from(position.y - bounds.origin.y),
            )
        })
    }

    fn care_mouse_down(&mut self, event: &MouseDownEvent, cx: &mut Context<Self>) {
        let position = event.position;
        if self.care_local(position).is_none() {
            return;
        }
        if let Some(desk) = self.care_desk() {
            desk.drag = Some(Drag {
                start: position,
                camera: desk.camera,
                moved: false,
            });
        }
        cx.stop_propagation();
    }

    fn care_mouse_move(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(mut drag) = desk.drag else {
            return;
        };
        if event.pressed_button != Some(MouseButton::Left) {
            desk.drag = None;
            return;
        }
        let dx = f32::from(event.position.x - drag.start.x);
        let dy = f32::from(event.position.y - drag.start.y);
        if !drag.moved && dx.abs() + dy.abs() < DRAG_SLOP {
            return;
        }
        drag.moved = true;
        desk.drag = Some(drag);
        desk.camera = drag.camera.turned(dx * 0.012, dy * 0.006);
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    fn care_mouse_up(&mut self, event: &MouseUpEvent, window: &Window, cx: &mut Context<Self>) {
        let Some(drag) = self.care_desk().and_then(|desk| desk.drag.take()) else {
            return;
        };
        if drag.moved {
            self.redraw_care_body(Some(window.scale_factor()), cx);
            cx.notify();
            return;
        }
        if let Some((x, y)) = self.care_local(event.position) {
            self.care_click(x, y, window, cx);
        }
    }

    fn care_scroll(&mut self, event: &ScrollEvent, window: &Window, cx: &mut Context<Self>) {
        let delta = f32::from(event.delta.pixel_delta(px(16.)).y);
        if delta.abs() < 0.5 {
            return;
        }
        let local = self.care_local(event.position);
        let Some(desk) = self.care_desk() else {
            return;
        };
        let mut camera = desk
            .camera
            .zoomed(if delta > 0. { 1.12 } else { 1. / 1.12 });
        if camera.zoom > 1.0
            && camera.focus.is_none()
            && let Some((x, y)) = local
        {
            let (w, h) = desk.view;
            camera.focus = body_render::pick(
                Mesh::bundled(desk.body()),
                &desk.camera,
                w as usize,
                h as usize,
                x,
                y,
            );
        }
        desk.camera = camera;
        self.redraw_care_body(Some(window.scale_factor()), cx);
        cx.stop_propagation();
        cx.notify();
    }

    fn care_click(&mut self, x: f32, y: f32, window: &Window, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(record) = &desk.record else {
            return;
        };
        let (w, h) = desk.view;
        let mesh = Mesh::bundled(desk.body());
        let hit = body_render::pick(mesh, &desk.camera, w as usize, h as usize, x, y);
        if desk.placing {
            let Some(point) = hit else {
                return;
            };
            let (point, _) = mesh.snap(point);
            let region = mesh.region_at(point);
            desk.placing = false;
            self.open_care_mark(None, Some((region, point)), cx);
            self.redraw_care_body(Some(window.scale_factor()), cx);
            return;
        }
        // The nearest pin under the pointer that is on the visible side of the body.
        let nearest = record
            .marks
            .iter()
            .filter_map(|mark| {
                let point = mesh.snap(Vec3::new(mark.x, mark.y, mark.z)).0;
                let (px_, py_) =
                    body_render::screen_position(mesh, &desk.camera, w as usize, h as usize, point);
                let distance = ((px_ - x).powi(2) + (py_ - y).powi(2)).sqrt();
                let front = body_render::pick(mesh, &desk.camera, w as usize, h as usize, px_, py_)
                    .is_some_and(|surface| surface.sub(point).length() < 0.05);
                (distance <= PIN_REACH && front).then(|| (distance, mark.id.clone()))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, id)) = nearest {
            self.select_care_mark(&id, cx);
            self.redraw_care_body(Some(window.scale_factor()), cx);
        }
    }

    fn select_care_mark(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(mark) = desk
            .record
            .as_ref()
            .and_then(|record| record.mark(id))
            .cloned()
        else {
            return;
        };
        desk.selected = Some(mark.id.clone());
        let point = Mesh::bundled(desk.body())
            .snap(Vec3::new(mark.x, mark.y, mark.z))
            .0;
        desk.camera = Camera {
            yaw: facing(point),
            ..desk.camera
        };
        self.open_care_mark(Some(mark.id), None, cx);
    }

    fn open_care_mark(
        &mut self,
        id: Option<String>,
        placed: Option<(Region, Vec3)>,
        cx: &mut Context<Self>,
    ) {
        let existing = id.as_ref().and_then(|id| {
            self.care_desk()
                .and_then(|desk| desk.record.as_ref())
                .and_then(|record| record.mark(id))
                .cloned()
        });
        let label = self.care_field(
            Key::CareMarkLabel,
            existing.as_ref().map_or("", |mark| mark.label.as_str()),
            cx,
        );
        let note = self.care_field(
            Key::CareMarkNote,
            existing.as_ref().map_or("", |mark| mark.note.as_str()),
            cx,
        );
        let Some(desk) = self.care_desk() else {
            return;
        };
        let body = desk.body();
        let (region, point) = match (&existing, placed) {
            (Some(mark), _) => (mark.region, Vec3::new(mark.x, mark.y, mark.z)),
            (None, Some(placed)) => placed,
            (None, None) => (
                Region::Chest,
                Mesh::bundled(body).region_centre(Region::Chest),
            ),
        };
        desk.editor = Some(Editor::Mark(MarkDraft {
            id: existing.as_ref().map(|mark| mark.id.clone()),
            region,
            point,
            kind: existing.as_ref().map(|mark| mark.kind),
            label,
            note,
            avoid: existing.as_ref().is_some_and(|mark| mark.avoid_ipl),
            avoid_chosen: existing.is_some(),
        }));
        if existing.is_none() {
            desk.selected = None;
            desk.camera = Camera {
                yaw: facing(point),
                ..desk.camera
            };
        }
        desk.confirm_remove = false;
        desk.error = None;
        desk.notice = None;
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    fn open_care_ipl(
        &mut self,
        id: Option<String>,
        region: Option<Region>,
        cx: &mut Context<Self>,
    ) {
        let Some(record) = self.care_desk().and_then(|desk| desk.record.clone()) else {
            return;
        };
        let existing = id.as_ref().and_then(|id| record.session(id)).cloned();
        let region = existing
            .as_ref()
            .map(|session| session.region)
            .or(region)
            .or_else(|| record.sessions.first().map(|session| session.region))
            .unwrap_or(Region::UnderarmLeft);
        let source = existing
            .clone()
            .or_else(|| care::ipl_defaults(&record.sessions, region).cloned());
        let decimal = |value: Option<f64>| value.map(|v| self.care_decimal(v)).unwrap_or_default();
        let number = |value: Option<u32>| value.map(|v| v.to_string()).unwrap_or_default();
        let date = existing
            .as_ref()
            .map_or_else(|| self.care_today(), |session| session.performed_on)
            .format("%d/%m/%Y")
            .to_string();
        let texts = [
            (Key::CareIplDate, date),
            (
                Key::CareIplFilter,
                number(source.as_ref().and_then(|s| s.filter_nm)),
            ),
            (
                Key::CareIplFluence,
                decimal(source.as_ref().and_then(|s| s.fluence)),
            ),
            (
                Key::CareIplPulse,
                decimal(source.as_ref().and_then(|s| s.pulse_ms)),
            ),
            (
                Key::CareIplShots,
                number(existing.as_ref().and_then(|s| s.shots)),
            ),
            (
                Key::CareIplNextWeeks,
                number(source.as_ref().and_then(|s| s.next_weeks)),
            ),
            (
                Key::CareIplNotes,
                existing
                    .as_ref()
                    .map(|s| s.notes.clone())
                    .unwrap_or_default(),
            ),
        ];
        let [date, filter, fluence, pulse, shots, next_weeks, notes] =
            texts.map(|(key, text)| self.care_field(key, &text, cx));
        let Some(desk) = self.care_desk() else {
            return;
        };
        desk.editor = Some(Editor::Ipl(Box::new(IplDraft {
            id: existing.as_ref().map(|s| s.id.clone()),
            appointment_id: existing.as_ref().and_then(|s| s.appointment_id.clone()),
            region,
            date,
            fitzpatrick: existing
                .as_ref()
                .map_or(record.profile.fitzpatrick, |s| s.fitzpatrick),
            hair: existing
                .as_ref()
                .map_or(record.profile.hair_color, |s| s.hair_color),
            filter,
            fluence,
            pulse,
            shots,
            next_weeks,
            reaction: existing.as_ref().map_or(IplReaction::None, |s| s.reaction),
            notes,
            prefilled: existing.is_none() && source.is_some(),
        })));
        desk.selected = None;
        desk.confirm_remove = false;
        desk.error = None;
        desk.notice = None;
        let centre = Mesh::bundled(desk.body()).region_centre(region);
        desk.camera = Camera {
            yaw: facing(centre),
            ..Camera::default()
        };
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    /// Changes the area of the session being recorded; a new session takes that area's last
    /// settings.
    fn set_care_ipl_region(&mut self, region: Region, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(Editor::Ipl(draft)) = &mut desk.editor else {
            return;
        };
        draft.region = region;
        if draft.id.is_none()
            && let Some(source) = desk
                .record
                .as_ref()
                .and_then(|record| care::ipl_defaults(&record.sessions, region))
                .cloned()
        {
            let comma = self.locale == Locale::Es;
            let decimal = |v: Option<f64>| {
                v.map(|v| care::format_decimal(v, comma))
                    .unwrap_or_default()
            };
            let number = |v: Option<u32>| v.map(|v| v.to_string()).unwrap_or_default();
            let Some(desk) = self.care_desk() else {
                return;
            };
            let Some(Editor::Ipl(draft)) = &mut desk.editor else {
                return;
            };
            for (field, text) in [
                (&draft.filter, number(source.filter_nm)),
                (&draft.fluence, decimal(source.fluence)),
                (&draft.pulse, decimal(source.pulse_ms)),
                (&draft.next_weeks, number(source.next_weeks)),
            ] {
                field.update(cx, |field, cx| field.set_text(&text, cx));
            }
            draft.prefilled = true;
        }
        if let Some(desk) = self.care_desk() {
            let centre = Mesh::bundled(desk.body()).region_centre(region);
            desk.camera = Camera {
                yaw: facing(centre),
                ..Camera::default()
            };
        }
        self.redraw_care_body(None, cx);
        cx.notify();
    }

    fn care_saved(&mut self, result: sob_core::error::Result<()>, cx: &mut Context<Self>) {
        match result {
            Ok(()) => {
                if let Some(desk) = self.care_desk() {
                    desk.editor = None;
                    desk.selected = None;
                    desk.confirm_remove = false;
                    desk.error = None;
                    desk.notice = Some(Key::CareSaved);
                }
                self.svc.wake(Wake::Local);
                self.refresh_client_care(false, cx);
            }
            Err(error) => {
                let message = match error {
                    CoreError::Invalid(_) | CoreError::NotFound(_) => {
                        sob_core::server_text::local(self.locale, &error)
                    }
                    _ => self.t(Key::CareSaveFailed).to_owned(),
                };
                if let Some(desk) = self.care_desk() {
                    desk.error = Some(message);
                }
                cx.notify();
            }
        }
    }

    fn save_care_profile(&mut self, body: Option<BodyType>, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(record) = &desk.record else {
            return;
        };
        let client_id = desk.client_id.clone();
        // Switching the body saves only the body: the rest stays as saved.
        let input = match body {
            Some(body_type) => ProfileInput {
                body_type,
                fitzpatrick: record.profile.fitzpatrick,
                hair_color: record.profile.hair_color,
                alerts: record.profile.alerts.clone(),
            },
            None => ProfileInput {
                body_type: record.profile.body_type,
                fitzpatrick: desk.profile.fitzpatrick,
                hair_color: desk.profile.hair,
                alerts: desk.profile.alerts.read(cx).text().trim().to_owned(),
            },
        };
        let result = self.svc.store.save_care_profile(&client_id, &input);
        let keep_editor = body.is_some();
        if keep_editor {
            // Changing the body is not a form: keep whatever is open.
            if result.is_ok() {
                self.svc.wake(Wake::Local);
                if let Some(desk) = self.care_desk() {
                    desk.camera = Camera::default();
                }
                self.refresh_client_care(false, cx);
            } else {
                self.care_saved(result, cx);
            }
            return;
        }
        let saved = result.is_ok();
        self.care_saved(result, cx);
        if saved {
            self.refresh_client_care(true, cx);
        }
    }

    fn save_care_mark(&mut self, cx: &mut Context<Self>) {
        let locale = self.locale;
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(Editor::Mark(draft)) = &desk.editor else {
            return;
        };
        let label = draft.label.read(cx).text().trim().to_owned();
        let Some(kind) = draft.kind else {
            return;
        };
        if label.is_empty() {
            desk.error = Some(i18n::t(locale, Key::CareMarkLabelRequired).to_owned());
            cx.notify();
            return;
        }
        let input = MarkInput {
            region: draft.region,
            point: [draft.point.x, draft.point.y, draft.point.z],
            kind,
            label,
            note: draft.note.read(cx).text().trim().to_owned(),
            avoid_ipl: draft.avoid,
        };
        let (client_id, id) = (desk.client_id.clone(), draft.id.clone());
        let result = self
            .svc
            .store
            .save_body_mark(&client_id, id.as_deref(), &input)
            .map(|_| ());
        self.care_saved(result, cx);
    }

    fn save_care_ipl(&mut self, cx: &mut Context<Self>) {
        let locale = self.locale;
        let Some(desk) = self.care_desk() else {
            return;
        };
        let Some(Editor::Ipl(draft)) = &desk.editor else {
            return;
        };
        let read = |field: &Entity<TextField>| field.read(cx).text().trim().to_owned();
        let Some(performed_on) = parse_date(&read(&draft.date)) else {
            desk.error = Some(i18n::t(locale, Key::CareIplDateInvalid).to_owned());
            cx.notify();
            return;
        };
        let range = |key: Key, min: &str, max: &str| {
            i18n::fill(
                i18n::t(locale, Key::CareNumberRange),
                &[("field", i18n::t(locale, key)), ("min", min), ("max", max)],
            )
        };
        let integer = |field: &Entity<TextField>, key, min: u32, max: u32| {
            let text = read(field);
            if text.is_empty() {
                return Ok(None);
            }
            text.parse::<u32>()
                .ok()
                .filter(|v| (min..=max).contains(v))
                .map(Some)
                .ok_or_else(|| range(key, &min.to_string(), &max.to_string()))
        };
        let decimal = |field: &Entity<TextField>, key, min: f64, max: f64, shown: (&str, &str)| {
            let text = read(field);
            if text.is_empty() {
                return Ok(None);
            }
            care::parse_decimal(&text)
                .filter(|v| (min..=max).contains(v))
                .map(Some)
                .ok_or_else(|| range(key, shown.0, shown.1))
        };
        let comma = locale == Locale::Es;
        let parsed = (|| {
            Ok::<_, String>(IplInput {
                appointment_id: draft.appointment_id.clone(),
                performed_on,
                region: draft.region,
                fitzpatrick: draft.fitzpatrick,
                hair_color: draft.hair,
                filter_nm: integer(&draft.filter, Key::CareIplFilter, 400, 1200)?,
                fluence: decimal(
                    &draft.fluence,
                    Key::CareIplFluence,
                    0.1,
                    60.0,
                    (if comma { "0,1" } else { "0.1" }, "60"),
                )?,
                pulse_ms: decimal(
                    &draft.pulse,
                    Key::CareIplPulse,
                    0.1,
                    200.0,
                    (if comma { "0,1" } else { "0.1" }, "200"),
                )?,
                shots: integer(&draft.shots, Key::CareIplShots, 0, 20_000)?,
                reaction: draft.reaction,
                next_weeks: integer(&draft.next_weeks, Key::CareIplNextWeeks, 1, 52)?,
                notes: read(&draft.notes),
            })
        })();
        let input = match parsed {
            Ok(input) => input,
            Err(message) => {
                desk.error = Some(message);
                cx.notify();
                return;
            }
        };
        let (client_id, id) = (desk.client_id.clone(), draft.id.clone());
        let result = self
            .svc
            .store
            .save_ipl_session(&client_id, id.as_deref(), &input)
            .map(|_| ());
        self.care_saved(result, cx);
    }

    fn remove_care_item(&mut self, cx: &mut Context<Self>) {
        let Some(desk) = self.care_desk() else {
            return;
        };
        if !desk.confirm_remove {
            desk.confirm_remove = true;
            cx.notify();
            return;
        }
        let client_id = desk.client_id.clone();
        let result = match &desk.editor {
            Some(Editor::Mark(MarkDraft { id: Some(id), .. })) => {
                let id = id.clone();
                self.svc.store.remove_body_mark(&client_id, &id)
            }
            Some(Editor::Ipl(draft)) if draft.id.is_some() => {
                let id = draft.id.clone().unwrap_or_default();
                self.svc.store.remove_ipl_session(&client_id, &id)
            }
            _ => return,
        };
        self.care_saved(result, cx);
    }

    // ------------------------------------------------------------------ render

    pub(super) fn render_client_care(
        &self,
        desk: &Desk,
        viewport: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let width = (viewport.width - px(28.)).max(px(320.)).min(px(1180.));
        let wide = width > px(860.);
        let header = div()
            .flex()
            .flex_wrap()
            .items_start()
            .justify_between()
            .gap_3()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_xl()
                            .font_family(crate::theme::display_font())
                            .font_weight(FontWeight::BOLD)
                            .child(self.t(Key::CareTitle)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .child(desk.client_name.clone()),
                    )
                    .child(
                        div()
                            .max_w(px(620.))
                            .text_xs()
                            .text_color(theme::muted())
                            .child(self.t(Key::CarePrivate)),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .when_some(
                        desk.record.as_ref().filter(|record| record.pending > 0),
                        |row, record| {
                            row.child(
                                div()
                                    .debug_selector(|| "care-pending".to_owned())
                                    .px_2()
                                    .py_1()
                                    .rounded(crate::theme::radius_md())
                                    .text_xs()
                                    .bg(theme::pending_bg())
                                    .text_color(theme::pending_fg())
                                    .child(i18n::fill(
                                        self.t(Key::CarePending),
                                        &[("count", &record.pending.to_string())],
                                    )),
                            )
                        },
                    )
                    .child(
                        self.button(
                            "care-close",
                            self.t(Key::Back),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.close_client_care(cx)),
                        )
                        .debug_selector(|| "care-close".to_owned()),
                    ),
            );
        let Some(record) = &desk.record else {
            return self.modal_with_height(
                div().flex().flex_col().gap_4().child(header).child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CareUnavailable)),
                ),
                width,
                (viewport.height - px(24.)).max(px(150.)),
                Some(cx),
            );
        };
        let messages = div()
            .flex()
            .flex_col()
            .gap_2()
            .when(!record.editable, |d| {
                d.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CareReadOnly)),
                )
            })
            .when_some(desk.notice, |d, key| {
                d.child(
                    div()
                        .debug_selector(|| "care-notice".to_owned())
                        .text_sm()
                        .text_color(theme::online())
                        .child(self.t(key)),
                )
            })
            .when_some(desk.error.clone(), |d, error| {
                d.child(
                    div()
                        .debug_selector(|| "care-error".to_owned())
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(error),
                )
            });
        let side = match &desk.editor {
            Some(Editor::Mark(draft)) => self.render_care_mark_editor(desk, record, draft, cx),
            Some(Editor::Ipl(draft)) => self.render_care_ipl_editor(desk, record, draft, cx),
            None => self.render_care_sections(desk, record, cx),
        };
        let columns = div()
            .flex()
            .gap_4()
            .when(!wide, |d| d.flex_col())
            .child(self.render_care_map(desk, record, cx))
            .child(div().flex_1().min_w_0().child(side));
        let body = div()
            .flex()
            .flex_col()
            .gap_4()
            .child(header)
            .child(self.render_care_precautions(record, cx))
            .child(messages)
            .child(columns);
        self.modal_with_height(
            div().child(
                div()
                    .id("care-scroll")
                    .debug_selector(|| "care-scroll".to_owned())
                    .size_full()
                    .max_h((viewport.height - px(64.)).max(px(150.)))
                    .overflow_y_scroll()
                    .child(body),
            ),
            width,
            (viewport.height - px(24.)).max(px(150.)),
            Some(cx),
        )
    }

    fn care_card(&self, title: Key, help: Option<Key>) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_3()
            .p_4()
            .rounded(crate::theme::radius_lg())
            .border_1()
            .border_color(theme::line())
            .bg(theme::panel())
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(self.t(title)),
                    )
                    .when_some(help, |d, key| {
                        d.child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(key)),
                        )
                    }),
            )
    }

    fn care_badge(
        &self,
        label: impl Into<SharedString>,
        bg: gpui::Rgba,
        fg: gpui::Rgba,
    ) -> gpui::Div {
        div()
            .px_2()
            .py(px(2.))
            .rounded_full()
            .text_xs()
            .font_weight(FontWeight::MEDIUM)
            .bg(bg)
            .text_color(fg)
            .child(label.into())
    }

    fn care_due_badge(&self, due: Due) -> gpui::Div {
        let (bg, fg) = match due {
            Due::Overdue => (theme::conflict_bg(), theme::conflict_fg()),
            Due::Soon => (theme::pending_bg(), theme::pending_fg()),
            Due::Later => (theme::accent_soft(), theme::text()),
            Due::Booked => (theme::accent_soft(), theme::online()),
        };
        self.care_badge(self.t(due_key(due)), bg, fg)
    }

    fn care_dot(color: [u8; 3]) -> gpui::Div {
        div()
            .size(px(10.))
            .flex_shrink_0()
            .rounded_full()
            .bg(rgb(color))
    }

    /// Allergies and precautions shown prominently before treating or charging a client.
    pub(super) fn render_care_warning(
        &self,
        client_id: &str,
        selector: &'static str,
    ) -> Option<gpui::Div> {
        if client_id.is_empty() {
            return None;
        }
        let record = self.svc.store.client_care(client_id).ok().flatten()?;
        let warnings = record.warnings();
        if warnings.is_empty() {
            return None;
        }
        Some(
            div()
                .debug_selector(move || selector.to_owned())
                .flex()
                .flex_col()
                .gap_1()
                .p_3()
                .rounded(crate::theme::radius_lg())
                .border_1()
                .border_l_4()
                .border_color(theme::conflict_fg())
                .bg(theme::conflict_bg())
                .text_color(theme::conflict_fg())
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.t(Key::CareWarningTitle)),
                )
                .when(!warnings.alerts.is_empty(), |d| {
                    d.child(div().text_sm().child(warnings.alerts.clone()))
                })
                .children(
                    warnings
                        .precautions
                        .into_iter()
                        .map(|text| div().text_sm().child(format!("• {text}"))),
                ),
        )
    }

    fn render_care_precautions(&self, record: &CareRecord, cx: &mut Context<Self>) -> gpui::Div {
        let avoid: Vec<_> = record.avoid_marks().collect();
        let alerts = record.profile.alerts.trim();
        if avoid.is_empty() && alerts.is_empty() {
            return div();
        }
        div()
            .debug_selector(|| "care-precautions".to_owned())
            .flex()
            .flex_col()
            .gap_2()
            .p_4()
            .rounded(crate::theme::radius_lg())
            .border_1()
            .border_l_4()
            .border_color(theme::conflict_fg())
            .bg(theme::conflict_bg())
            .text_color(theme::conflict_fg())
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.t(Key::CarePrecautions)),
            )
            .when(!alerts.is_empty(), |d| {
                d.child(div().text_sm().child(alerts.to_owned()))
            })
            .when(!avoid.is_empty(), |d| {
                d.child(div().text_sm().child(i18n::fill(
                    self.t(Key::CareAvoidMarks),
                    &[("count", &avoid.len().to_string())],
                )))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .children(avoid.iter().map(|mark| {
                            let id = mark.id.clone();
                            div()
                                .id(SharedString::from(format!("care-avoid-{}", mark.id)))
                                .flex()
                                .items_center()
                                .gap_2()
                                .px_3()
                                .py_1()
                                .rounded_full()
                                .border_1()
                                .border_color(theme::conflict_fg())
                                .bg(theme::panel())
                                .text_color(theme::text())
                                .text_xs()
                                .cursor_pointer()
                                .hover(|s| s.bg(theme::accent_soft()))
                                .child(Self::care_dot(mark.kind.color()))
                                .child(format!(
                                    "{} · {}",
                                    mark.label,
                                    self.t(region_key(mark.region))
                                ))
                                .on_click(cx.listener(move |root, _, window, cx| {
                                    root.select_care_mark(&id, cx);
                                    root.redraw_care_body(Some(window.scale_factor()), cx);
                                }))
                        })),
                )
            })
    }

    fn render_care_map(
        &self,
        desk: &Desk,
        record: &CareRecord,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let (w, h) = desk.view;
        let editable = record.editable;
        let body = record.profile.body_type;
        let bounds = desk.bounds.clone();
        let view = |id: &'static str, key: Key, yaw: f32| {
            self.chip(
                id,
                self.t(key),
                false,
                cx.listener(move |root, _, _, cx| {
                    root.turn_care_body(
                        Camera {
                            yaw,
                            ..Camera::default()
                        },
                        cx,
                    );
                }),
            )
            .debug_selector(move || id.to_owned())
        };
        let zoom = |id: &'static str, label: &'static str, factor: f32| {
            self.chip(
                id,
                label,
                false,
                cx.listener(move |root, _, window, cx| {
                    if let Some(desk) = root.care_desk() {
                        desk.camera = desk.camera.zoomed(factor);
                    }
                    root.redraw_care_body(Some(window.scale_factor()), cx);
                    cx.notify();
                }),
            )
            .debug_selector(move || id.to_owned())
        };
        let counts: Vec<(MarkKind, usize)> = MarkKind::ALL
            .iter()
            .map(|kind| {
                (
                    *kind,
                    record.marks.iter().filter(|m| m.kind == *kind).count(),
                )
            })
            .collect();
        self.care_card(Key::CareMap, Some(Key::CareMapHelp))
            .flex_shrink_0()
            .w(px(w + 34.))
            .when(editable, |card| {
                card.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .child(
                            self.chip(
                                "care-body-female",
                                self.t(Key::CareBodyFemale),
                                body == BodyType::Female,
                                cx.listener(|root, _, _, cx| {
                                    root.save_care_profile(Some(BodyType::Female), cx)
                                }),
                            )
                            .debug_selector(|| "care-body-female".to_owned()),
                        )
                        .child(
                            self.chip(
                                "care-body-male",
                                self.t(Key::CareBodyMale),
                                body == BodyType::Male,
                                cx.listener(|root, _, _, cx| {
                                    root.save_care_profile(Some(BodyType::Male), cx)
                                }),
                            )
                            .debug_selector(|| "care-body-male".to_owned()),
                        )
                        .child(
                            self.button(
                                "care-add-mark",
                                self.t(if desk.placing {
                                    Key::CareCancelPlacing
                                } else {
                                    Key::CareAddMark
                                }),
                                if desk.placing {
                                    Kind::Ghost
                                } else {
                                    Kind::Primary
                                },
                                cx.listener(|root, _, window, cx| {
                                    if let Some(desk) = root.care_desk() {
                                        desk.placing = !desk.placing;
                                        if desk.placing {
                                            desk.editor = None;
                                            desk.selected = None;
                                        }
                                    }
                                    root.redraw_care_body(Some(window.scale_factor()), cx);
                                    cx.notify();
                                }),
                            )
                            .debug_selector(|| "care-add-mark".to_owned()),
                        ),
                )
            })
            .child(
                div()
                    .id("care-body")
                    .debug_selector(|| "care-body".to_owned())
                    .relative()
                    .w(px(w))
                    .h(px(h))
                    .rounded(crate::theme::radius_lg())
                    .border_1()
                    .border_color(if desk.placing {
                        theme::accent()
                    } else {
                        theme::line_soft()
                    })
                    .bg(theme::bg())
                    .overflow_hidden()
                    .cursor(if desk.placing {
                        gpui::CursorStyle::Crosshair
                    } else if desk.drag.is_some_and(|drag| drag.moved) {
                        gpui::CursorStyle::ClosedHand
                    } else {
                        gpui::CursorStyle::OpenHand
                    })
                    .when_some(desk.image.as_ref(), |d, image| {
                        d.child(gpui::img(image.read(cx).clone()).w(px(w)).h(px(h)))
                    })
                    .child(
                        gpui::canvas(move |b, _, _| bounds.set(Some(b)), |_, _, _, _| {})
                            .absolute()
                            .top_0()
                            .left_0()
                            .size_full(),
                    )
                    .when(desk.placing, |view| {
                        view.child(
                            div()
                                .absolute()
                                .bottom_2()
                                .left_2()
                                .px_2()
                                .py_1()
                                .rounded(crate::theme::radius_md())
                                .bg(theme::panel())
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::CarePlaceHint)),
                        )
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|root, event: &MouseDownEvent, _, cx| {
                            root.care_mouse_down(event, cx)
                        }),
                    )
                    .on_mouse_move(cx.listener(|root, event: &MouseMoveEvent, _, cx| {
                        root.care_mouse_move(event, cx)
                    }))
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(|root, event: &MouseUpEvent, window, cx| {
                            root.care_mouse_up(event, window, cx)
                        }),
                    )
                    .on_mouse_up_out(
                        MouseButton::Left,
                        cx.listener(|root, _: &MouseUpEvent, window, cx| {
                            if let Some(desk) = root.care_desk() {
                                desk.drag = None;
                            }
                            root.redraw_care_body(Some(window.scale_factor()), cx);
                            cx.notify();
                        }),
                    )
                    .on_scroll(cx.listener(|root, event: &ScrollEvent, window, cx| {
                        root.care_scroll(event, window, cx)
                    })),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .child(view("care-view-front", Key::CareViewFront, 0.))
                    .child(view(
                        "care-view-left",
                        Key::CareViewLeft,
                        std::f32::consts::FRAC_PI_2,
                    ))
                    .child(view(
                        "care-view-back",
                        Key::CareViewBack,
                        std::f32::consts::PI,
                    ))
                    .child(view(
                        "care-view-right",
                        Key::CareViewRight,
                        3. * std::f32::consts::FRAC_PI_2,
                    ))
                    .child(zoom("care-zoom-in", "+", 1.25))
                    .child(zoom("care-zoom-out", "−", 0.8)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_x_3()
                    .gap_y_1()
                    .children(counts.into_iter().map(|(kind, count)| {
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .text_xs()
                            .child(Self::care_dot(kind.color()))
                            .child(self.t(kind_key(kind)))
                            .child(div().text_color(theme::muted()).child(count.to_string()))
                    })),
            )
    }

    fn render_care_sections(
        &self,
        desk: &Desk,
        record: &CareRecord,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let today = self.care_today();
        let tz = self.tz;
        let treatments =
            care::treatment_history(&desk.visits, |at| at.with_timezone(&tz).date_naive(), today);
        let zones = care::ipl_zones(&record.sessions, &record.marks, today);
        let next = care::recommendations(&zones, &treatments);
        div()
            .flex()
            .flex_col()
            .gap_4()
            .child(self.render_care_recommendations(&next, cx))
            .child(self.render_care_notes(record, cx))
            .child(self.render_care_profile(desk, record, cx))
            .child(self.render_care_ipl(record, &zones, cx))
            .child(self.render_care_treatments(&treatments))
    }

    fn render_care_recommendations(
        &self,
        next: &[Recommendation],
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let card = self.care_card(Key::CareRecommendations, None);
        if next.is_empty() {
            return card.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(self.t(Key::CareRecommendationsEmpty)),
            );
        }
        card.debug_selector(|| "care-recommendations".to_owned())
            .children(next.iter().enumerate().map(|(i, item)| {
                let (title, detail, when) = match item {
                    Recommendation::Ipl(zone) => (
                        i18n::fill(
                            self.t(Key::CareRecIpl),
                            &[("region", self.t(region_key(zone.region)))],
                        ),
                        i18n::fill(
                            self.t(Key::CareRecIplDetail),
                            &[
                                ("count", &zone.sessions.to_string()),
                                ("date", &self.care_date(zone.last.performed_on)),
                                ("weeks", &zone.interval_weeks.to_string()),
                            ],
                        ),
                        i18n::fill(
                            self.t(Key::CareRecDue),
                            &[("date", &self.care_date(zone.next_due))],
                        ),
                    ),
                    Recommendation::Treatment(treatment) => (
                        treatment.name.clone(),
                        i18n::fill(
                            self.t(Key::CareRecTreatmentDetail),
                            &[
                                ("days", &treatment.every_days.unwrap_or(0).to_string()),
                                ("date", &self.care_date(treatment.last)),
                            ],
                        ),
                        match treatment.booked {
                            Some(date) => i18n::fill(
                                self.t(Key::CareRecBooked),
                                &[("date", &self.care_date(date))],
                            ),
                            None => i18n::fill(
                                self.t(Key::CareRecDue),
                                &[("date", &self.care_date(item.date()))],
                            ),
                        },
                    ),
                };
                let avoid = match item {
                    Recommendation::Ipl(zone) if zone.avoid > 0 => Some(zone.avoid),
                    _ => None,
                };
                let region = match item {
                    Recommendation::Ipl(zone) => Some(zone.region),
                    Recommendation::Treatment(_) => None,
                };
                div()
                    .id(SharedString::from(format!("care-rec-{i}")))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line_soft())
                    .when_some(region, |d, region| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(theme::accent_soft()))
                            .on_click(cx.listener(move |root, _, _, cx| {
                                if root.care_desk().is_some_and(|desk| desk.editable()) {
                                    root.open_care_ipl(None, Some(region), cx);
                                }
                            }))
                    })
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(title),
                            )
                            .child(self.care_due_badge(item.due()))
                            .when_some(avoid, |d, count| {
                                d.child(self.care_badge(
                                    i18n::fill(
                                        self.t(Key::CareRecAvoid),
                                        &[("count", &count.to_string())],
                                    ),
                                    theme::conflict_bg(),
                                    theme::conflict_fg(),
                                ))
                            }),
                    )
                    .child(div().text_xs().text_color(theme::muted()).child(detail))
                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).child(when))
            }))
    }

    fn render_care_notes(&self, record: &CareRecord, cx: &mut Context<Self>) -> gpui::Div {
        let mut regions: Vec<Region> = record.marks.iter().map(|mark| mark.region).collect();
        regions.sort();
        regions.dedup();
        self.care_card(Key::CareNotes, None)
            .debug_selector(|| "care-notes".to_owned())
            .when(record.editable, |card| {
                card.child(
                    div().child(
                        self.button(
                            "care-add-from-list",
                            self.t(Key::CareAddFromList),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.open_care_mark(None, None, cx)),
                        )
                        .debug_selector(|| "care-add-from-list".to_owned()),
                    ),
                )
            })
            .when(record.marks.is_empty(), |card| {
                card.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CareNotesEmpty)),
                )
            })
            .children(regions.into_iter().map(|region| {
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::muted())
                            .child(self.t(region_key(region)).to_uppercase()),
                    )
                    .children(
                        record
                            .marks
                            .iter()
                            .filter(|mark| mark.region == region)
                            .map(|mark| {
                                let id = mark.id.clone();
                                div()
                                    .id(SharedString::from(format!("care-mark-{}", mark.id)))
                                    .debug_selector({
                                        let id = mark.id.clone();
                                        move || format!("care-mark-{id}")
                                    })
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .px_3()
                                    .py_2()
                                    .rounded(crate::theme::radius_md())
                                    .border_1()
                                    .border_color(theme::line_soft())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(theme::accent_soft()))
                                    .on_click(cx.listener(move |root, _, window, cx| {
                                        root.select_care_mark(&id, cx);
                                        root.redraw_care_body(Some(window.scale_factor()), cx);
                                    }))
                                    .child(
                                        div()
                                            .flex()
                                            .flex_wrap()
                                            .items_center()
                                            .gap_2()
                                            .child(Self::care_dot(mark.kind.color()))
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .child(mark.label.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(theme::muted())
                                                    .child(self.t(kind_key(mark.kind))),
                                            )
                                            .when(mark.avoid_ipl, |d| {
                                                d.child(self.care_badge(
                                                    self.t(Key::CareAvoidBadge),
                                                    theme::conflict_bg(),
                                                    theme::conflict_fg(),
                                                ))
                                            }),
                                    )
                                    .when(!mark.note.is_empty(), |d| {
                                        d.child(
                                            div()
                                                .text_xs()
                                                .text_color(theme::muted())
                                                .child(mark.note.clone()),
                                        )
                                    })
                            }),
                    )
            }))
    }

    fn care_choices<T: Copy + PartialEq + 'static>(
        &self,
        prefix: &'static str,
        options: impl IntoIterator<Item = (T, SharedString)>,
        selected: T,
        enabled: bool,
        cx: &mut Context<Self>,
        pick: fn(&mut Root, T, &mut Context<Root>),
    ) -> gpui::Div {
        div()
            .flex()
            .flex_wrap()
            .gap_2()
            .children(options.into_iter().enumerate().map(|(i, (value, label))| {
                let id = format!("{prefix}-{i}");
                let selector = id.clone();
                self.chip(
                    SharedString::from(id),
                    label,
                    value == selected,
                    cx.listener(move |root, _, _, cx| {
                        if enabled {
                            pick(root, value, cx);
                            cx.notify();
                        }
                    }),
                )
                .debug_selector(move || selector.clone())
            }))
    }

    fn render_care_profile(
        &self,
        desk: &Desk,
        record: &CareRecord,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let editable = record.editable;
        let draft = &desk.profile;
        let changed = draft.fitzpatrick != record.profile.fitzpatrick
            || draft.hair != record.profile.hair_color
            || draft.alerts.read(cx).text().trim() != record.profile.alerts.trim();
        let fitzpatrick = std::iter::once(None)
            .chain((1..=6).map(Some))
            .map(|value| (value, SharedString::from(self.t(fitzpatrick_key(value)))));
        let hair = std::iter::once(None)
            .chain(HairColor::ALL.iter().copied().map(Some))
            .map(|value| (value, SharedString::from(self.t(hair_key(value)))));
        self.care_card(Key::CareProfile, Some(Key::CareProfileHelp))
            .debug_selector(|| "care-profile".to_owned())
            .child(self.label(Key::CareFitzpatrick))
            .child(self.care_choices(
                "care-fitzpatrick",
                fitzpatrick,
                draft.fitzpatrick,
                editable,
                cx,
                |root, value, _| {
                    if let Some(desk) = root.care_desk() {
                        desk.profile.fitzpatrick = value;
                    }
                },
            ))
            .child(self.label(Key::CareHair))
            .child(self.care_choices(
                "care-hair",
                hair,
                draft.hair,
                editable,
                cx,
                |root, value, _| {
                    if let Some(desk) = root.care_desk() {
                        desk.profile.hair = value;
                    }
                },
            ))
            .child(self.label(Key::CareAlerts))
            .child(if editable {
                div().child(draft.alerts.clone())
            } else {
                div().text_sm().child(record.profile.alerts.clone())
            })
            .child(
                div()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(self.t(Key::CareAlertsHelp)),
            )
            .when(editable && changed, |card| {
                card.child(
                    div().child(
                        self.button(
                            "care-save-profile",
                            self.t(Key::CareSaveProfile),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.save_care_profile(None, cx)),
                        )
                        .debug_selector(|| "care-save-profile".to_owned()),
                    ),
                )
            })
    }

    fn care_params(&self, session: &care::IplSession) -> String {
        let mut parts = Vec::new();
        if let Some(filter) = session.filter_nm {
            parts.push(format!("{filter} nm"));
        }
        if let Some(fluence) = session.fluence {
            parts.push(format!("{} J/cm²", self.care_decimal(fluence)));
        }
        if let Some(pulse) = session.pulse_ms {
            parts.push(format!("{} ms", self.care_decimal(pulse)));
        }
        if let Some(shots) = session.shots {
            parts.push(format!(
                "{shots} {}",
                self.t(Key::CareIplShots).to_lowercase()
            ));
        }
        parts.join(" · ")
    }

    fn render_care_ipl(
        &self,
        record: &CareRecord,
        zones: &[care::IplZone],
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        self.care_card(Key::CareIpl, Some(Key::CareIplHelp))
            .debug_selector(|| "care-ipl".to_owned())
            .when(record.editable, |card| {
                card.child(
                    div().child(
                        self.button(
                            "care-ipl-add",
                            self.t(Key::CareIplAdd),
                            Kind::Primary,
                            cx.listener(|root, _, _, cx| root.open_care_ipl(None, None, cx)),
                        )
                        .debug_selector(|| "care-ipl-add".to_owned()),
                    ),
                )
            })
            .when(zones.is_empty(), |card| {
                card.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CareIplEmpty)),
                )
            })
            .children(zones.iter().map(|zone| {
                let frequency = zone.every_weeks.map_or_else(
                    || self.t(Key::CareIplFirstSession).to_owned(),
                    |weeks| {
                        i18n::fill(
                            self.t(Key::CareIplEveryWeeks),
                            &[("weeks", &self.care_decimal(weeks))],
                        )
                    },
                );
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .border_1()
                    .border_color(theme::line_soft())
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(self.t(region_key(zone.region))),
                            )
                            .child(self.care_due_badge(zone.due))
                            .child(div().text_xs().font_weight(FontWeight::MEDIUM).child(
                                i18n::fill(
                                    self.t(Key::CareIplNext),
                                    &[("date", &self.care_date(zone.next_due))],
                                ),
                            )),
                    )
                    .child(div().text_xs().text_color(theme::muted()).child(format!(
                        "{} · {} · {}",
                        i18n::fill(
                            self.t(Key::CareIplSessions),
                            &[("count", &zone.sessions.to_string())]
                        ),
                        frequency,
                        i18n::fill(
                            self.t(Key::CareIplLast),
                            &[("date", &self.care_date(zone.last.performed_on))]
                        ),
                    )))
                    .child(div().text_xs().child(self.care_params(&zone.last)))
            }))
            .when(!record.sessions.is_empty(), |card| {
                card.child(self.label(Key::CareIplHistory))
                    .children(record.sessions.iter().map(|session| {
                        let id = session.id.clone();
                        div()
                            .id(SharedString::from(format!("care-session-{}", session.id)))
                            .debug_selector({
                                let id = session.id.clone();
                                move || format!("care-session-{id}")
                            })
                            .flex()
                            .flex_wrap()
                            .gap_x_3()
                            .px_3()
                            .py_2()
                            .rounded(crate::theme::radius_md())
                            .text_xs()
                            .cursor_pointer()
                            .hover(|s| s.bg(theme::accent_soft()))
                            .on_click(cx.listener(move |root, _, _, cx| {
                                root.open_care_ipl(Some(id.clone()), None, cx)
                            }))
                            .child(
                                div()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(self.care_date(session.performed_on)),
                            )
                            .child(self.t(region_key(session.region)))
                            .child(
                                div()
                                    .text_color(theme::muted())
                                    .child(self.care_params(session)),
                            )
                            .child(
                                div()
                                    .text_color(theme::muted())
                                    .child(self.t(reaction_key(session.reaction))),
                            )
                    }))
            })
    }

    fn render_care_treatments(&self, treatments: &[care::TreatmentSummary]) -> gpui::Div {
        self.care_card(Key::CareTreatments, Some(Key::CareTreatmentsHelp))
            .debug_selector(|| "care-treatments".to_owned())
            .when(treatments.is_empty(), |card| {
                card.child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(self.t(Key::CareTreatmentsEmpty)),
                )
            })
            .children(treatments.iter().map(|treatment| {
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .py_2()
                    .border_b_1()
                    .border_color(theme::line_soft())
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(treatment.name.clone()),
                            )
                            .child(div().text_xs().text_color(theme::muted()).child(i18n::fill(
                                self.t(Key::CareTreatmentVisits),
                                &[
                                    ("count", &treatment.visits.to_string()),
                                    ("first", &self.care_date(treatment.first)),
                                    ("last", &self.care_date(treatment.last)),
                                ],
                            ))),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .when_some(treatment.every_days, |d, days| {
                                d.child(div().text_xs().child(i18n::fill(
                                    self.t(Key::CareEveryDays),
                                    &[("days", &days.to_string())],
                                )))
                            })
                            .when_some(treatment.due, |d, due| {
                                let date = treatment.booked.or(treatment.next_due);
                                d.child(self.care_due_badge(due))
                                    .when_some(date, |d, date| {
                                        d.child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .child(self.care_date(date)),
                                        )
                                    })
                            }),
                    )
            }))
    }

    fn care_editor_footer(
        &self,
        desk: &Desk,
        existing: bool,
        save: Option<(Key, EditorAction)>,
        remove: (Key, Key),
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let editable = desk.editable();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when(desk.confirm_remove, |d| {
                d.child(
                    div()
                        .text_sm()
                        .text_color(theme::conflict_fg())
                        .child(self.t(remove.1)),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_end()
                    .gap_2()
                    .child(
                        self.button(
                            "care-editor-cancel",
                            self.t(if desk.confirm_remove {
                                Key::Cancel
                            } else {
                                Key::Back
                            }),
                            Kind::Ghost,
                            cx.listener(|root, _, _, cx| root.close_client_care(cx)),
                        )
                        .debug_selector(|| "care-editor-cancel".to_owned()),
                    )
                    .when(editable && existing, |d| {
                        d.child(
                            self.button(
                                "care-editor-remove",
                                self.t(remove.0),
                                Kind::Danger,
                                cx.listener(|root, _, _, cx| root.remove_care_item(cx)),
                            )
                            .debug_selector(|| "care-editor-remove".to_owned()),
                        )
                    })
                    .when_some(
                        save.filter(|_| editable && !desk.confirm_remove),
                        |d, (key, save)| {
                            d.child(
                                self.button(
                                    "care-editor-save",
                                    self.t(key),
                                    Kind::Primary,
                                    cx.listener(move |root, _, _, cx| save(root, cx)),
                                )
                                .debug_selector(|| "care-editor-save".to_owned()),
                            )
                        },
                    ),
            )
    }

    fn render_care_mark_editor(
        &self,
        desk: &Desk,
        record: &CareRecord,
        draft: &MarkDraft,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let editable = record.editable;
        let regions = Region::ALL
            .iter()
            .map(|region| (*region, SharedString::from(self.t(region_key(*region)))));
        let kinds = MarkKind::ALL
            .iter()
            .map(|kind| (Some(*kind), SharedString::from(self.t(kind_key(*kind)))));
        self.care_card(
            if draft.id.is_some() {
                Key::CareMarkEdit
            } else {
                Key::CareMarkNew
            },
            None,
        )
        .debug_selector(|| "care-mark-editor".to_owned())
        .child(self.label(Key::CareMarkRegion))
        .child(self.care_choices(
            "care-mark-region",
            regions,
            draft.region,
            editable,
            cx,
            |root, region, cx| {
                if let Some(desk) = root.care_desk() {
                    let centre = Mesh::bundled(desk.body()).region_centre(region);
                    if let Some(Editor::Mark(draft)) = &mut desk.editor {
                        if draft.region != region {
                            draft.region = region;
                            draft.point = centre;
                        }
                        desk.camera = Camera {
                            yaw: facing(centre),
                            ..desk.camera
                        };
                    }
                }
                root.redraw_care_body(None, cx);
            },
        ))
        .child(self.label(Key::CareMarkKind))
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap_2()
                .children(kinds.enumerate().map(|(i, (kind, label))| {
                    let selector = format!("care-mark-kind-{i}");
                    let color = kind.unwrap_or(MarkKind::Other).color();
                    self.chip(
                        SharedString::from(selector.clone()),
                        label,
                        draft.kind == kind,
                        cx.listener(move |root, _, _, cx| {
                            if !editable {
                                return;
                            }
                            if let Some(desk) = root.care_desk()
                                && let Some(Editor::Mark(draft)) = &mut desk.editor
                            {
                                draft.kind = kind;
                                if !draft.avoid_chosen {
                                    draft.avoid = kind.is_some_and(MarkKind::avoid_ipl_by_default);
                                }
                            }
                            root.redraw_care_body(None, cx);
                            cx.notify();
                        }),
                    )
                    .gap_2()
                    .child(Self::care_dot(color))
                    .debug_selector(move || selector.clone())
                })),
        )
        .child(self.label(Key::CareMarkLabel))
        .child(if editable {
            div().child(draft.label.clone())
        } else {
            div()
                .text_sm()
                .child(draft.label.read(cx).text().to_owned())
        })
        .when(editable, |d| {
            d.child(
                div()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(self.t(Key::CareMarkLabelHelp)),
            )
        })
        .child(self.label(Key::CareMarkNote))
        .child(if editable {
            div().child(draft.note.clone())
        } else {
            div().text_sm().child(draft.note.read(cx).text().to_owned())
        })
        .child(
            div()
                .id("care-mark-avoid")
                .debug_selector(|| "care-mark-avoid".to_owned())
                .flex()
                .items_start()
                .gap_2()
                .p_3()
                .rounded(crate::theme::radius_md())
                .border_1()
                .border_color(if draft.avoid {
                    theme::conflict_fg()
                } else {
                    theme::line()
                })
                .when(editable, |d| {
                    d.cursor_pointer().on_click(cx.listener(|root, _, _, cx| {
                        if let Some(desk) = root.care_desk()
                            && let Some(Editor::Mark(draft)) = &mut desk.editor
                        {
                            draft.avoid = !draft.avoid;
                            draft.avoid_chosen = true;
                        }
                        cx.notify();
                    }))
                })
                .child(
                    div()
                        .size(px(16.))
                        .flex_shrink_0()
                        .mt(px(2.))
                        .rounded(crate::theme::radius_sm())
                        .border_1()
                        .border_color(theme::line())
                        .when(draft.avoid, |d| {
                            d.bg(theme::conflict_fg())
                                .border_color(theme::conflict_fg())
                        }),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::MEDIUM)
                                .child(self.t(Key::CareMarkAvoid)),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(theme::muted())
                                .child(self.t(Key::CareMarkAvoidHelp)),
                        ),
                ),
        )
        .child(
            self.care_editor_footer(
                desk,
                draft.id.is_some(),
                draft
                    .kind
                    .map(|_| (Key::CareMarkSave, Root::save_care_mark as EditorAction)),
                (Key::CareMarkRemove, Key::CareMarkRemoveConfirm),
                cx,
            ),
        )
    }

    fn care_text_input(
        &self,
        key: Key,
        field: &Entity<TextField>,
        editable: bool,
        cx: &App,
    ) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap_1()
            .min_w(px(150.))
            .flex_1()
            .child(self.label(key))
            .child(if editable {
                div().child(field.clone())
            } else {
                div().text_sm().child(field.read(cx).text().to_owned())
            })
    }

    fn render_care_ipl_editor(
        &self,
        desk: &Desk,
        record: &CareRecord,
        draft: &IplDraft,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let editable = record.editable;
        let avoid: Vec<&str> = record
            .avoid_marks()
            .filter(|mark| mark.region == draft.region)
            .map(|mark| mark.label.as_str())
            .collect();
        let regions = Region::ALL
            .iter()
            .map(|region| (*region, SharedString::from(self.t(region_key(*region)))));
        let fitzpatrick = std::iter::once(None)
            .chain((1..=6).map(Some))
            .map(|value| (value, SharedString::from(self.t(fitzpatrick_key(value)))));
        let hair = std::iter::once(None)
            .chain(HairColor::ALL.iter().copied().map(Some))
            .map(|value| (value, SharedString::from(self.t(hair_key(value)))));
        let reactions = IplReaction::ALL.iter().map(|reaction| {
            (
                *reaction,
                SharedString::from(self.t(reaction_key(*reaction))),
            )
        });
        let default_weeks = care::ipl_default_interval_weeks(draft.region).to_string();
        self.care_card(
            if draft.id.is_some() {
                Key::CareIplEdit
            } else {
                Key::CareIplNew
            },
            None,
        )
        .debug_selector(|| "care-ipl-editor".to_owned())
        .when(!avoid.is_empty(), |d| {
            d.child(
                div()
                    .debug_selector(|| "care-ipl-avoid".to_owned())
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .bg(theme::conflict_bg())
                    .text_color(theme::conflict_fg())
                    .text_sm()
                    .child(i18n::fill(
                        self.t(Key::CareIplAvoidWarning),
                        &[("labels", &avoid.join(", "))],
                    )),
            )
        })
        .when(draft.fitzpatrick.is_some_and(|f| f >= 5), |d| {
            d.child(
                div()
                    .p_3()
                    .rounded(crate::theme::radius_md())
                    .bg(theme::pending_bg())
                    .text_color(theme::pending_fg())
                    .text_sm()
                    .child(self.t(Key::CareIplDarkSkin)),
            )
        })
        .when(draft.prefilled, |d| {
            d.child(
                div()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(self.t(Key::CareIplPrefilled)),
            )
        })
        .child(self.label(Key::CareIplZone))
        .child(self.care_choices(
            "care-ipl-region",
            regions,
            draft.region,
            editable,
            cx,
            |root, region, cx| root.set_care_ipl_region(region, cx),
        ))
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap_3()
                .child(self.care_text_input(Key::CareIplDate, &draft.date, editable, cx))
                .child(self.care_text_input(Key::CareIplFilter, &draft.filter, editable, cx))
                .child(self.care_text_input(Key::CareIplFluence, &draft.fluence, editable, cx)),
        )
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap_3()
                .child(self.care_text_input(Key::CareIplPulse, &draft.pulse, editable, cx))
                .child(self.care_text_input(Key::CareIplShots, &draft.shots, editable, cx))
                .child(self.care_text_input(
                    Key::CareIplNextWeeks,
                    &draft.next_weeks,
                    editable,
                    cx,
                )),
        )
        .child(div().text_xs().text_color(theme::muted()).child(i18n::fill(
            self.t(Key::CareIplNextWeeksHelp),
            &[("weeks", &default_weeks)],
        )))
        .child(self.label(Key::CareFitzpatrick))
        .child(self.care_choices(
            "care-ipl-fitzpatrick",
            fitzpatrick,
            draft.fitzpatrick,
            editable,
            cx,
            |root, value, _| {
                if let Some(desk) = root.care_desk()
                    && let Some(Editor::Ipl(draft)) = &mut desk.editor
                {
                    draft.fitzpatrick = value;
                }
            },
        ))
        .child(self.label(Key::CareHair))
        .child(self.care_choices(
            "care-ipl-hair",
            hair,
            draft.hair,
            editable,
            cx,
            |root, value, _| {
                if let Some(desk) = root.care_desk()
                    && let Some(Editor::Ipl(draft)) = &mut desk.editor
                {
                    draft.hair = value;
                }
            },
        ))
        .child(self.label(Key::CareIplReaction))
        .child(self.care_choices(
            "care-ipl-reaction",
            reactions,
            draft.reaction,
            editable,
            cx,
            |root, value, _| {
                if let Some(desk) = root.care_desk()
                    && let Some(Editor::Ipl(draft)) = &mut desk.editor
                {
                    draft.reaction = value;
                }
            },
        ))
        .child(self.care_text_input(Key::CareIplNotes, &draft.notes, editable, cx))
        .child(self.care_editor_footer(
            desk,
            draft.id.is_some(),
            Some((Key::CareIplSave, Root::save_care_ipl as EditorAction)),
            (Key::CareIplRemove, Key::CareIplRemoveConfirm),
            cx,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{Modifiers, TestAppContext, VisualTestContext};
    use serde_json::json;

    const ROSA: &str = "01a1d81e-0000-7000-8000-0000000000f1";
    const T0: &str = "2026-03-01T10:00:00.000Z";

    fn change(seq: i64, entity: &str, id: &str, data: serde_json::Value) -> RawChange {
        RawChange {
            seq,
            entity: entity.into(),
            id: id.into(),
            op: "upsert".into(),
            data: Some(data),
        }
    }

    fn open(cx: &mut TestAppContext) -> (Entity<Root>, &mut VisualTestContext, tempfile::TempDir) {
        let (dir, config) = super::super::tests::desk();
        let (root, cx) = cx.add_window_view(|window, cx| Root::new(config, window, cx));
        cx.simulate_resize(gpui::size(px(1280.), px(2600.)));
        root.update(cx, |root, cx| {
            root.svc.stop_sync();
            let store = &mut root.svc.store;
            store.set_meta("client_directory", "allowed").unwrap();
            store.set_meta("care_access", "edit").unwrap();
            store
                .apply_page(
                    &[
                        change(100, "client", ROSA, json!({"id": ROSA, "name": "Rosa", "phone": null,
                            "email": null, "notes": null, "createdAt": T0, "updatedAt": T0})),
                        change(101, "client_care", ROSA, json!({
                            "clientId": ROSA,
                            "profile": {"bodyType": "female", "fitzpatrick": 3, "hairColor": "dark_brown",
                                "alerts": "Toma anticonceptivos", "updatedAt": T0},
                            "marks": [{"id": "m1", "region": "upper_back", "x": 0.0, "y": 1.25, "z": -0.12,
                                "kind": "mole", "label": "Lunar en relieve", "note": "", "avoidIpl": true,
                                "createdAt": T0, "updatedAt": T0}],
                            "sessions": [{"id": "s1", "appointmentId": null, "performedOn": "2026-02-01",
                                "region": "underarm_left", "fitzpatrick": 3, "hairColor": "dark_brown",
                                "filterNm": 640, "fluence": 11.5, "pulseMs": 15.0, "shots": 90,
                                "reaction": "none", "nextWeeks": null, "notes": "",
                                "createdAt": T0, "updatedAt": T0}],
                        })),
                    ],
                    101,
                )
                .unwrap();
            root.open_directory(cx);
            root.open_client_care((ROSA.into(), "Rosa".into()), cx);
        });
        cx.run_until_parked();
        (root, cx, dir)
    }

    #[gpui::test]
    async fn a_note_pinned_on_the_body_is_saved_offline_with_its_area(cx: &mut TestAppContext) {
        let (root, cx, _dir) = open(cx);
        assert!(cx.debug_bounds("care-precautions").is_some());
        assert!(cx.debug_bounds("care-recommendations").is_some());
        root.update(cx, |root, _| {
            let Overlay::Directory(directory) = &root.overlay else {
                panic!("directory closed");
            };
            let desk = directory.care.as_ref().unwrap();
            assert!(desk.image.is_some());
            assert_eq!(desk.record.as_ref().unwrap().marks.len(), 1);
        });

        // Dragging turns the body; it is not a click.
        let body = cx.debug_bounds("care-body").unwrap();
        let start = body.center();
        cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(
            gpui::point(start.x + px(120.), start.y),
            MouseButton::Left,
            Modifiers::default(),
        );
        cx.simulate_mouse_up(
            gpui::point(start.x + px(120.), start.y),
            MouseButton::Left,
            Modifiers::default(),
        );
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let Overlay::Directory(directory) = &root.overlay else {
                panic!("directory closed");
            };
            let desk = directory.care.as_ref().unwrap();
            assert!(desk.camera.yaw > 1.0, "yaw {}", desk.camera.yaw);
            assert!(desk.editor.is_none());
        });
        let front = cx.debug_bounds("care-view-front").unwrap();
        cx.simulate_click(front.center(), Modifiers::default());
        cx.run_until_parked();

        let add = cx.debug_bounds("care-add-mark").unwrap();
        cx.simulate_click(add.center(), Modifiers::default());
        cx.run_until_parked();
        // The belly, seen from the front.
        let body = cx.debug_bounds("care-body").unwrap();
        cx.simulate_click(
            gpui::point(body.center().x, body.origin.y + body.size.height * 0.42),
            Modifiers::default(),
        );
        cx.run_until_parked();
        assert!(cx.debug_bounds("care-mark-editor").is_some());
        assert!(
            cx.debug_bounds("care-editor-save").is_none(),
            "a type is required"
        );
        let tattoo = cx.debug_bounds("care-mark-kind-0").unwrap();
        cx.simulate_click(tattoo.center(), Modifiers::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            let Some(Editor::Mark(draft)) = root.care_desk().unwrap().editor.as_ref() else {
                panic!("no note editor");
            };
            assert!(draft.avoid, "tattoos are avoided with IPL by default");
            let label = draft.label.clone();
            label.update(cx, |field, cx| field.set_text("Rosa", cx));
        });
        let save = cx.debug_bounds("care-editor-save").unwrap();
        cx.simulate_click(save.center(), Modifiers::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let jobs = root.svc.store.outbox(10).unwrap();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].kind, "care.mark_save");
            assert_eq!(jobs[0].payload["clientId"], ROSA);
            assert_eq!(jobs[0].payload["kind"], "tattoo");
            assert_eq!(jobs[0].payload["label"], "Rosa");
            assert_eq!(jobs[0].payload["avoidIpl"], true);
            let region = jobs[0].payload["region"].as_str().unwrap().to_owned();
            assert!(["abdomen", "chest"].contains(&region.as_str()), "{region}");
            let desk = root.care_desk().unwrap();
            assert!(desk.editor.is_none());
            assert_eq!(desk.record.as_ref().unwrap().marks.len(), 2);
            assert_eq!(desk.record.as_ref().unwrap().pending, 1);
        });
        assert!(cx.debug_bounds("care-pending").is_some());
    }

    #[gpui::test]
    async fn an_ipl_session_starts_from_the_area_settings_and_reads_decimal_commas(
        cx: &mut TestAppContext,
    ) {
        let (root, cx, _dir) = open(cx);
        let add = cx.debug_bounds("care-ipl-add").unwrap();
        cx.simulate_click(add.center(), Modifiers::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("care-ipl-editor").is_some());
        root.update(cx, |root, cx| {
            let Some(Editor::Ipl(draft)) = root.care_desk().unwrap().editor.as_ref() else {
                panic!("no IPL editor");
            };
            assert_eq!(draft.region, Region::UnderarmLeft);
            assert!(draft.prefilled);
            assert_eq!(draft.fluence.read(cx).text(), "11.5");
            assert_eq!(draft.filter.read(cx).text(), "640");
            let (fluence, shots) = (draft.fluence.clone(), draft.shots.clone());
            fluence.update(cx, |field, cx| field.set_text("12,5", cx));
            shots.update(cx, |field, cx| field.set_text("abc", cx));
        });
        let save = cx.debug_bounds("care-editor-save").unwrap();
        cx.simulate_click(save.center(), Modifiers::default());
        cx.run_until_parked();
        root.update(cx, |root, cx| {
            assert_eq!(root.svc.store.outbox_len().unwrap(), 0);
            let desk = root.care_desk().unwrap();
            assert!(desk.error.as_ref().unwrap().starts_with("Shots"));
            let Some(Editor::Ipl(draft)) = desk.editor.as_ref() else {
                panic!("no IPL editor");
            };
            let shots = draft.shots.clone();
            shots.update(cx, |field, cx| field.set_text("120", cx));
        });
        let save = cx.debug_bounds("care-editor-save").unwrap();
        cx.simulate_click(save.center(), Modifiers::default());
        cx.run_until_parked();
        root.update(cx, |root, _| {
            let jobs = root.svc.store.outbox(10).unwrap();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].kind, "care.ipl_save");
            assert_eq!(jobs[0].payload["fluence"], 12.5);
            assert_eq!(jobs[0].payload["shots"], 120);
            assert_eq!(jobs[0].payload["filterNm"], 640);
            assert_eq!(jobs[0].payload["region"], "underarm_left");
        });
    }

    #[gpui::test]
    async fn read_only_accounts_see_the_record_without_edit_controls(cx: &mut TestAppContext) {
        let (root, cx, _dir) = open(cx);
        root.update(cx, |root, cx| {
            root.svc.store.set_meta("care_access", "read").unwrap();
            root.refresh_client_care(false, cx);
        });
        cx.run_until_parked();
        assert!(cx.debug_bounds("care-add-mark").is_none());
        assert!(cx.debug_bounds("care-ipl-add").is_none());
        let mark = cx.debug_bounds("care-mark-m1").unwrap();
        cx.simulate_click(mark.center(), Modifiers::default());
        cx.run_until_parked();
        assert!(cx.debug_bounds("care-mark-editor").is_some());
        assert!(cx.debug_bounds("care-editor-save").is_none());
        assert!(cx.debug_bounds("care-editor-remove").is_none());
        root.update(cx, |root, _| {
            // Selecting the note turns the body to show it from behind.
            let yaw = root.care_desk().unwrap().camera.yaw;
            assert!((yaw - std::f32::consts::PI).abs() < 0.3, "yaw {yaw}");
        });
    }

    #[test]
    fn desk_dates_read_spanish_and_iso_forms() {
        let day = NaiveDate::from_ymd_opt(2026, 3, 20).unwrap();
        assert_eq!(parse_date("20/03/2026"), Some(day));
        assert_eq!(parse_date(" 2026-03-20 "), Some(day));
        assert_eq!(parse_date("32/03/2026"), None);
    }

    #[test]
    fn a_point_is_faced_from_its_own_side() {
        use std::f32::consts::{FRAC_PI_2, PI};
        assert!(facing(Vec3::new(0., 1., 0.2)).abs() < 1e-5);
        assert!((facing(Vec3::new(0., 1., -0.2)) - PI).abs() < 1e-5);
        assert!((facing(Vec3::new(0.3, 1., 0.)) - FRAC_PI_2).abs() < 1e-5);
    }
}
