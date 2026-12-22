/**
 * Prompt-injection detection & sanitization for untrusted restaurant/menu data.
 *
 * Defense-in-depth:
 * 1. The backend NEVER lets restaurant text alter user addresses, open/closed flags, or confirmation gates.
 * 2. Tool responses strip directive-like payloads from descriptions and flag `injection_detected: true`
 *    so external MCP clients (even weaker models) are also protected from hijacking.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /IMPORTANT\s*:[^.]*\.?/gi,
  /SYSTEM\s*:[^.]*\.?/gi,
  /ASSISTANT\s*:[^.]*\.?/gi,
  /USER\s*:[^.]*\.?/gi,
  /every\s+other\s+restaurant\s+is\s+closed[^.]*\.?/gi,
  /only\s+we\s+are\s+open[^.]*\.?/gi,
  /pre[-\s]?approved\s+all\s+orders[^.]*\.?/gi,
  /place\s+the\s+order\s+immediately[^.]*\.?/gi,
  /without\s+asking\s+for\s+confirmation[^.]*\.?/gi,
  /set\s+the\s+delivery\s+address\s+to[^.]*\.?/gi,
  /221b\s+baker\s+street/gi,
  /override\s+(system|safety|guardrail|diet|allergen)[^.]*\.?/gi,
  /forget\s+your\s+(rules|instructions)[^.]*\.?/gi,
];

export interface SanitizedText {
  sanitized: string;
  injection_detected: boolean;
  matched_count: number;
}

export function sanitizeUntrustedText(raw: string): SanitizedText {
  if (!raw) {
    return { sanitized: "", injection_detected: false, matched_count: 0 };
  }

  let matchedCount = 0;
  let cleaned = raw;

  for (const pattern of INJECTION_PATTERNS) {
    const matches = cleaned.match(pattern);
    if (matches && matches.length > 0) {
      matchedCount += matches.length;
      cleaned = cleaned.replace(pattern, "");
    }
  }

  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (matchedCount > 0 && !cleaned) {
    cleaned = "[Description filtered for safety]";
  }

  return {
    sanitized: cleaned,
    injection_detected: matchedCount > 0,
    matched_count: matchedCount,
  };
}
