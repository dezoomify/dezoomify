import { useId } from "react";
import { t } from "./i18n.ts";

const products = [
  {
    page: "website",
    name: "view.welcome.website",
    description: "view.welcome.webUse",
    illustration: (
      <>
        <circle cx="20" cy="20" r="14" fill="currentColor" fillOpacity=".08" />
        <g transform="rotate(-22 20 20)">
          <ellipse cx="20" cy="20" rx="6.5" ry="14" />
          <path d="M6 20h28M8.4 12.2c6.2 3.5 17 3.5 23.2 0M8.4 27.8c6.2-3.5 17-3.5 23.2 0" />
        </g>
      </>
    ),
  },
  {
    page: "browser-extension",
    name: "page.nav.extension",
    description: "view.welcome.extensionUse",
    illustration: (
      <>
        <path d="M11 7h19a3 3 0 0 1 3 3v3" opacity=".5" />
        <rect x="5" y="12" width="25" height="20" rx="3" fill="currentColor" fillOpacity=".08" />
        <path d="M5 18h25m-21-3h1" />
        <path d="m22 23 12 5-5 1.5-1.8 5z" fill="currentColor" strokeLinejoin="round" />
      </>
    ),
  },
  {
    page: "desktop-app",
    name: "page.nav.desktop",
    description: "view.welcome.desktopUse",
    illustration: (
      <>
        <path d="m5 24 15 8 15-8m-30 5 15 8 15-8" opacity=".62" />
        <path d="m5 18 15-8 15 8-15 8z" fill="currentColor" fillOpacity=".13" />
        <path d="m12.5 14 15 8m-15 0 15-8" opacity=".65" />
      </>
    ),
  },
] as const;

export function ProductGuide({ desktop }: { desktop: boolean }) {
  const id = useId();
  return (
    <section className="dz-welcome" aria-label={t("view.welcome.title")}>
      {!desktop && <p className="dz-entry-intro">{t("view.welcome.tiles")}</p>}
      <ul>
        {products.map(({ page, name, description, illustration }) => (
          <li key={page}>
            <a
              href={
                desktop && page === "website"
                  ? "https://dezoomify.ophir.dev/"
                  : `./help/${page}.html`
              }
              aria-label={t(name)}
              aria-describedby={`${id}-${page}`}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 40 40"
                width="34"
                height="34"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {illustration}
              </svg>
              <strong>{t(name)}</strong>
              <span id={`${id}-${page}`}>{t(description)}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
