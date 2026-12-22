//! Embeds the shared theme catalogue (`packages/contracts/src/themes.catalogue.json`, written by
//! `bun run themes` from the theme files), so a new theme needs nothing on the desktop side.
use std::{env, fs, path::PathBuf};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/keychain.m");
        cc::Build::new()
            .file("src/keychain.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("nileo_keychain");
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=src/windows_cert.c");
        cc::Build::new()
            .file("src/windows_cert.c")
            .compile("nileo_windows_cert");
        for lib in ["cryptui", "crypt32", "bcrypt", "user32", "advapi32"] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
    let catalogue = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("../../../../packages/contracts/src/themes.catalogue.json");
    println!("cargo:rerun-if-changed={}", catalogue.display());
    fs::write(
        PathBuf::from(env::var("OUT_DIR").unwrap()).join("themes.rs"),
        format!(
            "const THEME_CATALOGUE: &str = include_str!({:?});\n",
            catalogue
                .canonicalize()
                .expect("the shared theme catalogue")
        ),
    )
    .expect("write the theme catalogue");
}
