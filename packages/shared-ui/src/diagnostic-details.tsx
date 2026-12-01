import type { Error as JobError } from "@dezoomify/wasm-bindings";
import { useId, useState } from "react";
import { CopyableText } from "./copyable-text.tsx";
import { type DiagnosticReport, formatDiagnosticReport } from "./diagnostics.ts";
import { causeOf, plainMessageFor } from "./failure.ts";
import { t } from "./i18n.ts";
import { isValidInputUrl } from "./source-url.ts";
import { hostFromUrl } from "./view-helpers.ts";
import type { ViewCallbacks } from "./view-types.ts";

const ISSUE_URL_PREFIX = "https://github.com/dezoomify/dezoomify/issues/new?";
// Leave room for GitHub to re-encode the draft URL in its sign-in redirect.
const ISSUE_URL_MAX_LENGTH = 4096;

export function diagnosticIssueUrl(report: DiagnosticReport, error?: JobError): string {
  const input = String(report.context.input ?? "");
  const source = isValidInputUrl(input) ? input : "";
  const host = source ? hostFromUrl(source) : "Dezoomify";
  const product =
    report.context.product === "extension" || report.context.product === "desktop"
      ? report.context.product
      : "website";
  const version = report.context.version ? ` (${report.context.version})` : "";
  const facts = report.outcome?.fields;
  const kind = error ? causeOf(error).kind : (facts?.["error.kind"] ?? facts?.kind);
  const summary = [
    `Dezoomify ${product}${version}`,
    report.outcome?.event === "completed" ? "Dezoomify saved an image." : "",
    error ? plainMessageFor(error, host, product) : "",
    kind ? `Error code: ${kind}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const prompt = "Describe what happened and what you expected.";
  const params = new URLSearchParams({
    title: `${host} : ${product} report`,
    labels: `unconfirmed,${product}`,
  });
  const draft = (body: string) => {
    params.set("body", body);
    return `${ISSUE_URL_PREFIX}${params}`;
  };
  const intro = [source, summary, prompt].filter(Boolean).join("\n\n");
  const full = draft(`${intro}\n\n${formatDiagnosticReport(report).replace(/^/gm, "    ")}`);
  if (full.length <= ISSUE_URL_MAX_LENGTH) return full;

  const attach = "Copy or save the complete diagnostics in Dezoomify and attach them here.";
  const shortReport = formatDiagnosticReport({
    ...report,
    records: [],
    omitted_records: report.omitted_records + report.records.length,
  }).replace(/^/gm, "    ");
  const shortened = draft(`${intro}\n\n${attach}\n\n${shortReport}`);
  if (shortened.length <= ISSUE_URL_MAX_LENGTH) return shortened;

  const withoutReport = draft(`${intro}\n\n${attach}`);
  if (withoutReport.length <= ISSUE_URL_MAX_LENGTH) return withoutReport;
  params.set("title", "Dezoomify report");
  return draft(`Paste the source address. ${prompt}\n\n${attach}`);
}

const toolPaths = {
  save: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  external: "M14 4h6v6m0-6L10 14m1-8H5v13h13v-6",
};

function ToolIcon({ name }: { name: keyof typeof toolPaths }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={toolPaths[name]} />
    </svg>
  );
}

export function DiagnosticDetails({
  report,
  callbacks,
  error,
  failed,
  hideIssueLink,
}: {
  report: DiagnosticReport;
  callbacks: ViewCallbacks;
  error?: JobError;
  failed?: boolean;
  hideIssueLink?: boolean;
}) {
  const contentId = useId();
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<DiagnosticReport>();
  const [loadFailed, setLoadFailed] = useState(false);
  const { onCopyText, onOpenExternalLink, onLoadDiagnostics } = callbacks;
  const shown = loaded ?? report;
  async function load(): Promise<DiagnosticReport> {
    if (!onLoadDiagnostics) return report;
    try {
      const result = await onLoadDiagnostics();
      setLoaded(result);
      setLoadFailed(false);
      return result;
    } catch {
      setLoadFailed(true);
      return report;
    }
  }
  return (
    <div className="dz-details dz-section-divider" data-dz-anchor="diagnostics">
      <div className="dz-diagnostic-toolbar">
        <button
          type="button"
          className="dz-summary"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => {
            setOpen(!open);
            if (!open) void load();
          }}
        >
          {t("view.job.techDetails")}
        </button>
        {callbacks.onSaveDiagnostics ? (
          <button
            type="button"
            className="dz-btn-ghost dz-diagnostic-save"
            aria-label={t("view.diagnostics.save")}
            title={t("view.diagnostics.save")}
            onClick={async () => {
              try {
                await callbacks.onSaveDiagnostics?.(await load());
              } catch {
                setLoadFailed(true);
              }
            }}
          >
            <ToolIcon name="save" />
            <span className="dz-diagnostic-label">{t("view.diagnostics.save")}</span>
            <span className="dz-diagnostic-short">{t("view.diagnostics.saveShort")}</span>
          </button>
        ) : null}
        {!hideIssueLink && (
          <a
            className={failed ? "dz-btn-secondary dz-diagnostic-report--error" : "dz-btn-ghost"}
            aria-label={t("view.fail.reportBug")}
            title={t("view.fail.reportBug")}
            href={diagnosticIssueUrl(shown, error)}
            target="_blank"
            rel="noopener"
            onClick={
              onLoadDiagnostics && onOpenExternalLink
                ? async (event) => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenExternalLink(diagnosticIssueUrl(await load(), error));
                  }
                : undefined
            }
          >
            <ToolIcon name="external" />
            <span className="dz-diagnostic-label">{t("view.fail.reportBug")}</span>
            <span className="dz-diagnostic-short">{t("view.diagnostics.reportShort")}</span>
          </a>
        )}
      </div>
      {loadFailed ? <p role="alert">{t("view.diagnostics.loadFailed")}</p> : null}
      <div id={contentId} hidden={!open}>
        <CopyableText
          className="dz-diagnostics"
          buttonId="dz-btn-copy-diagnostics"
          label={t("desktop.copy.diagnostics")}
          copiedMessage={t("desktop.copy.copied")}
          failedMessage={t("view.diagnostics.copyFailed")}
          onCopy={onCopyText && (async () => onCopyText(formatDiagnosticReport(await load())))}
        >
          <pre className="dz-log" id="dz-job-diagnostics">
            {formatDiagnosticReport(shown)}
          </pre>
        </CopyableText>
      </div>
    </div>
  );
}
