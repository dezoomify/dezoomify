import { useId, useRef } from "react";
import { createRoot } from "react-dom/client";
import { t } from "./i18n.ts";
import { type PlatformHints, showDesktopAppGuidance, showExtensionGuidance } from "./view.tsx";

function HelpNavigation({ website }: { website?: PlatformHints }) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  function dismiss() {
    panel.current?.hidePopover();
    trigger.current?.focus();
  }

  function openGuide(show: (doc: Document) => void) {
    const button = trigger.current;
    if (!button) return;
    dismiss();
    show(button.ownerDocument);
  }

  return (
    <>
      <button type="button" ref={trigger} popoverTarget={id} className="dz-help-trigger">
        {t("page.nav.help")}
        <span aria-hidden="true">▾</span>
      </button>
      <nav
        id={id}
        ref={panel}
        popover="auto"
        aria-label={t("page.nav.help")}
        className="dz-help-links"
      >
        <a href="./help/" onClick={dismiss}>
          {t("page.nav.help")}
        </a>
        <a href="./help/troubleshooting.html" onClick={dismiss}>
          {t("page.footer.faq")}
        </a>
        {website && (
          <>
            <button type="button" onClick={() => openGuide(showExtensionGuidance)}>
              {t("page.nav.extension")}
            </button>
            <button
              type="button"
              onClick={() => openGuide((doc) => showDesktopAppGuidance(doc, website))}
            >
              {t("page.nav.desktop")}
            </button>
            <a href="/legacy/" onClick={dismiss}>
              {t("page.legacy.link")}
            </a>
          </>
        )}
        <hr />
        <a
          href="https://github.com/dezoomify/dezoomify"
          target="_blank"
          rel="noopener"
          onClick={dismiss}
        >
          {t("page.footer.source")}
        </a>
        <a
          href="https://github.com/sponsors/lovasoa/"
          target="_blank"
          rel="noopener"
          onClick={dismiss}
        >
          {t("page.nav.donate")}
        </a>
        <a href="./privacy.html" onClick={dismiss}>
          {t("page.footer.privacy")}
        </a>
        <a href="./terms.html" onClick={dismiss}>
          {t("page.footer.terms")}
        </a>
      </nav>
    </>
  );
}

export function mountHelpNavigation(container: HTMLElement, website?: PlatformHints): void {
  createRoot(container).render(<HelpNavigation website={website} />);
}
