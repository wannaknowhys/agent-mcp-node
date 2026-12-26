// Windows desktop automation tool over native node:net length-prefixed TCP JSON-RPC.

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { atomicWrite, ToolError } from "./workspace.mjs";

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
const UIA_TEXT_FIELDS = new Set(["name", "value", "automationId", "className"]);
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
  constructor(message) {
    super(message);
    this.name = "ControllerError";
  }
}

export class ControllerManager {
  constructor(
    exePath,
    {
      host = DEFAULT_CONTROLLER_HOST,
      port = DEFAULT_CONTROLLER_PORT,
      transport = "auto",
    } = {},
  ) {
    this.exePath = exePath || "";
    this.host = host;
    this.port = port;
    this.transport = transport; // "auto" | "pipe" | "tcp"
    this._proc = null;
    this._ensuring = null;
    this._pipeSocket = null;
    this._pipeInfo = null;
    this._pipeBuffer = Buffer.alloc(0);
    this._pipeWaiter = null;
    this._pipeQueue = Promise.resolve();
  }

  _isProcAlive() {
    return Boolean(this._proc && this._proc.exitCode === null && !this._proc.killed);
  }

  _isPipeOpen() {
    return Boolean(this._pipeSocket && !this._pipeSocket.destroyed && this._pipeSocket.writable);
  }

  _pid() {
    return this._pipeInfo?.pid ?? (this._isProcAlive() ? this._proc.pid : null);
  }

