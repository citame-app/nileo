//! Procedural stylised mannequins. The body is an implicit surface: ellipsoids and round cones
//! shaped like a fashion mannequin, blended with smooth unions so joints read as one skin. Each
//! limb blends with the trunk but not with the other limbs, so legs and arms keep a clean crease
//! where they touch. The surface is polygonised with surface nets, every vertex is projected back
//! onto it and tagged with its [`Region`].
//!
//! Deterministic (only `+ − × ÷ √`, no platform maths), so the desktop builds the same body the
//! web app loads from `apps/web/public/models/` (see `examples/export_body.rs`).

use std::ops::{Add, Sub};

use super::{BodyType, Mesh, Region, Vec3};

/// Grid spacing in metres: fine enough for fingers and the nose, coarse enough to stay within
/// the asset's 16-bit vertex indices.
const CELL: f32 = 0.0068;
const BLOCK: usize = 8;

const fn v(x: f32, y: f32, z: f32) -> Vec3 {
    Vec3::new(x, y, z)
}

fn mul(a: Vec3, b: Vec3) -> Vec3 {
    v(a.x * b.x, a.y * b.y, a.z * b.z)
}

/// Polynomial smooth minimum: blends `a` and `b` over a distance `k`.
fn smin(a: f32, b: f32, k: f32) -> f32 {
    let h = (k - (a - b).abs()).max(0.0) / k;
    a.min(b) - h * h * k * 0.25
}

fn sgn(x: f32) -> f32 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        0.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Part {
    Head,
    Ear,
    Neck,
    Trunk,
    Shoulder,
    UpperArm,
    Forearm,
    Hand,
    Leg,
    Foot,
}

#[derive(Debug, Clone, Copy)]
enum Solid {
    Ellipsoid { centre: Vec3, radii: Vec3 },
    RoundCone { a: Vec3, b: Vec3, ra: f32, rb: f32 },
}

#[derive(Debug, Clone, Copy)]
struct Prim {
    solid: Solid,
    /// Smooth-union distance with what came before it in its group.
    blend: f32,
    part: Part,
}

impl Prim {
    fn distance(&self, p: Vec3) -> f32 {
        match self.solid {
            Solid::Ellipsoid { centre, radii } => {
                let q = p.sub(centre);
                let k0 = v(q.x / radii.x, q.y / radii.y, q.z / radii.z).length();
                let k1 = v(
                    q.x / (radii.x * radii.x),
                    q.y / (radii.y * radii.y),
                    q.z / (radii.z * radii.z),
                )
                .length();
                if k1 == 0.0 {
                    -radii.x.min(radii.y).min(radii.z)
                } else {
                    k0 * (k0 - 1.0) / k1
                }
            }
            // Exact distance to the hull of two spheres (Inigo Quilez).
            Solid::RoundCone { a, b, ra, rb } => {
                let ba = b.sub(a);
                let l2 = ba.dot(ba);
                let rr = ra - rb;
                let a2 = l2 - rr * rr;
                let il2 = 1.0 / l2;
                let pa = p.sub(a);
                let y = pa.dot(ba);
                let z = y - l2;
                let side = pa.scale(l2).sub(ba.scale(y));
                let x2 = side.dot(side);
                let y2 = y * y * l2;
                let z2 = z * z * l2;
                let k = sgn(rr) * rr * rr * x2;
                if sgn(z) * a2 * z2 > k {
                    (x2 + z2).sqrt() * il2 - rb
                } else if sgn(y) * a2 * y2 < k {
                    (x2 + y2).sqrt() * il2 - ra
                } else {
                    ((x2 * a2 * il2).sqrt() + y * rr) * il2 - ra
                }
            }
        }
    }

