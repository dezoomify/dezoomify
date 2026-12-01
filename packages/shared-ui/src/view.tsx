// Host-neutral React views for progress, interaction, and output.

import type { Error as JobError } from "@dezoomify/wasm-bindings";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { JobActivity } from "./activity.ts";
import { CloseIcon } from "./close-icon.tsx";
import { CopyableText } from "./copyable-text.tsx";
import { canRetry, causeOf, httpStatusOf, isDiscoveryFailure, plainMessageFor } from "./failure.ts";
import { HistorySection } from "./history-view.tsx";
import type { Presentation, ResolutionChoice } from "./presentation.ts";
import { ProductGuide } from "./product-guide.tsx";
import { captureScreen, setDialogOrigin } from "./screen-motion.ts";
import { formatPixelCount, hostFromUrl } from "./view-helpers.ts";
import type { PlatformHints, ViewCallbacks, ViewContext, ViewRenderOptions } from "./view-types.ts";

export { DEFAULT_PAGE_TITLE, jobPageTitle } from "./view-helpers.ts";
export type {
  PlatformHints,
  ViewCallbacks,
  ViewContext,
  ViewPhase,
  ViewRenderOptions,
} from "./view-types.ts";

import { formatElapsed, renderCompletion, renderSaveGuidance } from "./components.ts";
import { DiagnosticDetails, diagnosticIssueUrl } from "./diagnostic-details.tsx";
import { t } from "./i18n.ts";
import { Notice, NoticeAction, NoticeActions } from "./notice.tsx";
import { RetryActions } from "./retry-actions.tsx";
import { UrlInput } from "./url-input.tsx";

const logoUrl = new URL("../../../favicon.svg?no-inline", import.meta.url).href;

function ExtensionGuideButton({
  onOpen,
  product,
}: {
  onOpen: React.MouseEventHandler<HTMLButtonElement>;
  product?: ViewContext["product"];
}) {
  if (product === "extension") return null;
  return (
    <button type="button" className="dz-guidance-item" id="dz-card-extension" onClick={onOpen}>
      <div className="dz-guidance-item-header">
        <svg
          className="dz-guidance-icon"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <line x1="3" y1="9" x2="21" y2="9" />
          <line x1="9" y1="21" x2="9" y2="9" />
        </svg>
        <span className="dz-guidance-item-title">{t("view.display.extTitle")}</span>
      </div>
      <span className="dz-guidance-item-desc">{t("view.display.extDesc")}</span>
    </button>
  );
}

function DesktopGuideButton({
  onOpen,
  description,
}: {
  onOpen: React.MouseEventHandler<HTMLButtonElement>;
  description: string;
}) {
  return (
    <button type="button" className="dz-guidance-item" id="dz-card-desktop" onClick={onOpen}>
      <div className="dz-guidance-item-header">
        <svg
          className="dz-guidance-icon"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="20" height="14" rx="2" />
          <line x1="8" y1="21" x2="16" y2="21" />
          <line x1="12" y1="17" x2="12" y2="21" />
        </svg>
        <span className="dz-guidance-item-title">{t("view.display.deskTitle")}</span>
      </div>
      <span className="dz-guidance-item-desc">{description}</span>
    </button>
  );
}

/**
 * Browser-limits notice: automatic selection took a smaller known level, so
 * the banner names the selected and maximum resolutions and offers the
 * desktop app through one contextual action. Browser hosts opt in with
 * `offerDesktopApp`; the desktop product never does.
 */
function ResolutionNotice({
  choice,
  callbacks,
  sourceUrl,
  hostDocument,
  hints,
}: {
  choice: ResolutionChoice;
  callbacks: ViewCallbacks;
  sourceUrl?: string;
  hostDocument: Document;
  hints?: PlatformHints;
}) {
  const dims = (size: { width: number; height: number }) => `${size.width}×${size.height}`;
  return (
    <Notice
      id="dz-resolution-notice"
      className="dz-resolution-notice dz-section-divider"
      tone="warning"
      title={t("view.resolution.title")}
      message={t("view.resolution.sizes", {
        selected: dims(choice.selected),
        maximum: dims(choice.maximum),
      })}
      messageId="dz-resolution-message"
      actions={
        <NoticeActions>
          <NoticeAction
            primary
            id="dz-btn-download-desktop"
            onClick={(event) =>
              showDesktopHandoff(
                hostDocument,
                event.currentTarget,
                sourceUrl,
                callbacks.onCopyText,
                hints,
              )
            }
          >
            {t("view.resolution.download")}
          </NoticeAction>
        </NoticeActions>
      }
    />
  );
}

/** Resolution notice for browser hosts that offer the desktop app. */
function resolutionNoticeOf(
  presentation: Presentation,
  callbacks: ViewCallbacks,
  ctx: ViewContext | undefined,
  hostDocument: Document,
): ReactElement | null {
  const choice = ctx?.offerDesktopApp ? presentation.resolution : undefined;
  if (!choice) return null;
  return (
    <ResolutionNotice
      choice={choice}
      callbacks={callbacks}
      sourceUrl={ctx?.desktopSourceUrl}
      hints={ctx?.platformHints}
      hostDocument={hostDocument}
    />
  );
}

// Input / history.

