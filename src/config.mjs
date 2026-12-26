// Configuration loader with precedence: CLI > env > config/server.json > defaults.

import fs from "node:fs";
import path from "node:path";
import { resolveCdpEndpointConfig } from "./browser/cdp.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  work_dir: ".",
  collaboration: false,
  require_pin: false,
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
  browser_enabled: true,
  browser_mode: "persistent",
  browser_channel: "",
  browser_headless: false,
  browser_profile: "default",
  browser_data_dir: "",
  browser_max_sessions: 3,
  browser_max_tabs_per_session: 8,
  browser_max_in_flight: 6,
  browser_action_timeout_ms: 30000,
  browser_nav_timeout_ms: 45000,
  browser_drain_timeout_ms: 15000,
  browser_max_download_bytes: 0,
  browser_cdp_endpoints: {},
  browser_cdp_timeout_ms: 10000,
  dangerous_confirm: false,
  dangerous_confirm_popup: false,
});

const BROWSER_ALIASES = {
  browser_enabled: "enabled",
  browser_mode: "defaultMode",
  browser_channel: "defaultChannel",
  browser_headless: "defaultHeadless",
  browser_profile: "defaultProfile",
  browser_data_dir: "dataDir",
  browser_max_sessions: "maxSessions",
  browser_max_tabs_per_session: "maxTabsPerSession",
  browser_max_in_flight: "maxInFlight",
  browser_action_timeout_ms: "actionTimeoutMs",
  browser_nav_timeout_ms: "navTimeoutMs",
  browser_drain_timeout_ms: "drainTimeoutMs",
  browser_max_download_bytes: "maxDownloadBytes",
  browser_cdp_endpoints: "cdpEndpoints",
  browser_cdp_timeout_ms: "cdpTimeoutMs",
};
const FILE_KEYS = new Set([...Object.keys(DEFAULT_CONFIG), "owner_file", "browser"]);
const BROWSER_KEYS = new Set(Object.values(BROWSER_ALIASES));
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
// Seconds within a signed 32-bit limit still fit in a Date after conversion to ms.
const MAX_TRANSFER_SECONDS = 2 ** 31 - 1;
const CLI_KEYS = new Set([
  ...[...FILE_KEYS].filter((key) => key !== "browser" && key !== "collaboration"),
  "config", "secrets_dir", "data_dir",
  // Consumed by the launcher and runtime, not by loadConfig.
  "verify_muse", "trial_host", "admin_controller", "muse_instance",
]);

function booleanValue(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(lower)) return true;
    if (["false", "0", "no", "off"].includes(lower)) return false;
  }
}

function parseBool(key, value) {
  const parsed = booleanValue(value);
  if (parsed === undefined) {
    throw new Error(`Invalid ${key}: expected a boolean (true/false, 1/0, yes/no, on/off).`);
  }
  return parsed;
}

function parseNumber(key, value, min, max = Number.MAX_SAFE_INTEGER) {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${key}: expected a finite integer from ${min} to ${max}.`);
  }
  return num;
}

function parseText(key, value) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error(`Invalid ${key}: expected a string without NUL characters.`);
  }
  return value;
}

function parseList(key, value) {
  const items = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid ${key}: expected an array of strings or a comma-separated string.`);
  }
  return items.map((item) => item.trim()).filter(Boolean);
}

