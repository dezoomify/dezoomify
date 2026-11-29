import { t } from "./i18n.ts";

const products = [
  {
    page: "website",
    name: "view.welcome.website",
    description: "view.welcome.webUse",
    illustration: (
      <>
        <rect x="4" y="5" width="40" height="28" rx="3" />
        <path d="M4 12h40m-34-3.5h1m3 0h1" />
        <circle cx="15" cy="18.5" r="1.5" fill="currentColor" stroke="none" />
        <path d="m9 28 8-7 5 4 7-8 10 11" />
      </>
    ),
  },
  {
    page: "browser-extension",
    name: "page.nav.extension",
    description: "view.welcome.extensionUse",
    illustration: (
      <path d="M31 18v-3.5A2.5 2.5 0 0 0 28.5 12H22a4.5 4.5 0 1 0-9 0H8v7a4.5 4.5 0 0 1 0 9v5h10a4 4 0 1 1 8 0h5v-8a4.5 4.5 0 1 0 0-7Z" />
    ),
  },
  {
    page: "desktop-app",
    name: "page.nav.desktop",
    description: "view.welcome.desktopUse",
    illustration: (
      <>
        <rect x="4" y="3" width="40" height="26" rx="3" />
        <path d="M21 29l-1 6m7-6 1 6m-13 0h18" />
        <circle cx="15" cy="11" r="1.5" fill="currentColor" stroke="none" />
        <path d="m9 23 8-7 5 4 7-8 10 11" />
      </>
    ),
  },
] as const;

export function ProductGuide({ desktop }: { desktop: boolean }) {
  return (
    <section className="dz-welcome" aria-label={t("view.welcome.title")}>
      <dl>
        {products.map(({ page, name, description, illustration }) => (
          <div key={page}>
            <dt>
              <a
                href={
                  desktop && page === "website"
                    ? "https://dezoomify.ophir.dev/"
                    : `./help/${page}.html`
                }
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 48 38"
                  width="48"
                  height="38"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  {illustration}
                </svg>
                <span>{t(name)}</span>
              </a>
            </dt>
            <dd>{t(description)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
