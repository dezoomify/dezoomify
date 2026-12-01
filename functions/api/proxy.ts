import { handleProxyHttpRequest } from "../../src/server/proxy-http.ts";

async function respond({ request }: { request: Request }): Promise<Response> {
  const { body, ...init } = await handleProxyHttpRequest(request, new URL(request.url).origin);
  return new Response(body, init);
}

export { respond as onRequestOptions, respond as onRequestPost };