    /// A value never above [`Prim::distance`], cheap enough to skip far primitives.
    fn lower_bound(&self, p: Vec3) -> f32 {
        match self.solid {
            Solid::Ellipsoid { centre, radii } => {
                let (small, large) = (
                    radii.x.min(radii.y).min(radii.z),
                    radii.x.max(radii.y).max(radii.z),
                );
                let d = p.sub(centre).length();
                if d <= large {
                    f32::MIN
                } else {
                    small / large * (d - large)
                }
            }
            Solid::RoundCone { a, b, ra, rb } => {
                let ba = b.sub(a);
                let t = (p.sub(a).dot(ba) / ba.dot(ba)).clamp(0.0, 1.0);
                p.sub(a.add(ba.scale(t))).length() - ra.max(rb)
            }
        }
    }
}

/// Primitives blended smoothly among themselves; a limb then joins the trunk with `join`.
struct Group {
    prims: Vec<Prim>,
    join: f32,
    centre: Vec3,
    reach: f32,
    left: bool,
}

impl Group {
    fn new(prims: Vec<Prim>, join: f32, left: bool) -> Self {
        let mut lo = v(f32::MAX, f32::MAX, f32::MAX);
        let mut hi = v(f32::MIN, f32::MIN, f32::MIN);
        for prim in &prims {
            let (a, b) = match prim.solid {
                Solid::Ellipsoid { centre, radii } => (centre.sub(radii), centre.add(radii)),
                Solid::RoundCone { a, b, ra, rb } => {
                    let r = ra.max(rb);
                    let r = v(r, r, r);
                    let lo = v(a.x.min(b.x), a.y.min(b.y), a.z.min(b.z));
                    let hi = v(a.x.max(b.x), a.y.max(b.y), a.z.max(b.z));
                    (lo.sub(r), hi.add(r))
                }
            };
            lo = v(lo.x.min(a.x), lo.y.min(a.y), lo.z.min(a.z));
            hi = v(hi.x.max(b.x), hi.y.max(b.y), hi.z.max(b.z));
        }
        let centre = lo.add(hi).scale(0.5);
        let reach = hi.sub(centre).length();
        Self {
            prims,
            join,
            centre,
            reach,
            left,
        }
    }

    fn distance(&self, p: Vec3) -> f32 {
        let mut d = f32::MAX;
        for prim in &self.prims {
            if d != f32::MAX && prim.lower_bound(p) >= d + prim.blend {
                continue;
            }
            let value = prim.distance(p);
            d = if d == f32::MAX {
                value
            } else {
                smin(d, value, prim.blend)
            };
        }
        d
    }
}

/// Proportions of one figure. Vertical positions are written for a 1.68 m figure and scaled.
struct Shape {
    height: f32,
    rib: Vec3,
    waist: Vec3,
    pelvis: Vec3,
    belly: f32,
    breast: f32,
    pec: f32,
    glute: Vec3,
    neck: f32,
    head: f32,
    trap: f32,
    shoulder_x: f32,
    deltoid: Vec3,
    arm: f32,
    hand: f32,
    hip_x: f32,
    thigh: f32,
    hip_flare: Vec3,
    leg: f32,
    foot: f32,
}

const FEMALE: Shape = Shape {
    height: 1.68,
    rib: v(0.116, 0.165, 0.088),
    waist: v(0.106, 0.10, 0.08),
    pelvis: v(0.156, 0.125, 0.098),
    belly: 1.0,
    breast: 0.056,
    pec: 0.0,
    glute: v(0.07, 0.084, 0.056),
    neck: 0.049,
    head: 1.0,
    trap: 0.034,
    shoulder_x: 0.16,
    deltoid: v(0.038, 0.05, 0.04),
    arm: 1.0,
    hand: 1.0,
    hip_x: 0.088,
    thigh: 0.083,
    hip_flare: v(0.056, 0.12, 0.07),
    leg: 1.0,
    foot: 1.0,
};