  _resetPipe(err = null) {
    const waiter = this._pipeWaiter;
    this._pipeWaiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(err ?? new ControllerError("controller pipe closed"));
    }
    if (this._pipeSocket) {
      const sock = this._pipeSocket;
      this._pipeSocket = null;
      sock.destroy();
    }
    this._pipeBuffer = Buffer.alloc(0);
    this._pipeInfo = null;
  }

  close() {
    this._resetPipe(new ControllerError("controller closed"));
    if (this._isProcAlive()) {
      try {
        this._proc.kill();
      } catch {
        // Ignore termination errors.
      }
      this._proc = null;
    }
  }

  _drainPipeFrame() {
    const waiter = this._pipeWaiter;
    if (!waiter || this._pipeBuffer.length < 4) return;
    const expectedLen = this._pipeBuffer.readUInt32LE(0);
    if (expectedLen === 0 || expectedLen > MAX_FRAME_BYTES) {
      this._resetPipe(new ControllerError("response frame size invalid"));
      return;
    }
    if (this._pipeBuffer.length < 4 + expectedLen) return;
    const payload = this._pipeBuffer.subarray(4, 4 + expectedLen);
    this._pipeBuffer = this._pipeBuffer.subarray(4 + expectedLen);
    this._pipeWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(payload);
  }

  _readPipeFrame(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this._isPipeOpen()) {
        reject(new ControllerError("controller pipe is not connected"));
        return;
      }
      const timer = setTimeout(() => {
        if (this._pipeWaiter?.timer === timer) {
          this._resetPipe(new ControllerError("controller RPC timed out"));
        }
      }, timeoutMs);
      this._pipeWaiter = { resolve, reject, timer };
      this._drainPipeFrame();
    });
  }

  _attachPipeSocket(socket) {
    this._pipeSocket = socket;
    this._pipeBuffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      this._pipeBuffer =
        this._pipeBuffer.length === 0 ? chunk : Buffer.concat([this._pipeBuffer, chunk]);
      this._drainPipeFrame();
    });
    socket.on("error", (err) => {
      this._resetPipe(new ControllerError(err.message || String(err)));
    });
    socket.on("close", () => {
      if (this._pipeSocket === socket) {
        this._resetPipe(new ControllerError("controller closed the pipe"));
      }
    });
  }

  async _tryStartPipe() {
    const token = `win-cu-${randomBytes(12).toString("hex")}`;
    const pipePath = `\\\\.\\pipe\\${token}`;

    let proc;
    let spawnError = null;
    try {
      proc = spawn(this.exePath, ["--pipe", token, "--parent-pid", String(process.pid)], {
        detached: false,
        windowsHide: true,
        stdio: "ignore",
      });
      proc.on("error", (err) => {
        spawnError = err;
        if (this._proc === proc) this._proc = null;
      });
    } catch (err) {
      throw new ControllerError(`could not start controller (${err.message})`);
    }
    this._proc = proc;

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new ControllerError(`could not start controller (${spawnError.message})`);
      }
      if (proc.exitCode !== null) {
        throw new ControllerError(`controller exited before pipe ready (code ${proc.exitCode})`);
      }
      try {
        const socket = await new Promise((resolve, reject) => {
          const s = net.createConnection(pipePath);
          const onErr = (err) => {
            s.destroy();
            reject(err);
          };
          s.once("error", onErr);
          s.once("connect", () => {
            s.off("error", onErr);
            resolve(s);
          });
        });
        this._attachPipeSocket(socket);
        const helloBuf = await this._readPipeFrame(5_000);
        const hello = JSON.parse(helloBuf.toString("utf8"));
        this._pipeInfo = {
          pid: hello.pid ?? proc.pid ?? null,
          version: hello.version ?? null,
          elevated: Boolean(hello.elevated),
          transport: "pipe",
          started: true,
        };
        return this._pipeInfo;
      } catch {
        this._resetPipe();
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    this.close();
    throw new ControllerError("controller did not open private pipe in time");
  }

  async _ping(timeoutMs = 2000) {
    try {
      await this.rpc("ping", {}, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  async ensure() {
    if (this._ensuring) return this._ensuring;
    this._ensuring = this._ensureInner().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _ensureInner() {
    if (this._isPipeOpen() && (await this._ping(2000))) {
      return { ...this._pipeInfo, started: false };
    }
    if (this.transport !== "pipe" && !this._isPipeOpen() && (await this._ping(1000))) {
      return { pid: this._pid(), transport: "tcp", started: false };
    }

    if (process.platform !== "win32") {
      throw new ControllerError("computer tool runs on Windows only");
    }
    if (!this.exePath || !fs.existsSync(this.exePath)) {
      throw new ControllerError(`controller exe not found: ${this.exePath}`);
    }

    if (this._isProcAlive()) {
      this.close();
      await new Promise((r) => setTimeout(r, 200));
    }

    // Prefer private Named Pipe on Windows; fall back to TCP for legacy binaries when transport="auto".
    if (this.transport === "pipe" || this.transport === "auto") {
      try {
        return await this._tryStartPipe();
      } catch (err) {
        if (this.transport === "pipe") {
          throw err;
        }
        this.close();
      }
    }

    let proc;
    let spawnError = null;
    try {
      proc = spawn(this.exePath, ["--port", String(this.port)], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      proc.on("error", (err) => {
        spawnError = err;
        if (this._proc === proc) {
          this._proc = null;
        }
      });
      proc.unref();
    } catch (err) {
      throw new ControllerError(`could not start controller (${err.message})`);
    }
    this._proc = proc;

    const deadline = Date.now() + 15_000;
    let lastError = null;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new ControllerError(`could not start controller (${spawnError.message})`);
      }
      if (proc.exitCode !== null && proc.exitCode !== 0) {
        throw new ControllerError(`controller exited immediately with code ${proc.exitCode}`);
      }
      try {
        await this._rpcTcp("ping", {}, 2000);
        return { pid: proc.pid ?? null, transport: "tcp", started: true };
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (spawnError) {
      throw new ControllerError(`could not start controller (${spawnError.message})`);
    }
    throw new ControllerError(`controller did not answer after start: ${lastError?.message ?? lastError}`);
  }

  _parseRpcResponse(rawBuf) {
    let msg;
    try {
      msg = JSON.parse(rawBuf.toString("utf8"));
    } catch (err) {
      throw new ControllerError(`controller returned invalid JSON: ${err.message}`);
    }
    if (msg && msg.error !== undefined) {
      const detail =
        typeof msg.error === "object" && msg.error !== null && "message" in msg.error
          ? msg.error.message
          : msg.error;
      throw new ControllerError(String(detail));
    }
    const result = msg?.result;
    if (result && typeof result === "object" && result.ok === false) {
      throw new ControllerError(String(result.error ?? "controller reported failure"));
    }
    return result;
  }

  _rpcPipe(frame, timeoutMs) {
    const run = async () => {
      if (!this._isPipeOpen()) {
        throw new ControllerError("controller pipe is not connected");
      }
      await new Promise((resolve, reject) => {
        this._pipeSocket.write(frame, (err) => (err ? reject(new ControllerError(err.message)) : resolve()));
      });
      const rawBuf = await this._readPipeFrame(timeoutMs);
      return this._parseRpcResponse(rawBuf);
    };
    const next = this._pipeQueue.then(run, run);
    this._pipeQueue = next.catch(() => {});
    return next;
  }

  /**
   * Send one length-prefixed (uint32LE) JSON-RPC 2.0 request over active transport (pipe or TCP).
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

    if (this._isPipeOpen()) {
      return this._rpcPipe(frame, timeoutMs);
    }
    return this._rpcTcpFrame(frame, timeoutMs);
  }

  _rpcTcp(method, params = {}, timeoutMs = 30_000) {
    const payload = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
      "utf8",
    );
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(payload.length, 0);
    return this._rpcTcpFrame(Buffer.concat([header, payload]), timeoutMs);
  }

  _rpcTcpFrame(frame, timeoutMs = 30_000) {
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
        try {
          resolve(this._parseRpcResponse(rawBuf));
        } catch (err) {
          reject(err);
        }
      };

      socket.setTimeout(timeoutMs, () => fail(new ControllerError("controller RPC timed out")));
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

function needText(params, key) {
  const val = needStr(params, key);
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

  let hwnd;
  if (selector.hwnd !== undefined && selector.hwnd !== null) {
    if (typeof selector.hwnd !== "number" || !Number.isInteger(selector.hwnd)) {
      throw new ToolError("computer param 'selector.hwnd' must be an integer");
    }
    hwnd = selector.hwnd;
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
        rpcParams.hwnd = needInt(params, "hwnd");
      }
      const windowTitle = optStr(params, "windowTitle");
      if (windowTitle !== undefined) rpcParams.windowTitle = windowTitle;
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
      return { rpcParams: { selector }, limits: {} };
    }
    case "uia-set-value": {
      const selector = validateUiaSelector(params.selector);
      const value = needText(params, "value");
      return { rpcParams: { selector, value }, limits: {} };
    }
    default:
      throw new ToolError(`unknown op: '${op}'`);
  }
}

function isPasswordElement(el) {
  if (!el || typeof el !== "object") return false;
  return el.isPassword === true || el.IsPassword === true || el.password === true;
}

function truncateUiaText(value, state) {
  if (typeof value !== "string") return value;
  if (value.length <= UIA_MAX_TEXT_CHARS) return value;
  if (state) state.truncated = true;
  return value.slice(0, UIA_MAX_TEXT_CHARS);
}

function sanitizeUiaElement(
  el,
  { includeChildren = true, maxDepth = UIA_MAX_DEPTH, maxNodes = UIA_MAX_NODES } = {},
  state = { count: 0, truncated: false },
  depth = 0,
) {
  if (!el || typeof el !== "object" || Array.isArray(el)) return el;
  state.count += 1;
  const password = isPasswordElement(el);
  const out = {};
  for (const [key, val] of Object.entries(el)) {
    if (key === "children") continue;
    if (password && (key === "value" || key === "Value" || key === "text" || key === "Text")) {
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
          sanitizeUiaElement(
            child,
            { includeChildren: true, maxDepth, maxNodes },
            state,
            depth + 1,
          ),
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
        sanitizeUiaElement(
          el,
          { includeChildren: true, maxDepth: UIA_MAX_DEPTH, maxNodes: UIA_MAX_NODES },
          { count: 0, truncated: false },
          0,
        ),
      );
      return { ...result, matches };
    }
    case "uia-invoke":
    case "uia-focus": {
      const element = result.element
        ? sanitizeUiaElement(
            result.element,
            { includeChildren: false },
            { count: 0, truncated: false },
            0,
          )
        : result.element;
      return { ...result, element };
    }
    case "uia-set-value": {
      const password =
        isPasswordElement(result.element) ||
        result.isPassword === true ||
        result.IsPassword === true;
      const element = result.element
        ? sanitizeUiaElement(
            result.element,
            { includeChildren: false },
            { count: 0, truncated: false },
            0,
          )
        : result.element;
      const out = { ...result, element };
      if (password) {
        out.verified = false;
        delete out.value;
        delete out.Value;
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
        `computer controller does not support '${op}'; upgrade controller.exe to win-computer-use >= v0.2.0 (controller returned: ${message})`,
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
  if (png.length < 24 || png.subarray(12, 16).toString("ascii") !== "IHDR") {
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
 * Convert a controller PNG to a smaller JPEG for Gemini MCP clients.
 * Uses only Windows PowerShell 5.1 + System.Drawing (zero npm dependencies).
 * Always cleans up its temporary directory and fails closed on conversion error.
 */
export async function convertPngToGeminiJpeg(png) {
  const original = readPngDimensions(png);
  const scaled = scaledScreenshotDimensions(original.width, original.height);

  if (process.platform !== "win32" || !process.env.SystemRoot) {
    throw new ToolError(
      "Gemini screenshot conversion failed: Windows PowerShell/System.Drawing is unavailable; " +
        "the original PNG was not returned because Gemini strips standard MCP image content.",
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
    if (jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) {
      throw new Error("converted screenshot is not a valid JPEG");
    }
    return { jpeg, original, scaled };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      `Gemini screenshot conversion failed: ${err?.message ?? String(err)}; ` +
        "the original PNG was not returned because Gemini strips standard MCP image content.",
    );
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function doScreenshot(manager, params, context = {}) {
  let saveTarget = null;
  if (params.savePath !== undefined && params.savePath !== null) {
    if (typeof params.savePath !== "string" || params.savePath.trim() === "") {
      throw new ToolError("computer param 'savePath' must be a non-empty string");
    }
    if (!context.workspace) {
      throw new ToolError("computer param 'savePath' requires a configured workspace");
    }
    const resolved = context.workspace.resolve(params.savePath, {
      mustExist: false,
      allowRoot: false,
    });
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      throw new ToolError("computer param 'savePath' must be a file path, not a directory");
    }
    saveTarget = {
      resolved,
      display: context.workspace.display(resolved),
      wantsPng: resolved.toLowerCase().endsWith(".png"),
    };
  }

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
          "the original PNG was not returned because Gemini strips standard MCP image content.",
      );
    }
    let text = formatGeminiScreenshotText({
      original: converted.original,
      scaled: converted.scaled,
      region: requestedRegion,
    });
    if (saveTarget) {
      const bytesToSave = saveTarget.wantsPng ? png : converted.jpeg;
      atomicWrite(saveTarget.resolved, bytesToSave);
      text += ` Saved to '${saveTarget.display}' (${bytesToSave.length} bytes).`;
    }
    return {
      content: [
        {
          type: "text",
          text,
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
  const content = [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }];
  if (saveTarget) {
    atomicWrite(saveTarget.resolved, png);
    content.push({
      type: "text",
      text: `Saved screenshot to '${saveTarget.display}' (${png.length} bytes).`,
    });
  }
  return { content };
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
