// Explicit Playwright browser capability check & Chromium installer.
// Never invoked automatically during MCP server startup.
//
// Usage:
//   node scripts/install-browser.mjs --check     # Inspect installed Chromium / Chrome / Edge without downloading
//   node scripts/install-browser.mjs --install   # Download managed Playwright Chromium

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectBrowserCapabilities } from "../src/browser/lifecycle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function main() {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check") || !args.has("--install");

  let playwright;
  try {
    playwright = await import("playwright");
  } catch (err) {
    console.error("Playwright package is not installed. Run `npm install` first.");
    console.error(err?.message || String(err));
    process.exit(1);
  }

  const caps = detectBrowserCapabilities({ playwright });
  console.log(JSON.stringify(caps, null, 2));

  if (checkOnly) {
    if (!caps.chromium.available && !caps.channels.chrome.available && !caps.channels.msedge.available) {
      console.error("No usable Chromium/Chrome/Edge browser detected. Run: node scripts/install-browser.mjs --install");
      process.exit(2);
    }
    return;
  }

  const cliPath = path.join(rootDir, "node_modules", "playwright", "cli.js");
  console.log("Installing managed Playwright Chromium...");
  const result = spawnSync(process.execPath, [cliPath, "install", "chromium"], {
    cwd: rootDir,
    stdio: "inherit",
    env: process.env,
  });

  if (result.status !== 0) {
    console.error(`Playwright Chromium install failed with exit code ${result.status ?? "unknown"}.`);
    process.exit(result.status || 1);
  }
  const after = detectBrowserCapabilities({ playwright });
  console.log("Post-install capabilities:");
  console.log(JSON.stringify(after, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
