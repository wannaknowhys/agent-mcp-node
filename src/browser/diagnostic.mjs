// Browser diagnostics (PW-03, design §3.1 / §5).
//
// attachTabDiagnostics(page, options) -> dispose
// Bounded ring buffer for console / pageerror / network events. By default
// no headers, bodies, cookies or credentials are captured, and URLs and
// free text are redacted before storage. The dispose function removes every
// listener it added and is idempotent; it also carries .buffer/.list so the
// integrator (PW-04) can hand it to dispatchArtifactAction via tabContext.

export class BrowserArtifactError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "BrowserArtifactError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.outcomeUnknown !== undefined) this.outcomeUnknown = options.outcomeUnknown;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function invalidArgument(message) {
  return new BrowserArtifactError("INVALID_ARGUMENT", message);
}

const SENSITIVE_KEY = /(pass(word|wd)?|secret|token|api[-_]?key|auth|cookie|session|credential|private[-_]?key|access[-_]?key|signature|bearer)/i;

export function redactText(value, maxChars = 2000) {
  if (value === null || value === undefined) return value ?? null;
  let text = String(value);
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, "Basic [redacted]");
  // key=value / key: value pairs for sensitive keys (not the Bearer/Basic
  // scheme word or an already-redacted value).
  text = text.replace(
    /([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[-_]?key|auth|cookie|session|credential|signature)[A-Za-z0-9_.-]*\s*[:=]\s*)(?!(?:Bearer|Basic)\b|\[redacted\])("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    "$1[redacted]",
  );
  // URLs embedded in free text get the same treatment as redactUrl.
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (m) => redactUrl(m));
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
  return text;
}

export function redactUrl(value) {
  if (typeof value !== "string" || !value) return value ?? null;
  try {
    const url = new URL(value);
    if (url.username) url.username = "[redacted]";
    if (url.password) url.password = "[redacted]";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(key)) url.searchParams.set(key, "[redacted]");
    }
    return url.toString();
  } catch {
    return redactText(value, 500);
  }
}

export const DEFAULT_DIAGNOSTIC_MAX_ENTRIES = 200;
export const DIAGNOSTIC_MAX_LIMIT = 200;

export class DiagnosticBuffer {
  constructor({ maxEntries = DEFAULT_DIAGNOSTIC_MAX_ENTRIES, maxEntryChars = 2000 } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 10000) {
      throw invalidArgument("diagnostic maxEntries must be an integer between 1 and 10000");
    }
    this.maxEntries = maxEntries;
    this.maxEntryChars = maxEntryChars;
    this.entries = [];
    this.seq = 0;
    this.dropped = 0;
  }

  push(entry) {
    const stored = { seq: ++this.seq, at: entry.at ?? new Date().toISOString(), ...entry };
    delete stored.at0;
    this.entries.push(stored);
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
      this.dropped += 1;
    }
    return stored;
  }

  list(kind, { offset = 0, limit = 50 } = {}) {
    if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > DIAGNOSTIC_MAX_LIMIT) {
      throw invalidArgument(`limit must be an integer between 1 and ${DIAGNOSTIC_MAX_LIMIT}`);
    }
    const filtered = kind ? this.entries.filter((e) => e.kind === kind) : [...this.entries];
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length < filtered.length ? offset + page.length : null;
    return {
      entries: page,
      total: filtered.length,
      offset,
      limit,
      nextOffset,
      dropped: this.dropped,
      truncated: this.dropped > 0,
    };
  }

  clear() {
    this.entries = [];
  }
}

const attached = new WeakMap();

export function getTabDiagnostics(page) {
  return page ? attached.get(page) ?? null : null;
}

function safe(fn, fallback = null) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

export function attachTabDiagnostics(page, options = {}) {
  if (!page || typeof page.on !== "function") {
    throw new BrowserArtifactError("BROWSER_OFFLINE", "attachTabDiagnostics requires a Page with .on()");
  }
  const existing = attached.get(page);
  if (existing && !existing.disposed) return existing.dispose;

  const buffer = options.buffer ?? new DiagnosticBuffer({
    maxEntries: options.maxEntries ?? DEFAULT_DIAGNOSTIC_MAX_ENTRIES,
    maxEntryChars: options.maxEntryChars ?? 2000,
  });
  const redact = typeof options.redact === "function"
    ? (text) => redactText(options.redact(text), buffer.maxEntryChars)
    : (text) => redactText(text, buffer.maxEntryChars);
  const listeners = [];
  const on = (event, handler) => {
    page.on(event, handler);
    listeners.push([event, handler]);
  };

  if (options.includeConsole !== false) {
    on("console", (msg) => {
      const location = safe(() => msg.location?.(), {}) ?? {};
      buffer.push({
        kind: "console",
        level: safe(() => msg.type?.(), "log"),
        text: redact(safe(() => msg.text?.(), "")),
        location: location.url
          ? { url: redactUrl(location.url), line: location.lineNumber ?? null, column: location.columnNumber ?? null }
          : null,
      });
    });
    on("pageerror", (err) => {
      buffer.push({
        kind: "console",
        level: "pageerror",
        text: redact(err?.message ?? String(err)),
        location: null,
      });
    });
  }

  if (options.includeNetwork !== false) {
    // Method + redacted URL + type/status only. Headers and bodies are
    // deliberately never read, so credentials cannot leak into the buffer.
    on("request", (req) => {
      buffer.push({
        kind: "network",
        phase: "request",
        method: safe(() => req.method?.(), null),
        url: redactUrl(safe(() => req.url?.(), null)),
        resourceType: safe(() => req.resourceType?.(), null),
      });
    });
    on("response", (res) => {
      buffer.push({
        kind: "network",
        phase: "response",
        status: safe(() => res.status?.(), null),
        url: redactUrl(safe(() => res.url?.(), null)),
        resourceType: safe(() => res.request?.()?.resourceType?.(), null),
      });
    });
    on("requestfailed", (req) => {
      buffer.push({
        kind: "network",
        phase: "failed",
        method: safe(() => req.method?.(), null),
        url: redactUrl(safe(() => req.url?.(), null)),
        failure: redact(safe(() => req.failure?.()?.errorText, null) ?? ""),
      });
    });
  }

  const record = { buffer, disposed: false, dispose: null };
  const dispose = () => {
    if (record.disposed) return;
    record.disposed = true;
    for (const [event, handler] of listeners) {
      try {
        if (typeof page.off === "function") page.off(event, handler);
        else if (typeof page.removeListener === "function") page.removeListener(event, handler);
      } catch { /* listener already gone */ }
    }
    listeners.length = 0;
    if (attached.get(page) === record) attached.delete(page);
  };
  dispose.buffer = buffer;
  dispose.list = (kind, opts) => buffer.list(kind, opts);
  dispose.dispose = dispose;
  Object.defineProperty(dispose, "disposed", { get: () => record.disposed });
  record.dispose = dispose;
  attached.set(page, record);
  return dispose;
}

export function paginateDiagnostics(source, kind, params = {}) {
  const buffer = source?.buffer ?? source;
  if (!buffer || typeof buffer.list !== "function") {
    return {
      entries: [], total: 0, offset: params.offset ?? 0, limit: params.limit ?? 50,
      nextOffset: null, dropped: 0, truncated: false, attached: false,
    };
  }
  return { ...buffer.list(kind, { offset: params.offset ?? 0, limit: params.limit ?? 50 }), attached: true };
}
