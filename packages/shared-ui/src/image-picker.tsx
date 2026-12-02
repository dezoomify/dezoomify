import type { Catalog } from "@dezoomify/wasm-bindings";
import { useEffect, useId, useRef } from "react";
import { t } from "./i18n.ts";

/** Hosts own the choice lifetime, previews, and optional batch action over the catalog. */
export function ImagePicker({
  catalog,
  previews,
  sourceUrl,
  onChoose,
  onDownloadAll,
  onCancel,
  disabled = false,
}: {
  catalog: Catalog;
  previews: ReadonlyMap<number, string>;
  sourceUrl: string;
  onChoose(index: number): void;
  onDownloadAll?(): void;
  onCancel(): void;
  disabled?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const pickerId = useId();
  const cancelLabel = t("view.images.cancel");
  useEffect(() => {
    if (catalog.entries.length) heading.current?.focus();
  }, [catalog]);
  return (
    <section
      className="dz-image-picker"
      aria-labelledby="dz-image-picker-title"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          disabled
        )
          return;
        event.preventDefault();
        if (!event.repeat) onCancel();
      }}
    >
      <header className="dz-actions-row dz-image-picker-head" data-dz-anchor="heading">
        <h2 id="dz-image-picker-title" tabIndex={-1} ref={heading}>
          {t("view.images.title")}
        </h2>
        {onDownloadAll && (
          <button
            type="button"
            id="dz-btn-download-all"
            className="dz-btn-tactile"
            disabled={disabled}
            onClick={onDownloadAll}
          >
            {t("view.images.downloadAll")}
          </button>
        )}
      </header>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable catalog needs keyboard access even while its buttons are disabled. */}
      <ul className="dz-image-list" tabIndex={0} aria-labelledby="dz-image-picker-title">
        {catalog.entries.map((entry, index) => {
          const title = entry.title?.trim() || t("view.images.untitled", { number: index + 1 });
          const url =
            entry.kind === "image-request"
              ? entry.uri
              : entry.sourceUrl || entry.observedOn || sourceUrl;
          const preview = previews.get(index);
          const sizeId = `${pickerId}-size-${index}`;
          return (
            // Catalog positions identify distinct images, including otherwise identical entries.
            // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered catalog slots
            <li key={index} className="dz-image-row">
              <button
                type="button"
                className="dz-image-choice"
                data-dz-image-index={index}
                disabled={disabled}
                aria-label={t("view.images.chooseNamed", { title, number: index + 1 })}
                aria-describedby={sizeId}
                onClick={(event) => {
                  const selection = event.currentTarget.ownerDocument.getSelection?.();
                  // A pointer drag can select the URL and still emit a click.
                  if (
                    event.detail &&
                    selection &&
                    !selection.isCollapsed &&
                    selection.containsNode(event.currentTarget, true)
                  )
                    return;
                  onChoose(index);
                }}
              >
                <span className="dz-image-thumbnail">
                  {preview ? (
                    <img src={preview} alt="" draggable={false} />
                  ) : (
                    <svg
                      viewBox="0 0 24 24"
                      width="24"
                      height="24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      role="img"
                      aria-label={t("view.images.noPreview")}
                    >
                      <title>{t("view.images.noPreview")}</title>
                      <rect x="3" y="3" width="18" height="18" rx="1" />
                      <circle cx="8" cy="8" r="2" />
                      <path d="m3 18 6-6 4 4 3-3 5 5" />
                    </svg>
                  )}
                </span>
                <span className="dz-image-description">
                  <span className="dz-image-title" title={title}>
                    {title}
                  </span>
                  <span className="dz-image-url" title={url}>
                    {url}
                  </span>
                  <span className="dz-image-size" id={sizeId}>
                    {entry.size
                      ? `${entry.size.width} × ${entry.size.height} px`
                      : t("view.images.unknownSize")}
                  </span>
                </span>
                <span className="dz-image-arrow">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M5 12h14m-6-6 6 6-6 6" />
                  </svg>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="dz-actions-row dz-image-picker-foot">
        <span className="dz-image-catalog-count">
          {t("view.images.count", { count: catalog.entries.length })}
        </span>
        <button
          type="button"
          id="dz-btn-cancel"
          className="dz-btn-tactile dz-image-picker-cancel"
          disabled={disabled}
          aria-label={cancelLabel}
          aria-keyshortcuts="Escape"
          onClick={onCancel}
        >
          {cancelLabel}
          <kbd>{t("view.images.escapeKey")}</kbd>
        </button>
      </div>
    </section>
  );
}
