//! Writes the mannequins to `apps/web/public/models/` for the web app, and optionally renders
//! previews: `cargo run --release -p sob-core --example export_body [preview-dir]`.

use std::path::{Path, PathBuf};

use sob_core::body::render::{Camera, Palette, Pin, render};
use sob_core::body::{BodyType, Mesh, Region, Vec3};

fn main() {
    let out = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../web/public/models");
    std::fs::create_dir_all(&out).expect("models directory");
    for body in [BodyType::Female, BodyType::Male] {
        let mesh = &sob_core::body::model::build(body);
        let path = out.join(format!("body-{}.bin", body.as_str()));
        std::fs::write(&path, mesh.to_bytes()).expect("write model");
        println!(
            "{}: {} vertices, {} triangles",
            path.display(),
            mesh.positions.len(),
            mesh.triangles.len()
        );
    }
    let Some(preview) = std::env::args().nth(1).map(PathBuf::from) else {
        return;
    };
    std::fs::create_dir_all(&preview).expect("preview directory");
    for body in [BodyType::Female, BodyType::Male] {
        let mesh = &Mesh::decode(
            &std::fs::read(out.join(format!("body-{}.bin", body.as_str())))
                .expect("exported model"),
        )
        .expect("valid model");
        let (pin, _) = mesh.snap(Vec3::new(0.06, 1.2, -0.15));
        for (name, yaw) in [
            ("front", 0.0f32),
            ("left", 90.0),
            ("back", 180.0),
            ("three-quarter", 35.0),
        ] {
            let camera = Camera::default().turned(yaw.to_radians(), 0.05);
            let frame = render(
                mesh,
                &camera,
                360,
                640,
                Palette::LIGHT,
                &|region| region == Region::ThighLeft.id(),
                &[Pin {
                    point: pin,
                    color: [176, 92, 122],
                    selected: true,
                }],
            );
            let image = image::RgbaImage::from_raw(360, 640, frame.rgba).expect("frame size");
            image
                .save(preview.join(format!("{}-{name}.png", body.as_str())))
                .expect("save preview");
        }
        // Regions, each in its own colour.
        let frame = render(
            mesh,
            &Camera::default(),
            360,
            640,
            Palette::LIGHT,
            &|r| r % 2 == 0,
            &[],
        );
        let image = image::RgbaImage::from_raw(360, 640, frame.rgba).expect("frame size");
        image
            .save(preview.join(format!("{}-regions.png", body.as_str())))
            .expect("save preview");
    }
}
