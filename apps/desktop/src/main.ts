// Desktop entrypoint; application state and resources belong to this mount.
import { mountHelpNavigation } from "@dezoomify/shared-ui";
import { isTauri } from "@tauri-apps/api/core";
import { createDesktopApplication } from "./application.ts";

const root = typeof document === "undefined" ? null : document.getElementById("root");
if (root) createDesktopApplication(root);

const title = root?.ownerDocument.getElementById("dz-window-title");
if (title && isTauri() && navigator.platform.startsWith("Mac")) {
  title.hidden = false;
  title.dataset.tauriDragRegion = "deep";
}

const helpNavigation = root?.ownerDocument.getElementById("dz-help-navigation");
if (helpNavigation) mountHelpNavigation(helpNavigation);
