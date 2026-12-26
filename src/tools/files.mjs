// File manipulation tools: read, write, edit, patch.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ToolError,
  atomicWrite,
  decodeText,
  encodeText,
  looksBinary,
  makeUnifiedDiff,
  normalizeNewlines,
  readBytes,
  restoreNewlines,
} from "./workspace.mjs";
import { applyPatch } from "./patch.mjs";

const MAX_DIR_ENTRIES = 1000;
const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_LINE_CHARS = 2000;

const IMAGE_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".svg", "image/svg+xml"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
]);

const AUDIO_MIME = new Map([
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
]);

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function readDirectory(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    throw new ToolError(`Cannot read directory: ${err.message}`);
  }

  if (entries.length === 0) {
    return "(empty directory)";
  }

  const enriched = entries.map((entry) => {
    let isDir = entry.isDirectory();
    let size = 0;
    const full = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(full);
      isDir = st.isDirectory();
      size = st.size;
    } catch {
      // Keep dirent classification if stat fails (e.g. broken symlink).
    }
    return { name: entry.name, isDir, size };
  });

  enriched.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  const shown = enriched.slice(0, MAX_DIR_ENTRIES);
  const lines = shown.map((item) =>
    item.isDir ? `[D] ${item.name}/` : `[F] ${item.name}  ${formatSize(item.size)}`,
  );
  if (enriched.length > MAX_DIR_ENTRIES) {
    lines.push(`... [${enriched.length - MAX_DIR_ENTRIES} more entries omitted]`);
  }
  return lines.join("\n");
}

/**
 * Read a file (text with 1-based pagination, image/audio/PDF as MCP media) or list a directory.
 * Returns an MCP tool result object `{ content: [...] }`.
 */
