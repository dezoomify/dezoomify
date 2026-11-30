# Desktop application

The desktop product combines the [shared interface](../../packages/shared-ui/)
with the [native runtime](../../crates/dezoomify-native/) for large images,
local sources, and saving directly to disk. It shares the download engine with
the CLI and browser products.

Tauri connects the interface to native work and provides operating-system
integration such as opening files and installing updates.

Installation and use: [desktop guide](desktop-app.md).

## Development and tests

```sh
cargo xtask dev desktop
cargo xtask test desktop
cargo xtask test desktop --e2e-window
```

The real-window tests use the app's embedded WebDriver and need a display
(headless Linux: `xvfb-run -a`) and the platform webview packages below. CI also
starts `cargo xtask dev desktop` with `DEZOOMIFY_CHECK_DEV_WINDOW=1`, which exits
once the development window shows a focused image address field.

## Bundles

`cargo xtask build desktop` builds the shell, frontend, icons, and matching-host
bundles (Linux: `.deb` and `.AppImage`). `--unsigned-test` builds without bundling.
Run repository setup first; see the [root README](../../README.md#build-and-contribute).

| Host    | Prerequisites                                                                                                                               |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux   | `libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev libayatana-appindicator3-dev build-essential`, and `dpkg-deb` (`dpkg-dev`) |
| Windows | WebView2, NSIS, and generated `icons/icon.ico`                                                                                              |
| macOS   | Xcode Command Line Tools and generated `icons/icon.icns`                                                                                    |

Signing and publication: [release runbook](../../release/README.md).
