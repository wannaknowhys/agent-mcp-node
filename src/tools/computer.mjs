// Windows desktop automation tool over native node:net length-prefixed TCP JSON-RPC.

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ToolError } from "./workspace.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_CONTROLLER_HOST = "127.0.0.2";
export const DEFAULT_CONTROLLER_PORT = 31002;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const MAX_TEXT_CHARS = 10_000;
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GEMINI_SCREENSHOT_MAX_WIDTH = 1280;
const GEMINI_SCREENSHOT_JPEG_QUALITY = 70;
const GEMINI_SCREENSHOT_CONVERSION_TIMEOUT_MS = 30_000;

const UIA_DEFAULT_MAX_DEPTH = 6;
const UIA_MAX_DEPTH = 12;
const UIA_DEFAULT_MAX_NODES = 500;
const UIA_MAX_NODES = 2000;
const UIA_DEFAULT_MAX_RESULTS = 20;
const UIA_MAX_RESULTS = 100;
const UIA_MAX_TEXT_CHARS = 500;
const UIA_MAX_HWND = 0xffff_ffff;
const UIA_TEXT_FIELDS = new Set(["name", "value", "automationId", "className"]);
const UIA_ELEMENT_FIELDS = new Set([
  "name",
  "controlType",
  "automationId",
  "className",
  "rect",
  "enabled",
  "offscreen",
  "focused",
  "isPassword",
  "patterns",
  "runtimeId",
  "nameTruncated",
  "value",
]);
const UIA_UNKNOWN_METHOD_RE = /\b(unknown method|method not found|unsupported method|not implemented)\b|-32601/i;

export const COMPUTER_OPS = Object.freeze([
  "ping",
  "screen-info",
  "mouse-pos",
  "screenshot",
  "mouse-move",
  "mouse-click",
  "mouse-drag",
  "mouse-wheel",
  "key-press",
  "key-combo",
  "key-type",
  "clipboard-get",
  "clipboard-set",
  "window-list",
  "foreground",
  "window-focus",
  "window-info",
  "window-find",
  "window-move",
  "window-minimize",
  "window-maximize",
  "window-restore",
  "window-close",
  "uia-tree",
  "uia-find",
  "uia-invoke",
  "uia-set-value",
  "uia-focus",
  "batch",
]);

export const COMPUTER_BATCH_MAX_STEPS = 16;
export const COMPUTER_BATCH_MAX_WAIT_MS = 10_000;
export const COMPUTER_BATCH_MAX_TOTAL_MS = 90_000;

export const COMPUTER_BATCH_OP_ALIASES = Object.freeze({
  press: "key-press",
  type: "key-type",
});

export const COMPUTER_BATCH_ALLOWED_OPS = Object.freeze([
  ...COMPUTER_OPS.filter((op) => op !== "batch"),
  "wait",
]);

const BATCH_ALLOWED_OPS_SET = new Set(COMPUTER_BATCH_ALLOWED_OPS);
const BATCH_FOCUS_CHANGING_OPS = new Set([
  "window-focus",
  "window-minimize",
  "window-maximize",
  "window-restore",
]);
const BATCH_ALWAYS_CONFIRM_COMBOS = [
  ["ctrl", "alt", "delete"],
  ["ctrl", "alt", "del"],
  ["win", "l"],
  ["meta", "l"],
];

const OPS_SET = new Set(COMPUTER_OPS);
const UIA_OPS_SET = new Set([
  "uia-tree",
  "uia-find",
  "uia-invoke",
  "uia-set-value",
  "uia-focus",
]);

export class ControllerError extends ToolError {
  constructor(message, { code = null, retryable = false, unknownOutcome = false, details = null } = {}) {
    super(message);
    this.name = "ControllerError";
    if (code) this.code = code;
    this.retryable = Boolean(retryable);
    this.unknownOutcome = Boolean(unknownOutcome);
    if (details) this.details = details;
  }
}

export class ControllerManager {
  constructor(
    exePath,
    {
      host = DEFAULT_CONTROLLER_HOST,
      port = DEFAULT_CONTROLLER_PORT,
      maxRestarts = 3,
      restartCooldownMs = 30_000,
    } = {},
  ) {
    this.exePath = exePath || "";
    this.host = host;
    this.port = port;
    this._proc = null;
    this._ensuring = null;
    this._restartAttempts = 0;
    this._lastRestartAt = 0;
    this._maxRestarts = maxRestarts;
    this._restartCooldownMs = restartCooldownMs;
  }

  _isProcAlive() {
    return Boolean(this._proc && this._proc.exitCode === null && !this._proc.killed);
  }

  _pid() {
    return this._isProcAlive() ? this._proc.pid : null;
  }

