// Configuration loader with precedence: CLI > env > config/server.json > defaults.

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  work_dir: ".",
  host: "127.0.0.1",
  port: 8766,
  public_url: "",
  allowed_hosts: [],
  allowed_origins: [],
  trusted_proxies: [],
  stateless: true,
  json_response: true,
  audit_log: true,
  audit_max_bytes: 10 * 1024 * 1024,
  audit_rotate_daily: true,
  audit_max_files: 14,
  allow_outside_root: false,
  allow_private_web: false,
  max_read_bytes: 10 * 1024 * 1024,
  transfer_max_file_bytes: 1024 * 1024 * 1024,
  transfer_max_bundle_bytes: 5 * 1024 * 1024 * 1024,
  transfer_max_files: 100,
  transfer_min_rate_bps: 2 * 1024 * 1024,
  transfer_idle_timeout_s: 120,
  transfer_ttl_base_s: 120,
  transfer_ttl_min_s: 300,
  transfer_ttl_max_s: 7200,
  transfer_ttl_margin: 1.5,
  computer_controller: "",
});

function parseBool(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  return fallback;
}

function parseList(value) {
  if (Array.isArray(value)) {
    return value.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    let key;
    let val;
    if (eq !== -1) {
      key = arg.slice(2, eq);
      val = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        val = next;
        i += 1;
      } else {
        val = "true";
      }
    }
    out[key.replace(/-/g, "_")] = val;
  }
  return out;
}

/**
 * Load and validate server configuration, resolving paths relative to rootDir.
 */
export function loadConfig({ rootDir, argv = [], env = process.env } = {}) {
  const baseDir = path.resolve(rootDir ?? process.cwd());
  const cli = parseCliArgs(argv);

  const configPath = path.resolve(
    baseDir,
    cli.config ?? env.MCP_CONFIG ?? path.join("config", "server.json"),
  );

  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    let raw;
    try {
      raw = fs.readFileSync(configPath, "utf8");
      fileCfg = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Failed to parse config file ${configPath}: ${err.message}`);
    }
    if (!fileCfg || typeof fileCfg !== "object" || Array.isArray(fileCfg)) {
      throw new Error(`Config file ${configPath} must contain a JSON object.`);
    }
  }

  const pick = (key, envKey) => {
    if (cli[key] !== undefined) return cli[key];
    if (envKey && env[envKey] !== undefined && env[envKey] !== "") return env[envKey];
    if (fileCfg[key] !== undefined) return fileCfg[key];
    return DEFAULT_CONFIG[key];
  };

  const port = Number(pick("port", "PORT"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  const publicUrlRaw = String(pick("public_url", "PUBLIC_URL") ?? "").trim();
  let publicUrl = "";
  if (publicUrlRaw) {
    let parsed;
    try {
      parsed = new URL(publicUrlRaw);
    } catch {
      throw new Error(`Invalid public_url: ${publicUrlRaw}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`public_url must use http:// or https://: ${publicUrlRaw}`);
    }
    publicUrl = publicUrlRaw.replace(/\/+$/, "");
  }

  const workDirRaw = String(pick("work_dir", "WORK_DIR") ?? ".");
  const workDir = path.resolve(baseDir, workDirRaw);

  const auditRaw = pick("audit_log", "AUDIT_LOG");
  let auditLogPath = null;
  if (auditRaw === true || auditRaw === "true" || auditRaw === "1") {
    auditLogPath = path.join(baseDir, "data", "logs", "audit.jsonl");
  } else if (typeof auditRaw === "string" && auditRaw.trim() && auditRaw.toLowerCase() !== "false" && auditRaw !== "0") {
    auditLogPath = path.resolve(baseDir, auditRaw.trim());
  }

  const secretsDir = path.resolve(
    baseDir,
    cli.secrets_dir ?? env.MCP_SECRETS_DIR ?? "secrets",
  );
  const dataDir = path.resolve(
    baseDir,
    cli.data_dir ?? env.MCP_DATA_DIR ?? "data",
  );

  const configuredController = String(pick("computer_controller", "COMPUTER_CONTROLLER") ?? "").trim();
  const defaultController = path.join(baseDir, "computer-use", "controller.exe");
  const computerController =
    configuredController ||
    (process.platform === "win32" && fs.existsSync(defaultController) ? defaultController : "");

