// Entrypoint for agent-mcp-node.

import fs from "node:fs";
import { loadOwner } from "./auth/owner.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { AuditLogger } from "./audit.mjs";
import { AuthStore } from "./auth/store.mjs";
import { createHttpServer } from "./http/server.mjs";
import { SERVER_NAME, SERVER_VERSION } from "./mcp/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRootDir = path.resolve(__dirname, "..");

async function main() {
  const verifyMuse = process.argv.slice(2).includes("--verify-muse");
  const trial = process.argv.slice(2).find(arg => arg.startsWith("--trial-host="));
  if (trial && !verifyMuse) throw new Error("Use --verify-muse for the trial.");
  const adminDesktop = process.argv.slice(2).includes("--admin-controller");
  if (adminDesktop && !trial) throw new Error("Use Start-Muse-Desktop.bat for admin desktop mode.");
  let config = loadConfig({
    rootDir: defaultRootDir,
    argv: verifyMuse ? [] : process.argv.slice(2),
    env: verifyMuse ? {} : process.env,
  });

  if (verifyMuse && (config.host !== "127.0.0.1" || config.port !== 8766 ||
      !config.require_pin || config.allow_outside_root || config.work_dir === config.rootDir)) {
    throw new Error("Muse local check requires pinned owner and isolated 127.0.0.1:8766");
  }
  if (trial) {
    const { trialConfig } = await import("./http/trial.mjs");
    config = trialConfig(config, trial.slice("--trial-host=".length));
  }
  const owner = loadOwner(config);
  if (!fs.existsSync(config.ownerDatabase)) throw new Error("Run npm run init-config before startup");
  const authStore = new AuthStore({ owner, database: config.ownerDatabase, requireInitialized: true, requirePin: config.require_pin });

  const audit = new AuditLogger(config.audit_log_path, {
    maxBytes: config.audit_max_bytes,
    rotateDaily: config.audit_rotate_daily,
    maxFiles: config.audit_max_files,
  });
  const controllerManager = adminDesktop
    ? new (await import("./tools/admin-controller.mjs")).AdminController()
    : undefined;
  const httpServer = createHttpServer({ config, authStore, audit, controllerManager });
  if (controllerManager) httpServer.once("close", () => controllerManager.close());

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  if (verifyMuse) {
    const { checkMuse } = await import("../scripts/muse-check.mjs");
    const address = `${config.host}:${config.port}`;
    await checkMuse("http://" + address, config.public_url);
    console.log(`NODE READY ON ${address}. Keep this window open. Press Ctrl+C to stop.`);
  }

  if (controllerManager) {
    console.log("Requesting local UAC for controller-admin.exe only...");
    try {
      await controllerManager.start(defaultRootDir);
      console.log("ADMIN CONTROLLER READY (v0.1.0, private pipe, ping OK)");
      audit.log({ event: "desktop_start", elevated: true, ok: true });
    } catch (err) {
      controllerManager.close();
      console.error("DESKTOP DISABLED. Node remains running.", err.message);
      audit.log({ event: "desktop_start", ok: false });
    }
  }

  const summary = [
    `${SERVER_NAME} v${SERVER_VERSION} listening on http://${config.host}:${config.port}`,
    `  MCP endpoint : /mcp (stateless=${config.stateless}, json_response=${config.json_response})`,
    "  Auth         : Google owner only, S256, dynamic registration, rotating refresh",
    "  Muse return  : same-origin review + one-time handoff",
    `  Public URL   : ${config.public_url}`,
    `  Audit log    : ${config.audit_log_path || "disabled"}`,
  ].join("\n");
  process.stdout.write(`${summary}\n`);

  audit.log({
    event: "server_start",
    host: config.host,
    port: config.port,
    oauth_enabled: true,
    static_bearer_count: 0,
  });

  const shutdown = (signal) => {
    controllerManager?.close();
    audit.log({ event: "server_stop", signal });
    httpServer.close(() => {
      authStore.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  if (trial) {
    const { checkMuse } = await import("../scripts/muse-check.mjs");
    try {
      await checkMuse(config.public_url, config.public_url);
      console.log("PUBLIC ROUTES OK. Use the existing Muse connection to call health.");
    } catch {
      console.error("Public check incomplete. Node remains running. Use Check-Muse-Public.bat to retry.");
    }
  }

  // A per-launch local stop marker keeps the helper independent of WMI and admin rights.
  const instance = process.argv.slice(2).find(arg => /^--muse-instance=[0-9a-f]{32}$/.test(arg));
  if (verifyMuse && instance) {
    const marker = path.join(config.dataDir, "muse-stop-" + instance.split("=")[1]);
    const timer = setInterval(() => {
      if (!fs.existsSync(marker)) return;
      clearInterval(timer);
      fs.unlink(marker, () => shutdown("local-stop"));
    }, 1000);
    timer.unref();
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  if (err.code === "EADDRINUSE" && err.port === 8765) {
    console.error("PORT 8765 IN USE. No existing process was stopped.");
    process.exit(98);
  }
  process.stderr.write(`[fatal] ${err?.message ?? String(err)}\n`);
  process.exit(1);
});