const MALE: Shape = Shape {
    height: 1.80,
    rib: v(0.136, 0.175, 0.1),
    waist: v(0.124, 0.11, 0.092),
    pelvis: v(0.152, 0.118, 0.098),
    belly: 0.92,
    breast: 0.0,
    pec: 0.062,
    glute: v(0.064, 0.078, 0.05),
    neck: 0.057,
    head: 1.05,
    trap: 0.046,
    shoulder_x: 0.186,
    deltoid: v(0.048, 0.058, 0.048),
    arm: 1.17,
    hand: 1.1,
    hip_x: 0.09,
    thigh: 0.086,
    hip_flare: v(0.066, 0.11, 0.074),
    leg: 1.06,
    foot: 1.12,
};

fn ellipsoid(centre: Vec3, radii: Vec3, blend: f32, part: Part) -> Prim {
    Prim {
        solid: Solid::Ellipsoid { centre, radii },
        blend,
        part,
    }
}

fn cone(a: Vec3, ra: f32, b: Vec3, rb: f32, blend: f32, part: Part) -> Prim {
    Prim {
        solid: Solid::RoundCone { a, b, ra, rb },
        blend,
        part,
    }
}

/// Landmarks used to name regions, in metres.
struct Marks {
    face_top: f32,
    chest: f32,
    groin: f32,
    upper_back: f32,
    lower_back: f32,
    crotch: f32,
    knee: f32,
    elbow: f32,
    hip_x: f32,
    armpits: [Vec3; 2],
}

struct Figure {
    core: Group,
    limbs: Vec<Group>,
    head_centre: Vec3,
    marks: Marks,
}

