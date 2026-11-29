// Desktop entrypoint; application state and resources belong to this mount.
import { mountHelpNavigation } from "@dezoomify/shared-ui";
import { createDesktopApplication } from "./application.ts";

const root = typeof document === "undefined" ? null : document.getElementById("root");
const application = root ? createDesktopApplication(root) : null;

const helpNavigation = root?.ownerDocument.getElementById("dz-help-navigation");
if (helpNavigation) mountHelpNavigation(helpNavigation);

export function getCurrentJobId(): string | null {
  return application?.getCurrentJobId() ?? null;
}

export function update(): void {
  application?.update();
}
