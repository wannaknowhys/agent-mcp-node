// Negative control only: POST a denial with no browser cookie, no CSRF and no credentials.
// The expected response is an OAuth denial. Do not follow redirects or print responses.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { loadConfig } from "../src/config.mjs";

const route = "/oauth/consent";
const reasons = new Set(["invalid_origin", "local_peer_required", "invalid_host", "missing_origin",
  "origin_mismatch", "invalid_form", "missing_csrf", "unknown_or_spent", "expired", "browser_mismatch",
  "invalid_client_redirect", "approved", "declined"]);

function auditSince(file, offset) {
  const data = fs.readFileSync(file);
  if (data.length < offset) return "rotated";
  const records = [];
  for (const line of data.subarray(offset).toString("utf8").split("\n")) {
    if (!line) continue;
    try { records.push(JSON.parse(line)); } catch { return "uncertain"; }
  }
  const outcomes = records.filter(e => e.event === "consent_rejected" || (e.event === "oauth" && e.path === route));
  if (outcomes.length > 1) return "concurrent";
  if (!outcomes.length) return records.some(e => e.event === "consent_received") ? "entry_only" : "no_record";
  const entry = outcomes[0];
  const reason = entry.outcome ?? entry.reason;
  return reasons.has(reason) ? reason : "handler_reached";
}

export async function checkDenial(base, issuer, auditPath) {
  const offset = fs.statSync(auditPath).size;
  const response = await fetch(base + route, {
    method: "POST", headers: { Origin: issuer }, body: new URLSearchParams({ decision: "deny" }),
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(10000),
  });
  const type = response.headers.get("content-type")?.split(";")[0];
  let format = type === "text/html" ? "html" : "other";
  if (type === "application/json") {
    const error = (await response.json().catch(() => null))?.error;
    format = ["access_denied", "invalid_origin", "local_peer_required", "invalid_host"].includes(error) ? error : "json";
  } else {
    await response.body?.cancel();
  }
  await wait(150);
  return { status: response.status, format, audit: auditSince(auditPath, offset) };
}

async function main() {
  const rootDir = fileURLToPath(new URL("../", import.meta.url));
  const config = loadConfig({ rootDir, env: {} });
  const issuer = config.public_url;
  if (!(issuer.startsWith("https://") && new URL(issuer).origin === issuer && config.audit_log_path)) {
    throw new Error("Invalid configuration");
  }
  console.log("POST /oauth/consent without credentials. Expected denial: HTTP 403.");
  console.log("UTC", new Date().toISOString());
  const result = await checkDenial(issuer, issuer, config.audit_log_path);
  console.log("HTTP", result.status, "| response", result.format, "| Node log", result.audit);
  if (result.audit === "no_record") {
    console.log("No consent entry in the current Node audit log. Check the upstream status with the proxy owner.");
  } else if (result.status === 403 && ["handler_reached", "missing_csrf"].includes(result.audit)) {
    console.log("The test reached the Node consent handler. This does not authorize a connection.");
  } else {
    console.log("Review this result against the corresponding Node log entry.");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error("Check incomplete:", err.cause?.code || err.code || err.name);
    process.exitCode = 1;
  });
}
