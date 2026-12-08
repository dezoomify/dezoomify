import type { Error as JobError, ResourceRequest } from "@dezoomify/wasm-bindings";
import { type ReadableResponse, readResponseBytes } from "./response-body.ts";

export interface ByteRange {
  start: number;
  end: number;
  length: number;
}

function invalid(detail: string): JobError {
  return { kind: "bad-url", detail: `invalid byte-range response: ${detail}` };
}

/** Only finite, single byte ranges have an unambiguous bounded response. */
export function requestedByteRange(headers: ResourceRequest["headers"]): ByteRange | undefined {
  const values = (headers ?? []).filter(({ name }) => name.toLowerCase() === "range");
  if (values.length === 0) return undefined;
  const match = values.length === 1 ? /^bytes=(\d+)-(\d+)$/.exec(values[0].value) : null;
  if (!match)
    throw {
      kind: "bad-url",
      detail: "expected one finite Range: bytes=start-end",
    } satisfies JobError;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const length = end - start + 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    !Number.isSafeInteger(length)
  )
    throw {
      kind: "bad-url",
      detail: "byte range exceeds safe integer bounds or is reversed",
    } satisfies JobError;
  return { start, end, length };
}

/** A missing Content-Range leaves the requested offset unverified. The
 * consumer decides whether a short body is usable. */
export function validateByteRangeResponse(
  range: ByteRange,
  status: number,
  contentRange: string | null | undefined,
): void {
  if (status !== 206) throw invalid(`expected HTTP 206, received ${status}`);
  if (contentRange !== null && contentRange !== undefined) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
    const end = Number(match?.[2]);
    if (
      !match ||
      Number(match[1]) !== range.start ||
      end < range.start ||
      end > range.end ||
      !Number.isSafeInteger(Number(match[3])) ||
      Number(match[3]) <= end
    )
      throw invalid(
        `Content-Range does not match bytes=${range.start}-${range.end}: ${contentRange.slice(0, 256)}`,
      );
  }
}

/** Read only the requested bytes; never consume a full ignored-range response. */
export async function readRequestedBytes(
  response: ReadableResponse & { status: number },
  range: ByteRange | undefined,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!range) return readResponseBytes(response, maxBytes, signal);
  try {
    validateByteRangeResponse(range, response.status, response.headers.get("content-range"));
    if (range.length > maxBytes)
      throw { kind: "size-limit", max_bytes: maxBytes } satisfies JobError;
  } catch (error) {
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  return readResponseBytes(response, range.length, signal);
}