function IdleView({
  callbacks,
  ctx,
  options,
}: {
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  options?: ViewRenderOptions;
}) {
  const [selection, setSelection] = useState<{ url: string }>();
  const showWelcome =
    ctx?.history?.length === 0 && (ctx.product === "website" || ctx.product === "desktop");
  return (
    <>
      {ctx?.product === "extension" && (
        <h1 className="dz-product-mark">
          <img src={logoUrl} width={30} height={30} alt="" />
          <span>Dezoomify</span>
        </h1>
      )}
      <div className="dz-entry-controls">
        <div className="dz-entry-source">
          {showWelcome && (
            <>
              <img className="dz-entry-mark" src={logoUrl} width={128} height={128} alt="" />
              <p className="dz-entry-intro">{t("view.welcome.tiles")}</p>
            </>
          )}
          <UrlInput
            initialUrl={ctx?.initialUrl}
            selection={selection}
            onSubmit={callbacks.onSubmitUrl}
          />
        </div>
        {options?.idleBeforeHistory}
      </div>
      {showWelcome ? (
        <ProductGuide desktop={ctx.product === "desktop"} />
      ) : (
        <HistorySection
          callbacks={callbacks}
          ctx={ctx}
          onSelect={(entry) => setSelection({ url: entry.url })}
        />
      )}
    </>
  );
}

// Live job.

interface JobDerived {
  paused: boolean;
  step: string;
  sourceUrl: string;
  timeText: string;
  countsText: string;
  determinate: boolean;
  tiles: boolean;
  current: number;
  total: number;
  active: number;
  donePct: number;
}

function jobProgress(presentation: Presentation, ctx?: ViewContext) {
  const current = presentation.progress?.current ?? 0;
  const total = presentation.progress?.total ?? 0;
  const pixels = presentation.progress?.unit === "pixels";
  const determinate = total > 0;
  const tiles = determinate && !pixels;
  const donePct = determinate ? Math.max(0, Math.min(100, (current / total) * 100)) : 0;
  const activeTiles = presentation.progress?.activeTiles ?? ctx?.currentProgress?.active ?? 0;
  const active = tiles ? Math.max(0, Math.min(activeTiles, Math.max(0, total - current))) : 0;
  return { current, total, pixels, determinate, tiles, donePct, active };
}

function jobTiming(
  activity: JobActivity,
  preparing: boolean,
  progress: ReturnType<typeof jobProgress>,
  estimate?: number,
) {
  const { current, total, determinate } = progress;
  const now = activity.now;
  const startedAt = activity.startedAt ?? now;
  const timerNow = preparing ? now : (activity.pausedAt ?? now);
  const elapsedMs = Math.max(0, timerNow - startedAt - (activity.pausedDurationMs ?? 0));
  const elapsed = formatElapsed(elapsedMs);
  const lastProgressAt = activity.lastProgressAt ?? startedAt;
  const stalledMs = Math.max(0, timerNow - lastProgressAt);
  const showStalled = stalledMs >= 10000 && !preparing;
  const estimatedTotalMs = preparing
    ? undefined
    : (estimate ??
      (determinate && current >= 2 && elapsedMs >= 2000
        ? Math.round((elapsedMs / current) * total)
        : undefined));
  const timeText = elapsed
    ? `${elapsed}${typeof estimatedTotalMs === "number" && estimatedTotalMs > elapsedMs ? ` / ~${formatElapsed(estimatedTotalMs)}` : ""}`
    : "";
  return { timeText, showStalled };
}

function jobCounts({
  determinate,
  pixels,
  current,
  total,
}: ReturnType<typeof jobProgress>): string {
  if (!determinate) return "";
  if (pixels)
    return t("view.job.pixelCounts", {
      current: formatPixelCount(current),
      total: formatPixelCount(total),
    });
  return t("view.job.countsFull", { current, total });
}

function jobStep(
  presentation: Presentation,
  activity: JobActivity,
  paused: boolean,
  retrying: number,
  stalled: boolean,
): string {
  if (paused) return t("view.job.paused");
  if (retrying > 0) return t("view.job.retryingTiles", { count: retrying });
  if (stalled) return t("view.job.waiting", { host: hostFromUrl(activity.url) });
  if (presentation.detailKey) return t(presentation.detailKey, presentation.detailVars);
  return t(presentation.headlineKey, presentation.headlineVars);
}

function deriveJob(presentation: Presentation, ctx?: ViewContext): JobDerived {
  // Clock readings are host-injected; hosts without timing get the zero epoch.
  const activity: JobActivity = ctx?.jobActivity ?? { now: 0 };
  const progress = jobProgress(presentation, ctx);
  const { current, total, active, determinate, tiles, donePct } = progress;
  const retrying = Math.max(0, Math.min(ctx?.currentProgress?.retrying ?? 0, active));
  const preparing = presentation.headlineKey === "view.step.saving";
  const paused = !preparing && (presentation.paused || activity.paused === true);
  const { timeText, showStalled } = jobTiming(
    activity,
    preparing,
    progress,
    ctx?.currentProgress?.estimatedTotalMs,
  );
  const sourceUrl = ctx?.sourceUrl ?? activity.url ?? "";
  return {
    paused,
    step: jobStep(presentation, activity, paused, retrying, showStalled),
    sourceUrl,
    timeText,
    countsText: jobCounts(progress),
    determinate,
    tiles,
    current,
    total,
    active,
    donePct,
  };
}

function progressValueText(d: JobDerived, presentation: Presentation): string {
  if (!d.determinate) return d.step;
  if (presentation.progress?.unit === "pixels") return d.countsText;
  return t("view.job.progressValue", {
    done: d.current,
    active: d.active,
    remaining: Math.max(0, d.total - d.current - d.active),
  });
}

