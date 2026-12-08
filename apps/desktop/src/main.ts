// Desktop entrypoint; application state and resources belong to this mount.
import { createDesktopApplication } from "./application.ts";

const root = typeof document === "undefined" ? null : document.getElementById("root");
if (root) createDesktopApplication(root);
