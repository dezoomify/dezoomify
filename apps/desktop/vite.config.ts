import { createHash } from "node:crypto";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import tauriConfig from "./src-tauri/tauri.conf.json" with { type: "json" };

const devUrl = new URL(tauriConfig.build.devUrl);
const base = "/";
// Vite serves the development page itself, including React's inline preamble.
const refreshHash = createHash("sha256")
  .update(react.preambleCode.replace("__BASE__", base))
  .digest("base64");
const devCsp = tauriConfig.app.security.csp
  .replace("script-src 'self'", `script-src 'self' 'sha256-${refreshHash}'`)
  .replace("connect-src 'self'", `connect-src 'self' ws://${devUrl.host}`);

// Desktop Vite shell for the Tauri app.
// Tauri development uses a fixed local origin. Production bundles ship
// external source maps: the project is open source and prod bundles must
// stay one-click debuggable. Maps are fetched lazily by devtools only.
// The Rust/wasm core stays lean (no DWARF) so the downloaded bytes stay
// small; only the TypeScript bundles map back to sources.
export default defineConfig({
  base,
  plugins: [react()],
  resolve: { dedupe: ["react", "react-dom"] },
  define: {
    __DEZOOMIFY_VERSION__: JSON.stringify(process.env.DEZOOMIFY_VERSION ?? "0.0.0"),
  },
  clearScreen: false,
  server: {
    port: Number(devUrl.port),
    strictPort: true,
    headers: { "Content-Security-Policy": devCsp },
  },
  build: {
    sourcemap: true,
    target: "es2022",
    outDir: "dist",
  },
});
