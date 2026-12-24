export interface ParsedOriginsResult {
  origins: string[];
  allowAll: boolean;
  invalidEntries: string[];
}

/**
 * Validates and normalizes a single HTTP/HTTPS origin string.
 * Rejects wildcards (including wildcard subdomains and percent-encoded '*'),
 * non-HTTP(S) protocols (javascript:, data:, file:, ftp:, etc.), and malformed URLs.
 */
export function normalizeOrigin(raw: string): string | null {
  const candidate = raw.trim().replace(/\/+$/, "");
  if (!candidate || candidate === "*") return null;

  // Reject any literal wildcard character in the origin candidate
  if (candidate.includes("*")) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (
    !parsed.hostname ||
    parsed.hostname.includes("*") ||
    /%2a/i.test(parsed.hostname)
  ) {
    return null;
  }

  return parsed.origin;
}

/**
 * Parses a comma-separated FRONTEND_ORIGIN config string into normalized,
 * deduplicated origins plus metadata on invalid entries.
 *
 * Security guarantee: when `isProd` is true, `allowAll` is ALWAYS false —
 * missing, wildcard, or invalid configuration fails closed with `origins: []`.
 */
export function parseOriginConfig(
  raw: string,
  options: { isProd?: boolean } = {}
): ParsedOriginsResult {
  const isProd = options.isProd ?? false;
  const trimmed = (raw || "").trim();

  if (!trimmed) {
    return {
      origins: [],
      allowAll: !isProd,
      invalidEntries: [],
    };
  }

  const origins: string[] = [];
  const invalidEntries: string[] = [];

  for (const entry of trimmed.split(",")) {
    const piece = entry.trim();
    if (!piece) continue;
    const normalized = normalizeOrigin(piece);
    if (!normalized) {
      invalidEntries.push(piece);
      continue;
    }
    if (!origins.includes(normalized)) {
      origins.push(normalized);
    }
  }

  if (origins.length === 0) {
    if (!isProd && trimmed === "*") {
      return { origins: [], allowAll: true, invalidEntries: [] };
    }
    return {
      origins: [],
      allowAll: false,
      invalidEntries,
    };
  }

  return {
    origins,
    allowAll: false,
    invalidEntries,
  };
}

/**
 * Returns the first validated HTTP/HTTPS frontend origin for constructing
 * shareable links (e.g. group order share_url), or undefined if none are valid.
 */
export function getPrimaryFrontendOrigin(raw: string): string | undefined {
  const result = parseOriginConfig(raw, { isProd: true });
  return result.origins[0];
}
