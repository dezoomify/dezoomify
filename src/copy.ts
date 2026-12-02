import { type I18nKey, t } from "@dezoomify/shared-ui";

/** Translate the website shell after the host selects its locale. */
export function localizeWebsite(document: Document): void {
  const labels: Array<[string, I18nKey, string?]> = [
    [".dz-site-nav", "page.nav.label", "aria-label"],
    ["#dz-extension-name", "page.nav.extension"],
    ["#dz-nav-btn-extension .dz-nav-short", "page.nav.extensionShort"],
    ["#dz-desktop-name", "page.nav.desktop"],
    ["#dz-nav-btn-desktop .dz-nav-short", "page.nav.desktopShort"],
    [".help-link span", "page.nav.help"],
    ["#dz-donate-name", "page.nav.donate"],
    [".donate .dz-nav-short", "page.nav.donateShort"],
    [".donate", "page.nav.donateTitle", "title"],
  ];
  for (const [selector, key, attribute] of labels) {
    for (const element of document.querySelectorAll(selector)) {
      if (attribute) element.setAttribute(attribute, t(key));
      else element.textContent = t(key);
    }
  }
}
