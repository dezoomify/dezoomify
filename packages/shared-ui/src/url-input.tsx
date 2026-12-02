import type { ReactElement, SubmitEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { CloseIcon } from "./close-icon.tsx";
import { t } from "./i18n.ts";

/** The canonical URL entry and submit control used by graphical products. */
export function UrlInput({
  initialUrl,
  selection,
  focusReady,
  onSubmit,
}: {
  initialUrl?: string;
  selection?: { url: string };
  focusReady?: Promise<void>;
  onSubmit(url: string): void;
}): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(Boolean(initialUrl));

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    let active = true;
    // A launch URL can replace the idle form with a job in the same turn.
    const focus = () => {
      const doc = input.ownerDocument;
      if (
        active &&
        doc.activeElement === doc.body &&
        !doc.defaultView?.matchMedia?.("(any-pointer: coarse)").matches
      ) {
        input.focus({ preventScroll: true });
      }
    };
    if (focusReady) void focusReady.then(focus);
    else queueMicrotask(focus);
    return () => {
      active = false;
    };
  }, [focusReady]);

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
      input.focus({ preventScroll: true });
    }
  }, [selection]);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const url = inputRef.current?.value.trim() ?? "";
    if (!url) return inputRef.current?.focus();
    onSubmit(url);
  };

  return (
    <form className="dz-form dz-control-group" onSubmit={submit}>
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
        <span className="dz-visually-hidden">{t("view.job.sourceLabel")}</span>
      </label>
      <div className="dz-input-wrapper" data-dz-anchor="address">
        <input
          ref={inputRef}
          type="url"
          id="dz-url-input"
          className="dz-field dz-field--inset dz-url-field"
          placeholder={t("view.input.placeholder")}
          required
          defaultValue={initialUrl ?? ""}
          onChange={(event) => setHasValue(event.currentTarget.value.length > 0)}
        />
        <button
          type="button"
          className="dz-btn-ghost dz-btn-icon"
          id="dz-btn-clear"
          title={t("view.idle.clearTitle")}
          aria-label={t("view.idle.clearTitle")}
          hidden={!hasValue}
          onClick={() => {
            const input = inputRef.current;
            if (!input) return;
            input.value = "";
            setHasValue(false);
            input.focus();
          }}
        >
          <CloseIcon />
        </button>
      </div>
      <div className="dz-button-row">
        <button
          type="submit"
          className="dz-btn-tactile dz-source-submit"
          aria-label={t("view.input.start")}
          title={t("view.input.start")}
        >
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
