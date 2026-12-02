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
        className={website ? "dz-btn-ghost dz-btn-icon" : "dz-btn-ghost"}
        aria-label={label}
        title={label}
      >
        {website ? (
          <svg aria-hidden="true" viewBox="0 0 18 18" fill="currentColor">
            <circle cx="3" cy="9" r="1.5" />
            <circle cx="9" cy="9" r="1.5" />
            <circle cx="15" cy="9" r="1.5" />
          </svg>
        ) : (
          <>
            {label}
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path
                d="m3 4.5 3 3 3-3"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </>
        )}
      </button>
      <section
        id={id}
        ref={panel}
        popover="auto"
        aria-label={label}
        className="dz-menu dz-help-links"
      >
        {!website && (
          <a className="dz-btn-ghost dz-menu-action" href="./help/" onClick={dismiss}>
            {t("page.nav.help")}
          </a>
        )}
        <a
          className="dz-btn-ghost dz-menu-action"
          href="./help/troubleshooting.html"
          onClick={dismiss}
        >
          {t("page.footer.faq")}
        </a>
        <hr />
        <a
          className="dz-btn-ghost dz-menu-action"
          href="https://github.com/dezoomify/dezoomify"
          target="_blank"
          rel="noopener"
          onClick={dismiss}
        >
          {t("page.footer.source")}
        </a>
        {!website && (
          <a
            className="dz-btn-ghost dz-menu-action"
            href="https://github.com/sponsors/lovasoa/"
            target="_blank"
            rel="noopener"
            onClick={dismiss}
          >
            {t("page.nav.donate")}
          </a>
        )}
        <a className="dz-btn-ghost dz-menu-action" href="./privacy.html" onClick={dismiss}>
          {t("page.footer.privacy")}
        </a>
        <a className="dz-btn-ghost dz-menu-action" href="./terms.html" onClick={dismiss}>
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
