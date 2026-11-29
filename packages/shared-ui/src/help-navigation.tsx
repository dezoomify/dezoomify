import { useEffect, useId, useRef } from "react";
import { createRoot } from "react-dom/client";
import { t } from "./i18n.ts";

function HelpNavigation({ website }: { website: boolean }) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const header = trigger.current?.closest("header");
    if (!header) return;
    const observer = new ResizeObserver(() => {
      panel.current?.style.setProperty(
        "--dz-help-top",
        `${header.getBoundingClientRect().bottom}px`,
      );
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  function dismiss() {
    panel.current?.hidePopover();
    trigger.current?.focus();
  }

  const label = website ? t("page.nav.more") : t("page.nav.help");
  return (
    <>
      <button
        type="button"
        ref={trigger}
        popoverTarget={id}
        className="dz-help-trigger"
        aria-label={label}
        title={label}
      >
        {website ? (
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1.25" />
            <circle cx="8" cy="8" r="1.25" />
            <circle cx="13" cy="8" r="1.25" />
          </svg>
        ) : (
          <>
            {label}
            <span aria-hidden="true">▾</span>
          </>
        )}
      </button>
      <section id={id} ref={panel} popover="auto" aria-label={label} className="dz-help-links">
        {!website && (
          <a href="./help/" onClick={dismiss}>
            {t("page.nav.help")}
          </a>
        )}
        <a href="./help/troubleshooting.html" onClick={dismiss}>
          {t("page.footer.faq")}
        </a>
        <hr />
        <a
          href="https://github.com/dezoomify/dezoomify"
          target="_blank"
          rel="noopener"
          onClick={dismiss}
        >
          {t("page.footer.source")}
        </a>
        {!website && (
          <a
            href="https://github.com/sponsors/lovasoa/"
            target="_blank"
            rel="noopener"
            onClick={dismiss}
          >
            {t("page.nav.donate")}
          </a>
        )}
        <a href="./privacy.html" onClick={dismiss}>
          {t("page.footer.privacy")}
        </a>
        <a href="./terms.html" onClick={dismiss}>
          {t("page.footer.terms")}
        </a>
      </section>
    </>
  );
}

export function mountHelpNavigation(
  container: HTMLElement,
  product: "website" | "desktop" = "desktop",
): void {
  createRoot(container).render(<HelpNavigation website={product === "website"} />);
}
