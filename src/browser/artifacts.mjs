// Browser artifacts & advanced ops (PW-03, design §3.1 / §5).
//
// Contract export:
//   dispatchArtifactAction(op, params, tabContext, services)
//   attachTabDiagnostics(page, options) -> dispose   (re-exported)
// Ops: screenshot | upload | download | console | network | evaluate |
//      trace-start | trace-stop
// tabContext (from BrowserManager.withTab, PW-01):
//   { page, tabId, sessionId, generation, signal?, diagnostics?, userAgent? }
// services (injected by the integrator, PW-04):
//   resolveTarget(params, tabContext) -> unique Locator (PW-02)
//   resolveUploadPath(path, ctx)      -> guarded absolute path | {path,size?}
//   prepareDownload/commitDownload    -> guarded staging + atomic commit
//   prepareTrace/commitTrace          -> same, for trace artifacts
//   getDownload(downloadId)           -> pending Download, if any
//   convertScreenshotForGemini(png)   -> {jpeg, original, scaled} (computer
//                                        tool's 1280px JPEG converter)
//   audit(entry), redact(text), limits/max*Bytes overrides
// This module never invents a local file path: uploads are resolved and
// downloads/traces are staged+committed only through those services, so the
// existing workspace/lease/in-flight guards stay in force.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  BrowserArtifactError,
  attachTabDiagnostics,
  getTabDiagnostics,
  invalidArgument,
  paginateDiagnostics,
  redactText,
} from "./diagnostic.mjs";
import { performDownload } from "./download.mjs";
import { runEvaluate } from "./evaluate.mjs";
import { startTrace, stopTrace } from "./trace.mjs";

export { attachTabDiagnostics, BrowserArtifactError };
export { disposeTrace, isTracing } from "./trace.mjs";
export { DiagnosticBuffer, redactText, redactUrl } from "./diagnostic.mjs";

export const ARTIFACT_OPS = Object.freeze([
  "screenshot", "upload", "download", "console", "network",
  "evaluate", "trace-start", "trace-stop",
]);

const DEFAULT_SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_UPLOAD_MAX_FILES = 20;
const DEFAULT_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
// Gemini compatibility (same convention as the computer tool): Gemini
// clients get a JPEG scaled to at most 1280px wide as an embedded resource,
// not a raw PNG image block.
export const GEMINI_SCREENSHOT_MAX_WIDTH = 1280;
export const GEMINI_SCREENSHOT_JPEG_QUALITY = 70;

function pageOf(tabContext) {
  const page = tabContext?.page;
  if (!page) throw new BrowserArtifactError("BROWSER_OFFLINE", "tabContext.page is required");
  return page;
}

function checkTab(params, tabContext) {
  if (params?.tabId !== undefined && tabContext?.tabId !== undefined && params.tabId !== tabContext.tabId) {
    throw invalidArgument(
      `tabId ${params.tabId} does not match the tab being operated on (${tabContext.tabId}); refusing to guess a tab`,
    );
  }
  if (tabContext?.signal?.aborted) {
    throw new BrowserArtifactError("ABORTED", "operation aborted before it started");
  }
}

function timeoutOf(params, fallback) {
  const value = params.timeoutMs ?? fallback;
  if (!Number.isFinite(value) || value < 0 || value > 300000) {
    throw invalidArgument("timeoutMs must be a number between 0 and 300000");
  }
  return value;
}

async function resolveLocator(params, tabContext, services, op) {
  if (typeof services.resolveTarget !== "function") {
    throw new BrowserArtifactError(
      "UNSUPPORTED",
      `${op} with ref/selector requires injected services.resolveTarget (PW-02 unique-target resolution)`,
    );
  }
  const locator = await services.resolveTarget(params, tabContext);
  if (!locator) throw new BrowserArtifactError("AMBIGUOUS_TARGET", `${op} target did not resolve to a unique element`);
  return locator;
}

