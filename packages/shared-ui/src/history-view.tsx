import { detailOf } from "./failure.ts";
import { HISTORY_MAX, type HistoryEntry, type HistoryRow } from "./history.ts";
import { getLocale, t } from "./i18n.ts";
import type { ViewCallbacks, ViewContext } from "./view-types.ts";

function timeAgo(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 365 * 86400],
    ["month", 30 * 86400],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  const [unit, duration] = units.find(([, duration]) => seconds >= duration) ?? ["second", 1];
  return new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" }).format(
    -Math.floor(seconds / duration),
    unit,
  );
}

function Welcome() {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable guide needs keyboard access in the native webview.
    <section className="dz-welcome" aria-labelledby="dz-welcome-title" tabIndex={0}>
      <h2 id="dz-welcome-title">{t("view.welcome.title")}</h2>
      <p>{t("view.welcome.tiles")}</p>
      <dl>
        <div>
          <dt>{t("view.welcome.website")}</dt>
          <dd>{t("view.welcome.webUse")}</dd>
        </div>
        <div>
          <dt>{t("page.nav.extension")}</dt>
          <dd>{t("view.welcome.extensionUse")}</dd>
        </div>
        <div>
          <dt>{t("page.nav.desktop")}</dt>
          <dd>{t("view.welcome.desktopUse")}</dd>
        </div>
      </dl>
    </section>
  );
}

export function RecentPicturesOrWelcome({
  callbacks,
  ctx,
  onSelect,
}: {
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  onSelect(entry: HistoryEntry): void;
}) {
  const entries = ctx?.history;
  if (!entries) return null;
  if (entries.length === 0) {
    return ctx?.product === "website" || ctx?.product === "desktop" ? <Welcome /> : null;
  }
  return (
    <section
      className="dz-history-section"
      id="dz-history"
      aria-labelledby="dz-history-title"
      aria-description={t("view.history.localOnly")}
    >
      <header className="dz-history-header">
        <h2 className="dz-history-title" id="dz-history-title">
          {t("view.history.title")}
        </h2>
        {callbacks.onClearHistory ? (
          <button
            type="button"
            className="dz-history-clear"
            id="dz-history-clear"
            onClick={callbacks.onClearHistory}
          >
            {t("view.history.clear")}
          </button>
        ) : null}
      </header>
      <ul className="dz-history-scroll" aria-labelledby="dz-history-title">
        {entries.slice(0, HISTORY_MAX).map((entry) => (
          <HistoryEntryRow
            key={`${entry.at}-${entry.url}`}
            entry={entry}
            callbacks={callbacks}
            now={ctx?.historyNow}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </section>
  );
}

function readablePath(url: URL) {
  const path = url.pathname + url.search + url.hash;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

function HistoryEntryRow({
  entry,
  callbacks,
  now,
  onSelect,
}: {
  entry: HistoryRow;
  callbacks: ViewCallbacks;
  now?: number;
  onSelect(entry: HistoryEntry): void;
}) {
  const url = new URL(entry.url);
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  const hasTitle = Boolean(title) && !/^https?:\/\//i.test(title);
  const label = hasTitle ? title : url.host;
  const detail = hasTitle ? url.host : readablePath(url);
  const image = hasTitle ? title : url.host + detail;
  const date = new Date(entry.at);
  return (
    <li className="dz-history-row">
      <button
        type="button"
        className="dz-history-main"
        title={entry.url}
        aria-label={t("view.history.useAddress", { image })}
        onClick={() => onSelect(entry)}
      >
        <bdi className="dz-history-name">{label}</bdi>
        <bdi className="dz-history-address">{detail}</bdi>
      </button>
      <div className="dz-history-meta">
        {entry.width && entry.height ? (
          <span>
            {entry.width} × {entry.height} px
          </span>
        ) : null}
        <time dateTime={date.toISOString()} title={date.toLocaleString(getLocale())}>
          {now === undefined ? date.toLocaleDateString(getLocale()) : timeAgo(entry.at, now)}
        </time>
      </div>
      <HistoryResult entry={entry} onOpen={callbacks.onOpenHistory} />
      <RemoveHistoryButton entry={entry} label={image} onRemove={callbacks.onRemoveHistory} />
    </li>
  );
}

function historyResultStatus(entry: HistoryRow, file: boolean) {
  if (entry.opening) return "opening";
  if (file)
    return entry.outputState === "available" ? undefined : (entry.outputState ?? "checking");
  return entry.status;
}

function HistoryResult({
  entry,
  onOpen,
}: {
  entry: HistoryRow;
  onOpen: ViewCallbacks["onOpenHistory"];
}) {
  const saved = onOpen ? entry.savedOutput : undefined;
  const status = historyResultStatus(entry, Boolean(saved));
  return (
    <div
      className="dz-history-result"
      title={entry.outputError ? detailOf(entry.outputError) : undefined}
    >
      {saved ? (
        <button
          type="button"
          className="dz-history-output"
          title={saved.filename}
          disabled={entry.opening || entry.outputState === "deleted"}
          aria-label={t("view.history.openImage", { image: saved.filename })}
          onClick={() => void onOpen?.(entry)}
        >
          {saved.filename}
        </button>
      ) : null}
      {status ? <span data-status={status}>{t(`view.history.status.${status}`)}</span> : null}
      {entry.outputError && entry.outputState !== "unavailable" ? (
        <span role="alert" title={detailOf(entry.outputError)}>
          {t("view.history.openFailed")}
        </span>
      ) : null}
    </div>
  );
}

function RemoveHistoryButton({
  entry,
  label,
  onRemove,
}: {
  entry: HistoryRow;
  label: string;
  onRemove: ViewCallbacks["onRemoveHistory"];
}) {
  if (!onRemove) return null;
  return (
    <button
      type="button"
      className="dz-history-remove"
      aria-label={t("view.history.removeImage", { image: label })}
      title={t("view.history.remove")}
      onClick={(event) => {
        event.stopPropagation();
        onRemove(entry);
      }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
      >
        <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />
      </svg>
    </button>
  );
}
