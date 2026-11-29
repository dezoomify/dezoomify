// Shared validation for ordinary user input URLs.

export function isValidInputUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    // userinfo credentials must never enter: any authority containing `@`
    // is rejected (`URL.username` alone misses empty userinfo such as
    // `https://@example.com`).
    const afterScheme = trimmed.split("://")[1] ?? "";
    const authority = afterScheme.split(/[/?#]/)[0] ?? "";
    return !authority.includes("@");
  } catch {
    return false;
  }
}

// Desktop launch links prefill the input without starting a job.
function prefillValue(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return isValidInputUrl(trimmed) ? trimmed : null;
}

function decodePrefill(value: string): string | null {
  if (/^https?:\/\//i.test(value)) return prefillValue(value);
  try {
    return prefillValue(decodeURIComponent(value.replace(/\+/g, " ")));
  } catch {
    return null;
  }
}

function hashPrefill(hash: string): string | null {
  if (!hash.startsWith("#")) return null;
  const body = hash.slice(1);
  if (body.startsWith("?")) {
    const params = new URLSearchParams(body.slice(1));
    return prefillValue(params.get("url") ?? params.get("src"));
  }
  if (body.startsWith("url=")) return decodePrefill(body.slice(4));
  if (body.length === 0 || body.length > 2048) return null;
  return decodePrefill(body);
}

export function readInitialUrl(loc?: { search?: string; hash?: string }): string | null {
  try {
    if (!loc) return null;
    const search = typeof loc.search === "string" ? loc.search : "";
    if (search) {
      const params = new URLSearchParams(search);
      for (const key of ["url", "src", "input_url", "inputUrl"]) {
        const value = prefillValue(params.get(key));
        if (value) return value;
      }
    }
    const hash = typeof loc.hash === "string" ? loc.hash : "";
    return hashPrefill(hash);
  } catch {
    return null;
  }
}
