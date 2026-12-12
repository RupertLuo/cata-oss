// Boundary: bounds path and URL disclosure in nested diagnostic text; product text is out of scope.

const HTTP_URL = /\bhttps?:\/\/[^\s<>"']+/giu;
const QUOTED_PATH = /(["'])((?:file:\/\/|\\\\|[A-Za-z]:[\\/]|\/)[^"'<>|\r\n]*)\1/giu;
const UNQUOTED_PATHS = [
  /file:\/\/[^\s"'<>]+/giu,
  /\\\\[^\\/\s"'<>|?*]+[\\/][^\s"'<>|?*]+/gu,
  /\b[A-Za-z]:[\\/][^\s"'<>|?*]+/gu,
  /(?<![:/A-Za-z0-9_])\/(?:[^/\s"'<>]+\/)*[^\s"'<>]*/gu,
];

export function sanitizeDiagnosticLocations(value, {
  authorizedPaths = [],
  authorizedUrlHosts = [],
} = {}) {
  const sanitized = redactUnauthorizedPaths(
    redactHttpUrls(value, authorizedUrlHosts),
    authorizedPaths,
  );
  return Array.from(sanitized).slice(0, 2_048).join("");
}

function redactHttpUrls(value, authorizedUrlHosts) {
  const authorized = new Set(
    authorizedUrlHosts
      .filter((candidate) => typeof candidate === "string" && candidate.length > 0)
      .map((candidate) => candidate.toLowerCase()),
  );
  return value.replace(HTTP_URL, (candidate) => {
    const { suffix, url } = withoutTrailingPunctuation(candidate);
    try {
      const parsed = new URL(url);
      const allowed = authorized.has(parsed.hostname.toLowerCase())
        || authorized.has(parsed.host.toLowerCase());
      return `${allowed ? `${parsed.protocol}//${parsed.host}/[REDACTED]` : "[REDACTED]"}${suffix}`;
    } catch {
      return `[REDACTED]${suffix}`;
    }
  });
}

function withoutTrailingPunctuation(value) {
  const match = value.match(/[.,;:!?)}]+$/u);
  const suffix = match?.[0] ?? "";
  return { suffix, url: suffix ? value.slice(0, -suffix.length) : value };
}

function redactUnauthorizedPaths(value, authorizedPaths) {
  const authorized = new Set(
    authorizedPaths.filter((candidate) => typeof candidate === "string" && candidate.length > 0),
  );
  const parts = [];
  let cursor = 0;
  for (const match of value.matchAll(QUOTED_PATH)) {
    const index = match.index ?? 0;
    parts.push(redactUnquotedPaths(value.slice(cursor, index), authorized));
    const quote = match[1];
    const candidate = match[2];
    parts.push(`${quote}${authorized.has(candidate) ? candidate : "[PATH]"}${quote}`);
    cursor = index + match[0].length;
  }
  parts.push(redactUnquotedPaths(value.slice(cursor), authorized));
  return parts.join("");
}

function redactUnquotedPaths(value, authorized) {
  let firstPathStart = null;
  for (const pattern of UNQUOTED_PATHS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(value);
    if (match && (firstPathStart === null || match.index < firstPathStart)) {
      firstPathStart = match.index;
    }
  }
  if (firstPathStart === null) return value;
  const candidate = value.slice(firstPathStart);
  return `${value.slice(0, firstPathStart)}${authorized.has(candidate) ? candidate : "[PATH]"}`;
}