impl Figure {
    fn new(s: &Shape) -> Self {
        let scale = s.height / 1.68;
        let y = |metres: f32| metres * scale;
        let mut core = vec![
            ellipsoid(
                v(0.0, y(1.2), -0.005),
                mul(s.rib, v(1.0, scale, 1.0)),
                0.0,
                Part::Trunk,
            ),
            ellipsoid(
                v(0.0, y(1.3), -0.018),
                v(s.rib.x * 0.98, 0.07 * scale, s.rib.z * 0.72),
                0.09,
                Part::Trunk,
            ),
            ellipsoid(
                v(0.0, y(1.04), 0.0),
                mul(s.waist, v(1.0, scale, 1.0)),
                0.08,
                Part::Trunk,
            ),
            ellipsoid(
                v(0.0, y(0.905), -0.012),
                mul(s.pelvis, v(1.0, scale, 1.0)),
                0.08,
                Part::Trunk,
            ),
            ellipsoid(
                v(0.0, y(0.97), 0.028),
                v(0.1, 0.075, 0.068).scale(s.belly),
                0.05,
                Part::Trunk,
            ),
        ];
        for side in [1.0f32, -1.0] {
            core.push(cone(
                v(0.0, y(1.395), -0.03),
                s.trap,
                v(side * (s.shoulder_x - 0.03), y(1.325), -0.022),
                s.trap * 0.8,
                0.07,
                Part::Trunk,
            ));
            if s.breast > 0.0 {
                core.push(ellipsoid(
                    v(side * 0.058, y(1.212), 0.05),
                    v(s.breast, s.breast * 0.95, s.breast * 0.92),
                    0.055,
                    Part::Trunk,
                ));
            }
            if s.pec > 0.0 {
                core.push(ellipsoid(
                    v(side * 0.066, y(1.29), 0.045),
                    v(s.pec, s.pec * 0.7, 0.042),
                    0.06,
                    Part::Trunk,
                ));
            }
            core.push(ellipsoid(
                v(side * 0.066, y(0.86), -0.055),
                mul(s.glute, v(1.0, scale, 1.0)),
                0.04,
                Part::Trunk,
            ));
        }
        // Neck and head. Head features are placed from the crown, so they keep the same
        // proportions on both figures.
        let k = s.head;
        let head_centre = v(0.0, s.height - 0.095 * k, 0.0);
        let at = |x: f32, y: f32, z: f32| head_centre.add(v(x, y, z).scale(k));
        core.push(cone(
            v(0.0, y(1.37), -0.018),
            s.neck,
            head_centre.add(v(0.0, -0.085 * k, 0.004)),
            s.neck * 0.9,
            0.035,
            Part::Neck,
        ));
        core.extend([
            ellipsoid(
                head_centre,
                v(0.072, 0.095, 0.09).scale(k),
                0.03,
                Part::Head,
            ),
            ellipsoid(
                at(0.0, -0.07, 0.028),
                v(0.058, 0.062, 0.068).scale(k),
                0.045,
                Part::Head,
            ),
            ellipsoid(
                at(0.0, -0.117, 0.058),
                v(0.022, 0.018, 0.02).scale(k),
                0.02,
                Part::Head,
            ),
            cone(
                at(0.0, -0.022, 0.088),
                0.006 * k,
                at(0.0, -0.058, 0.101),
                0.0105 * k,
                0.015,
                Part::Head,
            ),
        ]);
        for side in [1.0f32, -1.0] {
            core.push(ellipsoid(
                at(side * 0.072, -0.03, -0.006),
                v(0.012, 0.03, 0.019).scale(k),
                0.012,
                Part::Ear,
            ));
        }

        let mut limbs = Vec::new();
        let mut armpits = [v(0.0, 0.0, 0.0); 2];
        let mut elbow_y = 0.0;
        for (i, side) in [1.0f32, -1.0].into_iter().enumerate() {
            let left = side > 0.0;
            // Arm: relaxed, a little away from the body, palms towards the thighs.
            let a = s.arm;
            let shoulder = v(side * s.shoulder_x, y(1.325), -0.012);
            let d1 = v(side * 0.17, -0.985, -0.04).normalized();
            let elbow = shoulder.add(d1.scale(0.28 * scale));
            let d2 = v(side * 0.24, -0.96, 0.1).normalized();
            let wrist = elbow.add(d2.scale(0.24 * scale));
            let d3 = v(side * 0.1, -0.99, 0.06).normalized();
            let hs = s.hand;
            let hand_at = |along: f32, inward: f32, forward: f32| {
                wrist
                    .add(d3.scale(along * hs))
                    .add(v(-side * inward * hs, 0.0, forward * hs))
            };
            elbow_y = elbow.y;
            armpits[i] = v(side * (s.shoulder_x - 0.045), y(1.255), -0.01);
            limbs.push(Group::new(
                vec![
                    ellipsoid(
                        v(side * (s.shoulder_x - 0.006), y(1.318), -0.012),
                        mul(s.deltoid, v(1.0, scale, 1.0)),
                        0.0,
                        Part::Shoulder,
                    ),
                    cone(shoulder, 0.042 * a, elbow, 0.031 * a, 0.05, Part::UpperArm),
                    ellipsoid(
                        shoulder.add(d1.scale(0.12 * scale)),
                        v(0.04 * a, 0.09 * scale, 0.042 * a),
                        0.05,
                        Part::UpperArm,
                    ),
                    cone(elbow, 0.031 * a, wrist, 0.021 * a, 0.012, Part::Forearm),
                    ellipsoid(
                        elbow.add(d2.scale(0.065 * scale)),
                        v(0.035 * a, 0.075 * scale, 0.036 * a),
                        0.045,
                        Part::Forearm,
                    ),
                    ellipsoid(
                        hand_at(0.045, 0.0, 0.0),
                        v(0.016, 0.05, 0.041).scale(hs),
                        0.02,
                        Part::Hand,
                    ),
                    ellipsoid(
                        hand_at(0.115, 0.002, -0.002),
                        v(0.0125, 0.055, 0.036).scale(hs),
                        0.02,
                        Part::Hand,
                    ),
                    cone(
                        hand_at(0.028, 0.006, 0.03),
                        0.0125 * hs,
                        hand_at(0.088, 0.011, 0.05),
                        0.0092 * hs,
                        0.016,
                        Part::Hand,
                    ),
                ],
                0.06,
                left,
            ));

            // Leg, standing straight with the feet a little apart.
            let l = s.leg;
            let hip = v(side * s.hip_x, y(0.87), 0.0);
            let knee = v(side * (s.hip_x - 0.004), y(0.48), 0.012);
            let ankle = v(side * (s.hip_x - 0.008), y(0.085), -0.012);
            let fs = s.foot;
            let foot_at =
                |x: f32, height: f32, z: f32| v(ankle.x + side * x, height, ankle.z + z * fs);
            limbs.push(Group::new(
                vec![
                    cone(hip, s.thigh, knee, 0.049 * l, 0.0, Part::Leg),
                    ellipsoid(
                        v(side * (s.hip_x + 0.02), y(0.8), 0.0),
                        mul(s.hip_flare, v(1.0, scale, 1.0)),
                        0.05,
                        Part::Leg,
                    ),
                    cone(knee, 0.047 * l, ankle, 0.03 * l, 0.012, Part::Leg),
                    ellipsoid(
                        v(side * (s.hip_x - 0.002), y(0.36), -0.018),
                        v(0.045 * l, 0.12 * scale, 0.046 * l),
                        0.04,
                        Part::Leg,
                    ),
                    ellipsoid(
                        foot_at(0.0, 0.045, -0.035),
                        v(0.031 * fs, 0.045, 0.04 * fs),
                        0.025,
                        Part::Foot,
                    ),
                    ellipsoid(
                        foot_at(0.004, 0.036, 0.05),
                        v(0.041 * fs, 0.038, 0.105 * fs),
                        0.03,
                        Part::Foot,
                    ),
                    ellipsoid(
                        foot_at(0.01, 0.022, 0.135),
                        v(0.043 * fs, 0.023, 0.045 * fs),
                        0.02,
                        Part::Foot,
                    ),
                ],
                0.05,
                left,
            ));
        }

        Self {
            core: Group::new(core, 0.0, false),
            limbs,
            head_centre,
            marks: Marks {
                face_top: head_centre.y + 0.012 * k,
                chest: y(1.155),
                groin: y(0.875),
                upper_back: y(1.11),
                lower_back: y(0.935),
                crotch: y(0.8),
                knee: y(0.48) + 0.015,
                elbow: elbow_y,
                hip_x: s.hip_x,
                armpits,
            },
        }
    }

