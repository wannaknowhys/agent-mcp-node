// Web tools: webfetch (SSRF + DNS-pinned fetch + Defuddle Markdown extraction) and websearch (DuckDuckGo).

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";
import { ToolError } from "./workspace.mjs";

const HTML_WORKER_URL = new URL("./html-worker.mjs", import.meta.url);
const HTML_WORKER_TIMEOUT_MS = 10_000;

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 10;
const MARKDOWN_PAGE_CHARS = 30_000;
const MAX_RAW_OUTPUT_CHARS = 200_000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ACCEPT_MARKDOWN =
  "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, */*;q=0.5";
const ACCEPT_HTML =
  "text/html, application/xhtml+xml, application/xml;q=0.9, */*;q=0.8";

const TIMELIMIT_MAP = Object.freeze({
  day: "d",
  week: "w",
  month: "m",
  year: "y",
});

// ---------------------------------------------------------------------------
// SSRF & DNS-pinning helpers
// ---------------------------------------------------------------------------

function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPrivateIpv4Int(n) {
  if (n === null) return true;
  const first = (n >>> 24) & 0xff;
  const second = (n >>> 16) & 0xff;
  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 127) return true; // 127.0.0.0/8
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first >= 224) return true; // multicast / reserved
  return false;
}

/**
 * Parse a valid IPv6 literal (including :: compression and embedded IPv4) into 8 16-bit groups.
 */
function parseIpv6Groups(ip) {
  const zoneIdx = ip.indexOf("%");
  const addr = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(doubleColonParts[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateIp(ip) {
  if (!ip) return true;
  const lower = ip.toLowerCase().trim();

  const version = net.isIP(lower);
  if (version === 4) {
    return isPrivateIpv4Int(ipv4ToInt(lower));
  }

  if (version === 6) {
    const g = parseIpv6Groups(lower);
    if (!g) return true;
    // ::/96 (unspecified, loopback ::1, and deprecated IPv4-compatible addresses such as ::127.0.0.1)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96 (IPv4-translated)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4Int(((g[6] << 16) | g[7]) >>> 0);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4Int(((g[6] << 16) | g[7]) >>> 0);
    }
    // 64:ff9b::/96 (well-known NAT64 prefix) & 64:ff9b:1::/48 (local-use NAT64)
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateIpv4Int(((g[6] << 16) | g[7]) >>> 0);
      }
    }
    // 2002::/16 (6to4 tunneling, embeds IPv4 in g[1..2])
    if (g[0] === 0x2002) {
      return isPrivateIpv4Int(((g[1] << 16) | g[2]) >>> 0);
    }
    // 2001:0::/32 (Teredo tunneling)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    // 100::/64 (discard-only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001:db8::/32 (documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // fc00::/7 (Unique Local Address)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

async function resolveAndVerifyHost(hostname, allowPrivate) {
  const cleanHost = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(cleanHost)) {
    if (!allowPrivate && isPrivateIp(cleanHost)) {
      throw new ToolError(`Blocked request to private or loopback IP: ${cleanHost}`);
    }
    return { address: cleanHost, family: net.isIP(cleanHost) };
  }

  let records;
  try {
    records = await dns.promises.lookup(cleanHost, { all: true });
  } catch (err) {
    throw new ToolError(`DNS lookup failed for '${cleanHost}': ${err.message}`);
  }
  if (!records || records.length === 0) {
    throw new ToolError(`No DNS records found for '${cleanHost}'.`);
  }

  if (!allowPrivate) {
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new ToolError(
          `Blocked request to '${cleanHost}' (resolves to private/loopback IP ${rec.address}).`,
        );
      }
    }
  }
  return records[0];
}

const MAX_DECOMPRESSED_BYTES = 20 * 1024 * 1024;

export function decompressBody(buf, encoding, maxOutputLength = MAX_DECOMPRESSED_BYTES) {
  if (!encoding) return buf;
  const enc = encoding.toLowerCase().trim();
  const opts = { maxOutputLength };
  try {
    if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(buf, opts);
    if (enc === "deflate") return zlib.inflateSync(buf, opts);
    if (enc === "br") return zlib.brotliDecompressSync(buf, opts);
  } catch (err) {
    if (err && (err.code === "ERR_BUFFER_TOO_LARGE" || err.code === "ERR_MEMORY_ALLOCATION_FAILED")) {
      throw new ToolError(`Decompressed response exceeds ${maxOutputLength} byte limit.`);
    }
    // Return raw buffer if decompression fails due to malformed content-encoding.
  }
  return buf;
}

