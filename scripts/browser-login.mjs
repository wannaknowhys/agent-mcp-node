// One-time headed login helper for Playwright native persistent mode (PW-06).
// Opens a dedicated isolated profile directory so the user can sign in once,
// then closes cleanly to release the profile lock for on-demand MCP reuse.
// Never reads, copies, modifies, or launches the user's own browser profile.
//
// Usage:
//   node scripts/browser-login.mjs [--profile <name>] [--channel <chrome|msedge>]
//                                  [--url <url>] [--config <path>] [--data-dir <path>]
//                                  [--dry-run]

import nodeFs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";
import {
  BrowserError,
  ERROR_CODES,
  assertBrowserAvailable,
  detectBrowserCapabilities,
  isProfileLockError,
  normalizeLaunchOptions,
  resolveBrowserConfig,
  sanitizeProfileName,
  validateNavigationUrl,
} from "../src/browser/lifecycle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

const VALUE_FLAGS = new Map([
  ["--profile", "profile"],
  ["--channel", "channel"],
  ["--url", "url"],
  ["--config", "config"],
  ["--data-dir", "dataDir"],
]);

const USAGE = [
  "Usage: node scripts/browser-login.mjs [options]",
  "",
  "Options:",
  "  --profile <name>          Dedicated persistent profile name (default from config or \"default\")",
  "  --channel <chrome|msedge> Installed browser channel (default from config or managed Chromium)",
  "  --url <url>               Optional initial http(s) login URL to open",
  "  --config <path>           Path to config JSON file (default: config/server.json if present)",
  "  --data-dir <path>         Override browser_data_dir (profiles stored under <data-dir>/profiles/<name>)",
  "  --dry-run                 Validate arguments and print resolved plan JSON without launching",
  "  -h, --help                Show this help text",
].join("\n");

