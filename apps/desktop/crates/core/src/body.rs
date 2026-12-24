//! The 3D body used for a client's skin map: a stylised female and male mannequin, the named
//! regions of their surface, a small software renderer and picking.
//!
//! The meshes are generated procedurally ([`model`]); `examples/export_body.rs` writes them to
//! `apps/web/public/models/`, which the web app loads, so both apps show the same body and name
//! regions alike (a test keeps the exported files current).
//!
//! Coordinates are metres, `y` up, feet on `y = 0`, the body faces `+z`, and the client's left is
//! `+x` (on the viewer's right when seen from the front).
//!
//! Asset format (little endian): `SOBBODY1`, `u32` vertex count, `u32` index count, the bounding
//! box (`6 × f32`: min then max), positions quantised to `u16` per axis within the box, one region
//! byte per vertex, then `u16` triangle indices.

pub mod model;
pub mod render;

use std::ops::{Add, Sub};
use std::sync::OnceLock;

/// Body type shown for a client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum BodyType {
    #[default]
    Female,
    Male,
}

impl BodyType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Female => "female",
            Self::Male => "male",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "female" => Some(Self::Female),
            "male" => Some(Self::Male),
            _ => None,
        }
    }
}

macro_rules! regions {
    ($($variant:ident = $id:literal, $code:literal;)*) => {
        /// A named area of the body surface. The numeric ids are stored in the mesh assets and
        /// the codes on the server: never renumber or rename one.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum Region { $($variant,)* }

        impl Region {
            pub const ALL: &'static [Region] = &[$(Region::$variant,)*];

            pub fn id(self) -> u8 {
                match self { $(Region::$variant => $id,)* }
            }

            pub fn from_id(id: u8) -> Option<Self> {
                match id { $($id => Some(Region::$variant),)* _ => None }
            }

            /// The code stored on the server and shared with the web app.
            pub fn code(self) -> &'static str {
                match self { $(Region::$variant => $code,)* }
            }

            pub fn parse(code: &str) -> Option<Self> {
                match code { $($code => Some(Region::$variant),)* _ => None }
            }
        }
    };
}

regions! {
    Scalp = 0, "scalp";
    Face = 1, "face";
    Neck = 2, "neck";
    Chest = 3, "chest";
    Abdomen = 4, "abdomen";
    UpperBack = 5, "upper_back";
    LowerBack = 6, "lower_back";
    Groin = 7, "groin";
    Buttocks = 8, "buttocks";
    UnderarmLeft = 9, "underarm_left";
    UnderarmRight = 10, "underarm_right";
    UpperArmLeft = 11, "upper_arm_left";
    UpperArmRight = 12, "upper_arm_right";
    ForearmLeft = 13, "forearm_left";
    ForearmRight = 14, "forearm_right";
    HandLeft = 15, "hand_left";
    HandRight = 16, "hand_right";
    ThighLeft = 17, "thigh_left";
    ThighRight = 18, "thigh_right";
    LowerLegLeft = 19, "lower_leg_left";
    LowerLegRight = 20, "lower_leg_right";
    FootLeft = 21, "foot_left";
    FootRight = 22, "foot_right";
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Vec3 {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

impl Vec3 {
    pub const fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }
    pub fn scale(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }
    pub fn dot(self, o: Self) -> f32 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }
    pub fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }
    pub fn length(self) -> f32 {
        self.dot(self).sqrt()
    }
    pub fn normalized(self) -> Self {
        let l = self.length();
        if l > 0.0 { self.scale(1.0 / l) } else { self }
    }
}

impl Add for Vec3 {
    type Output = Self;
    fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y, self.z + o.z)
    }
}

impl Sub for Vec3 {
    type Output = Self;
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }
}

/// A decoded body mesh with smooth vertex normals.
#[derive(Debug, Clone)]
pub struct Mesh {
    pub positions: Vec<Vec3>,
    pub normals: Vec<Vec3>,
    pub regions: Vec<u8>,
    pub triangles: Vec<[u32; 3]>,
    pub min: Vec3,
    pub max: Vec3,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("invalid body model: {0}")]