function parseContentType(header) {
  if (!header) return { contentType: "", charset: "utf-8" };
  const parts = String(header).split(";").map((s) => s.trim());
  const contentType = (parts[0] || "").toLowerCase();
  let charset = "utf-8";
  for (const part of parts.slice(1)) {
    const match = part.match(/^charset=(?:"([^"]+)"|([^\s;]+))$/i);
    if (match) {
      charset = (match[1] || match[2]).trim().toLowerCase();
      break;
    }
  }
  return { contentType, charset };
}

function decodeHtmlBuffer(buf, charset) {
  try {
    return new TextDecoder(charset || "utf-8", { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }
}

/**
 * Perform a single HTTP/HTTPS request pinned to a verified IP address.
 */
function requestPinned(urlObj, pinned, { method = "GET", headers = {}, body = null, timeoutMs = 30_000 }) {
  const isHttps = urlObj.protocol === "https:";
  const lib = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let totalTimer = null;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      reject(err);
    };

    const reqHeaders = {
      "User-Agent": USER_AGENT,
      "Accept-Encoding": "gzip, deflate, br",
      ...headers,
    };
    if (body !== null && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = Buffer.byteLength(body);
    }

    const req = lib.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method,
        headers: reqHeaders,
        servername: isHttps && !net.isIP(urlObj.hostname) ? urlObj.hostname : undefined,
        lookup: (_host, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let truncated = false;

        res.on("data", (chunk) => {
          if (total + chunk.length > MAX_DOWNLOAD_BYTES) {
            const allow = MAX_DOWNLOAD_BYTES - total;
            if (allow > 0) chunks.push(chunk.subarray(0, allow));
            total = MAX_DOWNLOAD_BYTES;
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });

        const done = () => {
          if (settled) return;
          try {
            const raw = Buffer.concat(chunks);
            const decoded = decompressBody(raw, res.headers["content-encoding"]);
            const { contentType, charset } = parseContentType(res.headers["content-type"]);
            finishResolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: decoded,
              contentType,
              charset,
              truncated,
            });
          } catch (err) {
            finishReject(err instanceof ToolError ? err : new ToolError(`Fetch decode failed: ${err.message}`));
          }
        };

        res.on("end", done);
        res.on("close", () => {
          if (truncated) done();
        });
        res.on("error", (err) => {
          finishReject(err instanceof ToolError ? err : new ToolError(`Fetch failed: ${err.message}`));
        });
      },
    );

    const onTimeout = () => {
      req.destroy(new ToolError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
    };
    totalTimer = setTimeout(onTimeout, timeoutMs);
    totalTimer.unref();

    req.setTimeout(timeoutMs, onTimeout);
    req.on("error", (err) => {
      finishReject(err instanceof ToolError ? err : new ToolError(`Fetch failed: ${err.message}`));
    });

    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

const MAX_HTML_PARSE_BYTES = 2 * 1024 * 1024; // 2 MiB parser guardrail (mitigates nested-HTML DoS)

// Standard non-HTTP sensitive ports blocked by browsers/Fetch spec (plus common DB/admin ports).
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 445, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3306, 3389, 3659, 4045, 5060, 5061, 5432, 6000, 6379, 6566, 6665,
  6666, 6667, 6668, 6669, 6697, 10080, 11211, 27017,
]);

export function isBlockedPort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return true;
  return BLOCKED_PORTS.has(num);
}

/**
 * Fetch a URL with SSRF protection, DNS pinning, and redirect following.
 */
export async function safeFetch(
  rawUrl,
  { method = "GET", headers = {}, body = null, timeoutMs = 30_000, allowPrivate = false } = {},
) {
  let currentUrl = rawUrl.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(currentUrl)) {
    currentUrl = `https://${currentUrl}`;
  }

  let currentMethod = method;
  let currentBody = body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new ToolError(`Invalid URL: ${currentUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ToolError(`Unsupported URL scheme '${parsed.protocol}'; only http and https are allowed.`);
    }
    const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (!allowPrivate && isBlockedPort(effectivePort)) {
      throw new ToolError(`Blocked request to restricted port ${effectivePort}.`);
    }

    const pinned = await resolveAndVerifyHost(parsed.hostname, allowPrivate);
    const response = await requestPinned(parsed, pinned, {
      method: currentMethod,
      headers,
      body: currentBody,
      timeoutMs,
    });

    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      if (hop === MAX_REDIRECTS) {
        throw new ToolError(`Too many redirects (>${MAX_REDIRECTS}).`);
      }
      currentUrl = new URL(response.headers.location, parsed).href;
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = null;
      }
      continue;
    }

    return { ...response, finalUrl: parsed.href };
  }

  throw new ToolError("Redirect loop exceeded.");
}

// ---------------------------------------------------------------------------
// HTML extraction & webfetch
// ---------------------------------------------------------------------------

export function assertHtmlParseSize(rawText, maxBytes = MAX_HTML_PARSE_BYTES) {
  const bytes = Buffer.byteLength(rawText || "", "utf8");
  if (bytes > maxBytes) {
    throw new ToolError(
      `HTML response (${bytes} bytes) exceeds parser safety limit (${maxBytes} bytes); use format='html' to inspect raw source.`,
    );
  }
}

export function runHtmlWorker(workerData, timeoutMs = HTML_WORKER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(HTML_WORKER_URL, { workerData });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      reject(new ToolError(`HTML parsing timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timer.unref();

    worker.once("message", (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (msg?.ok) {
        resolve(msg);
      } else {
        reject(new ToolError(msg?.error || "HTML worker failed."));
      }
    });

    worker.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ToolError(`HTML worker error: ${err?.message ?? String(err)}`));
    });

    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ToolError(`HTML worker exited unexpectedly with code ${code}.`));
    });
  });
}

