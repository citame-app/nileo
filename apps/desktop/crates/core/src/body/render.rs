//! Software rendering and picking of a body mesh, for the desktop skin map.
//!
//! The view is orthographic: the body turns around its vertical axis (`yaw`, a full 360°) and
//! tilts a little (`pitch`). Lighting is computed per vertex and interpolated; the image is
//! rendered at twice the size and averaged down for smooth edges. Pins are drawn on top, faded
//! when the point is on the hidden side of the body.

use std::ops::{Add, Sub};

use super::{Mesh, Vec3};

const SUPERSAMPLE: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Camera {
    /// Radians; 0 shows the front, π the back.
    pub yaw: f32,
    /// Radians, positive looks from above. Clamped to ±0.6.
    pub pitch: f32,
    /// 1 fits the whole body; up to 4.
    pub zoom: f32,
    /// Where the view is centred, in model space (moves with zoom to inspect an area).
    pub focus: Option<Vec3>,
}

impl Default for Camera {
    fn default() -> Self {
        Self {
            yaw: 0.0,
            pitch: 0.0,
            zoom: 1.0,
            focus: None,
        }
    }
}

impl Camera {
    pub fn turned(mut self, dx: f32, dy: f32) -> Self {
        self.yaw = (self.yaw + dx).rem_euclid(std::f32::consts::TAU);
        self.pitch = (self.pitch + dy).clamp(-0.6, 0.6);
        self
    }

    pub fn zoomed(mut self, factor: f32) -> Self {
        self.zoom = (self.zoom * factor).clamp(1.0, 4.0);
        if self.zoom <= 1.0 {
            self.focus = None;
        }
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pin {
    pub point: Vec3,
    pub color: [u8; 3],
    pub selected: bool,
}

/// Colours of one render (light or dark theme).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Palette {
    pub skin: [u8; 3],
    pub highlight: [u8; 3],
    pub outline: [u8; 3],
}

impl Palette {
    pub const LIGHT: Palette = Palette {
        skin: [236, 218, 206],
        highlight: [176, 92, 122],
        outline: [255, 255, 255],
    };
    pub const DARK: Palette = Palette {
        skin: [196, 176, 166],
        highlight: [222, 132, 164],
        outline: [30, 26, 30],
    };
}

/// An RGBA image, not premultiplied; transparent where there is no body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

impl Frame {
    /// The image as a 32-bit BMP (BGRA, top-down), quick to encode for every rotation step.
    pub fn to_bmp(&self) -> Vec<u8> {
        let pixels = self.width * self.height * 4;
        let header = 14 + 108;
        let mut out = Vec::with_capacity(header + pixels);
        out.extend_from_slice(b"BM");
        out.extend_from_slice(&((header + pixels) as u32).to_le_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&(header as u32).to_le_bytes());
        // BITMAPV4HEADER with explicit channel masks so the alpha channel is kept.
        out.extend_from_slice(&108u32.to_le_bytes());
        out.extend_from_slice(&(self.width as i32).to_le_bytes());
        out.extend_from_slice(&(-(self.height as i32)).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&32u16.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes()); // BI_BITFIELDS
        out.extend_from_slice(&(pixels as u32).to_le_bytes());
        out.extend_from_slice(&2835i32.to_le_bytes());
        out.extend_from_slice(&2835i32.to_le_bytes());
        out.extend_from_slice(&[0; 8]);
        for mask in [0x00ff_0000u32, 0x0000_ff00, 0x0000_00ff, 0xff00_0000] {
            out.extend_from_slice(&mask.to_le_bytes());
        }
        out.extend_from_slice(b"BGRs");
        out.extend_from_slice(&[0; 48]);
        for p in self.rgba.as_chunks::<4>().0 {
            out.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
        out
    }
}

/// Model space to view space and screen for one camera and viewport.
#[derive(Debug, Clone, Copy)]
struct View {
    centre: Vec3,
    sin_yaw: f32,
    cos_yaw: f32,
    sin_pitch: f32,
    cos_pitch: f32,
    scale: f32,
    width: f32,
    height: f32,
}

impl View {
    fn new(mesh: &Mesh, camera: &Camera, width: usize, height: usize) -> Self {
        let body_centre = mesh.min.add(mesh.max).scale(0.5);
        let centre = camera.focus.unwrap_or(body_centre);
        let extent = mesh.max.sub(mesh.min);
        // Fit the height (and the arm span) with a margin.
        let fit =
            (height as f32 / (extent.y * 1.06)).min(width as f32 / (extent.x.max(extent.z) * 1.25));
        Self {
            centre,
            sin_yaw: camera.yaw.sin(),
            cos_yaw: camera.yaw.cos(),
            sin_pitch: camera.pitch.sin(),
            cos_pitch: camera.pitch.cos(),
            scale: fit * camera.zoom.clamp(1.0, 4.0),
            width: width as f32,
            height: height as f32,
        }
    }