pub struct AssetError(&'static str);

const MAGIC: &[u8; 8] = b"SOBBODY1";

impl Mesh {
    pub fn decode(bytes: &[u8]) -> Result<Self, AssetError> {
        let mut at = 0usize;
        let mut take = |n: usize| -> Result<&[u8], AssetError> {
            let slice = bytes.get(at..at + n).ok_or(AssetError("truncated"))?;
            at += n;
            Ok(slice)
        };
        if take(8)? != MAGIC {
            return Err(AssetError("wrong header"));
        }
        let u32_at = |b: &[u8]| u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        let vertices = u32_at(take(4)?) as usize;
        let indices = u32_at(take(4)?) as usize;
        if vertices == 0 || vertices > u16::MAX as usize + 1 || !indices.is_multiple_of(3) {
            return Err(AssetError("bad counts"));
        }
        let mut bounds = [0f32; 6];
        for value in &mut bounds {
            *value = f32::from_le_bytes(take(4)?.try_into().expect("four bytes"));
        }
        let min = Vec3::new(bounds[0], bounds[1], bounds[2]);
        let max = Vec3::new(bounds[3], bounds[4], bounds[5]);
        let span = max.sub(min);
        let quantised = take(vertices * 6)?;
        let positions: Vec<Vec3> = quantised
            .as_chunks::<6>()
            .0
            .iter()
            .map(|c| {
                let q = |i: usize| f32::from(u16::from_le_bytes([c[i], c[i + 1]])) / 65535.0;
                Vec3::new(
                    min.x + q(0) * span.x,
                    min.y + q(2) * span.y,
                    min.z + q(4) * span.z,
                )
            })
            .collect();
        let regions = take(vertices)?.to_vec();
        if regions.iter().any(|id| Region::from_id(*id).is_none()) {
            return Err(AssetError("unknown region"));
        }
        let index_bytes = take(indices * 2)?;
        let flat: Vec<u32> = index_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u32::from(u16::from_le_bytes(*c)))
            .collect();
        if flat.iter().any(|i| *i as usize >= vertices) {
            return Err(AssetError("index out of range"));
        }
        let triangles: Vec<[u32; 3]> = flat.as_chunks::<3>().0.to_vec();
        Ok(Self::from_parts(positions, regions, triangles))
    }

    pub fn encode(positions: &[Vec3], regions: &[u8], triangles: &[[u32; 3]]) -> Vec<u8> {
        let mut min = Vec3::new(f32::MAX, f32::MAX, f32::MAX);
        let mut max = Vec3::new(f32::MIN, f32::MIN, f32::MIN);
        for p in positions {
            min = Vec3::new(min.x.min(p.x), min.y.min(p.y), min.z.min(p.z));
            max = Vec3::new(max.x.max(p.x), max.y.max(p.y), max.z.max(p.z));
        }
        let span = max.sub(min);
        let mut out = Vec::with_capacity(32 + positions.len() * 7 + triangles.len() * 6);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&(positions.len() as u32).to_le_bytes());
        out.extend_from_slice(&((triangles.len() * 3) as u32).to_le_bytes());
        for v in [min.x, min.y, min.z, max.x, max.y, max.z] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        let quantise = |v: f32, lo: f32, span: f32| -> u16 {
            if span <= 0.0 {
                0
            } else {
                (((v - lo) / span) * 65535.0).round().clamp(0.0, 65535.0) as u16
            }
        };
        for p in positions {
            out.extend_from_slice(&quantise(p.x, min.x, span.x).to_le_bytes());
            out.extend_from_slice(&quantise(p.y, min.y, span.y).to_le_bytes());
            out.extend_from_slice(&quantise(p.z, min.z, span.z).to_le_bytes());
        }
        out.extend_from_slice(regions);
        for t in triangles {
            for i in t {
                out.extend_from_slice(&(*i as u16).to_le_bytes());
            }
        }
        out
    }

    /// A mesh from raw parts, with its bounds and smooth normals.
    pub fn from_parts(positions: Vec<Vec3>, regions: Vec<u8>, triangles: Vec<[u32; 3]>) -> Self {
        let mut min = Vec3::new(f32::MAX, f32::MAX, f32::MAX);
        let mut max = Vec3::new(f32::MIN, f32::MIN, f32::MIN);
        for p in &positions {
            min = Vec3::new(min.x.min(p.x), min.y.min(p.y), min.z.min(p.z));
            max = Vec3::new(max.x.max(p.x), max.y.max(p.y), max.z.max(p.z));
        }
        let normals = vertex_normals(&positions, &triangles);
        Self {
            positions,
            normals,
            regions,
            triangles,
            min,
            max,
        }
    }

    /// The mannequin for a body type: the exported asset the web app also loads, embedded in
    /// the binary (building it takes about a second; decoding it a few milliseconds).
    pub fn bundled(body: BodyType) -> &'static Mesh {
        static FEMALE: OnceLock<Mesh> = OnceLock::new();
        static MALE: OnceLock<Mesh> = OnceLock::new();
        let decode = |bytes: &[u8]| Mesh::decode(bytes).expect("bundled body model");
        match body {
            BodyType::Female => FEMALE.get_or_init(|| {
                decode(include_bytes!(
                    "../../../../web/public/models/body-female.bin"
                ))
            }),
            BodyType::Male => MALE.get_or_init(|| {
                decode(include_bytes!(
                    "../../../../web/public/models/body-male.bin"
                ))
            }),
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        Self::encode(&self.positions, &self.regions, &self.triangles)
    }

    /// The region of the surface point closest to `point` (marks keep their region even when the
    /// client's body type changes; this places them on the other body).
    pub fn nearest_vertex(&self, point: Vec3) -> usize {
        let mut best = (f32::MAX, 0usize);
        for (i, p) in self.positions.iter().enumerate() {
            let d = p.sub(point).dot(p.sub(point));
            if d < best.0 {
                best = (d, i);
            }
        }
        best.1
    }

    pub fn region_at(&self, point: Vec3) -> Region {
        Region::from_id(self.regions[self.nearest_vertex(point)]).expect("validated region")
    }

    /// A point in the middle of a region's surface, for notes added without the map.
    pub fn region_centre(&self, region: Region) -> Vec3 {
        let id = region.id();
        let (mut sum, mut count) = (Vec3::new(0.0, 0.0, 0.0), 0f32);
        for (p, r) in self.positions.iter().zip(&self.regions) {
            if *r == id {
                sum = sum.add(*p);
                count += 1.0;
            }
        }
        let centre = sum.scale(1.0 / count.max(1.0));
        // The centroid of a limb lies inside it: take the region's surface point nearest to it,
        // on the front when the region wraps round the body.
        let front = centre.add(Vec3::new(0.0, 0.0, 0.5));
        let mut best = (f32::MAX, centre);
        for (p, r) in self.positions.iter().zip(&self.regions) {
            if *r == id {
                let d = p.sub(centre).length() + 0.25 * p.sub(front).length();
                if d < best.0 {
                    best = (d, *p);
                }
            }
        }
        best.1
    }

    /// Moves a point saved on any body onto this body's surface.
    pub fn snap(&self, point: Vec3) -> (Vec3, Vec3) {
        let i = self.nearest_vertex(point);
        (self.positions[i], self.normals[i])
    }
}

