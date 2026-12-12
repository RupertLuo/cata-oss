const HTTP_URL = /\bhttps?:\/\/[^\s<>"']+/giu;

/** Sanitizes one bounded renderer diagnostic before it is displayed or persisted. */
export function sanitizeDiagnosticText(
  value: unknown,
  { authorizedUrlOrigins = [] }: { authorizedUrlOrigins?: string[] } = {},
): string | null {
  if (typeof value !== "string") return null;
  const visible = Array.from(value)
    .filter((character) => !/[\u0000-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}]/u.test(character))
    .join("")
    .slice(0, 2_048);
  if (!visible) return null;
  const authorized = new Set(authorizedUrlOrigins.flatMap((candidate) => {
    try {
      return [new URL(candidate).origin];
    } catch {
      return [];
    }
  }));
  return visible
    .replace(HTTP_URL, (candidate) => redactUrl(candidate, authorized))
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*.*$/giu, "$1: [REDACTED]")
    .replace(/\b(access_token|refresh_token|api_key|password|passphrase|secret|session|token)\s*[:=]\s*(["'])[^"']*\2/giu, "$1=[REDACTED]")
    .replace(/\b(access_token|refresh_token|api_key|password|passphrase|secret|session|token)\s*[:=]\s*[^\s,;]+/giu, "$1=[REDACTED]")
    .replace(/\bBearer\s+(?:["'][^"']*["']|[^\s,;]+)/giu, "Bearer [REDACTED]");
}

function redactUrl(candidate: string, authorizedOrigins: ReadonlySet<string>): string {
  const match = candidate.match(/[.,;:!?)}]+$/u);
  const suffix = match?.[0] ?? "";
  const value = suffix ? candidate.slice(0, -suffix.length) : candidate;
  try {
    const url = new URL(value);
    return `${authorizedOrigins.has(url.origin) ? `${url.origin}/[REDACTED]` : "[REDACTED]"}${suffix}`;
  } catch {
    return `[REDACTED]${suffix}`;
  }
}
