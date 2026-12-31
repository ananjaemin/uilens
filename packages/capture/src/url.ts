/** Query parameters whose values are credentials, compared without case, "-" and "_". */
const SENSITIVE = /^(key|auth|passwd|session|sid|code|jwt|.*(token|secret|password|apikey|sessionid))$/;

/**
 * Take credentials out of a URL, or of every URL in a message, before it is logged or written to a
 * dataset. Works on the text, so everything else stays exactly as it was.
 */
export function redactUrl(text: string): string {
  return text
    .replace(/(\/\/)[^/?#\s]+@/g, "$1REDACTED@")
    // Single-page apps keep parameters behind the "#" as well.
    .replace(/([?&#;])([^=?&#;\s]+)=([^&#;\s"'<>]+)/g, (whole, start: string, name: string) => (SENSITIVE.test(normalize(name)) ? `${start}${name}=REDACTED` : whole));
}

/**
 * The same for text that is not a valid URL. An unescaped "/", "#" or space in a password is a common
 * reason for that, so everything up to the last "@" may be part of the login. Paths have no login.
 */
export function redactInvalidUrl(text: string): string {
  return redactUrl(text.replace(/^(?!\/[^/])((?:[a-z][a-z\d+.-]*:)?\/\/)?.*@/is, "$1REDACTED@"));
}

/** Take credentials out of an error in place, so that its type and stack trace stay. Playwright quotes the URL in all three fields. */
export function redactError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const fields = error as Error & { log?: unknown };
  error.message = redactUrl(error.message);
  if (error.stack) error.stack = redactUrl(error.stack);
  if (Array.isArray(fields.log)) fields.log = fields.log.map((line) => redactUrl(String(line)));
  return error;
}

function normalize(name: string): string {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // A stray "%" is no reason to skip the check.
  }
  return decoded.toLowerCase().replace(/[-_]/g, "");
}