pub fn vertex_normals(positions: &[Vec3], triangles: &[[u32; 3]]) -> Vec<Vec3> {
    let mut normals = vec![Vec3::new(0.0, 0.0, 0.0); positions.len()];
    for [a, b, c] in triangles {
        let (pa, pb, pc) = (
            positions[*a as usize],
            positions[*b as usize],
            positions[*c as usize],
        );
        // Area weighted: the cross product's length is twice the area.
        let n = pb.sub(pa).cross(pc.sub(pa));
        for i in [a, b, c] {
            normals[*i as usize] = normals[*i as usize].add(n);
        }
    }
    normals.into_iter().map(Vec3::normalized).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_codes_and_ids_round_trip() {
        for region in Region::ALL {
            assert_eq!(Region::from_id(region.id()), Some(*region));
            assert_eq!(Region::parse(region.code()), Some(*region));
        }
        assert_eq!(Region::ALL.len(), 23);
    }

    #[test]
    fn a_mesh_survives_encoding_within_quantisation() {
        let positions = vec![
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(1.0, 0.0, 0.0),
            Vec3::new(0.0, 2.0, 0.5),
        ];
        let bytes = Mesh::encode(&positions, &[1, 3, 4], &[[0, 1, 2]]);
        let mesh = Mesh::decode(&bytes).unwrap();
        assert_eq!(mesh.triangles, vec![[0, 1, 2]]);
        assert_eq!(mesh.regions, vec![1, 3, 4]);
        assert!((mesh.positions[2].y - 2.0).abs() < 1e-4);
        assert!(Mesh::decode(&bytes[..bytes.len() - 1]).is_err());
        let mut corrupt = bytes.clone();
        corrupt[0] = b'X';
        assert_eq!(
            Mesh::decode(&corrupt).unwrap_err(),
            AssetError("wrong header")
        );
    }

    #[test]
    fn both_bundled_bodies_cover_every_region() {
        for body in [BodyType::Female, BodyType::Male] {
            let mesh = Mesh::bundled(body);
            assert!(mesh.triangles.len() > 10_000, "{body:?} is detailed enough");
            for region in Region::ALL {
                assert!(
                    mesh.regions.contains(&region.id()),
                    "{body:?} has {}",
                    region.code()
                );
            }
            // Standing on the floor, about a person's height, facing +z.
            assert!(mesh.min.y.abs() < 0.02);
            assert!((1.55..1.95).contains(&mesh.max.y));
        }
    }

    #[test]
    fn regions_are_on_the_expected_side() {
        let mesh = Mesh::bundled(BodyType::Female);
        // The client's left hand is at +x.
        assert_eq!(mesh.region_at(Vec3::new(0.34, 0.76, 0.0)), Region::HandLeft);
        assert_eq!(
            mesh.region_at(Vec3::new(-0.34, 0.76, 0.0)),
            Region::HandRight
        );
        assert_eq!(mesh.region_at(Vec3::new(0.0, 1.56, 0.12)), Region::Face);
        assert_eq!(mesh.region_at(Vec3::new(0.0, 1.05, 0.12)), Region::Abdomen);
        assert_eq!(
            mesh.region_at(Vec3::new(0.0, 1.05, -0.12)),
            Region::LowerBack
        );
        assert_eq!(
            mesh.region_at(Vec3::new(0.08, 0.86, -0.15)),
            Region::Buttocks
        );
    }

    fn web_model(body: BodyType) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../web/public/models")
            .join(format!("body-{}.bin", body.as_str()))
    }

    /// Both apps load the exported files; they must be the body the generator builds
    /// (`cargo run --release -p sob-core --example export_body` refreshes them).
    #[test]
    fn the_exported_body_is_current() {
        for body in [BodyType::Female, BodyType::Male] {
            let built = &model::build(body);
            assert!(
                built.positions.len() <= u16::MAX as usize,
                "{body:?} fits the format"
            );
            let bytes = std::fs::read(web_model(body)).expect("exported body model");
            let web = Mesh::decode(&bytes).unwrap();
            assert_eq!(web.triangles, built.triangles, "{body:?}");
            assert_eq!(web.regions, built.regions, "{body:?}");
            let tolerance = built.max.sub(built.min).length() / 30_000.0;
            for (a, b) in web.positions.iter().zip(&built.positions) {
                assert!(a.sub(*b).length() < tolerance, "{body:?} is out of date");
            }
        }
    }

    #[test]
    fn every_region_has_a_centre_on_its_own_surface() {
        for body in [BodyType::Female, BodyType::Male] {
            let mesh = Mesh::bundled(body);
            for &region in Region::ALL {
                assert_eq!(
                    mesh.region_at(mesh.region_centre(region)),
                    region,
                    "{body:?}"
                );
            }
        }
    }

    /// The web app names regions with the same codes, in the same order.
    #[test]
    fn the_web_app_knows_every_region() {
        let source = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../../packages/contracts/src/care.ts"),
        )
        .unwrap();
        let start = source.find("BODY_REGIONS = [").expect("region list");
        let end = start + source[start..].find(']').unwrap();
        let codes: Vec<&str> = source[start..end].split('"').skip(1).step_by(2).collect();
        let ours: Vec<&str> = Region::ALL.iter().map(|r| r.code()).collect();
        assert_eq!(codes, ours);
    }
}
