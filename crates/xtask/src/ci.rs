//! `cargo xtask ci <lane>|local`, `test all|live`.

pub fn ci(args: &[String]) -> Result<(), String> {
    let [lane] = args else {
        return Err("usage: cargo xtask ci <lane>|local".to_string());
    };
    match lane.as_str() {
        "local" => {
            // Distributed lanes overlap intentionally; the local aggregate
            // runs their shared Rust/Node suites only once through test_all.
            super::check::run(&[])?;
            test_all()?;
            super::bindings::wasm_portability_check()?;
            super::supply::audit_js()
        }
        lane => ci_lane(lane),
    }
}

fn ci_lane(lane: &str) -> Result<(), String> {
    match lane {
        // Keep static contracts, including TypeScript compilation, in a
        // required, parallel CI lane. Rust test feedback need not wait for
        // clippy and artifact verification.
        "check" => super::check::run(&[]),
        "rust" => super::command::cargo_test(&["--workspace"]),
        "wasm" => super::wasm::run_node_harness(),
        "browser" => {
            super::command::node_test(
                &[
                    "packages/browser-runtime/test/*.test.mjs",
                    "packages/page-agent/test/*.test.mjs",
                ],
                true,
            )?;
            super::browser::run_playwright("packages")
        }
        "ui" => super::test_cmd::test_ui(&[]),
        "web" => super::browser::test_web(&["--e2e".to_string()]),
        "desktop" => super::command::node_test(&["apps/desktop/tests/*.test.mjs"], true),
        "extension" => super::extension::test_extension(&[]),
        "bindings" => super::bindings::test_bindings(),
        "security" => {
            super::supply::audit_js()?;
            Ok(())
        }
        _ => Err(format!("unknown lane {lane}")),
    }
}

pub fn test_all() -> Result<(), String> {
    super::test_cmd::run(&[])?;
    super::wasm::run_node_harness()?;
    super::browser::run_playwright("packages")?;
    super::browser::run_e2e()?;
    super::extension::test_extension_integration()
}

pub fn test_live(args: &[String]) -> Result<(), String> {
    super::live::test_live(args)
}
