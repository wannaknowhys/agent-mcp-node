// Browser download staging (PW-03, design §5).
//
// The integrator (PW-04) injects the only path-writing services:
//   services.prepareDownload({suggestedFilename, destination, tabId, ...})
//     -> { stagingPath, finalPath?, downloadId?, cleanup?/discard? }
//   services.commitDownload({stagingPath, destination, suggestedFilename,
//                            size, sha256, downloadId, ...})
//     -> { path?/finalPath?, downloadId? }
// This module streams into the prepared staging file only, enforcing size
// limits while hashing, and never writes a caller-chosen final path itself.
// On cancel / broken stream / over-limit / commit rejection the staging file
// is removed and the destination is left untouched (commit owns the atomic,
// no-overwrite final move under the workspace/lease guard).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { BrowserArtifactError, invalidArgument, redactText, redactUrl } from "./diagnostic.mjs";

export const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;

export function sanitizeDownloadFilename(name) {
  const base = path.basename(String(name ?? "").replace(/\\/g, "/")).trim();
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "");
  return cleaned || "download";
}

export async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function maxBytesOf(params, services) {
  const value = params.maxBytes ?? services.maxDownloadBytes ?? services.limits?.maxDownloadBytes
    ?? services.limits?.max_file_bytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  if (!Number.isFinite(value) || value <= 0) throw invalidArgument("maxBytes must be a positive number");
  return Math.floor(value);
}

async function cleanupStaging(prepared) {
  try {
    if (typeof prepared?.cleanup === "function") { await prepared.cleanup(); return; }
    if (typeof prepared?.discard === "function") { await prepared.discard(); return; }
  } catch { /* fall through to direct staging removal */ }
  if (prepared?.stagingPath) {
    await fs.promises.rm(prepared.stagingPath, { force: true }).catch(() => {});
  }
}

async function streamToStaging(download, stagingPath, { maxBytes, signal, timeoutMs }) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const source = await download.createReadStream();
  if (!source || typeof source[Symbol.asyncIterator] !== "function") {
    throw new BrowserArtifactError("UNSUPPORTED", "download.createReadStream() did not return a readable stream");
  }
  const out = fs.createWriteStream(stagingPath, { flags: "wx" });
  let timer = null;
  let timedOut = false;
  const onAbort = () => { source.destroy?.(new Error("aborted")); };
  if (signal) {
    if (signal.aborted) throw new BrowserArtifactError("ABORTED", "download aborted before it started");
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      source.destroy?.(new Error("download timed out"));
    }, timeoutMs);
    timer.unref?.();
  }
  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        source.destroy?.();
        throw new BrowserArtifactError(
          "RESOURCE_LIMIT",
          `download exceeds the ${maxBytes}-byte limit (already received ${size} bytes)`,
        );
      }
      hash.update(buf);
      if (!out.write(buf)) await new Promise((resolve) => out.once("drain", resolve));
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    // Wait for the handle to close before the caller removes the staging
    // file (Windows refuses to delete a file that is still open).
    await new Promise((resolve) => {
      if (out.closed) resolve();
      else out.once("close", resolve);
    });
    if (err instanceof BrowserArtifactError) throw err;
    if (signal?.aborted) throw new BrowserArtifactError("ABORTED", "download cancelled", { cause: err });
    if (timedOut) {
      throw new BrowserArtifactError("TIMEOUT", `download did not finish within ${timeoutMs}ms`, {
        outcomeUnknown: true, cause: err,
      });
    }
    throw new BrowserArtifactError(
      "ACTION_OUTCOME_UNKNOWN",
      `download stream failed: ${redactText(err?.message ?? String(err), 300)}`,
      { outcomeUnknown: true, cause: err },
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener?.("abort", onAbort);
  }
  return { size, sha256: hash.digest("hex") };
}