  async _ping(timeoutMs = 2000) {
    try {
      await this.rpc("ping", {}, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  probeReady() { return this._ping(2000); }

  async ensure() {
    if (this._ensuring) return this._ensuring;
    this._ensuring = this._ensureInner().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _ensureInner() {
    if (await this._ping(2000)) {
      this._restartAttempts = 0;
      return { pid: this._pid(), started: false };
    }

    if (process.platform !== "win32") {
      throw new ControllerError("computer tool runs on Windows only");
    }
    if (!this.exePath || !fs.existsSync(this.exePath)) {
      throw new ControllerError(`controller exe not found: ${this.exePath}`);
    }

    const now = Date.now();
    if (now - this._lastRestartAt > this._restartCooldownMs) {
      this._restartAttempts = 0;
    }
    if (this._restartAttempts >= this._maxRestarts) {
      throw new ControllerError(
        `controller restart limit reached (${this._maxRestarts}); refusing automatic respawn`,
        { code: "CONTROLLER_RESTART_EXHAUSTED", retryable: false },
      );
    }
    this._restartAttempts += 1;
    this._lastRestartAt = now;

    if (this._isProcAlive()) {
      try {
        this._proc.kill();
      } catch {
        // Ignore termination errors.
      }
      this._proc = null;
      await new Promise((r) => setTimeout(r, 300));
    }

    let proc;
    try {
      proc = spawn(this.exePath, ["--port", String(this.port)], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      proc.unref();
    } catch (err) {
      throw new ControllerError(`could not start controller (${err.message})`);
    }
    this._proc = proc;

    const deadline = Date.now() + 15_000;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        await this.rpc("ping", {}, 2000);
        return { pid: proc.pid ?? null, started: true };
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw new ControllerError(`controller did not answer after start: ${lastError?.message ?? lastError}`);
  }

  /**
   * Send one length-prefixed (uint32LE) JSON-RPC 2.0 request over TCP.
   */
  rpc(method, params = {}, timeoutMs = 30_000) {
    const payload = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
      "utf8",
    );
    if (payload.length > MAX_FRAME_BYTES) {
      return Promise.reject(new ControllerError("request frame too large"));
    }

    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(payload.length, 0);
    const frame = Buffer.concat([header, payload]);

    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      let settled = false;
      let expectedLen = null;
      const chunks = [];
      let totalBytes = 0;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err instanceof ControllerError ? err : new ControllerError(err.message || String(err)));
      };

      const finish = (rawBuf) => {
        if (settled) return;
        settled = true;
        socket.end();
        let msg;
        try {
          msg = JSON.parse(rawBuf.toString("utf8"));
        } catch (err) {
          reject(new ControllerError(`controller returned invalid JSON: ${err.message}`));
          return;
        }
        if (msg && msg.error !== undefined) {
          const detail =
            typeof msg.error === "object" && msg.error !== null && "message" in msg.error
              ? msg.error.message
              : msg.error;
          reject(new ControllerError(String(detail)));
          return;
        }
        const result = msg?.result;
        if (result && typeof result === "object" && result.ok === false) {
          reject(new ControllerError(String(result.error ?? "controller reported failure")));
          return;
        }
        resolve(result);
      };

      socket.setTimeout(timeoutMs, () => {
        if (this._isProcAlive()) {
          try {
            this._proc.kill();
          } catch {
            // Only terminate the process spawned by this manager instance.
          }
          this._proc = null;
        }
        fail(
          new ControllerError("controller RPC timed out", {
            code: "CONTROLLER_TIMEOUT",
            retryable: false,
            unknownOutcome: true,
          }),
        );
      });
      socket.on("error", (err) => fail(err));

      socket.on("connect", () => {
        socket.write(frame);
      });

      socket.on("data", (chunk) => {
        chunks.push(chunk);
        totalBytes += chunk.length;

        if (expectedLen === null && totalBytes >= 4) {
          const merged = Buffer.concat(chunks);
          expectedLen = merged.readUInt32LE(0);
          if (expectedLen > MAX_FRAME_BYTES) {
            fail(new ControllerError("response frame too large"));
            return;
          }
          chunks.length = 0;
          chunks.push(merged);
        }

        if (expectedLen !== null && totalBytes >= 4 + expectedLen) {
          const merged = Buffer.concat(chunks);
          finish(merged.subarray(4, 4 + expectedLen));
        }
      });

      socket.on("end", () => {
        if (!settled) fail(new ControllerError("controller closed the connection"));
      });
    });
  }
}

function needInt(params, key) {
  const val = params[key];
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new ToolError(`computer param '${key}' must be an integer`);
  }
  return val;
}

function optInt(params, key) {
  if (params[key] === undefined || params[key] === null) return null;
  return needInt(params, key);
}

function needStr(params, key) {
  const val = params[key];
  if (typeof val !== "string") {
    throw new ToolError(`computer param '${key}' must be a string`);
  }
  return val;
}

function rejectNul(val, label) {
  if (val.includes("\0")) {
    throw new ToolError(`computer param '${label}' must not contain NUL characters`);
  }
  return val;
}

function needHwnd(val, label = "hwnd") {
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new ToolError(`computer param '${label}' must be an integer`);
  }
  if (val < 1 || val > UIA_MAX_HWND) {
    throw new ToolError(`computer param '${label}' must be between 1 and ${UIA_MAX_HWND}`);
  }
  return val;
}

function needText(params, key) {
  const val = rejectNul(needStr(params, key), key);
  if (val.length > MAX_TEXT_CHARS) {
    throw new ToolError(
      `computer param '${key}' is ${val.length} chars, over the ${MAX_TEXT_CHARS} cap; split the input`,
    );
  }
  return val;
}

function needBool(params, key) {
  const val = params[key];
  if (typeof val !== "boolean") {
    throw new ToolError(`computer param '${key}' must be a boolean`);
  }
  return val;
}

function optStr(params, key, label = key) {
  if (params[key] === undefined || params[key] === null) return undefined;
  if (typeof params[key] !== "string") {
    throw new ToolError(`computer param '${label}' must be a string`);
  }
  return params[key];
}

function optBoundedInt(params, key, { defaultValue, min = 1, max }) {
  if (params[key] === undefined || params[key] === null) return defaultValue;
  const val = params[key];
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new ToolError(`computer param '${key}' must be an integer`);
  }
  if (val < min || val > max) {
    throw new ToolError(`computer param '${key}' must be between ${min} and ${max}`);
  }
  return val;
}

function validateUiaSelector(selector) {
  if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
    throw new ToolError("computer param 'selector' must be an object");
  }
  const out = {};
  const name = optStr(selector, "name", "selector.name");
  const automationId = optStr(selector, "automationId", "selector.automationId");
  const controlType = optStr(selector, "controlType", "selector.controlType");
  const windowTitle = optStr(selector, "windowTitle", "selector.windowTitle");

  if (name !== undefined) rejectNul(name, "selector.name");
  if (automationId !== undefined) rejectNul(automationId, "selector.automationId");
  if (controlType !== undefined) rejectNul(controlType, "selector.controlType");
  if (windowTitle !== undefined) rejectNul(windowTitle, "selector.windowTitle");

  let hwnd;
  if (selector.hwnd !== undefined && selector.hwnd !== null) {
    hwnd = needHwnd(selector.hwnd, "selector.hwnd");
  }

  const hasName = typeof name === "string" && name.trim().length > 0;
  const hasAutomationId = typeof automationId === "string" && automationId.trim().length > 0;
  if (!hasName && !hasAutomationId) {
    throw new ToolError(
      "computer param 'selector' requires at least one non-empty 'name' or 'automationId'",
    );
  }

  if (hasName) out.name = name;
  if (hasAutomationId) out.automationId = automationId;
  if (controlType !== undefined) out.controlType = controlType;
  if (hwnd !== undefined) out.hwnd = hwnd;
  if (windowTitle !== undefined) out.windowTitle = windowTitle;
  return out;
}