    fn distance(&self, p: Vec3) -> f32 {
        let trunk = self.core.distance(p);
        let mut d = trunk;
        for limb in &self.limbs {
            if p.sub(limb.centre).length() - limb.reach >= trunk + limb.join {
                continue;
            }
            let joined = smin(trunk, limb.distance(p), limb.join);
            d = d.min(joined);
        }
        // Flat soles.
        -smin(-d, p.y, 0.006)
    }

    fn gradient(&self, p: Vec3) -> Vec3 {
        let e = CELL * 0.1;
        let dx = self.distance(p.add(v(e, 0.0, 0.0))) - self.distance(p.sub(v(e, 0.0, 0.0)));
        let dy = self.distance(p.add(v(0.0, e, 0.0))) - self.distance(p.sub(v(0.0, e, 0.0)));
        let dz = self.distance(p.add(v(0.0, 0.0, e))) - self.distance(p.sub(v(0.0, 0.0, e)));
        v(dx, dy, dz).scale(0.5 / e)
    }

    /// The part nearest to `p` and whether it belongs to a left limb.
    fn part(&self, p: Vec3) -> (Part, bool) {
        let mut best = (f32::MAX, Part::Trunk, false);
        for group in std::iter::once(&self.core).chain(&self.limbs) {
            for prim in &group.prims {
                let d = prim.distance(p);
                if d < best.0 {
                    best = (d, prim.part, group.left);
                }
            }
        }
        (best.1, best.2)
    }

