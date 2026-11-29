import type { ReactElement, SubmitEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { t } from "./i18n.ts";

/** The canonical URL entry and submit control used by graphical products. */
export function UrlInput({
  initialUrl,
  selection,
  onSubmit,
}: {
  initialUrl?: string;
  selection?: { url: string };
  onSubmit(url: string): void;
}): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(Boolean(initialUrl));

  useEffect(() => {
    // A launch URL can replace the idle form with a job in the same turn.
    queueMicrotask(() => {
      const input = inputRef.current;
      if (input && input.ownerDocument.activeElement === input.ownerDocument.body) {
        input.focus({ preventScroll: true });
      }
    });
  }, []);

  useEffect(() => {
    const input = inputRef.current;
    if (input && !input.value && initialUrl) {
      input.value = initialUrl;
      setHasValue(true);
    }
  }, [initialUrl]);

  useEffect(() => {
    const input = inputRef.current;
    if (input && selection) {
      input.value = selection.url;
      setHasValue(true);
      input.focus();
    }
  }, [selection]);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const url = inputRef.current?.value.trim() ?? "";
    if (!url) return inputRef.current?.focus();
    onSubmit(url);
  };

  return (
    <form className="dz-form" onSubmit={submit}>
      <label className="dz-source-label" htmlFor="dz-url-input" data-dz-anchor="source">
        <svg
          aria-hidden="true"
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        >
          <path d="m10 14 4-4m-6 2-2 2a3.5 3.5 0 0 0 5 5l3-3m2-4 2-2a3.5 3.5 0 0 0-5-5l-3 3" />
        </svg>
        <span>{t("view.job.sourceLabel")}</span>
      </label>
      <div className="dz-input-wrapper" data-dz-anchor="address">
        <input
          ref={inputRef}
          type="url"
          id="dz-url-input"
          className="dz-input"
          placeholder={t("view.input.placeholder")}
          required
          defaultValue={initialUrl ?? ""}
          onChange={(event) => setHasValue(event.currentTarget.value.length > 0)}
        />
        <button
          type="button"
          className="dz-input-clear"
          id="dz-btn-clear"
          title={t("view.idle.clearTitle")}
          aria-label={t("view.idle.clearTitle")}
          style={{ display: hasValue ? "flex" : "none" }}
          onClick={() => {
            const input = inputRef.current;
            if (!input) return;
            input.value = "";
            setHasValue(false);
            input.focus();
          }}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          >
            <path d="m4 4 8 8m0-8-8 8" />
          </svg>
        </button>
      </div>
      <div className="dz-button-row">
        <button type="submit" className="dz-btn-tactile" title={t("view.input.start")}>
          <span>{t("view.input.start")}</span>
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 8h10m-4-4 4 4-4 4" />
          </svg>
        </button>
      </div>
    </form>
  );
}
