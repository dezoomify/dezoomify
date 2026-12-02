import { type ReactNode, useEffect, useState } from "react";

export function CopyableText({
  children,
  className,
  buttonId,
  label,
  copiedMessage,
  failedMessage,
  onCopy,
}: {
  children: ReactNode;
  className: string;
  buttonId?: string;
  label: string;
  copiedMessage: string;
  failedMessage: string;
  onCopy?: () => void | Promise<void>;
}) {
  const [state, setState] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  const copied = state === "copied";
  const pending = state === "pending";

  useEffect(() => {
    if (!copied) return;
    const reset = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(reset);
  }, [copied]);

  async function copy() {
    if (!onCopy || pending) return;
    setState("pending");
    try {
      await onCopy();
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <>
      <div className={`dz-control-group dz-copy-field ${className}`}>
        {children}
        {onCopy ? (
          <button
            id={buttonId}
            type="button"
            className="dz-btn-secondary dz-btn-icon dz-btn-copy"
            aria-label={label}
            aria-disabled={pending}
            title={copied ? copiedMessage : label}
            data-copied={copied}
            onClick={() => void copy()}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path className="dz-copy-icon" d="M8 6V4h11v13h-3M5 8h10v13H5z" />
              <path className="dz-copied-icon" d="m5 12 5 5 9-10" />
            </svg>
          </button>
        ) : null}
      </div>
      {onCopy ? (
        <span className="dz-visually-hidden" role="status">
          {copied ? copiedMessage : null}
        </span>
      ) : null}
      {state === "failed" ? <p role="alert">{failedMessage}</p> : null}
    </>
  );
}