    fn rotate(&self, v: Vec3) -> Vec3 {
        // Turn the body by -yaw around y (so a positive yaw shows its left side), then tilt.
        let x = v.x * self.cos_yaw - v.z * self.sin_yaw;
        let z = v.x * self.sin_yaw + v.z * self.cos_yaw;
        let y = v.y * self.cos_pitch - z * self.sin_pitch;
        let z = v.y * self.sin_pitch + z * self.cos_pitch;
        Vec3::new(x, y, z)
    }

    /// Screen x, screen y and depth (larger is nearer the viewer).
    fn project(&self, p: Vec3) -> (f32, f32, f32) {
        let v = self.rotate(p.sub(self.centre));
        (
            self.width / 2.0 + v.x * self.scale,
            self.height / 2.0 - v.y * self.scale,
            v.z,
        )
    }
}

fn shade(normal: Vec3, base: [u8; 3]) -> [f32; 3] {
    let key = Vec3::new(-0.45, 0.55, 0.7).normalized();
    let fill = Vec3::new(0.6, 0.1, 0.5).normalized();
    let diffuse = normal.dot(key).max(0.0) * 0.58 + normal.dot(fill).max(0.0) * 0.18;
    // Soft sky/ground ambient and a gentle rim so the silhouette reads on any background.
    let ambient = 0.36 + 0.08 * normal.y;
    let rim = (1.0 - normal.z.max(0.0)).powi(3) * 0.12;
    let light = ambient + diffuse + rim;
    [
        (f32::from(base[0]) * light).min(255.0),
        (f32::from(base[1]) * light).min(255.0),
        (f32::from(base[2]) * light).min(255.0),
    ]
}

/// Draws `mesh` for `camera` into a `width × height` image.
pub fn render(
    mesh: &Mesh,
    camera: &Camera,
    width: usize,
    height: usize,
    palette: Palette,
    highlighted: &dyn Fn(u8) -> bool,
    pins: &[Pin],
) -> Frame {
    render_scaled(mesh, camera, width, height, 1.0, palette, highlighted, pins)
}

/// [`render`] for a screen with `scale` pixels per point: pins keep their size on screen.
#[allow(clippy::too_many_arguments)]
pub fn render_scaled(
    mesh: &Mesh,
    camera: &Camera,
    width: usize,
    height: usize,
    scale: f32,
    palette: Palette,
    highlighted: &dyn Fn(u8) -> bool,
    pins: &[Pin],
) -> Frame {
    let (sw, sh) = (width * SUPERSAMPLE, height * SUPERSAMPLE);
    let view = View::new(mesh, camera, sw, sh);
    let mut depth = vec![f32::MIN; sw * sh];
    let mut colour = vec![[0f32; 3]; sw * sh];

    let projected: Vec<(f32, f32, f32)> = mesh.positions.iter().map(|p| view.project(*p)).collect();
    let lit: Vec<[f32; 3]> = mesh
        .normals
        .iter()
        .zip(&mesh.regions)
        .map(|(n, region)| {
            let base = if highlighted(*region) {
                let mix = |a: u8, b: u8| ((u16::from(a) * 55 + u16::from(b) * 45) / 100) as u8;
                [
                    mix(palette.skin[0], palette.highlight[0]),
                    mix(palette.skin[1], palette.highlight[1]),
                    mix(palette.skin[2], palette.highlight[2]),
                ]
            } else {
                palette.skin
            };
            shade(view.rotate(*n), base)
        })
        .collect();

    for [a, b, c] in &mesh.triangles {
        let (pa, pb, pc) = (
            projected[*a as usize],
            projected[*b as usize],
            projected[*c as usize],
        );
        // Screen y points down, so a front face (counter-clockwise in model space) has a
        // negative signed area here.
        let area = (pb.0 - pa.0) * (pc.1 - pa.1) - (pb.1 - pa.1) * (pc.0 - pa.0);
        if area >= 0.0 {
            continue;
        }
        let min_x = pa.0.min(pb.0).min(pc.0).floor().max(0.0) as usize;
        let max_x = (pa.0.max(pb.0).max(pc.0).ceil() as usize).min(sw.saturating_sub(1));
        let min_y = pa.1.min(pb.1).min(pc.1).floor().max(0.0) as usize;
        let max_y = (pa.1.max(pb.1).max(pc.1).ceil() as usize).min(sh.saturating_sub(1));
        if min_x > max_x || min_y > max_y {
            continue;
        }
        let (ca, cb, cc) = (lit[*a as usize], lit[*b as usize], lit[*c as usize]);
        for y in min_y..=max_y {
            let py = y as f32 + 0.5;
            for x in min_x..=max_x {
                let px = x as f32 + 0.5;
                let w0 = ((pb.0 - px) * (pc.1 - py) - (pb.1 - py) * (pc.0 - px)) / area;
                let w1 = ((pc.0 - px) * (pa.1 - py) - (pc.1 - py) * (pa.0 - px)) / area;
                let w2 = 1.0 - w0 - w1;
                if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                    continue;
                }
                let z = w0 * pa.2 + w1 * pb.2 + w2 * pc.2;
                let i = y * sw + x;
                if z > depth[i] {
                    depth[i] = z;
                    colour[i] = [
                        w0 * ca[0] + w1 * cb[0] + w2 * cc[0],
                        w0 * ca[1] + w1 * cb[1] + w2 * cc[1],
                        w0 * ca[2] + w1 * cb[2] + w2 * cc[2],
                    ];
                }
            }
        }
    }

