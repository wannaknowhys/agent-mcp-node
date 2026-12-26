// Codex / OpenCode '*** Begin Patch' parser and atomic staged applier.

import fs from "node:fs";
import path from "node:path";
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

const BEGIN_MARKER = "*** Begin Patch";
const END_MARKER = "*** End Patch";
const ADD_PREFIX = "*** Add File: ";
const UPDATE_PREFIX = "*** Update File: ";
const DELETE_PREFIX = "*** Delete File: ";
const MOVE_PREFIX = "*** Move to: ";
const EOF_MARKER = "*** End of File";
const MAX_TOTAL_DIFF_CHARS = 12000;

/**
 * Parse a Codex/OpenCode patch envelope into structured file operations.
 */
export function parsePatch(patchText) {
  if (typeof patchText !== "string" || patchText.trim() === "") {
    throw new ToolError("patchText must be a non-empty string.");
  }

  const lines = normalizeNewlines(patchText).split("\n");
  // Trim leading/trailing blank lines around envelope.
  let start = 0;
  while (start < lines.length && lines[start].trim() === "") start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end].trim() === "") end -= 1;

  if (lines[start]?.trim() !== BEGIN_MARKER) {
    throw new ToolError(`Patch must start with '${BEGIN_MARKER}'.`);
  }
  if (lines[end]?.trim() !== END_MARKER) {
    throw new ToolError(`Patch must end with '${END_MARKER}'.`);
  }

  const ops = [];
  let i = start + 1;

  while (i < end) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    if (line.startsWith(ADD_PREFIX)) {
      const target = line.slice(ADD_PREFIX.length).trim();
      if (!target) throw new ToolError("Empty path in '*** Add File:'.");
      i += 1;
      const added = [];
      while (i < end && !lines[i].startsWith("*** ")) {
        const cur = lines[i];
        if (!cur.startsWith("+")) {
          throw new ToolError(
            `Expected '+' line in Add File '${target}' at line ${i + 1}, got: ${cur}`,
          );
        }
        added.push(cur.slice(1));
        i += 1;
      }
      ops.push({ type: "add", path: target, lines: added });
      continue;
    }

    if (line.startsWith(DELETE_PREFIX)) {
      const target = line.slice(DELETE_PREFIX.length).trim();
      if (!target) throw new ToolError("Empty path in '*** Delete File:'.");
      ops.push({ type: "delete", path: target });
      i += 1;
      continue;
    }

    if (line.startsWith(UPDATE_PREFIX)) {
      const target = line.slice(UPDATE_PREFIX.length).trim();
      if (!target) throw new ToolError("Empty path in '*** Update File:'.");
      i += 1;

      let moveTo = null;
      if (i < end && lines[i].startsWith(MOVE_PREFIX)) {
        moveTo = lines[i].slice(MOVE_PREFIX.length).trim();
        if (!moveTo) throw new ToolError(`Empty path in '*** Move to:' for '${target}'.`);
        i += 1;
      }

      const hunks = [];
      let currentHunk = null;

      while (i < end) {
        const cur = lines[i];
        if (
          cur.startsWith(ADD_PREFIX) ||
          cur.startsWith(UPDATE_PREFIX) ||
          cur.startsWith(DELETE_PREFIX)
        ) {
          break;
        }
        if (cur === EOF_MARKER) {
          if (currentHunk) currentHunk.eof = true;
          i += 1;
          continue;
        }
        if (cur.startsWith("@@")) {
          currentHunk = {
            header: cur.slice(2).trim(),
            lines: [],
            eof: false,
          };
          hunks.push(currentHunk);
          i += 1;
          continue;
        }
        if (cur.startsWith("\\ No newline")) {
          i += 1;
          continue;
        }

        // Forgiving: if the first hunk omitted '@@', auto-create one.
        if (!currentHunk) {
          currentHunk = { header: "", lines: [], eof: false };
          hunks.push(currentHunk);
        }

        if (cur === "") {
          currentHunk.lines.push({ op: " ", text: "", rawEmpty: true });
        } else if (cur[0] === " " || cur[0] === "+" || cur[0] === "-") {
          currentHunk.lines.push({ op: cur[0], text: cur.slice(1) });
        } else {
          throw new ToolError(
            `Unexpected line in Update File '${target}' at line ${i + 1}: ${cur}`,
          );
        }
        i += 1;
      }

      // Trim trailing blank separator lines that sit between patch file sections.
      if (hunks.length > 0) {
        const lastHunk = hunks[hunks.length - 1];
        while (lastHunk.lines.length > 0 && lastHunk.lines[lastHunk.lines.length - 1].rawEmpty) {
          lastHunk.lines.pop();
        }
      }

      ops.push({ type: "update", path: target, moveTo, hunks });
      continue;
    }

    throw new ToolError(`Unexpected patch header at line ${i + 1}: ${line}`);
  }

  if (ops.length === 0) {
    throw new ToolError("Patch contains no file operations.");
  }

  return ops;
}

