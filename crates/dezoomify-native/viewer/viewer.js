import OpenSeadragon from "openseadragon";
import { mountZoomControl } from "../../../packages/shared-ui/src/zoom-control.ts";
import "./viewer.css";

// Inline metadata and ordinary image loading also work on file:// origins.
const info = JSON.parse(document.getElementById("image-info").textContent);
const viewer = OpenSeadragon({
  id: "viewer",
  drawer: "canvas",
  crossOriginPolicy: false,
  loadTilesWithAjax: false,
  tileSources: info,
  showNavigationControl: false,
});
const zoom = document.getElementById("viewer-zoom");
const fullscreen = document.getElementById("fullscreen");
const updateZoom = mountZoomControl(
  zoom,
  { out: "Zoom out", level: "Zoom level", in: "Zoom in" },
  (value) => {
    const viewport = viewer.viewport;
    if (!viewport) return;
    viewport.zoomTo(viewport.imageToViewportZoom(value), undefined, true).applyConstraints(true);
    syncZoom();
  },
);

function syncZoom() {
  const viewport = viewer.viewport;
  if (!viewport || !viewer.isOpen()) return;
  updateZoom({
    value: viewport.viewportToImageZoom(viewport.getZoom(true)),
    min: viewport.viewportToImageZoom(viewport.getMinZoom()),
    max: viewport.viewportToImageZoom(viewport.getMaxZoom()),
  });
}

for (const event of ["open", "animation", "resize"]) viewer.addHandler(event, syncZoom);
fullscreen.addEventListener("click", () => viewer.setFullScreen(!viewer.isFullPage()));
viewer.addHandler("full-page", ({ fullPage }) => {
  fullscreen.setAttribute("aria-pressed", String(fullPage));
});
viewer.addControl(zoom, {
  anchor: OpenSeadragon.ControlAnchor.BOTTOM_LEFT,
  autoFade: false,
});
viewer.addControl(fullscreen, {
  anchor: OpenSeadragon.ControlAnchor.BOTTOM_RIGHT,
  autoFade: false,
});