    // Average each block of samples; coverage becomes alpha for smooth edges.
    let mut rgba = vec![0u8; width * height * 4];
    let samples = (SUPERSAMPLE * SUPERSAMPLE) as f32;
    for y in 0..height {
        for x in 0..width {
            let mut sum = [0f32; 3];
            let mut covered = 0f32;
            for dy in 0..SUPERSAMPLE {
                for dx in 0..SUPERSAMPLE {
                    let i = (y * SUPERSAMPLE + dy) * sw + x * SUPERSAMPLE + dx;
                    if depth[i] > f32::MIN {
                        covered += 1.0;
                        for (s, c) in sum.iter_mut().zip(colour[i]) {
                            *s += c;
                        }
                    }
                }
            }
            if covered > 0.0 {
                let o = (y * width + x) * 4;
                for k in 0..3 {
                    rgba[o + k] = (sum[k] / covered).round() as u8;
                }
                rgba[o + 3] = (covered / samples * 255.0).round() as u8;
            }
        }
    }

    let mut frame = Frame {
        width,
        height,
        rgba,
    };
    let half = View::new(mesh, camera, width, height);
    // Hidden pins first so visible ones are drawn over them.
    let mut placed: Vec<(f32, f32, bool, &Pin)> = pins
        .iter()
        .map(|pin| {
            let (sx, sy, z) = view.project(pin.point);
            let (x, y) = (sx as isize, sy as isize);
            let visible = x >= 0
                && y >= 0
                && (x as usize) < sw
                && (y as usize) < sh
                && z >= depth[y as usize * sw + x as usize] - 0.02;
            let (hx, hy, _) = half.project(pin.point);
            (hx, hy, visible, pin)
        })
        .collect();
    placed.sort_by_key(|(_, _, visible, pin)| (*visible, pin.selected));
    for (x, y, visible, pin) in placed {
        draw_pin(
            &mut frame,
            x,
            y,
            pin,
            visible,
            palette.outline,
            scale.max(0.5),
        );
    }
    frame
}

fn draw_pin(
    frame: &mut Frame,
    cx: f32,
    cy: f32,
    pin: &Pin,
    visible: bool,
    outline: [u8; 3],
    scale: f32,
) {
    let radius = if pin.selected { 8.5 } else { 6.5 } * scale;
    let border = 2.0 * scale;
    let opacity = if visible { 1.0 } else { 0.35 };
    let reach = (radius + border + 1.0) as isize;
    for dy in -reach..=reach {
        for dx in -reach..=reach {
            let (x, y) = (cx as isize + dx, cy as isize + dy);
            if x < 0 || y < 0 || x as usize >= frame.width || y as usize >= frame.height {
                continue;
            }
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let (colour, coverage) = if d <= radius {
                (pin.color, (radius + 0.5 - d).clamp(0.0, 1.0))
            } else if d <= radius + border {
                (outline, (radius + border + 0.5 - d).clamp(0.0, 1.0))
            } else {
                continue;
            };
            let alpha = coverage * opacity;
            let o = (y as usize * frame.width + x as usize) * 4;
            let under = f32::from(frame.rgba[o + 3]) / 255.0;
            let out_alpha = alpha + under * (1.0 - alpha);
            if out_alpha <= 0.0 {
                continue;
            }
            for (k, channel) in colour.iter().enumerate() {
                let blended = (f32::from(*channel) * alpha
                    + f32::from(frame.rgba[o + k]) * under * (1.0 - alpha))
                    / out_alpha;
                frame.rgba[o + k] = blended.round() as u8;
            }
            frame.rgba[o + 3] = (out_alpha * 255.0).round() as u8;
        }
    }
}

/// The surface point under a pixel of a `width × height` view, if the body is there.
pub fn pick(
    mesh: &Mesh,
    camera: &Camera,
    width: usize,
    height: usize,
    x: f32,
    y: f32,
) -> Option<Vec3> {
    let view = View::new(mesh, camera, width, height);
    let projected: Vec<(f32, f32, f32)> = mesh.positions.iter().map(|p| view.project(*p)).collect();
    let mut best: Option<(f32, Vec3)> = None;
    for [a, b, c] in &mesh.triangles {
        let (pa, pb, pc) = (
            projected[*a as usize],
            projected[*b as usize],
            projected[*c as usize],
        );
        let area = (pb.0 - pa.0) * (pc.1 - pa.1) - (pb.1 - pa.1) * (pc.0 - pa.0);
        if area >= 0.0
            || x < pa.0.min(pb.0).min(pc.0)
            || x > pa.0.max(pb.0).max(pc.0)
            || y < pa.1.min(pb.1).min(pc.1)
            || y > pa.1.max(pb.1).max(pc.1)
        {
            continue;
        }
        let w0 = ((pb.0 - x) * (pc.1 - y) - (pb.1 - y) * (pc.0 - x)) / area;
        let w1 = ((pc.0 - x) * (pa.1 - y) - (pc.1 - y) * (pa.0 - x)) / area;
        let w2 = 1.0 - w0 - w1;
        if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
            continue;
        }
        let z = w0 * pa.2 + w1 * pb.2 + w2 * pc.2;
        if best.is_none_or(|(nearest, _)| z > nearest) {
            let point = mesh.positions[*a as usize]
                .scale(w0)
                .add(mesh.positions[*b as usize].scale(w1))
                .add(mesh.positions[*c as usize].scale(w2));
            best = Some((z, point));
        }
    }
    best.map(|(_, point)| point)
}