function prepareUiaOp(op, params) {
  switch (op) {
    case "uia-tree": {
      const rpcParams = {};
      if (params.hwnd !== undefined && params.hwnd !== null) {
        rpcParams.hwnd = needHwnd(params.hwnd, "hwnd");
      }
      const windowTitle = optStr(params, "windowTitle");
      if (windowTitle !== undefined) rpcParams.windowTitle = rejectNul(windowTitle, "windowTitle");
      rpcParams.maxDepth = optBoundedInt(params, "maxDepth", {
        defaultValue: UIA_DEFAULT_MAX_DEPTH,
        min: 1,
        max: UIA_MAX_DEPTH,
      });
      rpcParams.maxNodes = optBoundedInt(params, "maxNodes", {
        defaultValue: UIA_DEFAULT_MAX_NODES,
        min: 1,
        max: UIA_MAX_NODES,
      });
      return {
        rpcParams,
        limits: { maxDepth: rpcParams.maxDepth, maxNodes: rpcParams.maxNodes },
      };
    }
    case "uia-find": {
      const selector = validateUiaSelector(params.selector);
      const maxResults = optBoundedInt(params, "maxResults", {
        defaultValue: UIA_DEFAULT_MAX_RESULTS,
        min: 1,
        max: UIA_MAX_RESULTS,
      });
      return {
        rpcParams: { selector, maxResults },
        limits: { maxResults },
      };
    }
    case "uia-invoke":
    case "uia-focus": {
      const selector = validateUiaSelector(params.selector);
      const rpcParams = { selector };
      if (params.allowOffscreen !== undefined && params.allowOffscreen !== null) {
        rpcParams.allowOffscreen = needBool(params, "allowOffscreen");
      }
      return { rpcParams, limits: {} };
    }
    case "uia-set-value": {
      const selector = validateUiaSelector(params.selector);
      const value = needText(params, "value");
      const rpcParams = { selector, value };
      if (params.allowOffscreen !== undefined && params.allowOffscreen !== null) {
        rpcParams.allowOffscreen = needBool(params, "allowOffscreen");
      }
      return { rpcParams, limits: {} };
    }
    default:
      throw new ToolError(`unknown op: '${op}'`);
  }
}

function isPasswordElement(el) {
  if (!el || typeof el !== "object") return false;
  if (el.isPassword === true || el.IsPassword === true || el.password === true) {
    return true;
  }
  return false;
}

function truncateUiaText(value, state) {
  if (typeof value !== "string") return value;
  if (value.length <= UIA_MAX_TEXT_CHARS) return value;
  if (state) state.truncated = true;
  return value.slice(0, UIA_MAX_TEXT_CHARS);
}

function sanitizeUiaElement(el, { includeChildren = true, maxDepth = UIA_MAX_DEPTH, maxNodes = UIA_MAX_NODES } = {}, state = { count: 0, truncated: false }, depth = 0) {
  if (!el || typeof el !== "object" || Array.isArray(el)) return el;
  state.count += 1;
  const password = isPasswordElement(el);
  const out = {};
  for (const [key, val] of Object.entries(el)) {
    if (key === "children") continue;
    if (!UIA_ELEMENT_FIELDS.has(key)) continue;
    if (password && key === "value") {
      continue;
    }
    if (UIA_TEXT_FIELDS.has(key) && typeof val === "string") {
      out[key] = truncateUiaText(val, state);
    } else {
      out[key] = val;
    }
  }

  if (includeChildren && Array.isArray(el.children)) {
    if (depth >= maxDepth) {
      if (el.children.length > 0) state.truncated = true;
    } else {
      const children = [];
      for (const child of el.children) {
        if (state.count >= maxNodes) {
          state.truncated = true;
          break;
        }
        children.push(
          sanitizeUiaElement(child, { includeChildren: true, maxDepth, maxNodes }, state, depth + 1),
        );
      }
      out.children = children;
    }
  }
  return out;
}

function sanitizeUiaResult(op, result, limits = {}) {
  if (!result || typeof result !== "object") return result;

  switch (op) {
    case "uia-tree": {
      const state = { count: 0, truncated: Boolean(result.truncated) };
      const root =
        result.root && typeof result.root === "object"
          ? sanitizeUiaElement(
              result.root,
              {
                includeChildren: true,
                maxDepth: limits.maxDepth ?? UIA_MAX_DEPTH,
                maxNodes: limits.maxNodes ?? UIA_MAX_NODES,
              },
              state,
              0,
            )
          : result.root;
      return {
        ...result,
        root,
        nodeCount: state.count,
        truncated: state.truncated,
      };
    }
    case "uia-find": {
      const maxResults = limits.maxResults ?? UIA_MAX_RESULTS;
      const rawMatches = Array.isArray(result.matches) ? result.matches : [];
      const matches = rawMatches.slice(0, maxResults).map((el) =>
        sanitizeUiaElement(el, { includeChildren: true, maxDepth: UIA_MAX_DEPTH, maxNodes: UIA_MAX_NODES }, { count: 0, truncated: false }, 0),
      );
      const total = Number.isInteger(result.total) && result.total >= 0 ? result.total : rawMatches.length;
      const truncated = Boolean(result.truncated) || rawMatches.length > maxResults || total > matches.length;
      return {
        ...result,
        matches,
        total,
        truncated,
      };
    }
    case "uia-invoke":
    case "uia-focus": {
      const element = result.element
        ? sanitizeUiaElement(result.element, { includeChildren: false }, { count: 0, truncated: false }, 0)
        : result.element;
      return { ...result, element };
    }
    case "uia-set-value": {
      const password = isPasswordElement(result.element) || result.isPassword === true || result.IsPassword === true;
      const element = result.element
        ? sanitizeUiaElement(result.element, { includeChildren: false }, { count: 0, truncated: false }, 0)
        : result.element;
      const out = { ...result, element };
      if (password) {
        out.verified = false;
        delete out.value;
        delete out.Value;
        delete out.text;
        delete out.Text;
        delete out.echo;
      } else if (typeof out.value === "string") {
        out.value = truncateUiaText(out.value, null);
      }
      return out;
    }
    default:
      return result;
  }
}

async function callUiaRpc(manager, op, prepared) {
  let raw;
  try {
    raw = await manager.rpc(op, prepared.rpcParams);
  } catch (err) {
    const message = err?.message ?? String(err);
    if (UIA_UNKNOWN_METHOD_RE.test(message)) {
      throw new ControllerError(
        `computer controller does not support '${op}'; upgrade the desktop controller binary to a version with UI Automation support (controller returned: ${message})`,
      );
    }
    throw err;
  }
  return sanitizeUiaResult(op, raw, prepared.limits);
}


