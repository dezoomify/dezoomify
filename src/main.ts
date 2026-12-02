import {
  createManualSave,
  createPreviewControls,
  createWebFetcher,
  loadTileImage,
  setCanvasVisible,
} from "@dezoomify/browser-runtime";
import { createBrowserApplication } from "@dezoomify/browser-runtime/application";
import {
  getLocale,
  HISTORY_KEY_WEBSITE,
  isValidInputUrl,
  jobPageTitle,
  mountHelpNavigation,
  mountZoomControl,
  pickLocale,
  setLocale,
  showDesktopAppGuidance,
  showExtensionGuidance,
  suggestedNameFor,
  t,
  type ViewPhase,
} from "@dezoomify/shared-ui";
import { localizeWebsite } from "./copy.ts";
import { buildHash, parseHash } from "./hash.ts";
import { createProxyTransport } from "./proxyTransport.ts";
import { PROXY_MAX_BYTES } from "./server/security.ts";

setLocale(pickLocale(navigator.languages?.length ? navigator.languages : navigator.language));
document.documentElement.lang = getLocale();
localizeWebsite(document);

const zoomHost = document.getElementById("preview-controls");
const updateZoom = zoomHost
  ? mountZoomControl(
      zoomHost,
      {
        out: t("page.preview.zoomOut"),
        level: t("page.preview.zoomLevel"),
        in: t("page.preview.zoomIn"),
      },
      (value) => preview.setScale(value, document),
      getLocale(),
    )
  : undefined;
const preview = createPreviewControls(updateZoom);
zoomHost?.addEventListener("wheel", (event) => {
  event.stopPropagation();
});
const proxyTransport = createProxyTransport(fetch, PROXY_MAX_BYTES);
const historyStore = {
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => localStorage.setItem(key, value),
  removeItem: (key: string) => localStorage.removeItem(key),
};
const wasm = import("@dezoomify/wasm-bindings").then(async (module) => {
  await module.default();
  return module;
});
const pageLoaded = new Promise<void>((resolve) => {
  if (document.readyState === "complete") resolve();
  else window.addEventListener("load", () => resolve(), { once: true });
});
const idleFocusReady = Promise.allSettled([pageLoaded, wasm]).then(async () => {
  // Give the loading layout a frame before changing it on a warm load.
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  document.getElementById("workspace")?.removeAttribute("data-loading");
});
const root = document.getElementById("app");
const platformHints = {
  userAgent: navigator.userAgent,
  platform: navigator.platform,
};
let previousPhase: ViewPhase | undefined;

const helpNavigation = document.getElementById("dz-help-navigation");
if (helpNavigation) mountHelpNavigation(helpNavigation, "website");

function enhanceGuideLink(id: string, open: (link: HTMLElement) => void) {
  const link = document.getElementById(id);
  link?.setAttribute("aria-haspopup", "dialog");
  link?.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    open(link);
  });
}
enhanceGuideLink("dz-nav-btn-extension", (link) => showExtensionGuidance(document, link));
enhanceGuideLink("dz-nav-btn-desktop", (link) =>
  showDesktopAppGuidance(document, platformHints, link),
);

const app = root
  ? createBrowserApplication({
      root,
      diagnosticsRoot: document.getElementById("workspace-diagnostics") ?? undefined,
      product: "website",
      platformHints,
      wasm: () => wasm,
      idleFocusReady,
      resetToIdle: true,
      history: { store: historyStore, key: HISTORY_KEY_WEBSITE },
      onStart(url) {
        history.replaceState(null, "", buildHash(url));
        setCanvasVisible(document, false);
        preview.resetTransform(document);
      },
      onReset() {
        history.replaceState(null, "", `${location.pathname}${location.search}`);
        setCanvasVisible(document, false);
        preview.resetTransform(document);
      },
      onStatus(presentation, url) {
        document.title = presentation.phase === "job" ? jobPageTitle(url) : "Dezoomify";
        if (presentation.phase === "completed" && previousPhase !== "completed") {
          preview.resetTransform(document);
        }
        previousPhase = presentation.phase;
      },
      capabilities(context) {
        const onAttemptFinished = () => {
          context.activity.touchProgress();
          context.update();
        };
        const fetcher = createWebFetcher({
          diagnostics: context.diagnostics,
          proxyTransport,
          onAttemptFinished,
        });
        const manual = createManualSave(document);
        return {
          inputs: async (url) => [{ url }],
          async fetchResource(request, signal, _interaction, allowProxy) {
            const result = await fetcher.fetchResource(request, signal, allowProxy);
            return {
              kind: "response",
              response: { bytes: result.bytes, final_uri: result.finalUri },
            };
          },
          loadDisplayImage: (url, signal) =>
            loadTileImage(url, { signal }).finally(onAttemptFinished),
          canvas() {
            const canvas = document.getElementById("rendering-canvas");
            return canvas instanceof HTMLCanvasElement ? canvas : document.createElement("canvas");
          },
          showCanvas() {
            setCanvasVisible(document, true);
            preview.resetTransform(document);
          },
          save(blob, width, height, signal, title) {
            return manual.prepare(blob, suggestedNameFor(width, height, "png", title), signal);
          },
          saveOutput: manual.saveOutput,
          transport: () => fetcher.getActiveTransport(),
          dispose: manual.dispose,
        };
      },
    })
  : undefined;

if (app) {
  preview.initGestures(document);
  const viewport = document.getElementById("canvas-wrapper");
  if (viewport) new ResizeObserver(() => preview.refreshBounds(document)).observe(viewport);
  const openHash = () => {
    const url = parseHash(location.hash);
    if (url && url !== app.currentUrl() && isValidInputUrl(url)) app.submit(url);
  };
  window.addEventListener("hashchange", openHash);
  window.addEventListener("beforeunload", app.dispose);
  openHash();
}
