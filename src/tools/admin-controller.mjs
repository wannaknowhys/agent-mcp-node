// Only the local startup path can start the controller (directly when Node is elevated, else via UAC). No TCP fallback or remote restart.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ControllerError } from "./computer.mjs";

const disabled = () => new ControllerError("Admin controller unavailable. Start it locally from Start-Muse-Desktop.bat.");
const invalid = () => new ControllerError("Unexpected private controller response.");
const timedOut = () =>
  new ControllerError("Admin controller RPC timed out; outcome unknown (not retried).", {
    code: "CONTROLLER_TIMEOUT",
    retryable: false,
    unknownOutcome: true,
  });

async function connect(instance) {
  const name = "\\\\.\\pipe\\mcp-lin-" + instance;
  for (let i = 0; i < 100; i++) {
    const socket = net.createConnection(name);
    try {
      await once(socket, "connect");
      return socket;
    } catch (e) {
      socket.destroy();
      if (e.code !== "ENOENT") throw disabled();
      await sleep(75);
    }
  }
  throw disabled();
}

export class AdminController {
  #socket;
  #stream;
  #info;
  #id = 0;
  #queue = Promise.resolve();
  #root = null;
  #ownedPid = null;
  #launch;
  #closed = false;
  #maxRestarts;
  #restarts = 0;
  #lastRestartAt = 0;
  #cooldownMs;
  #recovering = null;

  constructor({ launch = promisify(execFile), maxRestarts = 2, cooldownMs = 30_000 } = {}) {
    this.#launch = launch;
    this.#maxRestarts = maxRestarts;
    this.#cooldownMs = cooldownMs;
  }

