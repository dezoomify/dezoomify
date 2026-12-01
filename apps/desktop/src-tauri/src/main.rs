#![deny(clippy::unwrap_used)]
// Prevent an additional console window in Windows GUI release builds.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    dezoomify_desktop::tauri_shell::run();
}