function findSequence(haystack, needle, startIndex, { eof = false, rtrim = false } = {}) {
  const nLen = needle.length;
  if (nLen === 0) {
    return eof ? haystack.length : Math.min(startIndex, haystack.length);
  }

  const eq = rtrim
    ? (a, b) => a.trimEnd() === b.trimEnd()
    : (a, b) => a === b;

  const matchesAt = (idx) => {
    if (idx < 0 || idx + nLen > haystack.length) return false;
    for (let j = 0; j < nLen; j += 1) {
      if (!eq(haystack[idx + j], needle[j])) return false;
    }
    return true;
  };

  if (eof) {
    const eofIdx = haystack.length - nLen;
    if (matchesAt(eofIdx)) return eofIdx;
  }

  for (let idx = Math.max(0, startIndex); idx <= haystack.length - nLen; idx += 1) {
    if (matchesAt(idx)) return idx;
  }
  // Fallback: search from beginning if hunk order shifted.
  for (let idx = 0; idx < Math.min(startIndex, haystack.length - nLen + 1); idx += 1) {
    if (matchesAt(idx)) return idx;
  }
  return -1;
}

function applyHunksToLines(origLines, hunks, displayPath) {
  const lines = origLines.slice();
  let cursor = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx += 1) {
    const hunk = hunks[hIdx];
    const oldChunk = [];
    const newChunk = [];
    for (const item of hunk.lines) {
      if (item.op === " " || item.op === "-") oldChunk.push(item.text);
      if (item.op === " " || item.op === "+") newChunk.push(item.text);
    }

    if (oldChunk.length === 0 && newChunk.length === 0) {
      continue;
    }

    let matchIdx = findSequence(lines, oldChunk, cursor, { eof: hunk.eof, rtrim: false });
    if (matchIdx === -1) {
      matchIdx = findSequence(lines, oldChunk, cursor, { eof: hunk.eof, rtrim: true });
    }
    if (matchIdx === -1) {
      const preview = oldChunk.slice(0, 3).join(" | ");
      throw new ToolError(
        `Failed to match hunk #${hIdx + 1} in '${displayPath}' (expected: ${preview})`,
      );
    }

    lines.splice(matchIdx, oldChunk.length, ...newChunk);
    cursor = matchIdx + newChunk.length;
  }

  return lines;
}

/**
 * Validate and stage all patch operations in memory before committing any disk changes.
 */
