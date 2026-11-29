import { type I18nKey, t } from "@dezoomify/shared-ui";

/** Translate the website shell after the host selects its locale. */
export function localizeWebsite(document: Document): void {
  const labels: Array<[string, I18nKey, string?]> = [
    [".dz-brand", "page.brand", "title"],
    [".dz-site-nav", "page.nav.label", "aria-label"],
    ["#dz-nav-btn-extension", "page.nav.extension"],
    ["#dz-nav-btn-desktop", "page.nav.desktop"],
    ["#dz-nav-legacy", "page.legacy.link"],
    [".help-link", "page.nav.help"],
    [".donate", "page.nav.donate"],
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