  async start(root, recovering = false) {
    if (process.platform !== "win32" || this.#socket) throw disabled();
    if (this.#closed) throw disabled();
    const instance = randomBytes(16).toString("hex");
    // Hold a read-only handle across verification and ShellExecute. No input from MCP.
    const command = String.raw`
      $ErrorActionPreference = 'Stop'
      $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
      $elevated = ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      if (-not $elevated -and ${recovering ? "$true" : "$false"}) { exit 43 }
      $exe = Join-Path $PWD 'controller-admin.exe'
      $file = [IO.File]::OpenRead($exe)
      try {
        $hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($file)).Replace('-', '')
        if ($hash -ne [IO.File]::ReadAllText($exe + '.sha256').Trim()) { exit 42 }
        # Already elevated (autostart task runs Node as administrator): start directly, no UAC.
        # Otherwise fall back to RunAs so a normal double-click still works with one prompt.
        if ($elevated) { $p = Start-Process -FilePath $exe -ArgumentList @('${process.pid}','${instance}') -WorkingDirectory $PWD.Path -WindowStyle Hidden -PassThru }
        else { $p = Start-Process -FilePath $exe -ArgumentList @('${process.pid}','${instance}') -WorkingDirectory $PWD.Path -Verb RunAs -WindowStyle Hidden -PassThru }
        Write-Output $p.Id
      } finally { $file.Dispose() }
    `;
    let pid;
    try {
      const { stdout } = await this.#launch(
        path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", command],
        { cwd: path.join(root, "computer-use"), timeout: 120000, windowsHide: true },
      );
      pid = Number(stdout.trim());
    } catch (e) {
      if (e.code === 42) throw new ControllerError("Controller checksum mismatch.");
      throw new ControllerError("Controller could not start or UAC was cancelled.");
    }
    if (this.#closed) throw disabled();
    await this.attach(instance, pid);
    this.#ownedPid = pid;
    this.#root = root;
  }

  async attach(instance, pid) {
    if (!/^[0-9a-f]{32}$/.test(instance) || !Number.isSafeInteger(pid) || pid <= 0 || this.#socket) throw disabled();
    const socket = await connect(instance);
    if (this.#closed || this.#socket) { socket.destroy(); throw disabled(); }
    this.#socket = socket;
    const disconnected = () => { if (this.#socket === socket) this.#disconnect(); };
    socket.on("error", disconnected);
    socket.on("end", disconnected);
    this.#stream = this.#socket[Symbol.asyncIterator]();
    try {
      const hello = await this.#read(5000);
      if (hello.pid !== pid || hello.version !== "0.1.0" || hello.elevated !== true) throw invalid();
      if (await this.#exchange("ping", {}, 5000) !== "pong") throw invalid();
      this.#info = Object.freeze({ pid, version: hello.version, elevated: true, transport: "private-pipe" });
    } catch (e) {
      if (this.#socket === socket) this.#disconnect();
      throw e;
    }
  }

  isReady() { return Boolean(this.#info && this.#socket && !this.#socket.destroyed); }

  ensure() {
    if (!this.isReady()) throw disabled();
    return this.#info;
  }

  /**
   * Finite recovery for a controller previously started locally via start(root).
   * Never replays any timed-out or unknown-outcome operation.
   */
  async recover() {
    if (this.isReady()) return this.#info;
    if (this.#closed || !this.#root) throw disabled();
    if (this.#recovering) return this.#recovering;
    const now = Date.now();
    if (now - this.#lastRestartAt > this.#cooldownMs) {
      this.#restarts = 0;
    }
    if (this.#restarts >= this.#maxRestarts) {
      throw new ControllerError(
        `Admin controller recovery limit reached (${this.#maxRestarts}); manual restart required.`,
        { code: "CONTROLLER_RESTART_EXHAUSTED", retryable: false },
      );
    }
    this.#restarts += 1;
    this.#lastRestartAt = now;
    this.#recovering = (async () => {
      this.#disconnect();
      await this.start(this.#root, true);
      return this.#info;
    })().finally(() => {
      this.#recovering = null;
    });
    return this.#recovering;
  }

  async #read(timeoutMs) {
    let didTimeout = false;
    const timer = setTimeout(() => {
      didTimeout = true;
      this.#disconnect();
    }, timeoutMs);
    try {
      let frame = Buffer.alloc(4), used = 0, header = true;
      for (;;) {
        const { value, done } = await this.#stream.next();
        if (didTimeout) throw timedOut();
        if (done) throw disabled();
        let offset = 0;
        while (offset < value.length) {
          const n = value.copy(frame, used, offset);
          offset += n;
          used += n;
          if (used !== frame.length) continue;
          if (!header) {
            if (offset !== value.length) throw invalid();
            return JSON.parse(frame.toString("utf8"));
          }
          const len = frame.readUInt32LE();
          if (!len || len > 32 * 1024 * 1024) throw invalid();
          frame = Buffer.allocUnsafe(len);
          used = 0;
          header = false;
        }
      }
    } catch (err) {
      if (didTimeout || err?.code === "CONTROLLER_TIMEOUT") {
        this.#disconnect();
        throw timedOut();
      }
      this.#disconnect();
      throw disabled();
    } finally {
      clearTimeout(timer);
    }
  }

  async #exchange(method, params, timeoutMs) {
    const id = ++this.#id;
    const data = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    if (data.length > 262144) throw new ControllerError("Controller request too large.");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    this.#socket.write(Buffer.concat([length, data]));
    const res = await this.#read(timeoutMs);
    if (res?.jsonrpc !== "2.0" || res.id !== id || (!res.error && !("result" in res))) {
      this.#disconnect();
      throw invalid();
    }
    if (res.error) throw new ControllerError(res.error.message || "Controller operation failed.");
    return res.result;
  }

  rpc(method, params = {}, timeoutMs = 30000) {
    const socket = this.#socket;
    const task = this.#queue.then(async () => {
      if (socket !== this.#socket) throw disabled();
      this.ensure();
      const owned = this.#ownedPid === this.#info.pid;
      try {
        return await this.#exchange(method, params, timeoutMs);
      } catch (err) {
        // Recovery is local and bounded. Never replay an ambiguous action,
        // start an attached helper, or request a new elevation prompt.
        if (owned && err.code === "CONTROLLER_TIMEOUT" && !this.#closed) {
          void this.recover().catch(() => {}); // readiness remains false on failure
        }
        throw err;
      }
    });
    this.#queue = task.catch(() => {});
    return task;
  }

  #disconnect() {
    // The private helper exits on pipe disconnect or via its native watchdog.
    // A PID alone is not a safe handle for terminating a process after timeout.
    this.#ownedPid = null;
    this.#info = undefined;
    const sock = this.#socket;
    this.#socket = undefined;
    this.#stream = undefined;
    sock?.destroy();
  }

  close() {
    this.#closed = true;
    this.#disconnect();
  }
}