export function isGeminiUserAgent(userAgent) {
  return typeof userAgent === "string" && userAgent.trim().toLowerCase() === "google";
}

function readPngDimensions(png) {
  // PNG signature (8 bytes) + IHDR length/type (8 bytes), then width/height.
  if (
    png.length < 24 ||
    png.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    throw new ControllerError("controller capture payload is not a valid PNG");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new ControllerError("controller capture payload has invalid PNG dimensions");
  }
  return { width, height };
}

function scaledScreenshotDimensions(width, height) {
  const scale = Math.min(1, GEMINI_SCREENSHOT_MAX_WIDTH / width);
  const scaledWidth = Math.max(1, Math.round(width * scale));
  const scaledHeight = Math.max(1, Math.round(height * (scaledWidth / width)));
  return { width: scaledWidth, height: scaledHeight };
}

function formatCoordinateFactor(factor) {
  const fixed = factor.toFixed(4);
  const trimmed = fixed.replace(/0+$/, "").replace(/\.$/, "");
  const [whole, fraction = ""] = trimmed.split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

export function formatGeminiScreenshotText({ original, scaled, region = null }) {
  const factor = formatCoordinateFactor(original.width / scaled.width);
  if (region) {
    return (
      `Screenshot region scaled to ${scaled.width}x${scaled.height} (JPEG). ` +
      `Original region is ${original.width}x${original.height} at screen offset (${region.x}, ${region.y}). ` +
      `Convert image coordinates to mouse-click coordinates with ` +
      `screenX = ${region.x} + imageX * ${factor}; ` +
      `screenY = ${region.y} + imageY * ${factor}.`
    );
  }
  return (
    `Screenshot scaled to ${scaled.width}x${scaled.height} (JPEG). ` +
    `Original screen is ${original.width}x${original.height}. ` +
    `Multiply image coordinates by ${factor} to get mouse-click coordinates.`
  );
}

/**
 * Convert a controller PNG to the smaller JPEG form Gemini can consume.
 * Uses only Windows PowerShell 5.1 + System.Drawing; no npm dependency.
 * Temporary files use a random directory and are always removed.
 */
export async function convertPngToGeminiJpeg(png) {
  const original = readPngDimensions(png);
  const scaled = scaledScreenshotDimensions(original.width, original.height);

  if (process.platform !== "win32" || !process.env.SystemRoot) {
    throw new ToolError(
      "Gemini screenshot conversion failed: Windows PowerShell/System.Drawing is unavailable; " +
        "the original PNG was not returned because Gemini cannot consume it reliably.",
    );
  }

  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "agent-mcp-gemini-screenshot-"),
  );
  const inputPath = path.join(tempDir, "screenshot.png");
  const outputPath = path.join(tempDir, "screenshot.jpg");
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$inputPath = $env:AGENT_MCP_GEMINI_SCREENSHOT_IN
$outputPath = $env:AGENT_MCP_GEMINI_SCREENSHOT_OUT
$maxWidth = [int]$env:AGENT_MCP_GEMINI_SCREENSHOT_MAX_WIDTH
$quality = [long]$env:AGENT_MCP_GEMINI_SCREENSHOT_QUALITY
$source = [System.Drawing.Image]::FromFile($inputPath)
try {
  $scale = [Math]::Min(1.0, $maxWidth / $source.Width)
  $width = [Math]::Max(1, [int][Math]::Round($source.Width * $scale))
  $height = [Math]::Max(1, [int][Math]::Round($source.Height * ($width / $source.Width)))
  $bitmap = New-Object System.Drawing.Bitmap($width, $height)
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
      $graphics.DrawImage($source, 0, 0, $width, $height)
    } finally {
      $graphics.Dispose()
    }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
      Where-Object { $_.MimeType -eq 'image/jpeg' } |
      Select-Object -First 1
    if (-not $codec) { throw 'JPEG encoder is unavailable' }
    $encoderParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    try {
      $encoderParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter(
        [System.Drawing.Imaging.Encoder]::Quality,
        $quality
      )
      $bitmap.Save($outputPath, $codec, $encoderParams)
    } finally {
      $encoderParams.Dispose()
    }
    Write-Output "$($source.Width) $($source.Height) $width $height"
  } finally {
    $bitmap.Dispose()
  }
} finally {
  $source.Dispose()
}
`;

  try {
    await fs.promises.writeFile(inputPath, png);
    const powershell = path.join(
      process.env.SystemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const { stdout } = await execFileAsync(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: GEMINI_SCREENSHOT_CONVERSION_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          AGENT_MCP_GEMINI_SCREENSHOT_IN: inputPath,
          AGENT_MCP_GEMINI_SCREENSHOT_OUT: outputPath,
          AGENT_MCP_GEMINI_SCREENSHOT_MAX_WIDTH: String(GEMINI_SCREENSHOT_MAX_WIDTH),
          AGENT_MCP_GEMINI_SCREENSHOT_QUALITY: String(GEMINI_SCREENSHOT_JPEG_QUALITY),
        },
      },
    );
    const dimensions = stdout.trim().split(/\s+/).map(Number);
    if (
      dimensions.length !== 4 ||
      dimensions.some((value) => !Number.isInteger(value) || value <= 0) ||
      dimensions[0] !== original.width ||
      dimensions[1] !== original.height ||
      dimensions[2] !== scaled.width ||
      dimensions[3] !== scaled.height
    ) {
      throw new Error(`unexpected converted dimensions: ${stdout.trim()}`);
    }
    const jpeg = await fs.promises.readFile(outputPath);
    if (
      jpeg.length < 3 ||
      jpeg[0] !== 0xff ||
      jpeg[1] !== 0xd8 ||
      jpeg[2] !== 0xff
    ) {
      throw new Error("converted screenshot is not a valid JPEG");
    }
    return { jpeg, original, scaled };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      `Gemini screenshot conversion failed: ${err?.message ?? String(err)}; ` +
        "the original PNG was not returned because Gemini cannot consume it reliably.",
    );
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function doScreenshot(manager, params, context = {}) {
  const region = params.region;
  let rpcParams;
  let requestedRegion = null;
  if (region === undefined || region === null) {
    rpcParams = { scope: "screen", format: "png" };
  } else {
    if (typeof region !== "object" || Array.isArray(region)) {
      throw new ToolError("computer param 'region' must be an object");
    }
    const x = needInt(region, "x");
    const y = needInt(region, "y");
    const w = needInt(region, "w");
    const h = needInt(region, "h");
    if (w <= 0 || h <= 0) {
      throw new ToolError("computer param 'region' needs w > 0 and h > 0");
    }
    requestedRegion = { x, y, w, h };
    rpcParams = { scope: "region", format: "png", region: requestedRegion };
  }

  const res = await manager.rpc("capture", rpcParams, 60_000);
  if (!res || res.format !== "png" || typeof res.data !== "string") {
    throw new ControllerError(
      `controller returned unsupported capture format '${res?.format}'; expected 'png'`,
    );
  }
  const png = Buffer.from(res.data, "base64");
  if (png.length < PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new ControllerError("controller capture payload is not a valid PNG");
  }
  if (png.length > MAX_PNG_BYTES) {
    throw new ToolError(
      `screenshot PNG is ${png.length} bytes, over the ${MAX_PNG_BYTES} cap; use a smaller region`,
    );
  }
  if (isGeminiUserAgent(context.userAgent)) {
    const convert = context.convertScreenshotForGemini ?? convertPngToGeminiJpeg;
    let converted;
    try {
      converted = await convert(png);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError(
        `Gemini screenshot conversion failed: ${err?.message ?? String(err)}; ` +
          "the original PNG was not returned because Gemini cannot consume it reliably.",
      );
    }
    return {
      content: [
        {
          type: "text",
          text: formatGeminiScreenshotText({
            original: converted.original,
            scaled: converted.scaled,
            region: requestedRegion,
          }),
        },
        {
          type: "resource",
          resource: {
            uri: `urn:agent-mcp:screenshot:${randomUUID()}`,
            mimeType: "image/jpeg",
            blob: converted.jpeg.toString("base64"),
          },
        },
      ],
    };
  }

  return {
    content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
  };
}

async function doOp(manager, op, params, context = {}) {
  switch (op) {
    case "ping":
      return manager.rpc("ping");
    case "screen-info":
      return manager.rpc("screen_info");
    case "mouse-pos":
      return manager.rpc("mouse_pos");
    case "screenshot":
      return doScreenshot(manager, params, context);
    case "mouse-move":
      await manager.rpc("mouse_move", { x: needInt(params, "x"), y: needInt(params, "y") });
      return {};
    case "mouse-click": {
      const button = params.button ?? "left";
      if (typeof button !== "string") throw new ToolError("computer param 'button' must be a string");
      const rpcParams = { button };
      if ("x" in params && "y" in params) {
        rpcParams.x = needInt(params, "x");
        rpcParams.y = needInt(params, "y");
      }
      if ("count" in params) rpcParams.count = needInt(params, "count");
      await manager.rpc("mouse_click", rpcParams);
      return {};
    }
    case "mouse-drag": {
      const rpcParams = {
        x1: needInt(params, "x1"),
        y1: needInt(params, "y1"),
        x2: needInt(params, "x2"),
        y2: needInt(params, "y2"),
      };
      if ("button" in params) rpcParams.button = needStr(params, "button");
      if ("steps" in params) rpcParams.steps = needInt(params, "steps");
      await manager.rpc("mouse_drag", rpcParams);
      return {};
    }
    case "mouse-wheel": {
      const rpcParams = { delta: needInt(params, "delta") };
      if ("x" in params && "y" in params) {
        rpcParams.x = needInt(params, "x");
        rpcParams.y = needInt(params, "y");
      }
      await manager.rpc("mouse_wheel", rpcParams);
      return {};
    }
    case "key-press":
      await manager.rpc("key_press", { key: needStr(params, "key") });
      return {};
    case "key-combo": {
      const keys = params.keys;
      if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => typeof k === "string")) {
        throw new ToolError("computer param 'keys' must be a non-empty list of strings");
      }
      await manager.rpc("key_combo", { keys });
      return {};
    }
    case "key-type":
      await manager.rpc("key_type", { text: needText(params, "text") });
      return {};
    case "clipboard-get":
      return manager.rpc("clipboard_get");
    case "clipboard-set":
      await manager.rpc("clipboard_set", { text: needText(params, "text") });
      return {};
    case "window-list":
      return { windows: await manager.rpc("window_list") };
    case "foreground":
      return manager.rpc("foreground");
    case "window-focus":
      if ("hwnd" in params) {
        await manager.rpc("window_focus", { hwnd: needInt(params, "hwnd") });
      } else {
        await manager.rpc("window_focus", { title: needStr(params, "title") });
      }
      return {};
    case "window-info":
      return manager.rpc("window_info", { hwnd: needInt(params, "hwnd") });
    case "window-find": {
      const rpcParams = {};
      if ("title" in params) rpcParams.title = needStr(params, "title");
      if ("class" in params) rpcParams.class = needStr(params, "class");
      if ("pid" in params) rpcParams.pid = needInt(params, "pid");
      if ("visible" in params) rpcParams.visible = needBool(params, "visible");
      return { windows: await manager.rpc("window_find", rpcParams) };
    }
    case "window-move": {
      const rpcParams = {
        hwnd: needInt(params, "hwnd"),
        x: needInt(params, "x"),
        y: needInt(params, "y"),
      };
      const w = optInt(params, "w");
      const h = optInt(params, "h");
      if (w !== null) rpcParams.w = w;
      if (h !== null) rpcParams.h = h;
      return manager.rpc("window_move", rpcParams);
    }
    case "window-minimize":
    case "window-maximize":
    case "window-restore":
      return manager.rpc(op.replace(/-/g, "_"), { hwnd: needInt(params, "hwnd") });
    case "window-close":
      await manager.rpc("window_close", { hwnd: needInt(params, "hwnd") });
      return {};
    case "uia-tree":
    case "uia-find":
    case "uia-invoke":
    case "uia-set-value":
    case "uia-focus":
      return callUiaRpc(manager, op, prepareUiaOp(op, params));
    default:
      throw new ToolError(`unknown op: '${op}'`);
  }
}

function resolveBatchOp(rawOp) {
  if (typeof rawOp !== "string" || !rawOp.trim()) {
    throw new ToolError("Each batch step needs a non-empty 'op' string");
  }
  const trimmed = rawOp.trim();
  return COMPUTER_BATCH_OP_ALIASES[trimmed] ?? trimmed;
}

function normalizeBatchKey(key) {
  const k = String(key).trim().toLowerCase();
  if (k === "control") return "ctrl";
  if (k === "super" || k === "windows" || k === "lwin" || k === "rwin") return "win";
  if (k === "delete" || k === "del") return "del";
  return k;
}

function comboMatches(keys, target) {
  if (!Array.isArray(keys) || keys.length !== target.length) return false;
  const normalized = new Set(keys.map(normalizeBatchKey));
  return target.every((k) => normalized.has(k));
}

function detectDangerousBatchStep(op, params) {
  if (op === "window-close") {
    return {
      category: "window-close",
      reason: "window-close requires confirmation or explicit approval in batch mode",
      alwaysConfirm: false,
    };
  }
  if (op === "key-combo" && Array.isArray(params?.keys)) {
    for (const combo of BATCH_ALWAYS_CONFIRM_COMBOS) {
      if (comboMatches(params.keys, combo)) {
        return {
          category: "system-hotkey",
          reason: `key-combo [${params.keys.join("+")}] requires confirmation`,
          alwaysConfirm: true,
        };
      }
    }
    if (comboMatches(params.keys, ["alt", "f4"])) {
      return {
        category: "window-close",
        reason: "key-combo [alt+f4] requires confirmation or explicit approval in batch mode",
        alwaysConfirm: false,
      };
    }
  }
  return null;
}

function validateBatchStep(step, index) {
  if (!step || typeof step !== "object" || Array.isArray(step)) {
    throw new ToolError(`batch step ${index} must be an object`);
  }
  const rawOp = typeof step.op === "string" ? step.op : step.action;
  const op = resolveBatchOp(rawOp);
  if (op === "batch") {
    throw new ToolError(`batch step ${index}: nested 'batch' is not allowed`);
  }
  if (!BATCH_ALLOWED_OPS_SET.has(op)) {
    throw new ToolError(
      `batch step ${index}: op '${rawOp}' is not allowed in batch (allowed: ${COMPUTER_BATCH_ALLOWED_OPS.join(", ")})`,
    );
  }
  const { op: _op, action: _action, params: nested, ...inline } = step;
  if (nested !== undefined && nested !== null && (typeof nested !== "object" || Array.isArray(nested))) {
    throw new ToolError(`batch step ${index}: 'params' must be an object`);
  }
  const stepParams = { ...inline, ...(nested ?? {}) };

  // Validate step-specific parameters up front so bad batches fail before touching the controller.
  let preparedUia = null;
  switch (op) {
    case "wait": {
      const ms = stepParams.ms;
      if (typeof ms !== "number" || !Number.isInteger(ms)) {
        throw new ToolError(`batch step ${index} (wait): param 'ms' must be an integer`);
      }
      if (ms < 0 || ms > COMPUTER_BATCH_MAX_WAIT_MS) {
        throw new ToolError(
          `batch step ${index} (wait): param 'ms' must be between 0 and ${COMPUTER_BATCH_MAX_WAIT_MS}`,
        );
      }
      break;
    }
    case "mouse-move":
      needInt(stepParams, "x");
      needInt(stepParams, "y");
      break;
    case "mouse-click": {
      const button = stepParams.button ?? "left";
      if (typeof button !== "string") {
        throw new ToolError("computer param 'button' must be a string");
      }
      if ("x" in stepParams && "y" in stepParams) {
        needInt(stepParams, "x");
        needInt(stepParams, "y");
      }
      if ("count" in stepParams) needInt(stepParams, "count");
      break;
    }
    case "mouse-drag":
      needInt(stepParams, "x1");
      needInt(stepParams, "y1");
      needInt(stepParams, "x2");
      needInt(stepParams, "y2");
      if ("button" in stepParams) needStr(stepParams, "button");
      if ("steps" in stepParams) needInt(stepParams, "steps");
      break;
    case "mouse-wheel":
      needInt(stepParams, "delta");
      if ("x" in stepParams && "y" in stepParams) {
        needInt(stepParams, "x");
        needInt(stepParams, "y");
      }
      break;
    case "key-press":
      needStr(stepParams, "key");
      break;
    case "key-combo": {
      const keys = stepParams.keys;
      if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => typeof k === "string" && k.length > 0)) {
        throw new ToolError("computer param 'keys' must be a non-empty list of strings");
      }
      break;
    }
    case "key-type":
    case "clipboard-set":
      needText(stepParams, "text");
      break;
    case "window-focus":
      if ("hwnd" in stepParams) {
        needInt(stepParams, "hwnd");
      } else {
        needStr(stepParams, "title");
      }
      break;
    case "window-info":
    case "window-minimize":
    case "window-maximize":
    case "window-restore":
    case "window-close":
      needInt(stepParams, "hwnd");
      break;
    case "window-find":
      if ("title" in stepParams) needStr(stepParams, "title");
      if ("class" in stepParams) needStr(stepParams, "class");
      if ("pid" in stepParams) needInt(stepParams, "pid");
      if ("visible" in stepParams) needBool(stepParams, "visible");
      break;
    case "window-move":
      needInt(stepParams, "hwnd");
      needInt(stepParams, "x");
      needInt(stepParams, "y");
      optInt(stepParams, "w");
      optInt(stepParams, "h");
      break;
    case "screenshot": {
      const region = stepParams.region;
      if (region !== undefined && region !== null) {
        if (typeof region !== "object" || Array.isArray(region)) {
          throw new ToolError("computer param 'region' must be an object");
        }
        needInt(region, "x");
        needInt(region, "y");
        const w = needInt(region, "w");
        const h = needInt(region, "h");
        if (w <= 0 || h <= 0) {
          throw new ToolError("computer param 'region' needs w > 0 and h > 0");
        }
      }
      break;
    }
    case "uia-tree":
    case "uia-find":
    case "uia-invoke":
    case "uia-set-value":
    case "uia-focus":
      preparedUia = prepareUiaOp(op, stepParams);
      break;
    default:
      break;
  }

  return {
    index,
    action: String(rawOp).trim(),
    op,
    params: stepParams,
    preparedUia,
  };
}

function extractHwndFromForeground(fg) {
  if (!fg || typeof fg !== "object") return null;
  if (Number.isInteger(fg.hwnd) && fg.hwnd > 0) return fg.hwnd;
  if (fg.window && Number.isInteger(fg.window.hwnd) && fg.window.hwnd > 0) return fg.window.hwnd;
  return null;
}

function formatBatchError(err) {
  const code =
    err && typeof err.code === "string" && err.code
      ? err.code
      : err instanceof ControllerError
        ? "CONTROLLER_ERROR"
        : "STEP_ERROR";
  const out = {
    code,
    message: String(err?.message ?? err).split("\n")[0].slice(0, 500),
    retryable: Boolean(err?.retryable),
  };
  if (err?.unknownOutcome) out.unknownOutcome = true;
  return out;
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    const err = new ControllerError("batch wait aborted", { code: "ABORTED", retryable: false });
    return Promise.reject(err);
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ControllerError("batch wait aborted", { code: "ABORTED", retryable: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function withBatchTimeout(fn, timeoutMs, signal, message) {
  if (signal?.aborted) {
    return Promise.reject(new ControllerError("batch aborted before step", { code: "ABORTED", retryable: false }));
  }
  let timer = null;
  let onAbort = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new ControllerError(message, {
          code: "TIMEOUT",
          retryable: false,
          unknownOutcome: true,
        }),
      );
    }, timeoutMs);
    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(
          new ControllerError("batch aborted during step; outcome unknown and not replayed", {
            code: "ABORTED",
            retryable: false,
            unknownOutcome: true,
          }),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return Promise.race([Promise.resolve().then(fn), timeoutPromise]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

export async function executeComputerBatch(manager, params = {}, context = {}) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new ToolError("computer batch params must be an object");
  }
  const actions = params.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new ToolError("computer batch requires a non-empty 'actions' array");
  }
  const maxSteps = params.maxSteps ?? COMPUTER_BATCH_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > COMPUTER_BATCH_MAX_STEPS) {
    throw new ToolError(`computer batch 'maxSteps' must be an integer between 1 and ${COMPUTER_BATCH_MAX_STEPS}`);
  }
  if (actions.length > maxSteps) {
    throw new ToolError(
      `computer batch has ${actions.length} steps, over the ${maxSteps} limit; split into smaller batches`,
    );
  }
  const totalMs = params.timeoutMs ?? COMPUTER_BATCH_MAX_TOTAL_MS;
  if (typeof totalMs !== "number" || !Number.isFinite(totalMs) || totalMs < 1 || totalMs > COMPUTER_BATCH_MAX_TOTAL_MS) {
    throw new ToolError(`computer batch 'timeoutMs' must be between 1 and ${COMPUTER_BATCH_MAX_TOTAL_MS}`);
  }
  const stopOnForegroundChange = params.stopOnForegroundChange ?? true;
  if (typeof stopOnForegroundChange !== "boolean") {
    throw new ToolError("computer batch 'stopOnForegroundChange' must be a boolean");
  }
  const allowDangerous = params.allowDangerous ?? false;
  if (typeof allowDangerous !== "boolean") {
    throw new ToolError("computer batch 'allowDangerous' must be a boolean");
  }
  const explicitExpectedHwnd =
    params.expectedHwnd !== undefined && params.expectedHwnd !== null
      ? needHwnd(params.expectedHwnd, "expectedHwnd")
      : null;

  // Validate all steps before touching the controller so invalid batches have zero side effects.
  const validatedSteps = actions.map((step, index) => validateBatchStep(step, index));

  if (!manager) {
    throw new ToolError(
      "computer controller is not configured; set computer_controller in config/server.json or pass --computer-controller",
    );
  }

  const info = await manager.ensure();
  const startedAt = Date.now();
  const signal = context.signal ?? null;
  const confirmAction =
    typeof context.confirmAction === "function"
      ? context.confirmAction
      : typeof context.checkAction === "function"
        ? context.checkAction
        : null;

  let activeExpectedHwnd = explicitExpectedHwnd;
  let trackForeground = stopOnForegroundChange;
  let failedIndex = null;
  let stoppedReason = null;
  const results = [];
  const attachments = [];

  const readForegroundHwnd = async (budgetMs) => {
    const fg = await withBatchTimeout(
      () => manager.rpc("foreground"),
      Math.max(1, Math.floor(budgetMs)),
      signal,
      `foreground check exceeded remaining batch budget (${Math.max(1, Math.floor(budgetMs))}ms)`,
    );
    return extractHwndFromForeground(fg);
  };

  if (trackForeground && explicitExpectedHwnd === null) {
    try {
      const initialHwnd = await readForegroundHwnd(Math.min(5000, totalMs));
      if (initialHwnd !== null) {
        activeExpectedHwnd = initialHwnd;
      }
    } catch (err) {
      if (err?.code === "TIMEOUT" || err?.code === "ABORTED") {
        throw err;
      }
      // Controller may not support foreground probing; disable implicit tracking only when expectedHwnd was not requested.
      trackForeground = false;
    }
  }

  const stopBatch = (index, action, op, reason, errorPayload, durationMs = 0) => {
    failedIndex = index;
    stoppedReason = reason;
    results.push({
      index,
      action,
      op,
      ok: false,
      status: reason === "step_error" || reason === "unknown_outcome" ? "error" : "stopped",
      durationMs,
      stoppedReason: reason,
      error: errorPayload,
    });
  };

  for (const step of validatedSteps) {
    const { index, action, op, params: stepParams, preparedUia } = step;

    if (failedIndex !== null) {
      results.push({
        index,
        action,
        op,
        ok: false,
        status: "skipped",
        durationMs: 0,
        skipped: true,
      });
      continue;
    }

    const remaining = totalMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      stopBatch(index, action, op, "timeout", {
        code: "TIMEOUT",
        message: `Batch exceeded its ${totalMs}ms budget before step ${index}; remaining steps not run`,
        retryable: false,
      });
      continue;
    }

    if (signal?.aborted) {
      stopBatch(index, action, op, "aborted", {
        code: "ABORTED",
        message: "Batch aborted before this step",
        retryable: false,
      });
      continue;
    }

    // Confirmation / dangerous-action gate check before executing the step.
    const danger = detectDangerousBatchStep(op, stepParams);
    if (confirmAction) {
      try {
        const decision = await confirmAction({ op, action, params: stepParams, index, dangerous: danger });
        if (decision === false || (decision && typeof decision === "object" && decision.allowed === false)) {
          stopBatch(index, action, op, "confirmation_required", {
            code: (decision && typeof decision === "object" && decision.code) || "CONFIRMATION_REQUIRED",
            message:
              (decision && typeof decision === "object" && (decision.reason || decision.message)) ||
              `Step ${index} (${op}) requires user confirmation before executing`,
            retryable: false,
          });
          continue;
        }
      } catch (err) {
        const reason =
          err?.code === "CONFIRMATION_REQUIRED" || err?.requiresConfirmation
            ? "confirmation_required"
            : "step_error";
        stopBatch(index, action, op, reason, formatBatchError(err));
        continue;
      }
    } else if (danger && (danger.alwaysConfirm || !allowDangerous)) {
      stopBatch(index, action, op, "confirmation_required", {
        code: "CONFIRMATION_REQUIRED",
        message: `Step ${index} (${op}) blocked: ${danger.reason}`,
        retryable: false,
      });
      continue;
    }

    // Foreground window check before executing step.
    if (trackForeground && activeExpectedHwnd !== null) {
      const checkStart = Date.now();
      let currentHwnd;
      try {
        currentHwnd = await readForegroundHwnd(Math.min(5000, remaining));
      } catch (err) {
        const reason =
          err?.code === "TIMEOUT"
            ? "timeout"
            : err?.code === "ABORTED"
              ? "aborted"
              : "step_error";
        stopBatch(index, action, op, reason, formatBatchError(err), Date.now() - checkStart);
        continue;
      }
      if (currentHwnd !== null && currentHwnd !== activeExpectedHwnd) {
        stopBatch(
          index,
          action,
          op,
          "foreground_changed",
          {
            code: "FOREGROUND_CHANGED",
            message: `Foreground window changed before step ${index} (${op}): expected hwnd ${activeExpectedHwnd}, got ${currentHwnd}`,
            retryable: false,
          },
          Date.now() - checkStart,
        );
        continue;
      }
    }

    const stepRemaining = totalMs - (Date.now() - startedAt);
    if (stepRemaining <= 0) {
      stopBatch(index, action, op, "timeout", {
        code: "TIMEOUT",
        message: `Batch exceeded its ${totalMs}ms budget before step ${index}; remaining steps not run`,
        retryable: false,
      });
      continue;
    }

    const stepStart = Date.now();
    try {
      if (op === "wait") {
        if (stepParams.ms > stepRemaining) {
          stopBatch(
            index,
            action,
            op,
            "timeout",
            {
              code: "TIMEOUT",
              message: `wait (${stepParams.ms}ms) exceeds remaining batch budget (${Math.floor(stepRemaining)}ms)`,
              retryable: false,
            },
            Date.now() - stepStart,
          );
          continue;
        }
        await sleepWithAbort(stepParams.ms, signal);
        results.push({
          index,
          action,
          op,
          ok: true,
          status: "ok",
          durationMs: Date.now() - stepStart,
          result: { waitedMs: stepParams.ms },
        });
        continue;
      }

      const rawResult = await withBatchTimeout(
        () => (preparedUia ? callUiaRpc(manager, op, preparedUia) : doOp(manager, op, stepParams, context)),
        Math.max(1, Math.floor(stepRemaining)),
        signal,
        `Batch step ${index} (${op}) exceeded remaining budget (${Math.max(1, Math.floor(stepRemaining))}ms); outcome unknown and not replayed`,
      );

      if (op === "screenshot" && rawResult && Array.isArray(rawResult.content)) {
        const attachmentStart = attachments.length;
        let textSummary = null;
        let mimeType = null;
        for (const block of rawResult.content) {
          if (block.type === "text" && typeof block.text === "string") {
            textSummary = block.text;
          }
          if (block.type === "image" || block.type === "resource") {
            mimeType = block.mimeType ?? block.resource?.mimeType ?? null;
          }
          attachments.push(block);
        }
        const meta = {
          hasImage: attachments.length > attachmentStart,
          mimeType,
          contentCount: rawResult.content.length,
        };
        if (textSummary) meta.text = textSummary;
        results.push({
          index,
          action,
          op,
          ok: true,
          status: "ok",
          durationMs: Date.now() - stepStart,
          result: meta,
        });
      } else {
        results.push({
          index,
          action,
          op,
          ok: true,
          status: "ok",
          durationMs: Date.now() - stepStart,
          result: rawResult,
        });
      }

      // After an intentional window-focus/state op, refresh the tracked expected hwnd if tracking.
      if (trackForeground && BATCH_FOCUS_CHANGING_OPS.has(op)) {
        const afterRemaining = totalMs - (Date.now() - startedAt);
        if (afterRemaining > 0) {
          try {
            const newHwnd = await readForegroundHwnd(Math.min(5000, afterRemaining));
            if (newHwnd !== null) {
              activeExpectedHwnd = newHwnd;
            }
          } catch {
            // Keep previous hwnd if refresh probe fails.
          }
        }
      }
    } catch (err) {
      const reason = err?.unknownOutcome
        ? "unknown_outcome"
        : err?.code === "TIMEOUT"
          ? "timeout"
          : err?.code === "ABORTED"
            ? "aborted"
            : "step_error";
      stopBatch(index, action, op, reason, formatBatchError(err), Date.now() - stepStart);
    }
  }

  const summary = {
    ok: failedIndex === null,
    op: "batch",
    controller: info,
    completed: results.filter((r) => r.ok).length,
    total: validatedSteps.length,
    failedIndex,
    stoppedReason,
    expectedHwnd: activeExpectedHwnd,
    continued: false,
    durationMs: Date.now() - startedAt,
    results,
  };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(summary),
      },
      ...attachments,
    ],
  };
}

/**
 * MCP entry point for the computer tool.
 */
export async function runComputerOp(manager, { op, params = null }, context = {}) {
  if (typeof op !== "string" || !OPS_SET.has(op)) {
    throw new ToolError(`unknown op: '${op}'; allowed: ${COMPUTER_OPS.join(", ")}`);
  }
  const safeParams = params ?? {};
  if (typeof safeParams !== "object" || Array.isArray(safeParams)) {
    throw new ToolError("computer params must be an object");
  }
  if (op === "batch") {
    return executeComputerBatch(manager, safeParams, context);
  }
  const preparedUia = UIA_OPS_SET.has(op) ? prepareUiaOp(op, safeParams) : null;
  if (!manager) {
    throw new ToolError(
      "computer controller is not configured; set computer_controller in config/server.json or pass --computer-controller",
    );
  }

  const info = await manager.ensure();
  const result = preparedUia
    ? await callUiaRpc(manager, op, preparedUia)
    : await doOp(manager, op, safeParams, context);
  if (op === "screenshot") {
    return result;
  }
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: true, op, controller: info, result }),
      },
    ],
  };
}
