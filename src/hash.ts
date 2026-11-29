// Read raw legacy links and fully encoded share links without decoding
// percent escapes that belong to the source URL.
//
// Keep this file erasable-syntax-only so node type-stripping can import it
// directly in tests; Vite/WXT bundle it for browsers.

export function parseHash(hash: string | null | undefined): string | null {
  if (hash === null || hash === undefined) return null;
  let body = String(hash);
  if (body.startsWith("#")) body = body.slice(1);
  // Tolerate hashbang links (`#!/https://...`) shared in the wild.
  if (body.startsWith("!")) body = body.slice(1);
  if (body.startsWith("/")) body = body.slice(1);
  body = body.trim();
  if (body.length === 0) return null;
  if (/^https?:\/\//i.test(body)) return body;
  try {
    if (body.includes("%")) {
      const decoded = decodeURIComponent(body);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  } catch {
    // Undecodable bodies fall through to the raw value.
  }
  return body;
}

export function buildHash(url: string): string {
  return `#${encodeURIComponent(url.trim())}`;
}

export function looksLikeUsableUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(String(value).trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