function hasTarget(params) {
  return params.ref !== undefined || params.selector !== undefined;
}

function imageDimensions(buf, type) {
  try {
    if (type === "png" && buf.length >= 24 && buf.subarray(12, 16).toString("ascii") === "IHDR") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (type === "jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        const length = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + length;
      }
    }
  } catch { /* dimensions are metadata only */ }
  return { width: null, height: null };
}

function isGeminiClient(tabContext, services, params) {
  if (params.gemini === true || services.clientKind === "gemini") return true;
  const ua = tabContext.userAgent ?? services.userAgent;
  return typeof ua === "string" && ua.trim().toLowerCase() === "google";
}

async function screenshot(params, tabContext, services) {
  const page = pageOf(tabContext);
  const gemini = isGeminiClient(tabContext, services, params);
  const type = params.type ?? (gemini && typeof services.convertScreenshotForGemini !== "function" ? "jpeg" : "png");
  if (!["png", "jpeg"].includes(type)) throw invalidArgument("screenshot type must be 'png' or 'jpeg'");
  const quality = params.quality ?? (type === "jpeg" ? GEMINI_SCREENSHOT_JPEG_QUALITY : undefined);
  if (quality !== undefined && (!Number.isFinite(quality) || quality < 0 || quality > 100)) {
    throw invalidArgument("screenshot quality must be between 0 and 100");
  }
  const timeout = timeoutOf(params, 30000);
  const maxBytes = params.maxBytes ?? services.maxScreenshotBytes ?? DEFAULT_SCREENSHOT_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw invalidArgument("maxBytes must be a positive number");

  let scope = "viewport";
  let buf;
  if (hasTarget(params)) {
    if (params.fullPage) throw invalidArgument("fullPage cannot be combined with an element screenshot");
    if (params.clip) throw invalidArgument("clip cannot be combined with an element screenshot");
    const locator = await resolveLocator(params, tabContext, services, "screenshot");
    if (typeof locator.screenshot !== "function") {
      throw new BrowserArtifactError("UNSUPPORTED", "resolved locator has no screenshot()");
    }
    scope = "element";
    buf = await locator.screenshot({ type, quality: type === "jpeg" ? quality : undefined, timeout });
  } else {
    if (typeof page.screenshot !== "function") {
      throw new BrowserArtifactError("UNSUPPORTED", "page has no screenshot()");
    }
    let clip;
    if (params.clip !== undefined) {
      const { x, y, width, height } = params.clip ?? {};
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || x < 0 || y < 0) {
        throw invalidArgument("clip requires finite x>=0, y>=0, width>0, height>0");
      }
      clip = { x, y, width, height };
      scope = "clip";
    }
    if (params.fullPage && clip) throw invalidArgument("fullPage cannot be combined with clip");
    if (params.fullPage) scope = "fullPage";
    buf = await page.screenshot({
      type,
      quality: type === "jpeg" ? quality : undefined,
      fullPage: params.fullPage === true,
      clip,
      timeout,
      animations: params.animations === "allow" ? "allow" : "disabled",
      caret: params.caret === "initial" ? "initial" : "hide",
    });
  }
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf ?? []);
  if (buf.length === 0) throw new BrowserArtifactError("ACTION_OUTCOME_UNKNOWN", "screenshot returned no image data", { outcomeUnknown: true });
  if (buf.length > maxBytes) {
    throw new BrowserArtifactError(
      "RESOURCE_LIMIT",
      `screenshot is ${buf.length} bytes, over the ${maxBytes}-byte cap; use viewport/element scope or jpeg`,
    );
  }
  const dims = imageDimensions(buf, type);
  const metadata = {
    op: "screenshot",
    tabId: tabContext.tabId ?? null,
    sessionId: tabContext.sessionId ?? null,
    generation: tabContext.generation ?? null,
    scope,
    fullPage: scope === "fullPage",
    mimeType: `image/${type}`,
    bytes: buf.length,
    width: dims.width,
    height: dims.height,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    gemini: {
      client: gemini,
      requirement: `Gemini clients need a JPEG scaled to <=${GEMINI_SCREENSHOT_MAX_WIDTH}px wide delivered as an embedded resource (computer-tool convention), not a raw PNG image block`,
      needsResize: gemini && dims.width !== null && dims.width > GEMINI_SCREENSHOT_MAX_WIDTH,
    },
  };

  // Gemini path: convert via the injected computer-tool converter when the
  // integrator provides it; the PNG is not returned raw to Gemini.
  if (gemini && typeof services.convertScreenshotForGemini === "function" && type === "png") {
    const converted = await services.convertScreenshotForGemini(buf);
    const jpeg = Buffer.isBuffer(converted.jpeg) ? converted.jpeg : Buffer.from(converted.jpeg);
    metadata.mimeType = "image/jpeg";
    metadata.bytes = jpeg.length;
    metadata.width = converted.scaled?.width ?? metadata.width;
    metadata.height = converted.scaled?.height ?? metadata.height;
    metadata.gemini.converted = true;
    metadata.gemini.needsResize = false;
    return {
      content: [
        { type: "text", text: JSON.stringify(metadata) },
        {
          type: "resource",
          resource: {
            uri: `urn:agent-mcp:browser-screenshot:${crypto.randomUUID()}`,
            mimeType: "image/jpeg",
            blob: jpeg.toString("base64"),
          },
        },
      ],
      result: metadata,
      metadata,
    };
  }

  return {
    content: [
      { type: "text", text: JSON.stringify(metadata) },
      { type: "image", data: buf.toString("base64"), mimeType: metadata.mimeType },
    ],
    result: metadata,
    metadata,
  };
}

