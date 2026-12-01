import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProxyRelayDeps } from "./proxy.ts";
import { handleProxyHttpRequest } from "./proxy-http.ts";

function requestSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (req.destroyed) {
    controller.abort();
    return controller.signal;
  }
  // A normal request body end must not cancel an in-flight upstream fetch.
  req.once("aborted", () => controller.abort());
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
}

function requestBody(req: IncomingMessage): ReadableStream<Uint8Array<ArrayBuffer>> {
  // Rejecting an oversized upload must leave the socket open for the error response.
  const chunks = req.iterator({ destroyOnReturn: false });
  return new ReadableStream(
    {
      async pull(controller) {
        const chunk = await chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      async cancel() {
        await chunks.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

export async function handleNodeProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  { fetchUpstream }: Partial<Pick<ProxyRelayDeps, "fetchUpstream">> = {},
): Promise<void> {
  const signal = requestSignal(req, res);
  const method = req.method ?? "";
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const body = method === "POST" ? requestBody(req) : null;
  const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
  const result = await handleProxyHttpRequest(
    { method, headers, body, signal },
    origin,
    fetchUpstream,
  );
  if (result.body === undefined) {
    res.writeHead(result.status, result.headers);
    res.end();
    return;
  }
  const bytes =
    typeof result.body === "string" ? Buffer.from(result.body, "utf8") : Buffer.from(result.body);
  res.writeHead(result.status, { ...result.headers, "content-length": bytes.byteLength });
  res.end(bytes);
}
