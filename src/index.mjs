// Entrypoint for agent-mcp-node.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { AuditLogger } from "./audit.mjs";
import { AuthStore } from "./auth/store.mjs";
import { createHttpServer } from "./http/server.mjs";
import { SERVER_NAME, SERVER_VERSION } from "./mcp/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRootDir = path.resolve(__dirname, "..");

function ensureNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (!Number.isInteger(major) || major < 22) {
    throw new Error(`Node.js >= 22 is required (found v${process.versions.node}).`);
  }
}

function isolateProcessTempDir(dataDir) {
  const tempDir = path.join(dataDir, "temp");
  fs.mkdirSync(tempDir, { recursive: true });
  process.env.TEMP = tempDir;
  process.env.TMP = tempDir;
  if (process.platform !== "win32") {
    process.env.TMPDIR = tempDir;
  }
  return tempDir;
}

async function main() {
  ensureNodeVersion();

  const config = loadConfig({
    rootDir: defaultRootDir,
    argv: process.argv.slice(2),
    env: process.env,
  });

  isolateProcessTempDir(config.dataDir);

  // Fail-closed: AuthStore throws if no static bearer hash or OAuth config is usable.
  const authStore = new AuthStore({
    authFile: config.authFile,
    oauthClientsFile: config.oauthClientsFile,
    oauthTokensFile: config.oauthTokensFile,
  });

  const audit = new AuditLogger(config.audit_log_path, {
    maxBytes: config.audit_max_bytes,
    rotateDaily: config.audit_rotate_daily,
    maxFiles: config.audit_max_files,
  });
  const httpServer = createHttpServer({ config, authStore, audit });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const summary = [
    `${SERVER_NAME} v${SERVER_VERSION} listening on http://${config.host}:${config.port}`,
    `  MCP endpoint : /mcp (stateless=${config.stateless}, json_response=${config.json_response})`,
    `  Static bearer: ${authStore.staticBearerHashes.length} hash(es) loaded`,
    `  OAuth 2.0    : ${authStore.hasOAuthEnabled() ? `enabled (${authStore.clients.size} static client(s), DCR disabled)` : "disabled"}`,
    `  Public URL   : ${config.public_url || "(not set — using request Host header)"}`,
    `  Audit log    : ${config.audit_log_path || "disabled"}`,
  ].join("\n");
  process.stdout.write(`${summary}\n`);

  audit.log({
    event: "server_start",
    host: config.host,
    port: config.port,
    oauth_enabled: authStore.hasOAuthEnabled(),
    static_bearer_count: authStore.staticBearerHashes.length,
  });

  const shutdown = (signal) => {
    audit.log({ event: "server_stop", signal });
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(`[fatal] ${err?.message ?? String(err)}\n`);
  process.exit(1);
});
