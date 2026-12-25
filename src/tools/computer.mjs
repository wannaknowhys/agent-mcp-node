// Windows desktop automation tool over native node:net length-prefixed TCP JSON-RPC.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { ToolError } from "./workspace.mjs";

export const DEFAULT_CONTROLLER_HOST = "127.0.0.2";
export const DEFAULT_CONTROLLER_PORT = 31002;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const MAX_TEXT_CHARS = 10_000;
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
]);

const OPS_SET = new Set(COMPUTER_OPS);

export class ControllerError extends ToolError {
  constructor(message) {
    super(message);
    this.name = "ControllerError";
  }
}

export class ControllerManager {
  constructor(exePath, { host = DEFAULT_CONTROLLER_HOST, port = DEFAULT_CONTROLLER_PORT } = {}) {
    this.exePath = exePath || "";
    this.host = host;
    this.port = port;
    this._proc = null;
    this._ensuring = null;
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

  async ensure() {
    if (this._ensuring) return this._ensuring;
    this._ensuring = this._ensureInner().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _ensureInner() {
    if (await this._ping(2000)) {
      return { pid: this._pid(), started: false };
    }

    if (process.platform !== "win32") {
      throw new ControllerError("computer tool runs on Windows only");
    }
    if (!this.exePath || !fs.existsSync(this.exePath)) {
      throw new ControllerError(`controller exe not found: ${this.exePath}`);
    }

    if (this._isProcAlive()) {
      try {
        this._proc.kill();
      } catch {
        // Ignore termination errors.
      }
      await new Promise((r) => setTimeout(r, 300));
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
        await this.rpc("ping", {}, 2000);
        return { pid: proc.pid ?? null, started: true };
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

async function doScreenshot(manager, params) {
  const region = params.region;
  let rpcParams;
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
    rpcParams = { scope: "region", format: "png", region: { x, y, w, h } };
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
  return {
    content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
  };
}

async function doOp(manager, op, params) {
  switch (op) {
    case "ping":
      return manager.rpc("ping");
    case "screen-info":
      return manager.rpc("screen_info");
    case "mouse-pos":
      return manager.rpc("mouse_pos");
    case "screenshot":
      return doScreenshot(manager, params);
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
    default:
      throw new ToolError(`unknown op: '${op}'`);
  }
}

/**
 * MCP entry point for the computer tool.
 */
export async function runComputerOp(manager, { op, params = null }) {
  if (typeof op !== "string" || !OPS_SET.has(op)) {
    throw new ToolError(`unknown op: '${op}'; allowed: ${COMPUTER_OPS.join(", ")}`);
  }
  const safeParams = params ?? {};
  if (typeof safeParams !== "object" || Array.isArray(safeParams)) {
    throw new ToolError("computer params must be an object");
  }
  if (!manager) {
    throw new ToolError(
      "computer controller is not configured; set computer_controller in config/server.json or pass --computer-controller",
    );
  }

  const info = await manager.ensure();
  const result = await doOp(manager, op, safeParams);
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
