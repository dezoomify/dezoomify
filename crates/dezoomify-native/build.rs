use std::{env, path::PathBuf, process::Command};

fn main() {
    let crate_dir = env::var_os("CARGO_MANIFEST_DIR").expect("Cargo sets CARGO_MANIFEST_DIR");
    let root = PathBuf::from(crate_dir).join("../..");
    for input in [
        "build.rs",
        "viewer",
        "../../packages/shared-ui/src/styles",
        "../../scripts/build-iiif-viewer.mjs",
        "../../pnpm-lock.yaml",
    ] {
        println!("cargo:rerun-if-changed={input}");
    }
    for package in ["esbuild", "openseadragon"] {
        let manifest = root.join("node_modules").join(package).join("package.json");
        assert!(
            manifest.is_file(),
            "workspace dependency `{package}` is missing at {}; run `pnpm install --frozen-lockfile` from the repository root",
            manifest.display()
        );
    }
    let status = Command::new("node")
        .arg(root.join("scripts/build-iiif-viewer.mjs"))
        .arg(env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR"))
        .current_dir(root)
        .status()
        .expect("IIIF viewer needs Node; run cargo xtask setup first");
    assert!(
        status.success(),
        "IIIF viewer build failed; run cargo xtask setup to install workspace dependencies"
    );
}
