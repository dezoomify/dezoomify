import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  DiagnosticDetails,
  diagnosticIssueUrl,
} from "../packages/shared-ui/src/diagnostic-details.tsx";
import { createDiagnosticRecorder } from "../packages/shared-ui/src/diagnostics.ts";
import { act, click, makeContainer, onCleanup } from "./react-dom.mjs";

const report = (detail) => {
  const d = createDiagnosticRecorder({
    id: "test",
    now: () => 0,
    context: { input: "https://host/a%2Fb?token=SECRET&page=2", version: "test" },
  });
  d.record("warn", "request-failed", { http: 403, preview: "challenge" });
  if (detail) d.record("debug", "request", { detail });
  d.finish("failed", { kind: "tile-failed" });
  return d.report();
};
test("issue draft includes the full report when it fits", () => {
  const r = report();
  const url = new URL(diagnosticIssueUrl(r));
  const body = url.searchParams.get("body");
  assert.match(body, /tile-failed/);
  assert.match(body, /challenge/);
  assert.ok(body.includes(r.context.input));
});
test("an oversized timeline leaves the source and problem evidence in the issue draft", () => {
  const r = report("界".repeat(1000));
  const url = new URL(diagnosticIssueUrl(r));
  assert.ok(Buffer.byteLength(url.href) <= 4096);
  const body = url.searchParams.get("body");
  assert.ok(body.includes(r.context.input));
  assert.match(body, /challenge/);
  assert.match(body, /attach them here/);
  assert.doesNotMatch(body, /界/);
});
test("issue draft can still be opened for a long source address", () => {
  const r = report();
  r.context.input = `https://host/${"界".repeat(1000)}`;
  const url = new URL(diagnosticIssueUrl(r));
  assert.ok(Buffer.byteLength(url.href) <= 4096);
  assert.match(url.searchParams.get("body"), /Paste the source address/);
});
test("issue draft identifies the source and product and explains structured failures", () => {
  for (const product of ["website", "extension", "desktop"]) {
    const d = createDiagnosticRecorder({
      id: "refusal",
      now: () => 0,
      context: { input: "https://collection.example/item", product },
    });
    const error = {
      kind: "http-error",
      status: 403,
      transport: "direct",
      request: "https://images.example/info.json",
      detail: "Server said ```denied```",
    };
    d.finish("failed", error);
    const url = new URL(diagnosticIssueUrl(d.report(), error));
    assert.equal(url.searchParams.get("title"), `collection.example : ${product} report`);
    assert.equal(url.searchParams.get("labels"), `unconfirmed,${product}`);
    const body = url.searchParams.get("body");
    assert.ok(body.startsWith("https://collection.example/item\n"));
    assert.match(body, /403/);
    assert.match(body, /Error code: http-error/);
    assert.match(body, /images\.example\/info\.json/);
  }
});
test("failed clipboard leaves selectable diagnostics and a retry copies the report", async () => {
  const el = makeContainer();
  const root = createRoot(el);
  onCleanup(() => root.unmount());
  let rejectCopy = true;
  let copied;
  act(() =>
    root.render(
      createElement(DiagnosticDetails, {
        report: report(),
        callbacks: {
          onCopyText: async (text) => {
            if (rejectCopy) throw Error("denied");
            copied = text;
          },
        },
      }),
    ),
  );
  act(() => click(el.querySelector('[aria-expanded="false"]')));
  const copy = el.querySelector('button[aria-label="Copy diagnostics"]');
  await act(async () => click(copy));
  assert.match(el.querySelector('[role="alert"]').textContent, /Could not copy/);
  assert.equal(el.querySelector('[role="status"]').textContent, "");
  assert.equal(copy.title, "Copy diagnostics");
  assert.match(el.querySelector("pre").textContent, /challenge/);

  rejectCopy = false;
  await act(async () => click(copy));
  assert.equal(copied, el.querySelector("pre").textContent);
  assert.equal(el.querySelector('[role="alert"]'), null);
  assert.match(el.querySelector('[role="status"]').textContent, /Copied/);
});

test("save and report use the full diagnostics without opening the log", async () => {
  const el = makeContainer();
  const root = createRoot(el);
  onCleanup(() => root.unmount());
  const full = report("full native diagnostics");
  let saved;
  let opened;
  act(() =>
    root.render(
      createElement(DiagnosticDetails, {
        report: report(),
        failed: true,
        callbacks: {
          onLoadDiagnostics: async () => full,
          onSaveDiagnostics: (value) => {
            saved = value;
          },
          onOpenExternalLink: (url) => {
            opened = new URL(url);
          },
        },
      }),
    ),
  );
  const toggle = el.querySelector('[aria-expanded="false"]');
  const save = el.querySelector('[aria-label="Save diagnostic report"]');
  const issue = el.querySelector('[aria-label="Report a bug on GitHub"]');
  await act(async () => click(issue));
  assert.match(opened.searchParams.get("body"), /full native diagnostics/);
  await act(async () => click(save));
  assert.equal(saved, full);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
});
