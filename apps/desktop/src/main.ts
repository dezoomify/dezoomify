// Desktop entrypoint; application state and resources belong to this mount.
import { mountHelpNavigation } from "@dezoomify/shared-ui";
import { createDesktopApplication } from "./application.ts";

const root = typeof document === "undefined" ? null : document.getElementById("root");
if (root) createDesktopApplication(root);

const helpNavigation = root?.ownerDocument.getElementById("dz-help-navigation");
if (helpNavigation) mountHelpNavigation(helpNavigation);