function JobProgressTrack({ job, text }: { job: JobDerived; text: string }) {
  const track = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!job.tiles || !track.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(track.current);
    return () => observer.disconnect();
  }, [job.tiles]);

  const variant = job.tiles ? " dz-progress-tiles" : job.determinate ? "" : " dz-indeterminate";
  // Keep four pixels of color and a two-pixel gap for each individually visible tile.
  const segmented = job.tiles && width >= job.total * 6;
  const tileStyle = job.tiles
    ? ({
        "--dz-tile-count": job.total,
        "--dz-tiles-done": `${job.donePct}%`,
        "--dz-tiles-active-end": `${((job.current + job.active) / job.total) * 100}%`,
      } as CSSProperties)
    : undefined;
  return (
    <div
      ref={track}
      className={`dz-progress-track${variant}${segmented ? " dz-progress-segmented" : ""}`}
      id="dz-job-track"
      role="progressbar"
      aria-valuenow={job.determinate ? job.current : undefined}
      aria-valuemin={0}
      aria-valuemax={job.total || 100}
      aria-label={job.step}
      aria-valuetext={text}
      title={text}
      style={tileStyle}
    >
      {job.tiles ? null : (
        <div
          className="dz-progress-done"
          id="dz-job-bar"
          style={{ width: job.determinate ? `${job.donePct}%` : "35%" }}
        />
      )}
    </div>
  );
}