/// Where a model-space point appears in a `width × height` view.
pub fn screen_position(
    mesh: &Mesh,
    camera: &Camera,
    width: usize,
    height: usize,
    point: Vec3,
) -> (f32, f32) {
    let (x, y, _) = View::new(mesh, camera, width, height).project(point);
    (x, y)
}

#[cfg(test)]
mod tests {
    use super::super::{BodyType, Region};
    use super::*;

    fn coverage(frame: &Frame) -> usize {
        frame
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[3] > 0)
            .count()
    }

    #[test]
    fn the_body_fills_the_view_and_turns_all_the_way_round() {
        let mesh = Mesh::bundled(BodyType::Female);
        let front = render(
            mesh,
            &Camera::default(),
            200,
            320,
            Palette::LIGHT,
            &|_| false,
            &[],
        );
        let side = render(
            mesh,
            &Camera::default().turned(std::f32::consts::FRAC_PI_2, 0.0),
            200,
            320,
            Palette::LIGHT,
            &|_| false,
            &[],
        );
        let covered = coverage(&front);
        assert!(covered > 200 * 320 / 10, "the body is visible");
        assert!(
            coverage(&side) < covered,
            "a profile is narrower than the front"
        );
        let around = Camera::default().turned(std::f32::consts::TAU, 0.0);
        assert!(around.yaw.abs() < 1e-4 || (around.yaw - std::f32::consts::TAU).abs() < 1e-4);
    }

    #[test]
    fn frames_encode_as_bitmaps_with_transparency() {
        let frame = Frame {
            width: 2,
            height: 1,
            rgba: vec![10, 20, 30, 255, 0, 0, 0, 0],
        };
        let image = image::load_from_memory_with_format(&frame.to_bmp(), image::ImageFormat::Bmp)
            .unwrap()
            .to_rgba8();
        assert_eq!(image.dimensions(), (2, 1));
        assert_eq!(image.get_pixel(0, 0).0, [10, 20, 30, 255]);
        assert_eq!(image.get_pixel(1, 0).0[3], 0);
    }

    #[test]
    fn a_click_finds_the_front_or_back_of_the_body() {
        let mesh = Mesh::bundled(BodyType::Female);
        let (w, h) = (300, 480);
        let belly = Vec3::new(0.0, 1.05, 0.0);
        let (x, y) = screen_position(mesh, &Camera::default(), w, h, belly);
        let front = pick(mesh, &Camera::default(), w, h, x, y).unwrap();
        assert_eq!(mesh.region_at(front), Region::Abdomen);
        let back_camera = Camera::default().turned(std::f32::consts::PI, 0.0);
        let (x, y) = screen_position(mesh, &back_camera, w, h, belly);
        let back = pick(mesh, &back_camera, w, h, x, y).unwrap();
        assert_eq!(mesh.region_at(back), Region::LowerBack);
        assert!(pick(mesh, &Camera::default(), w, h, 2.0, 2.0).is_none());
    }

    #[test]
    fn hidden_pins_fade_and_highlighted_regions_are_tinted() {
        let mesh = Mesh::bundled(BodyType::Female);
        let back_mole = Vec3::new(0.0, 1.25, -0.12);
        let (snapped, _) = mesh.snap(back_mole);
        let pin = Pin {
            point: snapped,
            color: [20, 120, 200],
            selected: false,
        };
        let camera = Camera::default();
        let (x, y) = screen_position(mesh, &camera, 200, 320, snapped);
        let front = render(mesh, &camera, 200, 320, Palette::LIGHT, &|_| false, &[pin]);
        let bare = render(mesh, &camera, 200, 320, Palette::LIGHT, &|_| false, &[]);
        let o = (y as usize * 200 + x as usize) * 4;
        // Seen from the front, the back mole shows faintly through: the skin turns bluer, but
        // the pin colour is not drawn at full strength.
        let red = |frame: &Frame| i32::from(frame.rgba[o]);
        assert!(red(&front) < red(&bare) - 40, "the hidden pin is not shown");
        assert!(
            red(&front) > 20 + 40,
            "the hidden pin is drawn as if visible"
        );
        let back = Camera::default().turned(std::f32::consts::PI, 0.0);
        let (x, y) = screen_position(mesh, &back, 200, 320, snapped);
        let behind = render(mesh, &back, 200, 320, Palette::LIGHT, &|_| false, &[pin]);
        let o = (y as usize * 200 + x as usize) * 4;
        assert_eq!(&behind.rgba[o..o + 3], &[20, 120, 200]);

        let plain = render(mesh, &camera, 200, 320, Palette::LIGHT, &|_| false, &[]);
        let tinted = render(
            mesh,
            &camera,
            200,
            320,
            Palette::LIGHT,
            &|region| region == Region::Abdomen.id(),
            &[],
        );
        assert_ne!(plain, tinted);
    }
}
