import { readResponseBytes } from "../../packages/browser-runtime/src/response-body.ts";
import { handleProxyRequest, type ProxyRelayDeps } from "./proxy.ts";
import { buildProxyCorsHeaders } from "./security.ts";

const MAX_REQUEST_BODY_BYTES = 64 * 1024;
type ProxyHttpRequest = Pick<Request, "method" | "headers" | "body" | "signal">;
type ProxyHttpResponse = {
  status: number;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
};

function jsonResponse(
  status: number,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): ProxyHttpResponse {
  return {
    status,
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function readBoundedJson(request: ProxyHttpRequest): Promise<unknown> {
  try {
    const bytes = await readResponseBytes(request, MAX_REQUEST_BODY_BYTES, request.signal);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export async function handleProxyHttpRequest(
  request: ProxyHttpRequest,
  websiteOrigin: string,
  fetchUpstream: ProxyRelayDeps["fetchUpstream"] = (url, init) =>
    fetch(url, { ...init, redirect: "manual" }),
): Promise<ProxyHttpResponse> {
  const origin = request.headers.get("origin") ?? undefined;
  const cors = buildProxyCorsHeaders(websiteOrigin, origin);
  const noStore = { ...cors, "cache-control": "no-store" };
  if (request.method === "OPTIONS") {
    if (cors["access-control-allow-origin"] === undefined) {
      return { status: 403, headers: noStore };
    }
    return {
      status: 204,
      headers: {
        ...cors,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type, range",
        "access-control-max-age": "600",
      },
    };
  }

  if (request.method !== "POST") return deny(405, "method");
  const parsed = await readBoundedJson(request);
  if (parsed === null || typeof parsed !== "object") return deny(400, "malformed-body");
  const { targetUrl, protocolVersion } = parsed as {
    targetUrl?: unknown;
    protocolVersion?: unknown;
  };
  if (typeof targetUrl !== "string" || typeof protocolVersion !== "number") {
    return deny(422, "protocol-version");
  }
  const result = await handleProxyRequest(
    {
      method: request.method,
      targetUrl,
      protocolVersion,
      origin,
      headers: Object.fromEntries(request.headers),
    },
    { fetchUpstream, websiteOrigin, signal: request.signal },
  );
  if (result.body !== undefined) {
    return { status: result.status, headers: result.headers, body: result.body };
  }
  return jsonResponse(result.status, result.headers, {
    code: result.code ?? "PROXY_ERROR",
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    requestId: result.requestId,
    ...(result.preview ? { preview: result.preview } : {}),
  });

  function deny(status: number, reason: string): ProxyHttpResponse {
    return jsonResponse(status, noStore, { code: "PROXY_POLICY_DENIED", reason });
  }
}