async function extractPlainText(html, timeoutMs = HTML_WORKER_TIMEOUT_MS) {
  assertHtmlParseSize(html);
  const res = await runHtmlWorker({ mode: "text", html }, timeoutMs);
  return res.text || "";
}

function paginateText(text, offset, pageSize = MARKDOWN_PAGE_CHARS) {
  if (offset > 0 && offset >= text.length) {
    return `(offset ${offset} is past the end of content, which has ${text.length} chars)`;
  }
  const slice = text.slice(offset, offset + pageSize);
  const nextOffset = offset + slice.length;
  if (nextOffset < text.length) {
    const remaining = text.length - nextOffset;
    return `${slice}\n\n... [${remaining} more chars; continue with offset=${nextOffset}]`;
  }
  return slice;
}

export async function webfetchTool(
  { url, format = "markdown", timeout = 30, offset = 0 },
  { allowPrivate = false } = {},
) {
  if (!["markdown", "text", "html"].includes(format)) {
    throw new ToolError("format must be one of: markdown, text, html");
  }
  if (typeof url !== "string" || !url.trim()) {
    throw new ToolError("url must not be empty");
  }
  const startOffset = Math.max(0, Math.trunc(Number(offset ?? 0)));
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(timeout ?? 30) * 1000));

  const accept = format === "markdown" ? ACCEPT_MARKDOWN : ACCEPT_HTML;
  const response = await safeFetch(url, {
    headers: { Accept: accept },
    timeoutMs,
    allowPrivate,
  });

  if (response.status >= 400) {
    throw new ToolError(`HTTP ${response.status} fetching ${response.finalUrl}`);
  }

  const ct = response.contentType;
  const isPdf = ct === "application/pdf" || response.body.subarray(0, 5).toString("ascii") === "%PDF-";
  const isImage = ct.startsWith("image/");

  if (format === "markdown") {
    if (isPdf) {
      return {
        content: [
          {
            type: "resource",
            resource: {
              uri: response.finalUrl,
              mimeType: "application/pdf",
              blob: response.body.toString("base64"),
            },
          },
        ],
      };
    }
    if (isImage) {
      return {
        content: [
          {
            type: "image",
            data: response.body.toString("base64"),
            mimeType: ct,
          },
        ],
      };
    }

    const rawText = decodeHtmlBuffer(response.body, response.charset);
    let markdown;

    if (ct === "text/markdown" || ct === "text/x-markdown") {
      markdown = rawText.trim();
    } else if (
      ct === "text/html" ||
      ct === "application/xhtml+xml" ||
      ((ct === "" || ct === "text/plain") && rawText.trimStart().startsWith("<"))
    ) {
      assertHtmlParseSize(rawText);
      const parsed = await runHtmlWorker(
        { mode: "markdown", html: rawText, url: response.finalUrl },
        Math.min(timeoutMs, HTML_WORKER_TIMEOUT_MS),
      );
      const bodyMd = parsed.bodyMd || (await extractPlainText(rawText, Math.min(timeoutMs, HTML_WORKER_TIMEOUT_MS)));
      markdown = parsed.header ? `${parsed.header}\n\n${bodyMd}`.trim() : bodyMd;
    } else {
      markdown = rawText.trim();
    }

    let output = paginateText(markdown, startOffset);
    if (response.truncated) {
      output += "\n... [download truncated while streaming]";
    }
    return { content: [{ type: "text", text: output }] };
  }

  // format === "text" or "html"
  if (
    isPdf ||
    isImage ||
    ct.startsWith("audio/") ||
    ct.startsWith("video/") ||
    ct === "application/octet-stream"
  ) {
    throw new ToolError(
      `webfetch format='${format}' only supports textual responses; got ${ct}. Use format='markdown' to receive PDFs and images as media.`,
    );
  }

  const rawText = decodeHtmlBuffer(response.body, response.charset);
  const isHtml =
    ct === "text/html" ||
    ct === "application/xhtml+xml" ||
    ((ct === "" || ct === "text/plain") && rawText.trimStart().startsWith("<"));

  let output = format === "html" ? rawText : isHtml ? await extractPlainText(rawText, timeoutMs) : rawText;
  if (output.length > MAX_RAW_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_RAW_OUTPUT_CHARS)}\n... [output truncated at ${MAX_RAW_OUTPUT_CHARS} chars]`;
  }
  if (response.truncated) {
    output += "\n... [download truncated while streaming]";
  }
  if (response.finalUrl !== url) {
    output = `Final URL: ${response.finalUrl}\n\n${output}`;
  }
  return { content: [{ type: "text", text: output }] };
}

// ---------------------------------------------------------------------------
// DuckDuckGo websearch (HTML + Lite fallback, zero extra deps)
// ---------------------------------------------------------------------------

function unwrapDuckDuckGoUrl(href) {
  if (!href) return "";
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    return u.href;
  } catch {
    return href;
  }
}

function parseDdgHtml(html, maxResults) {
  const { document } = parseHTML(html);
  const results = [];
  const cards = document.querySelectorAll(".result, .web-result");

  for (const card of cards) {
    if (results.length >= maxResults) break;
    const link = card.querySelector("a.result__a, a.result-link");
    if (!link) continue;
    const title = (link.textContent || "").replace(/\s+/g, " ").trim();
    const url = unwrapDuckDuckGoUrl(link.getAttribute("href") || "");
    if (!title || !url || url.startsWith("https://duckduckgo.com/y.js")) continue;
    const snippetEl = card.querySelector(".result__snippet, .result-snippet");
    const body = (snippetEl?.textContent || "").replace(/\s+/g, " ").trim();
    results.push({ title, url, body });
  }
  return results;
}

function parseDdgLite(html, maxResults) {
  const { document } = parseHTML(html);
  const results = [];
  const links = document.querySelectorAll("a.result-link");

  for (const link of links) {
    if (results.length >= maxResults) break;
    const title = (link.textContent || "").replace(/\s+/g, " ").trim();
    const url = unwrapDuckDuckGoUrl(link.getAttribute("href") || "");
    if (!title || !url) continue;
    let body = "";
    const tr = link.closest("tr");
    const nextTr = tr?.nextElementSibling;
    const snippetTd = nextTr?.querySelector(".result-snippet");
    if (snippetTd) {
      body = (snippetTd.textContent || "").replace(/\s+/g, " ").trim();
    }
    results.push({ title, url, body });
  }
  return results;
}

export async function websearchTool({
  query,
  max_results = 8,
  recency = null,
  news = false,
}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new ToolError("query must not be empty");
  }
  const cleanQuery = query.trim();
  const count = Math.max(1, Math.min(15, Math.trunc(Number(max_results ?? 8))));
  const effectiveQuery = news ? `${cleanQuery} news` : cleanQuery;

  const form = new URLSearchParams({ q: effectiveQuery, kl: "wt-wt" });
  if (recency && TIMELIMIT_MAP[recency]) {
    form.set("df", TIMELIMIT_MAP[recency]);
  }
  const formBody = form.toString();

  let results = [];
  try {
    const res = await safeFetch("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: ACCEPT_HTML,
        Referer: "https://html.duckduckgo.com/",
      },
      body: formBody,
      timeoutMs: 20_000,
    });
    if (res.status < 400) {
      results = parseDdgHtml(decodeHtmlBuffer(res.body, res.charset), count);
    }
  } catch {
    // Fall through to DuckDuckGo Lite.
  }

  if (results.length === 0) {
    const liteRes = await safeFetch("https://lite.duckduckgo.com/lite/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: ACCEPT_HTML,
        Referer: "https://lite.duckduckgo.com/",
      },
      body: formBody,
      timeoutMs: 20_000,
    });
    if (liteRes.status < 400) {
      results = parseDdgLite(decodeHtmlBuffer(liteRes.body, liteRes.charset), count);
    }
  }

  if (results.length === 0) {
    return {
      content: [
        {
          type: "text",
          text: `No results for '${cleanQuery}'. Try different keywords.`,
        },
      ],
    };
  }

  const lines = [`Results for '${cleanQuery}':`];
  results.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.title}\n   ${item.url}\n   ${item.body.slice(0, 400)}`);
  });
  return { content: [{ type: "text", text: lines.join("\n") }] };
}