    fn region(&self, p: Vec3) -> Region {
        let m = &self.marks;
        let (part, left) = self.part(p);
        let side = |l: Region, r: Region| if left { l } else { r };
        let by_x = |l: Region, r: Region| if p.x > 0.0 { l } else { r };
        if matches!(part, Part::Trunk | Part::Shoulder | Part::UpperArm) {
            for (i, armpit) in m.armpits.iter().enumerate() {
                if p.sub(*armpit).length() < 0.058 {
                    return if i == 0 {
                        Region::UnderarmLeft
                    } else {
                        Region::UnderarmRight
                    };
                }
            }
        }
        match part {
            Part::Ear => Region::Scalp,
            Part::Head => {
                let z = p.z - self.head_centre.z;
                if p.y < m.face_top && z > 0.03 && z > 0.75 * p.x.abs() {
                    Region::Face
                } else {
                    Region::Scalp
                }
            }
            Part::Neck => Region::Neck,
            Part::Shoulder | Part::UpperArm => side(Region::UpperArmLeft, Region::UpperArmRight),
            Part::Forearm => {
                if p.y > m.elbow {
                    side(Region::UpperArmLeft, Region::UpperArmRight)
                } else {
                    side(Region::ForearmLeft, Region::ForearmRight)
                }
            }
            Part::Hand => side(Region::HandLeft, Region::HandRight),
            Part::Foot => side(Region::FootLeft, Region::FootRight),
            Part::Leg | Part::Trunk => {
                let thigh = || {
                    if p.y > m.knee {
                        by_x(Region::ThighLeft, Region::ThighRight)
                    } else {
                        by_x(Region::LowerLegLeft, Region::LowerLegRight)
                    }
                };
                if p.y < m.crotch - 0.03 {
                    thigh()
                } else if p.z > -0.01 {
                    // The groin crease runs from the crotch up and out to the front of the hip.
                    let crease = 0.03 + (p.y - m.crotch) * (m.hip_x + 0.04) / (m.groin - m.crotch);
                    if p.y > m.chest {
                        Region::Chest
                    } else if p.y > m.groin {
                        Region::Abdomen
                    } else if p.x.abs() < crease {
                        Region::Groin
                    } else {
                        thigh()
                    }
                } else if p.y > m.upper_back {
                    Region::UpperBack
                } else if p.y > m.lower_back {
                    Region::LowerBack
                } else if p.y > m.crotch - 0.03 + (p.x.abs() - 0.02).max(0.0) * 0.25 {
                    Region::Buttocks
                } else {
                    thigh()
                }
            }
        }
    }
}

/// The mannequin for `body`.
pub fn build(body: BodyType) -> Mesh {
    let figure = Figure::new(match body {
        BodyType::Female => &FEMALE,
        BodyType::Male => &MALE,
    });
    let height = match body {
        BodyType::Female => FEMALE.height,
        BodyType::Male => MALE.height,
    };
    let (positions, triangles) = polygonise(&figure, height);
    let regions = positions.iter().map(|p| figure.region(*p).id()).collect();
    Mesh::from_parts(positions, regions, triangles)
}