function validateKeys(source, obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown ${source} configuration key ${JSON.stringify(key)}.`);
    }
  }
}

function parseCliArgs(argv) {
  const out = Object.create(null);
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
  validateKeys("CLI", cli, CLI_KEYS);

  const explicitConfigPath = cli.config ?? env.MCP_CONFIG;
  const configPath = path.resolve(baseDir,
    parseText("config", explicitConfigPath ?? path.join("config", "server.json")));
  let rawConfig;
  try {
    rawConfig = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT" || explicitConfigPath !== undefined) {
      throw new Error(`Could not read the server configuration file (${err.code ?? "read error"}).`);
    }
  }
  let fileCfg = {};
  if (rawConfig !== undefined) {
    try {
      fileCfg = JSON.parse(rawConfig);
    } catch {
      throw new Error("Could not parse the server configuration file as JSON.");
    }
  }
  if (!fileCfg || typeof fileCfg !== "object" || Array.isArray(fileCfg)) {
    throw new Error("Server configuration file must contain a JSON object.");
  }
  validateKeys("file", fileCfg, FILE_KEYS);
  const browserCfg = Object.hasOwn(fileCfg, "browser") ? fileCfg.browser : {};
  if (!browserCfg || typeof browserCfg !== "object" || Array.isArray(browserCfg)) {
    throw new Error("Invalid browser: expected a JSON object.");
  }
  validateKeys("browser", browserCfg, BROWSER_KEYS);
  // Keep collaboration file-only and require a literal JSON boolean.
  const collaboration = Object.hasOwn(fileCfg, "collaboration")
    ? fileCfg.collaboration
    : DEFAULT_CONFIG.collaboration;
  if (typeof collaboration !== "boolean") {
    throw new Error("Invalid collaboration: expected a JSON boolean in the configuration file.");
  }

  // Flat browser keys take precedence over their nested equivalents.
  const pick = (key, envKey) => {
    if (Object.hasOwn(cli, key)) return cli[key];
    if (envKey && env[envKey] !== undefined) return env[envKey];
    if (Object.hasOwn(fileCfg, key)) return fileCfg[key];
    const alias = BROWSER_ALIASES[key];
    if (alias && Object.hasOwn(browserCfg, alias)) return browserCfg[alias];
    return DEFAULT_CONFIG[key];
  };
  const bool = (key, envKey) => parseBool(key, pick(key, envKey));
  const int = (key, envKey, min = 1, max) => parseNumber(key, pick(key, envKey), min, max);
  const str = (key, envKey) => parseText(key, pick(key, envKey));
  const list = (key, envKey) => parseList(key, pick(key, envKey));

  const port = int("port", "PORT", 1, 65535);
  const publicUrlRaw = str("public_url", "PUBLIC_URL").trim();
  let publicUrl = "";
  if (publicUrlRaw) {
    let parsed;
    try {
      parsed = new URL(publicUrlRaw);
    } catch {
      throw new Error("Invalid public_url: expected an HTTP or HTTPS URL.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Invalid public_url: expected an HTTP or HTTPS URL.");
    }
    publicUrl = publicUrlRaw.replace(/\/+$/, "");
  }

  const workDir = path.resolve(baseDir, str("work_dir", "WORK_DIR"));

  const auditRaw = pick("audit_log", "AUDIT_LOG");
  const auditEnabled = booleanValue(auditRaw);
  let auditLogPath = null;
  if (auditEnabled === true) {
    auditLogPath = path.join(baseDir, "data", "logs", "audit.jsonl");
  } else if (auditEnabled === undefined) {
    // A path is distinguishable from a misspelled boolean by its separator
    // or file extension. Prefix extensionless filenames with "./".
    const auditPath = parseText("audit_log", auditRaw).trim();
    if (!/[\\/]/.test(auditPath) && !path.extname(auditPath)) {
      throw new Error("Invalid audit_log: expected a boolean or file path (such as ./audit).");
    }
    auditLogPath = path.resolve(baseDir, auditPath);
  }

  const secretsDir = path.resolve(
    baseDir,
    parseText("secrets_dir", cli.secrets_dir ?? env.MCP_SECRETS_DIR ?? "secrets"),
  );
  const dataDir = path.resolve(
    baseDir,
    parseText("data_dir", cli.data_dir ?? env.MCP_DATA_DIR ?? "data"),
  );

  const configuredController = str("computer_controller", "COMPUTER_CONTROLLER").trim();
  const defaultController = path.join(baseDir, "computer-use", "controller.exe");
  const computerController =
    configuredController ||
    (process.platform === "win32" && fs.existsSync(defaultController) ? defaultController : "");

  const ttlMarginInput = pick("transfer_ttl_margin", "TRANSFER_TTL_MARGIN");
  const ttlMargin = typeof ttlMarginInput === "number" || typeof ttlMarginInput === "string"
    ? Number(ttlMarginInput)
    : NaN;
  const transfer = {
    transfer_max_file_bytes: int("transfer_max_file_bytes", "TRANSFER_MAX_FILE_BYTES"),
    transfer_max_bundle_bytes: int("transfer_max_bundle_bytes", "TRANSFER_MAX_BUNDLE_BYTES"),
    transfer_max_files: int("transfer_max_files", "TRANSFER_MAX_FILES"),
    transfer_min_rate_bps: int("transfer_min_rate_bps", "TRANSFER_MIN_RATE_BPS"),
    transfer_idle_timeout_s: int("transfer_idle_timeout_s", "TRANSFER_IDLE_TIMEOUT_S", 1, MAX_TRANSFER_SECONDS),
    // Zero removes the fixed TTL overhead. The minimum TTL still applies.
    transfer_ttl_base_s: int("transfer_ttl_base_s", "TRANSFER_TTL_BASE_S", 0, MAX_TRANSFER_SECONDS),
    transfer_ttl_min_s: int("transfer_ttl_min_s", "TRANSFER_TTL_MIN_S", 1, MAX_TRANSFER_SECONDS),
    transfer_ttl_max_s: int("transfer_ttl_max_s", "TRANSFER_TTL_MAX_S", 1, MAX_TRANSFER_SECONDS),
    transfer_ttl_margin: ttlMargin,
  };
  if (transfer.transfer_max_file_bytes > transfer.transfer_max_bundle_bytes) {
    throw new Error("Invalid transfer_max_file_bytes: must be at most transfer_max_bundle_bytes.");
  }
  if (transfer.transfer_ttl_min_s > transfer.transfer_ttl_max_s ||
      transfer.transfer_ttl_base_s > transfer.transfer_ttl_max_s) {
    throw new Error("Invalid transfer_ttl_max_s: must be at least transfer_ttl_min_s and transfer_ttl_base_s.");
  }
  const maxTtl = transfer.transfer_ttl_base_s +
    (transfer.transfer_max_bundle_bytes / transfer.transfer_min_rate_bps) * ttlMargin;
  if (ttlMargin <= 0 || !Number.isFinite(maxTtl)) {
    throw new Error("Invalid transfer_ttl_margin: expected a positive finite number that keeps TTL calculation finite.");
  }

  const browserMode = str("browser_mode", "BROWSER_MODE").trim().toLowerCase();
  if (!["persistent", "ephemeral"].includes(browserMode)) {
    throw new Error("Invalid browser_mode: expected persistent or ephemeral.");
  }
  const browserChannel = str("browser_channel", "BROWSER_CHANNEL").trim().toLowerCase();
  if (!["", "chrome", "msedge"].includes(browserChannel)) {
    throw new Error("Invalid browser_channel: expected an empty string, chrome or msedge.");
  }
  const browserProfile = str("browser_profile", "BROWSER_PROFILE").trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(browserProfile) || browserProfile === "." || browserProfile.includes("..")) {
    throw new Error("Invalid browser_profile: expected a 1–64 character profile name without path separators or traversal.");
  }
  const browserDataDir = str("browser_data_dir", "BROWSER_DATA_DIR").trim();
  const rawCdpEndpoints = pick("browser_cdp_endpoints", "BROWSER_CDP_ENDPOINTS");
  let parsedCdpEndpoints = rawCdpEndpoints;
  if (typeof rawCdpEndpoints === "string") {
    const trimmed = rawCdpEndpoints.trim();
    if (!trimmed) {
      parsedCdpEndpoints = {};
    } else {
      try {
        parsedCdpEndpoints = JSON.parse(trimmed);
      } catch {
        throw new Error("Invalid browser_cdp_endpoints: expected a JSON object mapping endpointId to a loopback URL.");
      }
    }
  }
  let browserCdpEndpoints;
  try {
    browserCdpEndpoints = resolveCdpEndpointConfig(parsedCdpEndpoints);
  } catch (err) {
    throw new Error(`Invalid browser_cdp_endpoints: ${err?.message || String(err)}`);
  }
  const ownerFile = pick("owner_file", "MCP_OWNER_FILE");
  const stateless = bool("stateless", "STATELESS");
  const trustedProxies = list("trusted_proxies", "TRUSTED_PROXIES");

  const config = {
    rootDir: baseDir,
    collaboration: collaboration && path.basename(baseDir) === "agent-mcp-node",
    configPath,
    secretsDir,
    dataDir,
    ownerFile: ownerFile === undefined
      ? path.join(secretsDir, "owner.json")
      : path.resolve(baseDir, parseText("owner_file", ownerFile)),
    require_pin: bool("require_pin"),
    ownerDatabase: path.join(dataDir, "owner.sqlite"),
    work_dir: workDir,
    host: str("host", "HOST").trim(),
    port,
    public_url: publicUrl,
    allowed_hosts: list("allowed_hosts", "ALLOWED_HOSTS"),
    allowed_origins: list("allowed_origins", "ALLOWED_ORIGINS"),
    trusted_proxies: trustedProxies,
    stateless: true,
    json_response: bool("json_response", "JSON_RESPONSE"),
    audit_log_path: auditLogPath,
    // Zero disables size-based rotation and archive pruning, respectively.
    audit_max_bytes: int("audit_max_bytes", "AUDIT_MAX_BYTES", 0),
    audit_rotate_daily: bool("audit_rotate_daily", "AUDIT_ROTATE_DAILY"),
    audit_max_files: int("audit_max_files", "AUDIT_MAX_FILES", 0),
    allow_outside_root: bool("allow_outside_root", "ALLOW_OUTSIDE_ROOT"),
    allow_private_web: bool("allow_private_web", "ALLOW_PRIVATE_WEB"),
    max_read_bytes: int("max_read_bytes", "MAX_READ_BYTES"),
    ...transfer,
    computer_controller: computerController,
    // Playwright browser tool (PW-04). Flat browser_* keys win; a nested
    // "browser": {...} object in server.json is accepted as a fallback.
    // browser_data_dir empty means <dataDir>/browser. The browser launches
    // on demand only; health/readyz never start it.
    browser_enabled: bool("browser_enabled", "BROWSER_ENABLED"),
    browser_mode: browserMode,
    browser_channel: browserChannel,
    browser_headless: bool("browser_headless", "BROWSER_HEADLESS"),
    browser_profile: browserProfile,
    browser_data_dir: browserDataDir ? path.resolve(baseDir, browserDataDir) : path.join(dataDir, "browser"),
    browser_max_sessions: int("browser_max_sessions", "BROWSER_MAX_SESSIONS"),
    browser_max_tabs_per_session: int("browser_max_tabs_per_session", "BROWSER_MAX_TABS_PER_SESSION"),
    browser_max_in_flight: int("browser_max_in_flight", "BROWSER_MAX_IN_FLIGHT"),
    browser_action_timeout_ms: int("browser_action_timeout_ms", "BROWSER_ACTION_TIMEOUT_MS", 1, MAX_TIMEOUT_MS),
    browser_nav_timeout_ms: int("browser_nav_timeout_ms", "BROWSER_NAV_TIMEOUT_MS", 1, MAX_TIMEOUT_MS),
    browser_drain_timeout_ms: int("browser_drain_timeout_ms", "BROWSER_DRAIN_TIMEOUT_MS", 1, MAX_TIMEOUT_MS),
    // 0 = inherit transfer_max_file_bytes at the integration layer.
    browser_max_download_bytes: int("browser_max_download_bytes", "BROWSER_MAX_DOWNLOAD_BYTES", 0),
    browser_cdp_endpoints: browserCdpEndpoints,
    browser_cdp_timeout_ms: int("browser_cdp_timeout_ms", "BROWSER_CDP_TIMEOUT_MS", 1, MAX_TIMEOUT_MS),
    dangerous_confirm: bool("dangerous_confirm", "DANGEROUS_CONFIRM"),
    dangerous_confirm_popup: bool("dangerous_confirm_popup", "DANGEROUS_CONFIRM_POPUP"),
  };
  // Accept these legacy keys so existing files can still start.
  if (!stateless) process.emitWarning("stateless is deprecated. HTTP transport always runs in stateless mode.");
  if (trustedProxies.length > 0) process.emitWarning("trusted_proxies is deprecated and ignored.");
  return config;
}
