import { type I18nKey, t } from "@dezoomify/shared-ui";

/** Translate the website shell after the host selects its locale. */
export function localizeWebsite(document: Document): void {
  const labels: Array<[string, I18nKey, string?]> = [
    [".dz-brand", "page.brand", "title"],
    [".dz-site-nav", "page.nav.label", "aria-label"],
    ["#dz-extension-name", "page.nav.extension"],
    ["#dz-nav-btn-extension .dz-nav-short", "page.nav.extensionShort"],
    ["#dz-desktop-name", "page.nav.desktop"],
    ["#dz-nav-btn-desktop .dz-nav-short", "page.nav.desktopShort"],
    ["#dz-legacy-notice-title", "page.legacy.title"],
    ["#dz-legacy-notice-link", "page.legacy.link"],
    ["#dz-legacy-notice-close", "view.modal.closeTitle", "aria-label"],
    [".help-link span", "page.nav.help"],
    ["#dz-donate-name", "page.nav.donate"],
    [".donate .dz-nav-short", "page.nav.donateShort"],
    [".donate", "page.nav.donateTitle", "title"],
    ["#preview-zoom-out", "page.preview.zoomOut", "aria-label"],
    ["#preview-zoom-in", "page.preview.zoomIn", "aria-label"],
    ["#preview-zoom-100", "page.preview.reset", "aria-label"],
    ["#preview-zoom-fit", "page.preview.fit"],
    ["#preview-zoom-fit", "page.preview.fitLabel", "aria-label"],
  ];
  for (const [selector, key, attribute] of labels) {
    for (const element of document.querySelectorAll(selector)) {
      if (attribute) element.setAttribute(attribute, t(key));
      else element.textContent = t(key);
    }
  }
}