/// Surface nets over a grid evaluated only in blocks near the surface.
fn polygonise(figure: &Figure, height: f32) -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let lo = v(-0.48, -0.012, -0.2);
    let hi = v(0.48, height + 0.02, 0.26);
    let blocks = |span: f32| (span / CELL / BLOCK as f32).ceil() as usize;
    let nb = [
        blocks(hi.x - lo.x),
        blocks(hi.y - lo.y),
        blocks(hi.z - lo.z),
    ];
    let cells = [nb[0] * BLOCK, nb[1] * BLOCK, nb[2] * BLOCK];
    let corners = [cells[0] + 1, cells[1] + 1, cells[2] + 1];
    let corner = |i: usize, j: usize, k: usize| (k * corners[1] + j) * corners[0] + i;
    let point = |i: usize, j: usize, k: usize| {
        v(
            lo.x + i as f32 * CELL,
            lo.y + j as f32 * CELL,
            lo.z + k as f32 * CELL,
        )
    };
    let mut values = vec![f32::NAN; corners[0] * corners[1] * corners[2]];

    // Find the blocks the surface may cross.
    let half_diagonal = (3.0f32).sqrt() * BLOCK as f32 * CELL * 0.5;
    let mut active = Vec::new();
    let mut outside = Vec::new();
    for bk in 0..nb[2] {
        for bj in 0..nb[1] {
            for bi in 0..nb[0] {
                let half = BLOCK / 2;
                let d = figure.distance(point(
                    bi * BLOCK + half,
                    bj * BLOCK + half,
                    bk * BLOCK + half,
                ));
                if d.abs() < half_diagonal * 1.5 + CELL {
                    active.push([bi, bj, bk]);
                } else {
                    outside.push(([bi, bj, bk], d.signum()));
                }
            }
        }
    }
    for [bi, bj, bk] in &active {
        for k in bk * BLOCK..=(bk + 1) * BLOCK {
            for j in bj * BLOCK..=(bj + 1) * BLOCK {
                for i in bi * BLOCK..=(bi + 1) * BLOCK {
                    let at = corner(i, j, k);
                    if values[at].is_nan() {
                        values[at] = figure.distance(point(i, j, k));
                    }
                }
            }
        }
    }
    for ([bi, bj, bk], sign) in &outside {
        for k in bk * BLOCK..=(bk + 1) * BLOCK {
            for j in bj * BLOCK..=(bj + 1) * BLOCK {
                for i in bi * BLOCK..=(bi + 1) * BLOCK {
                    let at = corner(i, j, k);
                    if values[at].is_nan() {
                        values[at] = *sign;
                    }
                }
            }
        }
    }

    // One vertex per cell the surface crosses, at the mean of its edge crossings.
    let cell_index = |i: usize, j: usize, k: usize| (k * cells[1] + j) * cells[0] + i;
    let mut vertex_of = vec![u32::MAX; cells[0] * cells[1] * cells[2]];
    let mut positions = Vec::new();
    let mut crossed = Vec::new();
    const EDGES: [([usize; 3], [usize; 3]); 12] = [
        ([0, 0, 0], [1, 0, 0]),
        ([0, 1, 0], [1, 1, 0]),
        ([0, 0, 1], [1, 0, 1]),
        ([0, 1, 1], [1, 1, 1]),
        ([0, 0, 0], [0, 1, 0]),
        ([1, 0, 0], [1, 1, 0]),
        ([0, 0, 1], [0, 1, 1]),
        ([1, 0, 1], [1, 1, 1]),
        ([0, 0, 0], [0, 0, 1]),
        ([1, 0, 0], [1, 0, 1]),
        ([0, 1, 0], [0, 1, 1]),
        ([1, 1, 0], [1, 1, 1]),
    ];
    for [bi, bj, bk] in &active {
        for k in bk * BLOCK..(bk + 1) * BLOCK {
            for j in bj * BLOCK..(bj + 1) * BLOCK {
                for i in bi * BLOCK..(bi + 1) * BLOCK {
                    let (mut sum, mut count) = (v(0.0, 0.0, 0.0), 0.0f32);
                    for (a, b) in EDGES {
                        let va = values[corner(i + a[0], j + a[1], k + a[2])];
                        let vb = values[corner(i + b[0], j + b[1], k + b[2])];
                        if (va < 0.0) != (vb < 0.0) {
                            let t = va / (va - vb);
                            let pa = point(i + a[0], j + a[1], k + a[2]);
                            let pb = point(i + b[0], j + b[1], k + b[2]);
                            sum = sum.add(pa.add(pb.sub(pa).scale(t)));
                            count += 1.0;
                        }
                    }
                    if count > 0.0 {
                        vertex_of[cell_index(i, j, k)] = positions.len() as u32;
                        positions.push(sum.scale(1.0 / count));
                        crossed.push([i, j, k]);
                    }
                }
            }
        }
    }

    // A quad around every grid edge the surface crosses, facing out of the body.
    let mut triangles = Vec::with_capacity(positions.len() * 2);
    for &[i, j, k] in &crossed {
        let inside = values[corner(i, j, k)] < 0.0;
        // For each axis: the far corner, and the four cells round the edge in the order whose
        // quad faces +axis.
        let quads: [([usize; 3], [[usize; 3]; 4]); 3] = [
            (
                [i + 1, j, k],
                [
                    [i, j.wrapping_sub(1), k.wrapping_sub(1)],
                    [i, j, k.wrapping_sub(1)],
                    [i, j, k],
                    [i, j.wrapping_sub(1), k],
                ],
            ),
            (
                [i, j + 1, k],
                [
                    [i.wrapping_sub(1), j, k.wrapping_sub(1)],
                    [i.wrapping_sub(1), j, k],
                    [i, j, k],
                    [i, j, k.wrapping_sub(1)],
                ],
            ),
            (
                [i, j, k + 1],
                [
                    [i.wrapping_sub(1), j.wrapping_sub(1), k],
                    [i, j.wrapping_sub(1), k],
                    [i, j, k],
                    [i.wrapping_sub(1), j, k],
                ],
            ),
        ];
        for (far, around) in quads {
            if (values[corner(far[0], far[1], far[2])] < 0.0) == inside {
                continue;
            }
            if around
                .iter()
                .any(|c| c[0] >= cells[0] || c[1] >= cells[1] || c[2] >= cells[2])
            {
                continue;
            }
            let mut q = around.map(|c| vertex_of[cell_index(c[0], c[1], c[2])]);
            if q.contains(&u32::MAX) {
                continue;
            }
            if !inside {
                q.reverse();
            }
            let p = q.map(|i| positions[i as usize]);
            if p[0].sub(p[2]).length() <= p[1].sub(p[3]).length() {
                triangles.push([q[0], q[1], q[2]]);
                triangles.push([q[0], q[2], q[3]]);
            } else {
                triangles.push([q[0], q[1], q[3]]);
                triangles.push([q[1], q[2], q[3]]);
            }
        }
    }

    settle(figure, &mut positions);
    // Even out the grid's facets: move each vertex towards its neighbours, then back onto the
    // surface.
    let mut neighbours = vec![Vec::new(); positions.len()];
    for t in &triangles {
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            if !neighbours[a as usize].contains(&b) {
                neighbours[a as usize].push(b);
                neighbours[b as usize].push(a);
            }
        }
    }
    for _ in 0..3 {
        let relaxed: Vec<Vec3> = positions
            .iter()
            .zip(&neighbours)
            .map(|(p, around)| {
                if around.is_empty() {
                    return *p;
                }
                let mut sum = v(0.0, 0.0, 0.0);
                for n in around {
                    sum = sum.add(positions[*n as usize]);
                }
                let mean = sum.scale(1.0 / around.len() as f32);
                p.add(mean.sub(*p).scale(0.5))
            })
            .collect();
        positions = relaxed;
        settle(figure, &mut positions);
    }
    (positions, triangles)
}

/// Moves points onto the surface along the distance gradient.
fn settle(figure: &Figure, positions: &mut [Vec3]) {
    for p in positions {
        for _ in 0..4 {
            let d = figure.distance(*p);
            if d.abs() < 1e-5 {
                break;
            }
            let g = figure.gradient(*p);
            let g2 = g.dot(g);
            if g2 < 1e-8 {
                break;
            }
            let mut step = g.scale(d / g2);
            if step.length() > CELL * 0.75 {
                step = step.normalized().scale(CELL * 0.75);
            }
            *p = p.sub(step);
        }
    }
}