async function upload(params, tabContext, services) {
  pageOf(tabContext);
  if (!hasTarget(params)) throw invalidArgument("upload requires ref or selector for the file input");
  const paths = params.paths;
  if (!Array.isArray(paths) || paths.length === 0) throw invalidArgument("upload requires a non-empty paths array");
  const maxFiles = services.maxUploadFiles ?? DEFAULT_UPLOAD_MAX_FILES;
  if (paths.length > maxFiles) throw new BrowserArtifactError("RESOURCE_LIMIT", `upload is limited to ${maxFiles} files`);
  if (typeof services.resolveUploadPath !== "function") {
    throw new BrowserArtifactError(
      "UNSUPPORTED",
      "upload requires injected services.resolveUploadPath (existing workspace path guard); refusing to guess local files",
    );
  }
  const maxBytes = params.maxBytes ?? services.maxUploadBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  const resolved = [];
  let total = 0;
  for (const entry of paths) {
    if (typeof entry !== "string" || !entry.trim()) throw invalidArgument("upload paths must be non-empty strings");
    const out = await services.resolveUploadPath(entry, { tabContext, params });
    const filePath = typeof out === "string" ? out : out?.path;
    if (!filePath || typeof filePath !== "string") {
      throw new BrowserArtifactError("UNSUPPORTED", "resolveUploadPath must return a path string or { path }");
    }
    let size = typeof out === "object" ? out.size : undefined;
    if (!Number.isFinite(size)) {
      try {
        size = (await fs.promises.stat(filePath)).size;
      } catch {
        throw invalidArgument(`upload file not found: ${path.basename(filePath)}`);
      }
    }
    total += size;
    if (total > maxBytes) {
      throw new BrowserArtifactError("RESOURCE_LIMIT", `upload total exceeds the ${maxBytes}-byte limit`);
    }
    resolved.push({ path: filePath, name: path.basename(filePath), size });
  }
  const locator = await resolveLocator(params, tabContext, services, "upload");
  if (typeof locator.setInputFiles !== "function") {
    throw new BrowserArtifactError("UNSUPPORTED", "resolved locator has no setInputFiles()");
  }
  await locator.setInputFiles(resolved.map((r) => r.path), { timeout: timeoutOf(params, 30000) });
  // File names and sizes only; contents and host paths are not echoed.
  return {
    status: "uploaded",
    count: resolved.length,
    files: resolved.map(({ name, size }) => ({ name, size })),
    totalBytes: total,
  };
}