export function parseLoginArgs(argv = []) {
  const opts = {
    profile: undefined,
    channel: undefined,
    url: undefined,
    config: undefined,
    dataDir: undefined,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? "");
    if (token === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      opts.help = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (!VALUE_FLAGS.has(flag)) {
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Unknown or unsupported argument "${token}". ${flag === "--user-data-dir" ? "User browser directories are never allowed; use --data-dir and --profile." : "Run with --help for usage."}`,
      );
    }

    const key = VALUE_FLAGS.get(flag);
    let value;
    if (inlineVal !== undefined) {
      value = inlineVal;
    } else {
      i += 1;
      if (i >= argv.length) {
        throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `Missing value for option "${flag}".`);
      }
      value = String(argv[i]);
    }
    if (value.trim() === "") {
      throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `Option "${flag}" must not be empty.`);
    }
    opts[key] = value.trim();
  }

  return opts;
}

function assertContainedDir(parentDir, childDir, label = "profileDir") {
  const parent = path.resolve(parentDir);
  const child = path.resolve(childDir);
  const rel = path.relative(parent, child);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `Resolved ${label} escapes profiles directory (${parent}).`,
    );
  }
  return child;
}

export function resolveLoginPlan(
  parsedArgs = {},
  {
    rootDir = DEFAULT_ROOT_DIR,
    env = process.env,
    fs = nodeFs,
    playwright = null,
    platform = process.platform,
  } = {},
) {
  const configArgv = [];
  if (parsedArgs.config !== undefined) {
    configArgv.push("--config", path.resolve(parsedArgs.config));
  }
  if (parsedArgs.profile !== undefined) {
    configArgv.push("--browser-profile", sanitizeProfileName(parsedArgs.profile));
  }
  if (parsedArgs.channel !== undefined) {
    const ch = String(parsedArgs.channel).trim().toLowerCase();
    if (ch !== "chrome" && ch !== "msedge") {
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Unsupported browser channel "${parsedArgs.channel}". Expected "chrome" or "msedge".`,
      );
    }
    configArgv.push("--browser-channel", ch);
  }
  if (parsedArgs.dataDir !== undefined) {
    configArgv.push("--browser-data-dir", path.resolve(parsedArgs.dataDir));
  }

  const serverConfig = loadConfig({
    rootDir,
    env,
    argv: configArgv,
  });
  const cfg = resolveBrowserConfig(serverConfig);

  const launchOpts = normalizeLaunchOptions(
    {
      mode: "persistent",
      profile: parsedArgs.profile !== undefined ? parsedArgs.profile : cfg.defaultProfile,
      channel: parsedArgs.channel !== undefined ? parsedArgs.channel : cfg.defaultChannel,
      headless: false,
    },
    cfg,
  );

  const profileDir = assertContainedDir(cfg.profilesDir, launchOpts.profileDir);

  let url = null;
  if (parsedArgs.url !== undefined) {
    const parsedUrl = validateNavigationUrl(parsedArgs.url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:" && parsedUrl.href !== "about:blank") {
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Unsupported login URL protocol "${parsedUrl.protocol}". Expected http:, https:, or about:blank.`,
      );
    }
    url = parsedUrl.href;
  }

  const capabilities = detectBrowserCapabilities({ playwright, fs, env, platform });

  return {
    mode: "persistent",
    headless: false,
    profile: launchOpts.profile,
    profileDir,
    profilesDir: cfg.profilesDir,
    dataDir: cfg.dataDir,
    channel: launchOpts.channel ?? null,
    url,
    configPath: serverConfig.configPath ?? null,
    capabilities,
  };
}

export async function runBrowserLogin(
  argv = [],
  {
    rootDir = DEFAULT_ROOT_DIR,
    env = process.env,
    fs = nodeFs,
    playwright: injectedPlaywright = null,
    platform = process.platform,
    stdout = (line) => console.log(line),
    stderr = (line) => console.error(line),
  } = {},
) {
  const parsed = parseLoginArgs(argv);
  if (parsed.help) {
    stdout(USAGE);
    return { exitCode: 0, help: true };
  }

  let playwright = injectedPlaywright;
  if (!playwright) {
    try {
      playwright = await import("playwright");
    } catch (err) {
      if (!parsed.dryRun) {
        throw new BrowserError(
          ERROR_CODES.BROWSER_OFFLINE,
          "Playwright Node package is not installed. Run `npm ci --ignore-scripts` first.",
          { cause: err },
        );
      }
      playwright = null;
    }
  }

  const plan = resolveLoginPlan(parsed, { rootDir, env, fs, playwright, platform });

  if (parsed.dryRun) {
    stdout(JSON.stringify(plan, null, 2));
    return { exitCode: 0, dryRun: true, plan };
  }

  assertBrowserAvailable({ channel: plan.channel ?? undefined, capabilities: plan.capabilities });

  if (!fs.existsSync(plan.profileDir)) {
    fs.mkdirSync(plan.profileDir, { recursive: true });
  }

  const launchArgs = {
    headless: false,
    ...(plan.channel ? { channel: plan.channel } : {}),
  };

  let context;
  try {
    context = await playwright.chromium.launchPersistentContext(plan.profileDir, launchArgs);
  } catch (err) {
    if (isProfileLockError(err)) {
      throw new BrowserError(
        ERROR_CODES.SESSION_CONFLICT,
        `Persistent profile "${plan.profile}" is locked or already in use by another browser process. Close the process using this profile and retry.`,
        { retryable: false, cause: err },
      );
    }
    throw err;
  }

  const pages = typeof context.pages === "function" ? context.pages() : [];
  const page = pages[0] ?? (typeof context.newPage === "function" ? await context.newPage() : null);

  if (plan.url && page && typeof page.goto === "function") {
    await page.goto(plan.url, { waitUntil: "domcontentloaded" });
  }

  stdout(
    [
      `Opened dedicated persistent profile "${plan.profile}" (${plan.profileDir}).`,
      `Channel: ${plan.channel ?? "managed chromium"}.`,
      "Sign in to your account in the browser window, then close the window (or press Ctrl+C) to save and release the profile lock for MCP reuse.",
    ].join("\n"),
  );

  let closing = false;
  let closeResolve;
  const closedPromise = new Promise((resolve) => {
    closeResolve = resolve;
  });

  const cleanClose = async () => {
    if (closing) return;
    closing = true;
    try {
      await context.close();
    } catch {
      // context already closed
    } finally {
      closeResolve();
    }
  };

  const onSignal = () => {
    stderr("\nClosing browser session cleanly...");
    cleanClose().catch(() => {});
  };

  if (typeof context.on === "function") {
    context.on("close", () => {
      closing = true;
      closeResolve();
    });
  }

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await closedPromise;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  return { exitCode: 0, plan };
}

async function main() {
  const result = await runBrowserLogin(process.argv.slice(2));
  if (result.exitCode && result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