export function applyPatch(workspace, config, patchText, options = {}) {
  const ops = parsePatch(patchText);
  const maxBytes = config.max_read_bytes;
  const auth = options.auth ?? null;

  // Stage all file actions in memory.
  const staged = [];
  const diffs = [];
  const touchedPaths = [];
  const seenTargets = new Set();
  const trackTarget = (resolvedPath, displayPath) => {
    const key = process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
    if (seenTargets.has(key)) {
      throw new ToolError(`Duplicate patch target in the same patch: ${displayPath}`);
    }
    seenTargets.add(key);
  };

  for (const op of ops) {
    if (op.type === "add") {
      const resolved = workspace.resolve(op.path, { mustExist: false, allowRoot: false });
      workspace.assertWriteAllowed(resolved, { tool: "patch", op: "add", auth });
      const disp = workspace.display(resolved);
      trackTarget(resolved, disp);
      if (fs.existsSync(resolved)) {
        throw new ToolError(`Cannot add existing file: ${disp}`);
      }
      const newNorm = op.lines.length > 0 ? `${op.lines.join("\n")}\n` : "";
      staged.push({
        type: "add",
        target: resolved,
        display: disp,
        bytes: Buffer.from(newNorm, "utf8"),
      });
      touchedPaths.push(`A ${disp}`);
      diffs.push(makeUnifiedDiff("", newNorm, "/dev/null", `b/${disp}`));
      continue;
    }

    if (op.type === "delete") {
      const resolved = workspace.resolve(op.path, { mustExist: true, allowRoot: false });
      workspace.assertWriteAllowed(resolved, { tool: "patch", op: "delete", auth });
      const disp = workspace.display(resolved);
      trackTarget(resolved, disp);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        throw new ToolError(`Cannot delete non-file: ${disp}`);
      }
      const raw = readBytes(resolved, maxBytes);
      if (looksBinary(raw)) {
        throw new ToolError(`Refusing to patch binary file: ${disp}`);
      }
      const decoded = decodeText(raw);
      const oldNorm = normalizeNewlines(decoded.text);
      staged.push({ type: "delete", target: resolved, display: disp, backupBytes: raw });
      touchedPaths.push(`D ${disp}`);
      diffs.push(makeUnifiedDiff(oldNorm, "", `a/${disp}`, "/dev/null"));
      continue;
    }

    if (op.type === "update") {
      const resolved = workspace.resolve(op.path, { mustExist: true, allowRoot: false });
      workspace.assertWriteAllowed(resolved, { tool: "patch", op: "update", auth });
      const disp = workspace.display(resolved);
      trackTarget(resolved, disp);
      const raw = readBytes(resolved, maxBytes);
      if (looksBinary(raw)) {
        throw new ToolError(`Refusing to patch binary file: ${disp}`);
      }
      const decoded = decodeText(raw);
      if (decoded.encoding === "latin1") {
        throw new ToolError(`Refusing to patch non-UTF-8 file (could corrupt encoding): ${disp}`);
      }
      const oldNorm = normalizeNewlines(decoded.text);
      const origLines = oldNorm === "" ? [] : oldNorm.split("\n");
      if (origLines.length > 0 && origLines[origLines.length - 1] === "") {
        origLines.pop();
      }

      const updatedLines =
        op.hunks.length > 0 ? applyHunksToLines(origLines, op.hunks, disp) : origLines;
      let newNorm = updatedLines.join("\n");
      if (updatedLines.length > 0 && (decoded.hadFinalNewline || oldNorm === "")) {
        newNorm += "\n";
      }

      let destResolved = resolved;
      let destDisp = disp;
      if (op.moveTo) {
        destResolved = workspace.resolve(op.moveTo, { mustExist: false, allowRoot: false });
        workspace.assertWriteAllowed(destResolved, { tool: "patch", op: "move", auth });
        destDisp = workspace.display(destResolved);
        if (destResolved !== resolved) {
          trackTarget(destResolved, destDisp);
          if (fs.existsSync(destResolved)) {
            throw new ToolError(`Cannot move '${disp}' onto existing path '${destDisp}'.`);
          }
        }
      }

      const outText = restoreNewlines(newNorm, decoded.newline);
      const bytes = encodeText(outText, { bom: decoded.bom, encoding: decoded.encoding });
      staged.push({
        type: "update",
        source: resolved,
        target: destResolved,
        display: destDisp,
        bytes,
        backupBytes: raw,
      });

      if (destResolved !== resolved) {
        touchedPaths.push(`M ${disp} -> ${destDisp}`);
      } else {
        touchedPaths.push(`M ${disp}`);
      }
      diffs.push(makeUnifiedDiff(oldNorm, newNorm, `a/${disp}`, `b/${destDisp}`));
    }
  }

  // Commit staged operations with best-effort rollback on disk failure.
  const committed = [];
  try {
    for (const action of staged) {
      if (action.type === "add") {
        atomicWrite(action.target, action.bytes);
        committed.push(action);
      } else if (action.type === "delete") {
        fs.unlinkSync(action.target);
        committed.push(action);
      } else if (action.type === "update") {
        fs.mkdirSync(path.dirname(action.target), { recursive: true });
        atomicWrite(action.target, action.bytes);
        if (action.source !== action.target) {
          fs.unlinkSync(action.source);
        }
        committed.push(action);
      }
    }
  } catch (err) {
    for (let idx = committed.length - 1; idx >= 0; idx -= 1) {
      const action = committed[idx];
      try {
        if (action.type === "add") {
          if (fs.existsSync(action.target)) fs.unlinkSync(action.target);
        } else if (action.type === "delete") {
          atomicWrite(action.target, action.backupBytes);
        } else if (action.type === "update") {
          if (action.source !== action.target && fs.existsSync(action.target)) {
            fs.unlinkSync(action.target);
          }
          atomicWrite(action.source, action.backupBytes);
        }
      } catch {
        // Best-effort rollback; surface the original commit error.
      }
    }
    throw err;
  }

  let combinedDiff = diffs.filter(Boolean).join("\n\n");
  if (combinedDiff.length > MAX_TOTAL_DIFF_CHARS) {
    combinedDiff = `${combinedDiff.slice(0, MAX_TOTAL_DIFF_CHARS)}\n... [diff truncated]`;
  }

  const header = `Applied patch to ${staged.length} path(s):\n${touchedPaths.join("\n")}`;
  return combinedDiff ? `${header}\n\n${combinedDiff}` : header;
}