function parseNumberField(raw, name, { integer = true, min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === "" || raw === null || raw === undefined || typeof raw === "boolean") {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < min || num > max) {
    throw new Error(`Invalid ${name}: ${raw} (expected ${integer ? "integer" : "number"} in [${min}, ${max}])`);
  }
  return num;
}

  return {
    rootDir: baseDir,
    configPath,
    secretsDir,
    dataDir,
    authFile: path.join(secretsDir, "auth.json"),
    oauthClientsFile: path.join(secretsDir, "oauth-clients.json"),
    oauthTokensFile: path.join(dataDir, "oauth-tokens.json"),
    work_dir: workDir,
    host: String(pick("host", "HOST") ?? "127.0.0.1").trim(),
    port,
    public_url: publicUrl,
    allowed_hosts: parseList(pick("allowed_hosts", "ALLOWED_HOSTS")),
    allowed_origins: parseList(pick("allowed_origins", "ALLOWED_ORIGINS")),
    trusted_proxies: parseList(pick("trusted_proxies", "TRUSTED_PROXIES")),
    stateless: parseBool(pick("stateless", "STATELESS"), true),
    json_response: parseBool(pick("json_response", "JSON_RESPONSE"), true),
    audit_log_path: auditLogPath,
    audit_max_bytes: parseNumberField(pick("audit_max_bytes", "AUDIT_MAX_BYTES"), "audit_max_bytes", { min: 0 }),
    audit_rotate_daily: parseBool(pick("audit_rotate_daily", "AUDIT_ROTATE_DAILY"), true),
    audit_max_files: parseNumberField(pick("audit_max_files", "AUDIT_MAX_FILES"), "audit_max_files", { min: 0 }),
    allow_outside_root: parseBool(pick("allow_outside_root", "ALLOW_OUTSIDE_ROOT"), false),
    allow_private_web: parseBool(pick("allow_private_web", "ALLOW_PRIVATE_WEB"), false),
    max_read_bytes: parseNumberField(pick("max_read_bytes", "MAX_READ_BYTES"), "max_read_bytes", { min: 1 }),
    transfer_max_file_bytes: parseNumberField(pick("transfer_max_file_bytes"), "transfer_max_file_bytes", { min: 1 }),
    transfer_max_bundle_bytes: parseNumberField(pick("transfer_max_bundle_bytes"), "transfer_max_bundle_bytes", { min: 1 }),
    transfer_max_files: parseNumberField(pick("transfer_max_files"), "transfer_max_files", { min: 1 }),
    transfer_min_rate_bps: parseNumberField(pick("transfer_min_rate_bps"), "transfer_min_rate_bps", { min: 1 }),
    transfer_idle_timeout_s: parseNumberField(pick("transfer_idle_timeout_s"), "transfer_idle_timeout_s", { min: 1 }),
    transfer_ttl_base_s: parseNumberField(pick("transfer_ttl_base_s"), "transfer_ttl_base_s", { min: 1 }),
    transfer_ttl_min_s: parseNumberField(pick("transfer_ttl_min_s"), "transfer_ttl_min_s", { min: 1 }),
    transfer_ttl_max_s: parseNumberField(pick("transfer_ttl_max_s"), "transfer_ttl_max_s", { min: 1 }),
    transfer_ttl_margin: parseNumberField(pick("transfer_ttl_margin"), "transfer_ttl_margin", { integer: false, min: 1 }),
    computer_controller: computerController,
  };
}