function JobView({
  presentation,
  callbacks,
  ctx,
  hostDocument,
}: {
  presentation: Presentation;
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  hostDocument: Document;
}) {
  const d = deriveJob(presentation, ctx);
  if (presentation.retryApproval) {
    return (
      <Notice
        id="dz-retry"
        className="dz-retry-section"
        tone="warning"
        title={t("view.retry.title")}
        message={t("view.retry.explanation")}
        details={<p>{t("view.retry.summary", { done: d.current, total: d.total })}</p>}
        actions={
          callbacks.onRetryChoice ? <RetryActions onAnswer={callbacks.onRetryChoice} /> : null
        }
      />
    );
  }

  const acquisitionControls = presentation.headlineKey !== "view.step.saving";
  const progressText = progressValueText(d, presentation);
  const togglePause = d.paused ? callbacks.onResume : callbacks.onPause;
  const pauseLabel = t(d.paused ? "view.job.resume" : "view.job.pause");
  return (
    <div className={`dz-view-body dz-job-section${d.paused ? " dz-job-paused" : ""}`}>
      {d.sourceUrl ? (
        <div className="dz-job-source-row" id="dz-job-source-line">
          <span className="dz-job-source-label" data-dz-anchor="source">
            {t("view.job.sourceLabel")}
          </span>
          <bdi
            className="dz-source-url"
            id="dz-job-source-url"
            data-dz-anchor="address"
            title={d.sourceUrl}
            dir="ltr"
          >
            {d.sourceUrl}
          </bdi>
        </div>
      ) : null}
      <div className="dz-progress-header">
        <span className="dz-progress-status" data-dz-anchor="heading">
          <span className="dz-pulse" aria-hidden="true" />
          <span id="dz-job-step-text" role="status">
            {d.step}
          </span>
        </span>
        <div className="dz-progress-metrics">
          <span id="dz-job-counts">{d.countsText}</span>
          <span id="dz-job-time">{d.timeText}</span>
        </div>
      </div>
      <div className="dz-progress-rail">
        <div className="dz-progress-buttons">
          {acquisitionControls && togglePause && (
            <button
              type="button"
              className="dz-btn-secondary dz-btn-icon"
              id={d.paused ? "dz-btn-resume" : "dz-btn-pause"}
              aria-label={pauseLabel}
              title={pauseLabel}
              onClick={togglePause}
            >
              <span className="dz-play-pause" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="dz-btn-secondary dz-btn-icon"
            id="dz-btn-cancel"
            aria-label={t("view.job.stopReturn")}
            title={t("view.job.stopReturn")}
            onClick={() => callbacks.onCancel()}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="1" />
            </svg>
          </button>
        </div>
        <JobProgressTrack job={d} text={progressText} />
      </div>
      {resolutionNoticeOf(presentation, callbacks, ctx, hostDocument)}
    </div>
  );
}

// Display-only, completed, failed, cancelled, generic.

const statusDigits = [
  "111101101101111",
  "010110010010111",
  "111001111100111",
  "111001011001111",
  "101101111001001",
  "111100111001111",
  "111100111101111",
  "111001001010010",
  "111101111101111",
  "111101111001111",
];

function OutcomeMark({ failed, status }: { failed: boolean; status?: number }) {
  const digits =
    status && status >= 100 && status <= 599 && Number.isInteger(status)
      ? String(status).split("")
      : null;
  return (
    <div className="dz-outcome-mark">
      {digits ? (
        <svg className="dz-outcome-code" viewBox="0 0 87 39" fill="currentColor" aria-hidden="true">
          {digits.flatMap((digit, column) =>
            Array.from(statusDigits[Number(digit)], (tile, cell) => {
              if (tile === "0") return null;
              const x = column * 32 + (cell % 3) * 8;
              const y = Math.floor(cell / 3) * 8;
              return <rect key={`${x}-${y}`} x={x} y={y} width="7" height="7" rx="0.75" />;
            }),
          )}
        </svg>
      ) : (
        <svg
          className="dz-outcome-symbol"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {failed ? <path d="M12 6v7m0 4h.01" /> : <path d="m6 12 4 4 8-8" />}
        </svg>
      )}
    </div>
  );
}

function DisplayOnlyView({
  callbacks,
  hostDocument,
  ctx,
}: {
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  hostDocument: Document;
}) {
  const guidance = renderSaveGuidance(false);
  return (
    <div className="dz-view-body dz-notice-section">
      <div className="dz-notice-header" data-dz-anchor="heading">
        <svg
          className="dz-notice-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        <div>
          <h2 className="dz-notice-title">{t("view.display.title")}</h2>
          <p className="dz-notice-message">{guidance}</p>
        </div>
      </div>
      <div className="dz-guidance-section">
        <h3 className="dz-guidance-title">{t("view.display.waysTitle")}</h3>
        <div className="dz-guidance-grid">
          <ExtensionGuideButton
            onOpen={(event) => showExtensionGuidance(hostDocument, event.currentTarget)}
            product={ctx?.product}
          />
          <DesktopGuideButton
            onOpen={(event) =>
              showDesktopAppGuidance(hostDocument, ctx?.platformHints, event.currentTarget)
            }
            description={t("view.display.deskDescClean")}
          />
        </div>
      </div>
      <div className="dz-actions-row">
        {callbacks.onReset ? (
          <button
            type="button"
            className="dz-btn-secondary"
            id="dz-btn-reset"
            onClick={() => callbacks.onReset?.()}
          >
            {t("view.display.startOver")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function CompletedView({
  presentation,
  callbacks,
  ctx,
  hostDocument,
}: {
  presentation: Presentation;
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  hostDocument: Document;
}) {
  const [outputAction, setOutputAction] = useState<"open" | "folder" | null>(null);
  const [outputError, setOutputError] = useState<{
    action: "open" | "folder";
    kind: string;
  } | null>(null);
  async function runOutputAction(action: "open" | "folder", callback?: () => Promise<void>) {
    if (!callback || outputAction) return;
    setOutputError(null);
    setOutputAction(action);
    try {
      await callback();
    } catch (error) {
      const kind =
        error && typeof error === "object" && "kind" in error && typeof error.kind === "string"
          ? error.kind
          : "invoke-failed";
      setOutputError({ action, kind });
    } finally {
      setOutputAction(null);
    }
  }
  const output = presentation.output;
  const saved =
    output?.disposition === "native-publication" ||
    output?.disposition === "browser-save-initiated";
  const title = saved ? t("desktop.done.title") : t("view.done.readyTitle");
  const summary = completionSummary(presentation, saved);
  const showSaveButton = output?.disposition === "browser-save-ready" && !!callbacks.onSave;
  const guidance = saved ? t("desktop.done.saved") : renderSaveGuidance(true);
  return (
    <section className="dz-outcome dz-completed-section" aria-labelledby="dz-completed-title">
      <div className="dz-outcome-main">
        <OutcomeMark failed={false} />
        <div className="dz-outcome-copy">
          <h2
            className="dz-outcome-title dz-completed-title"
            id="dz-completed-title"
            data-dz-anchor="heading"
          >
            {title}
          </h2>
          <p className="dz-completed-summary">{summary}</p>
          <p className="dz-completed-guidance">{guidance}</p>
          {ctx?.discoveryFallback ? <p>{t("view.done.fallback")}</p> : null}
          <div className="dz-actions-row dz-outcome-actions">
            {callbacks.onOpenOutput ? (
              <button
                type="button"
                className="dz-btn-tactile"
                id="dz-btn-open"
                disabled={outputAction !== null}
                onClick={() => void runOutputAction("open", callbacks.onOpenOutput)}
              >
                {t("desktop.done.open")}
              </button>
            ) : null}
            {callbacks.onRevealOutput ? (
              <button
                type="button"
                className="dz-btn-secondary"
                id="dz-btn-reveal"
                disabled={outputAction !== null}
                onClick={() => void runOutputAction("folder", callbacks.onRevealOutput)}
              >
                {t("desktop.done.reveal")}
              </button>
            ) : null}
            {showSaveButton ? (
              <button
                type="button"
                className="dz-btn-tactile"
                id="dz-btn-save"
                onClick={() => callbacks.onSave?.()}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                {t("view.done.saveNow")}
              </button>
            ) : null}
            {callbacks.onReset ? (
              <button
                type="button"
                className="dz-btn-secondary"
                id="dz-btn-another"
                onClick={() => callbacks.onReset?.()}
              >
                {t("view.done.another")}
              </button>
            ) : null}
          </div>
          {outputError ? (
            <p id="dz-open-error" role="alert">
              {t(
                outputError.kind === "output-not-found"
                  ? "desktop.done.missingError"
                  : outputError.action === "folder"
                    ? "desktop.done.folderError"
                    : "desktop.done.openError",
              )}{" "}
              ({outputError.kind})
            </p>
          ) : null}
        </div>
      </div>
      {resolutionNoticeOf(presentation, callbacks, ctx, hostDocument)}
    </section>
  );
}

function completionSummary(presentation: Presentation, saved: boolean): string | null {
  const output = presentation.output;
  const canvas = output?.canvas;
  if (saved || !output?.format)
    return canvas ? t("desktop.done.size", { width: canvas.width, height: canvas.height }) : null;
  return canvas
    ? renderCompletion(canvas.width, canvas.height, `image/${output?.format}`)
    : t("view.done.ready");
}

function FailedView({
  presentation,
  callbacks,
  ctx,
  hostDocument,
  guideDiscovery,
}: {
  presentation: Presentation;
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  hostDocument: Document;
  guideDiscovery: boolean;
}) {
  const error: JobError = presentation.error ?? { kind: "internal" };
  const product = ctx?.product ?? "website";
  const discovery = isDiscoveryFailure(error);
  const helpUrl =
    product === "extension"
      ? "https://dezoomify.ophir.dev/help/finding-the-image-address.html"
      : "./help/finding-the-image-address.html";
  const source = failureSource(ctx);
  const { onCopyText } = callbacks;
  const actions = <FailureActions error={error} callbacks={callbacks} secondary={guideDiscovery} />;
  return (
    <section
      id="dz-failure"
      className="dz-outcome dz-error-section"
      aria-labelledby="dz-failure-title"
    >
      <div className="dz-outcome-copy dz-failure-intro" role="alert" aria-atomic="true">
        <div className="dz-failure-heading">
          <OutcomeMark failed status={httpStatusOf(error)} />
          <h2 id="dz-failure-title" className="dz-outcome-title" data-dz-anchor="heading">
            {t("view.fail.title")}
          </h2>
        </div>
        <p id="dz-error-message">{plainMessageFor(error, hostFromUrl(source), product)}</p>
      </div>
      {guideDiscovery ? (
        <DiscoveryRecovery
          offerExtension={product === "website"}
          issueUrl={ctx?.diagnosticReport && diagnosticIssueUrl(ctx.diagnosticReport, error)}
          hostDocument={hostDocument}
        />
      ) : (
        actions
      )}
      {source ? (
        <CopyableText
          className="dz-outcome-source"
          label={t("view.desktop.handoffCopy")}
          copiedMessage={t("desktop.copy.copied")}
          failedMessage={t("view.desktop.handoffCopyFailed")}
          onCopy={onCopyText && (() => onCopyText(source))}
        >
          <bdi className="dz-failure-source" title={source} data-dz-anchor="address">
            {source}
          </bdi>
        </CopyableText>
      ) : null}
      <div className="dz-failure-links">
        {discovery && (
          <a className="dz-failure-help" href={helpUrl} target="_blank" rel="noopener">
            {t("view.fail.helpTitle")}
          </a>
        )}
        {guideDiscovery && actions}
      </div>
      {!guideDiscovery && (
        <FailureProductGuides error={error} ctx={ctx} hostDocument={hostDocument} />
      )}
    </section>
  );
}

function FailureActions({
  error,
  callbacks,
  secondary,
}: {
  error: JobError;
  callbacks: ViewCallbacks;
  secondary: boolean;
}) {
  const retry = canRetry(error) ? callbacks.onRetrySameUrl : undefined;
  const { onReset } = callbacks;
  if (!retry && !onReset) return null;
  return (
    <NoticeActions>
      {retry && (
        <NoticeAction primary={!secondary} id="dz-btn-try-again" onClick={retry}>
          {t("view.fail.retry")}
        </NoticeAction>
      )}
      {onReset && (
        <button
          type="button"
          className={secondary ? "dz-btn-ghost" : "dz-btn-secondary"}
          id="dz-btn-start-over"
          onClick={onReset}
        >
          {t("view.display.startOver")}
        </button>
      )}
    </NoticeActions>
  );
}

function DiscoveryRecovery({
  offerExtension,
  issueUrl,
  hostDocument,
}: {
  offerExtension: boolean;
  issueUrl?: string;
  hostDocument: Document;
}) {
  if (!offerExtension && !issueUrl) return null;
  return (
    <div className="dz-discovery-recovery">
      {offerExtension && (
        <div className="dz-recovery-step">
          <p>{t("view.fail.extensionLivePage")}</p>
          <NoticeAction
            primary
            id="dz-card-extension"
            aria-haspopup="dialog"
            onClick={(event) => showExtensionGuidance(hostDocument, event.currentTarget)}
          >
            {t("view.fail.tryExtension")}
          </NoticeAction>
        </div>
      )}
      {issueUrl && (
        <div className="dz-recovery-step">
          <p>{t(offerExtension ? "view.fail.reportAfterExtension" : "view.fail.reportPageDesc")}</p>
          <a
            className={offerExtension ? "dz-btn-secondary" : "dz-btn-tactile"}
            href={issueUrl}
            target="_blank"
            rel="noopener"
          >
            {t("view.fail.reportBug")}
          </a>
        </div>
      )}
    </div>
  );
}

function FailureProductGuides({
  error,
  ctx,
  hostDocument,
}: {
  error: JobError;
  ctx?: ViewContext;
  hostDocument: Document;
}) {
  const product = ctx?.product ?? "website";
  const cause = causeOf(error);
  const refused = cause.kind === "http-error" && [401, 403, 406].includes(cause.status);
  const proxy = "transport" in cause && cause.transport === "metadata-proxy";
  const offerExtension = product !== "extension" && (isDiscoveryFailure(error) || refused || proxy);
  const offerDesktop =
    product !== "desktop" &&
    (proxy ||
      cause.kind === "limit-exceeded" ||
      cause.kind === "plan-invalid" ||
      cause.kind === "output-unavailable" ||
      cause.kind === "proxy-budget-exceeded" ||
      cause.kind === "size-limit");
  if (!offerExtension && !offerDesktop) return null;
  const openExtensionGuide: React.MouseEventHandler<HTMLButtonElement> = (event) =>
    showExtensionGuidance(hostDocument, event.currentTarget);
  return (
    <div className="dz-outcome-recovery">
      {offerExtension ? <ExtensionGuideButton onOpen={openExtensionGuide} /> : null}
      {offerDesktop ? (
        <DesktopGuideButton
          onOpen={(event) =>
            showDesktopAppGuidance(hostDocument, ctx?.platformHints, event.currentTarget)
          }
          description={t("view.fail.deskDescLimits")}
        />
      ) : null}
    </div>
  );
}

function failureSource(ctx?: ViewContext): string {
  if (typeof ctx?.sourceUrl === "string") return ctx.sourceUrl;
  return typeof ctx?.jobActivity?.url === "string" ? ctx.jobActivity.url : "";
}

function CancelledView({ callbacks }: { callbacks: ViewCallbacks }) {
  return (
    <div className="dz-view-body dz-notice-section">
      <h2
        data-dz-anchor="heading"
        className="dz-notice-title"
        style={{ color: "var(--dz-text-primary)" }}
      >
        {t("view.cancel.title")}
      </h2>
      <p className="dz-notice-message">{t("view.cancel.message")}</p>
      <div className="dz-actions-row">
        {callbacks.onReset ? (
          <button
            type="button"
            className="dz-btn-secondary"
            id="dz-btn-reset"
            onClick={() => callbacks.onReset?.()}
          >
            {t("view.display.startOver")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

// Root renderer.

const cardLayouts: Record<Presentation["phase"], string> = {
  idle: "",
  job: " dz-centered-card",
  "display-only": "",
  completed: " dz-centered-card dz-outcome-card",
  failed: " dz-centered-card dz-outcome-card",
  cancelled: "",
};

function SharedView({
  presentation,
  callbacks,
  ctx,
  options,
  hostDocument,
}: {
  presentation: Presentation;
  callbacks: ViewCallbacks;
  ctx?: ViewContext;
  options?: ViewRenderOptions;
  hostDocument: Document;
}) {
  const phase = presentation.phase;
  const guideDiscovery =
    phase === "failed" &&
    ctx?.product !== "desktop" &&
    presentation.error !== undefined &&
    isDiscoveryFailure(presentation.error);
  const report =
    ctx?.diagnosticReport && (phase !== "idle" || options?.replace) ? (
      <DiagnosticDetails
        key={ctx.diagnosticReport.id}
        report={ctx.diagnosticReport}
        error={presentation.error ?? ctx?.discoveryFallback}
        failed={phase === "failed"}
        hideIssueLink={guideDiscovery}
        callbacks={callbacks}
      />
    ) : null;
  const diagnostics =
    report && options?.diagnosticsRoot ? createPortal(report, options.diagnosticsRoot) : report;
  if (options?.replace)
    return (
      <>
        {options.replace}
        {diagnostics}
      </>
    );
  const extensionPanel = ctx?.product === "extension" ? " dz-view--panel" : "";
  return (
    <div className={`dz-card${extensionPanel}${cardLayouts[phase]}`} data-view-phase={phase}>
      {phase === "idle" ? <IdleView callbacks={callbacks} ctx={ctx} options={options} /> : null}
      {phase === "job" ? (
        <JobView
          presentation={presentation}
          callbacks={callbacks}
          ctx={ctx}
          hostDocument={hostDocument}
        />
      ) : null}
      {phase === "display-only" ? (
        <DisplayOnlyView callbacks={callbacks} ctx={ctx} hostDocument={hostDocument} />
      ) : null}
      {phase === "completed" ? (
        <CompletedView
          key={ctx?.outputKey}
          presentation={presentation}
          callbacks={callbacks}
          ctx={ctx}
          hostDocument={hostDocument}
        />
      ) : null}
      {phase === "failed" ? (
        <FailedView
          presentation={presentation}
          callbacks={callbacks}
          ctx={ctx}
          hostDocument={hostDocument}
          guideDiscovery={guideDiscovery}
        />
      ) : null}
      {phase === "cancelled" ? <CancelledView callbacks={callbacks} /> : null}
      {options?.after}
      {diagnostics}
    </div>
  );
}

const roots = new WeakMap<HTMLElement, { root: Root; screen: ReactElement["type"] }>();

/** Release the mounted view and its effects. The container can be rendered again. */
export function unmountView(container: HTMLElement): void {
  roots.get(container)?.root.unmount();
  roots.delete(container);
}

export function renderView(
  container: HTMLElement,
  presentation: Presentation,
  callbacks: ViewCallbacks,
  ctx?: ViewContext,
  options?: ViewRenderOptions,
): void {
  const screen =
    options?.replace?.type ??
    (presentation.retryApproval
      ? "retry"
      : (presentation.output?.disposition ?? presentation.headlineKey));
  const previous = roots.get(container);
  const move = previous && previous.screen !== screen ? captureScreen(container) : undefined;
  const root = previous?.root ?? createRoot(container);
  roots.set(container, { root, screen });
  flushSync(() =>
    root.render(
      <SharedView
        presentation={presentation}
        callbacks={callbacks}
        ctx={ctx}
        options={options}
        hostDocument={container.ownerDocument}
      />,
    ),
  );
  move?.();
}

// Overlays (guidance modal, choosers, consent).

function ModalCard({
  id,
  title,
  subtitle,
  body,
  actions,
  hostDocument,
  showClose = true,
  onClose,
}: {
  id?: string;
  title: string;
  subtitle?: string;
  body: ReactNode;
  actions?: ReactNode;
  hostDocument: Document;
  showClose?: boolean;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const focusable = () =>
      Array.from(
        dialog.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
        ) ?? [],
      );
    (focusable()[0] ?? dialog.current)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (dialog.current?.parentElement?.inert) return;
      if (e.key === "Escape") onClose();
      if (e.key === "Tab")
        trapModalFocus(e, focusable(), dialog.current, hostDocument.activeElement);
    };
    hostDocument.addEventListener("keydown", onKey);
    return () => hostDocument.removeEventListener("keydown", onKey);
  }, [hostDocument, onClose]);
  return (
    <div
      id={id}
      ref={dialog}
      tabIndex={-1}
      className="dz-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dz-modal-title"
    >
      <div className="dz-modal-card dz-dialog-surface">
        <div className="dz-modal-header">
          <h2 id="dz-modal-title" className="dz-modal-title">
            {title}
          </h2>
          {showClose ? (
            <button
              type="button"
              className="dz-btn-ghost dz-btn-icon dz-modal-close"
              aria-label={t("view.modal.closeDialog")}
              title={t("view.modal.closeTitle")}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          ) : null}
        </div>
        <div className="dz-modal-content">
          {subtitle ? <p className="dz-modal-subtitle">{subtitle}</p> : null}
          <div className="dz-modal-body">{body}</div>
          {actions ? <div className="dz-modal-actions">{actions}</div> : null}
        </div>
      </div>
    </div>
  );
}

function trapModalFocus(
  event: KeyboardEvent,
  items: HTMLElement[],
  dialog: HTMLElement | null,
  active: Element | null,
): void {
  const first = items[0],
    last = items.at(-1);
  if (!first || !last) {
    event.preventDefault();
    dialog?.focus();
    return;
  }
  if (!items.includes(active as HTMLElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

let removeOverlay: (() => void) | undefined;

function mountOverlay(
  hostDocument: Document,
  invoker: HTMLElement | undefined,
  render: (close: () => void) => ReactElement,
): void {
  removeOverlay?.();
  const previousFocus = invoker ?? (hostDocument.activeElement as HTMLElement | null);
  const host = hostDocument.createElement("div");
  const trigger = () =>
    previousFocus?.isConnected
      ? previousFocus
      : hostDocument.getElementById(previousFocus?.id ?? "");
  setDialogOrigin(host, trigger());
  hostDocument.body.appendChild(host);
  const root = createRoot(host);
  const deactivate = () => {
    if (host.inert) return;
    host.inert = true;
    trigger()?.focus();
  };
  const remove = () => {
    if (removeOverlay !== remove) return;
    deactivate();
    removeOverlay = undefined;
    host.remove();
    root.unmount();
  };
  const close = () => {
    if (host.inert) return;
    setDialogOrigin(host, trigger());
    deactivate();
    const transitions = host.querySelector(".dz-modal-card")?.getAnimations?.() ?? [];
    if (transitions.length)
      void Promise.allSettled(transitions.map((transition) => transition.finished)).then(remove);
    else remove();
  };
  removeOverlay = remove;
  flushSync(() => root.render(render(close)));
}

export function openModal(
  hostDocument: Document,
  title: string,
  subtitle: string,
  content: ReactNode,
): void {
  mountOverlay(hostDocument, undefined, (close) => (
    <ModalCard
      title={title}
      subtitle={subtitle}
      hostDocument={hostDocument}
      onClose={close}
      body={<div>{content}</div>}
      actions={
        <button
          type="button"
          className="dz-btn-tactile dz-modal-ok"
          style={{ minWidth: "100px" }}
          onClick={close}
        >
          {t("view.modal.ok")}
        </button>
      }
    />
  ));
}

// Guidance dialogs.

function detectPlatform(hints?: PlatformHints) {
  const platform = `${hints?.userAgent ?? ""} ${hints?.platform ?? ""}`.toLowerCase();
  if (/android|iphone|ipad|ipod|mobile/.test(platform)) return undefined;
  if (platform.includes("win")) return "windows";
  if (platform.includes("mac")) return "macos";
  if (platform.includes("linux")) return "linux";
  return undefined;
}

const RELEASES_URL = "https://github.com/dezoomify/dezoomify/releases/latest";

function DesktopDownloadLinks({ hints }: { hints?: PlatformHints }) {
  const preferred = detectPlatform(hints);
  const installers = [
    { platform: "windows", extension: "exe" },
    { platform: "macos", extension: "dmg" },
    { platform: "linux", extension: "AppImage" },
  ] as const;
  return (
    <ul className="dz-modal-list dz-desktop-downloads">
      {[...installers]
        .sort((a, b) => Number(b.platform === preferred) - Number(a.platform === preferred))
        .map(({ platform, extension }) => (
          <li key={platform}>
            <a
              href={`${RELEASES_URL}/download/dezoomify-desktop.${extension}`}
              className={platform === preferred ? "dz-btn-tactile" : undefined}
            >
              {t(`view.desktop.download.${platform}`)}
            </a>
          </li>
        ))}
    </ul>
  );
}

function DesktopHandoffBody({
  sourceUrl,
  onCopy,
  hints,
}: {
  sourceUrl?: string;
  onCopy?: ViewCallbacks["onCopyText"];
  hints?: PlatformHints;
}) {
  const urlId = useId();
  return (
    <div className="dz-modal-steps">
      <div className="dz-modal-step">
        <span className="dz-modal-step-num">1</span>
        <div>
          <DesktopDownloadLinks hints={hints} />
          <p>{t("view.desktop.handoffInstall")}</p>
        </div>
      </div>
      <div className="dz-modal-step">
        <span className="dz-modal-step-num">2</span>
        <div className="dz-desktop-source">
          {sourceUrl ? (
            <>
              <label htmlFor={urlId}>{t("view.desktop.handoffPaste")}</label>
              <CopyableText
                className="dz-desktop-address"
                label={t("view.desktop.handoffCopy")}
                copiedMessage={t("view.desktop.handoffCopied")}
                failedMessage={t("view.desktop.handoffCopyFailed")}
                onCopy={onCopy && (() => onCopy(sourceUrl))}
              >
                <input
                  id={urlId}
                  type="text"
                  readOnly
                  value={sourceUrl}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </CopyableText>
              <p>{t("view.desktop.handoffStart")}</p>
              <p className="dz-modal-subtitle">{t("view.desktop.handoffAccess")}</p>
            </>
          ) : (
            <p>{t("view.desktop.handoffUnavailable")}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function showDesktopHandoff(
  hostDocument: Document,
  invoker: HTMLElement,
  sourceUrl?: string,
  onCopy?: ViewCallbacks["onCopyText"],
  hints?: PlatformHints,
): void {
  mountOverlay(hostDocument, invoker, (close) => (
    <ModalCard
      title={t("view.desktop.handoffTitle")}
      hostDocument={hostDocument}
      onClose={close}
      body={<DesktopHandoffBody sourceUrl={sourceUrl} onCopy={onCopy} hints={hints} />}
    />
  ));
}

export function showDesktopAppGuidance(
  hostDocument: Document,
  hints?: PlatformHints,
  invoker?: HTMLElement,
): void {
  mountOverlay(hostDocument, invoker, (close) => (
    <ModalCard
      title={t("view.desktop.title")}
      subtitle={t("view.desktop.subtitle")}
      hostDocument={hostDocument}
      onClose={close}
      body={
        <>
          <div className="dz-modal-download-box">
            <DesktopDownloadLinks hints={hints} />
          </div>
          <div className="dz-modal-section">
            <div className="dz-modal-section-title">{t("view.desktop.whyTitle")}</div>
            <ul className="dz-modal-list">
              <li>
                <strong>{t("view.desktop.why1Title")}</strong> {t("view.desktop.why1Body")}
              </li>
              <li>
                <strong>{t("view.desktop.why2Title")}</strong> {t("view.desktop.why2Body")}
              </li>
              <li>
                <strong>{t("view.desktop.why3Title")}</strong> {t("view.desktop.why3Body")}
              </li>
            </ul>
          </div>
          <div className="dz-modal-section">
            <div className="dz-modal-section-title">{t("view.desktop.howTitle")}</div>
            <div className="dz-modal-steps">
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">1</span>
                <div>{t("view.desktop.step1")}</div>
              </div>
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">2</span>
                <div>{t("view.desktop.step2")}</div>
              </div>
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">3</span>
                <div>{t("view.desktop.step3")}</div>
              </div>
            </div>
          </div>
          <div className="dz-modal-cli-box">
            <div className="dz-modal-cli-header">
              <strong>{t("view.desktop.cliTitle")}</strong>
            </div>
            <p className="dz-modal-cli-desc">{t("view.desktop.cliDesc")}</p>
            <div className="dz-modal-cli-links">
              <a
                href={RELEASES_URL}
                target="_blank"
                rel="noopener"
                className="dz-btn-secondary"
                style={{ height: "32px", fontSize: "0.85rem" }}
              >
                {t("view.desktop.cliLink")}
              </a>
              <code
                style={{
                  fontFamily: "var(--dz-font-mono)",
                  fontSize: "0.82rem",
                  padding: "0.35rem 0.6rem",
                  background: "rgba(0,0,0,0.04)",
                  borderRadius: "4px",
                  border: "1px solid var(--dz-surface-border)",
                }}
              >
                cargo install dezoomify-cli
              </code>
            </div>
          </div>
        </>
      }
    />
  ));
}

const CHROME_STORE_URL =
  "https://chromewebstore.google.com/detail/dezoomify/iapjjopjejpelnfdonefbffahmcndfbm";
const FIREFOX_STORE_URL = "https://addons.mozilla.org/en-US/firefox/addon/dezoomify/";

export function showExtensionGuidance(hostDocument: Document, invoker?: HTMLElement): void {
  mountOverlay(hostDocument, invoker, (close) => (
    <ModalCard
      title={t("view.ext.title")}
      subtitle={t("view.ext.subtitle")}
      hostDocument={hostDocument}
      onClose={close}
      body={
        <>
          <div className="dz-modal-stores">
            <a
              href={CHROME_STORE_URL}
              target="_blank"
              rel="noopener"
              className="dz-btn-secondary dz-btn-store"
            >
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <circle cx="12" cy="12" r="4" />
                <line x1="21.17" y1="8" x2="12" y2="8" />
                <line x1="3.95" y1="6.06" x2="8.54" y2="14" />
                <line x1="10.88" y1="21.94" x2="15.46" y2="14" />
              </svg>
              <div>
                <div style={storeLabelStyle}>{t("view.ext.availableOn")}</div>
                <div style={storeNameStyle}>{t("view.ext.chromeStore")}</div>
              </div>
            </a>
            <a
              href={FIREFOX_STORE_URL}
              target="_blank"
              rel="noopener"
              className="dz-btn-secondary dz-btn-store"
            >
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M12 2a10 10 0 0 1 10 10c0 5.52-4.48 10-10 10S2 17.52 2 12c0-2.5 1-4.8 2.6-6.5C7.2 9 8 13 12 14c0-2 1-3.5 2.5-4.5C13 8 11.5 6 12 2z" />
              </svg>
              <div>
                <div style={storeLabelStyle}>{t("view.ext.availableOn")}</div>
                <div style={storeNameStyle}>{t("view.ext.firefoxStore")}</div>
              </div>
            </a>
          </div>
          <div className="dz-modal-section">
            <div className="dz-modal-section-title">{t("view.ext.whyTitle")}</div>
            <ul className="dz-modal-list">
              <li>
                <strong>{t("view.ext.why1Title")}</strong> {t("view.ext.why1Body")}
              </li>
              <li>
                <strong>{t("view.ext.why2Title")}</strong> {t("view.ext.why2Body")}
              </li>
              <li>
                <strong>{t("view.ext.why3Title")}</strong> {t("view.ext.why3Body")}
              </li>
            </ul>
          </div>
          <div className="dz-modal-section">
            <div className="dz-modal-section-title">{t("view.ext.howTitle")}</div>
            <div className="dz-modal-steps">
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">1</span>
                <div>{t("view.ext.step1")}</div>
              </div>
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">2</span>
                <div>{t("view.ext.step2")}</div>
              </div>
              <div className="dz-modal-step">
                <span className="dz-modal-step-num">3</span>
                <div>{t("view.ext.step3")}</div>
              </div>
            </div>
          </div>
        </>
      }
    />
  ));
}

const storeLabelStyle = {
  fontSize: "0.72rem",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  opacity: 0.8,
} as const;
const storeNameStyle = { fontWeight: 700, fontSize: "0.98rem" } as const;