async function download(params, tabContext, services) {
  const page = pageOf(tabContext);
  const timeout = timeoutOf(params, 120000);
  let dl = null;
  if (params.downloadId !== undefined && params.downloadId !== null) {
    if (typeof services.getDownload === "function") dl = await services.getDownload(params.downloadId);
    else if (tabContext.pendingDownloads instanceof Map) dl = tabContext.pendingDownloads.get(params.downloadId);
    if (!dl) throw invalidArgument(`unknown downloadId: ${String(params.downloadId).slice(0, 100)}`);
  } else if (hasTarget(params)) {
    if (typeof page.waitForEvent !== "function") {
      throw new BrowserArtifactError("UNSUPPORTED", "page has no waitForEvent('download')");
    }
    const locator = await resolveLocator(params, tabContext, services, "download");
    if (typeof locator.click !== "function") {
      throw new BrowserArtifactError("UNSUPPORTED", "resolved locator has no click()");
    }
    // Arm the download listener before clicking; a click timeout is an
    // unknown outcome and is never replayed.
    const waiting = page.waitForEvent("download", { timeout });
    waiting.catch(() => {});
    try {
      await locator.click({ timeout: Math.min(timeout, 30000) });
    } catch (err) {
      throw new BrowserArtifactError(
        "ACTION_OUTCOME_UNKNOWN",
        `download trigger click failed: ${redactText(err?.message ?? String(err), 300)}; not replayed`,
        { outcomeUnknown: true, cause: err },
      );
    }
    try {
      dl = await waiting;
    } catch (err) {
      throw new BrowserArtifactError("TIMEOUT", `no download started within ${timeout}ms; click is not replayed`, {
        outcomeUnknown: true, cause: err,
      });
    }
  } else if (typeof page.waitForEvent === "function") {
    try {
      dl = await page.waitForEvent("download", { timeout });
    } catch (err) {
      throw new BrowserArtifactError("TIMEOUT", `no download started within ${timeout}ms`, {
        outcomeUnknown: true, cause: err,
      });
    }
  } else {
    throw invalidArgument("download requires ref/selector, a downloadId, or a page that can wait for downloads");
  }
  return performDownload({ download: dl, params, tabContext, services });
}

export async function dispatchArtifactAction(op, params = {}, tabContext = {}, services = {}) {
  if (!ARTIFACT_OPS.includes(op)) {
    throw invalidArgument(`unknown artifact op '${op}'; expected one of ${ARTIFACT_OPS.join(", ")}`);
  }
  params = params ?? {};
  checkTab(params, tabContext);
  let result;
  switch (op) {
    case "screenshot": result = await screenshot(params, tabContext, services); break;
    case "upload": result = await upload(params, tabContext, services); break;
    case "download": result = await download(params, tabContext, services); break;
    case "console":
    case "network": {
      const source = tabContext.diagnostics ?? services.diagnostics ?? getTabDiagnostics(tabContext.page);
      result = paginateDiagnostics(source, op, params);
      break;
    }
    case "evaluate":
      result = await runEvaluate(pageOf(tabContext), params, { signal: tabContext.signal ?? null });
      break;
    case "trace-start": result = await startTrace(pageOf(tabContext), params, services); break;
    case "trace-stop": result = await stopTrace(pageOf(tabContext), params, tabContext, services); break;
    default: throw invalidArgument(`unhandled artifact op '${op}'`);
  }
  try {
    services.audit?.({ op, tabId: tabContext.tabId ?? null, sessionId: tabContext.sessionId ?? null, ok: true });
  } catch { /* audit must not fail the operation */ }
  return result;
}