export async function performDownload({ download, params = {}, tabContext = {}, services = {} }) {
  if (!download) throw invalidArgument("performDownload requires a Playwright Download object");
  if (typeof services.prepareDownload !== "function" || typeof services.commitDownload !== "function") {
    throw new BrowserArtifactError(
      "UNSUPPORTED",
      "download requires injected services.prepareDownload/commitDownload (workspace/lease-guarded paths are wired by the integrator); refusing to invent a destination path",
    );
  }
  const signal = tabContext.signal ?? params.signal ?? null;
  if (signal?.aborted) throw new BrowserArtifactError("ABORTED", "download aborted before it started");
  const timeoutMs = params.timeoutMs ?? 120000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 1800000) {
    throw invalidArgument("timeoutMs must be a number between 0 and 1800000");
  }
  const maxBytes = maxBytesOf(params, services);
  const suggestedFilename = sanitizeDownloadFilename(
    typeof download.suggestedFilename === "function" ? download.suggestedFilename() : params.filename,
  );
  const sourceUrl = typeof download.url === "function" ? redactUrl(download.url()) : null;

  const prepared = await services.prepareDownload({
    suggestedFilename,
    destination: params.destination ?? null,
    tabId: tabContext.tabId ?? null,
    sessionId: tabContext.sessionId ?? null,
    maxBytes,
  });
  if (!prepared?.stagingPath || typeof prepared.stagingPath !== "string") {
    throw new BrowserArtifactError("UNSUPPORTED", "prepareDownload must return { stagingPath }");
  }

  let committed = null;
  try {
    let size;
    let sha256;
    if (typeof download.createReadStream === "function") {
      ({ size, sha256 } = await streamToStaging(download, prepared.stagingPath, { maxBytes, signal, timeoutMs }));
    } else if (typeof download.saveAs === "function") {
      await download.saveAs(prepared.stagingPath);
      size = (await fs.promises.stat(prepared.stagingPath)).size;
      if (size > maxBytes) {
        throw new BrowserArtifactError("RESOURCE_LIMIT", `download is ${size} bytes, over the ${maxBytes}-byte limit`);
      }
      sha256 = await sha256File(prepared.stagingPath);
    } else {
      throw new BrowserArtifactError("UNSUPPORTED", "Download object exposes neither createReadStream() nor saveAs()");
    }

    const failure = typeof download.failure === "function" ? await download.failure().catch(() => null) : null;
    if (failure) {
      throw new BrowserArtifactError("ACTION_OUTCOME_UNKNOWN", `download failed: ${redactText(failure, 300)}`, {
        outcomeUnknown: true,
      });
    }
    if (signal?.aborted) throw new BrowserArtifactError("ABORTED", "download cancelled before commit");

    committed = await services.commitDownload({
      stagingPath: prepared.stagingPath,
      destination: params.destination ?? prepared.finalPath ?? null,
      suggestedFilename,
      size,
      sha256,
      downloadId: prepared.downloadId ?? params.downloadId ?? null,
      tabId: tabContext.tabId ?? null,
      sessionId: tabContext.sessionId ?? null,
    });
    const finalPath = committed?.path ?? committed?.finalPath ?? prepared.finalPath ?? params.destination ?? null;
    // Commit moved the staging file; remove any leftover copy it left behind,
    // but never delete the committed file itself.
    if (!finalPath || path.resolve(finalPath) !== path.resolve(prepared.stagingPath)) {
      await fs.promises.rm(prepared.stagingPath, { force: true }).catch(() => {});
    }
    return {
      status: "completed",
      downloadId: committed?.downloadId ?? prepared.downloadId ?? params.downloadId ?? null,
      path: finalPath,
      filename: suggestedFilename,
      size,
      sha256,
      sourceUrl,
    };
  } catch (err) {
    if (!committed) {
      try { await download.cancel?.(); } catch { /* already finished/failed */ }
      await cleanupStaging(prepared);
    }
    throw err;
  }
}
