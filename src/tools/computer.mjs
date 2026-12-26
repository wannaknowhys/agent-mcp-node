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
]);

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
