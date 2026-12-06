import type { WxtBrowser } from "wxt/browser";
import { captureCanvas, findOriginalImage } from "./loaded-image.ts";
import { fetchSource, inspectSourceDocument } from "./source-operations.ts";
import { type SourceMessage, sourcePortName } from "./source-protocol.ts";

type Runtime = Pick<WxtBrowser["runtime"], "onConnect">;
type Port = Parameters<Parameters<Runtime["onConnect"]["addListener"]>[0]>[0];

/** Installed on demand in the isolated world. Only viewer queries cross into MAIN. */
export function installSourceReader(runtime: Runtime) {
  const { token, documentUrl } = inspectSourceDocument();
  const world = globalThis as { __dezoomifySourceReaderInstalled?: boolean };
  if (!world.__dezoomifySourceReaderInstalled) {
    world.__dezoomifySourceReaderInstalled = true;
    runtime.onConnect.addListener((port) => {
      if (port.name === sourcePortName(token)) serve(port);
    });
  }
  return { token, documentUrl };
}

function serve(port: Port) {
  const documentUrl = location.href.split("#")[0];
  const reads = new Map<number, AbortController>();
  const viewers = new Map<string, { port: MessagePort; url: string; openId: number }>();
  const viewerReads = new Map<number, string>();
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    for (const controller of reads.values()) controller.abort();
    reads.clear();
    for (const id of viewers.keys()) closeViewer(id);
  };
  function live() {
    if (closed) return false;
    if (location.href.split("#")[0] === documentUrl) return true;
    disconnect();
    return false;
  }
  function disconnect() {
    close();
    port.disconnect();
  }
  function reply(id: number, result: unknown) {
    if (!live()) return;
    try {
      port.postMessage({ type: "result", id, result });
    } catch {
      disconnect();
    }
  }
  function read(id: number, run: (signal: AbortSignal) => Promise<unknown>) {
    const controller = new AbortController();
    reads.set(id, controller);
    const finish = (result: unknown) => {
      reads.delete(id);
      reply(id, result);
    };
    void run(controller.signal).then(finish, () => finish(undefined));
  }
  function closeViewer(viewerId: string) {
    const viewer = viewers.get(viewerId);
    if (!viewer) return;
    viewers.delete(viewerId);
    viewer.port.postMessage({ type: "close" });
    viewer.port.close();
    for (const [id, owner] of viewerReads) {
      if (owner === viewerId) viewerReads.delete(id);
    }
  }
  function lostViewer(id: number) {
    reply(id, {
      ok: false,
      error: {
        kind: "policy-denied",
        blocked_reason: "source-document-lost",
        transport: "browser-session",
      },
    });
  }
  function openViewer(viewerId: string, id: number) {
    if (viewers.has(viewerId)) {
      lostViewer(id);
      return;
    }
    const channel = new MessageChannel();
    const viewer = channel.port1;
    const url = location.href;
    viewers.set(viewerId, { port: viewer, url, openId: id });
    viewer.onmessage = (event) => forwardViewerReply(event, viewerId, id, url);
    viewerReads.set(id, viewerId);
    window.postMessage(viewerId, location.origin, [channel.port2]);
  }
  function forwardViewerReply(
    { data }: MessageEvent,
    viewerId: string,
    openId: number,
    url: string,
  ) {
    if (data?.type === "ready") forward(openId, { documentUrl: data.documentUrl });
    else if (data?.type === "result" && data.id !== openId) forward(data.id, data.result);

    function forward(id: number, result: unknown) {
      // The page must never answer an HTTP read or another viewer's read.
      if (viewerReads.get(id) !== viewerId) return;
      viewerReads.delete(id);
      if (location.href !== url) lostViewer(id);
      else reply(id, result);
    }
  }

  port.onDisconnect.addListener(close);
  port.onMessage.addListener((message: SourceMessage) => {
    if (!live()) return;
    const { id } = message;
    if (message.type === "cancel") {
      reads.get(id)?.abort();
      const viewerId = viewerReads.get(id);
      if (viewerId && viewers.get(viewerId)?.openId === id) closeViewer(viewerId);
      viewerReads.delete(id);
      return;
    }
    const { query } = message;
    switch (query.kind) {
      case "http":
        read(id, (signal) => fetchSource(query.request, signal));
        break;
      case "original-image":
        read(id, async () => findOriginalImage(query.viewerImages));
        break;
      case "canvas":
        read(id, captureCanvas);
        break;
      case "open-viewer":
        openViewer(query.viewer, id);
        break;
      case "tile": {
        const viewer = viewers.get(query.viewer);
        if (!viewer || viewer.url !== location.href) {
          lostViewer(id);
          return;
        }
        viewerReads.set(id, query.viewer);
        viewer.port.postMessage({
          type: "read-tile",
          id,
          request: query.request,
          extent: query.extent,
        });
        break;
      }
    }
  });
  port.postMessage({ type: "ready", documentUrl: location.href });
}