export function readTool(workspace, config, { path: rawPath, offset = 1, limit = MAX_READ_LINES }) {
  const resolved = workspace.resolve(rawPath, { mustExist: true, allowRoot: true });
  const stat = fs.statSync(resolved);

  if (stat.isDirectory()) {
    return {
      content: [{ type: "text", text: readDirectory(resolved) }],
    };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (IMAGE_MIME.has(ext)) {
    const raw = readBytes(resolved, config.max_read_bytes);
    return {
      content: [
        {
          type: "image",
          data: raw.toString("base64"),
          mimeType: IMAGE_MIME.get(ext),
        },
      ],
    };
  }

  if (AUDIO_MIME.has(ext)) {
    const raw = readBytes(resolved, config.max_read_bytes);
    return {
      content: [
        {
          type: "audio",
          data: raw.toString("base64"),
          mimeType: AUDIO_MIME.get(ext),
        },
      ],
    };
  }

  if (ext === ".pdf") {
    const raw = readBytes(resolved, config.max_read_bytes);
    return {
      content: [
        {
          type: "resource",
          resource: {
            uri: pathToFileURL(resolved).href,
            mimeType: "application/pdf",
            blob: raw.toString("base64"),
          },
        },
      ],
    };
  }

  const raw = readBytes(resolved, config.max_read_bytes);
  if (looksBinary(raw)) {
    throw new ToolError(`Refusing to read binary file as text: ${workspace.display(resolved)}`);
  }

  const decoded = decodeText(raw);
  const norm = normalizeNewlines(decoded.text);
  if (norm.length === 0) {
    return { content: [{ type: "text", text: "(empty file)" }] };
  }

  const allLines = norm.split("\n");
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }

  const startLine = Math.trunc(Number(offset ?? 1));
  if (!Number.isFinite(startLine) || startLine < 1) {
    throw new ToolError("offset must be a positive integer (>= 1).");
  }
  const pageLimit = Math.max(
    1,
    Math.min(MAX_READ_LINES, Math.trunc(Number(limit ?? MAX_READ_LINES))),
  );

  if (startLine > allLines.length) {
    return {
      content: [
        {
          type: "text",
          text: `(offset ${startLine} is past the end of ${workspace.display(resolved)}, which has ${allLines.length} lines)`,
        },
      ],
    };
  }

  const outLines = [];
  let usedBytes = 0;
  let truncatedByBytes = false;
  let lastLineEmitted = startLine - 1;
  const endIdx = Math.min(allLines.length, startLine - 1 + pageLimit);

  for (let idx = startLine - 1; idx < endIdx; idx += 1) {
    const lineNum = idx + 1;
    let lineText = allLines[idx];
    if (lineText.length > MAX_LINE_CHARS) {
      const omitted = lineText.length - MAX_LINE_CHARS;
      lineText = `${lineText.slice(0, MAX_LINE_CHARS)}… [truncated ${omitted} chars]`;
    }
    const formatted = `${lineNum}: ${lineText}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (outLines.length > 0 && usedBytes + lineBytes > MAX_READ_BYTES) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(formatted);
    usedBytes += lineBytes;
    lastLineEmitted = lineNum;
  }

  if (truncatedByBytes) {
    outLines.push(
      `... [page truncated at ${MAX_READ_BYTES} bytes; continue with offset=${lastLineEmitted + 1}]`,
    );
  } else if (lastLineEmitted < allLines.length) {
    const remaining = allLines.length - lastLineEmitted;
    outLines.push(
      `... [${remaining} more lines; continue with offset=${lastLineEmitted + 1}]`,
    );
  }

  return {
    content: [{ type: "text", text: outLines.join("\n") }],
  };
}

/**
 * Create or overwrite a UTF-8 (or existing encoding-preserved) text file atomically.
 */
export function writeTool(workspace, config, { path: rawPath, content }, options = {}) {
  if (typeof content !== "string") {
    throw new ToolError("content must be a string.");
  }
  const resolved = workspace.resolve(rawPath, { mustExist: false, allowRoot: false });
  workspace.assertWriteAllowed(resolved, { tool: "write", auth: options.auth ?? null });
  const disp = workspace.display(resolved);

  let bom = Buffer.alloc(0);
  let encoding = "utf-8";

  if (fs.existsSync(resolved)) {
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      throw new ToolError(`Cannot write to directory: ${disp}`);
    }
    const existing = readBytes(resolved, config.max_read_bytes);
    if (looksBinary(existing)) {
      throw new ToolError(`Refusing to overwrite binary file: ${disp}`);
    }
    const decoded = decodeText(existing);
    if (decoded.encoding === "latin1") {
      throw new ToolError(`Refusing to overwrite non-UTF-8 file (could corrupt encoding): ${disp}`);
    }
    bom = decoded.bom;
    encoding = decoded.encoding;
  }

  const outBuf = encodeText(content, { bom, encoding });
  atomicWrite(resolved, outBuf);
  return {
    content: [{ type: "text", text: `Wrote ${outBuf.length} bytes to ${disp}` }],
  };
}

/**
 * Exact-string replacement on a text file, preserving newline style and encoding.
 */
export function editTool(workspace, config, { path: rawPath, oldString, newString, replaceAll = false }, options = {}) {
  if (typeof oldString !== "string" || oldString.length === 0) {
    throw new ToolError("oldString must be a non-empty string.");
  }
  if (typeof newString !== "string") {
    throw new ToolError("newString must be a string.");
  }

  const resolved = workspace.resolve(rawPath, { mustExist: true, allowRoot: false });
  workspace.assertWriteAllowed(resolved, { tool: "edit", auth: options.auth ?? null });
  const disp = workspace.display(resolved);
  const raw = readBytes(resolved, config.max_read_bytes);
  if (looksBinary(raw)) {
    throw new ToolError(`Refusing to edit binary file: ${disp}`);
  }

  const decoded = decodeText(raw);
  if (decoded.encoding === "latin1") {
    throw new ToolError(`Refusing to edit non-UTF-8 file (could corrupt encoding): ${disp}`);
  }
  const textNorm = normalizeNewlines(decoded.text);
  const oldNorm = normalizeNewlines(oldString);
  const newNorm = normalizeNewlines(newString);

  if (oldNorm === newNorm) {
    return {
      content: [{ type: "text", text: `No changes made to ${disp} (oldString and newString are identical).` }],
    };
  }

  let count = 0;
  let pos = 0;
  while (true) {
    const idx = textNorm.indexOf(oldNorm, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + oldNorm.length;
  }

  if (count === 0) {
    throw new ToolError(`oldString not found in ${disp}.`);
  }
  if (count > 1 && !replaceAll) {
    throw new ToolError(
      `oldString matched ${count} times in ${disp}; provide more context or set replaceAll=true.`,
    );
  }

  const updatedNorm = replaceAll
    ? textNorm.split(oldNorm).join(newNorm)
    : textNorm.replace(oldNorm, () => newNorm);

  const restored = restoreNewlines(updatedNorm, decoded.newline);
  const outBuf = encodeText(restored, { bom: decoded.bom, encoding: decoded.encoding });
  atomicWrite(resolved, outBuf);

  const diff = makeUnifiedDiff(textNorm, updatedNorm, `a/${disp}`, `b/${disp}`);
  const summary = `Edited ${disp} (${count} replacement(s))`;
  return {
    content: [{ type: "text", text: diff ? `${summary}\n\n${diff}` : summary }],
  };
}

/**
 * Apply a multi-file '*** Begin Patch' envelope atomically.
 */
export function patchTool(workspace, config, { patchText }, options = {}) {
  const output = applyPatch(workspace, config, patchText, options);
  return {
    content: [{ type: "text", text: output }],
  };
}
