// Local OAuth lifecycle management: list / revoke / clean up registrations.
//
// This is a local operator tool only. It is not exposed over HTTP or MCP, it
// never prints client secrets, secret hashes, or token hashes, and it opens
// the owner database through owner metadata so it does not need (or decrypt)
// the Google client secret. Revocation takes effect immediately for the
// running server too: access-token verification, refresh exchange, consent,
// and code exchange all re-check the client/family rows in SQLite, so a
// client or family deleted here stops working without a restart. In-memory
// pending logins/codes in the server process become unusable for the same
// reason. WebUI session cookies are separate in-memory state and are not
// affected by client/family revocation.
//
// Usage:
//   node src/auth/manage.mjs status [--json]
//   node src/auth/manage.mjs list [--json]
//   node src/auth/manage.mjs revoke-client <client_id> [--json]
//   node src/auth/manage.mjs revoke-family <family_id> [--json]
//   node src/auth/manage.mjs cleanup [--dry-run] [--older-than-days N] [--json]
// Options: --database <path> --owner-file <path> --public-url <https-origin>
//          (defaults come from the normal server configuration)
//
// client_name in listings is self-reported at registration and unverified;
// always revoke by the exact client_id / family_id from `list`.
// Cleanup removes registrations with no live family: never-used ones after
// 1 day (pre-existing policy), used ones after --older-than-days (default
// 30) since their last grant. Clients with a live family are never removed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadOwnerMetadata } from "./owner.mjs";
import { AuthStore, ORPHAN_CLIENT_RETENTION_SECONDS } from "./store.mjs";

export const MANAGE_USAGE = [
  "Usage:",
  "  node src/auth/manage.mjs status [--json]",
  "  node src/auth/manage.mjs list [--json]",
  "  node src/auth/manage.mjs revoke-client <client_id> [--json]",
  "  node src/auth/manage.mjs revoke-family <family_id> [--json]",
  "  node src/auth/manage.mjs cleanup [--dry-run] [--older-than-days N] [--json]",
  "Options: --database <path> --owner-file <path> --public-url <https-origin>",
].join("\n");

export function parseManageArgs(argv) {
  const [command, ...rest] = argv;
  const options = { json: false, dryRun: false, olderThanDays: null, database: null, ownerFile: null, publicUrl: null };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      if (i + 1 >= rest.length) throw new Error(`Missing value for ${arg}`);
      return rest[++i];
    };
    if (arg === "--json") options.json = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--older-than-days") options.olderThanDays = Number(value());
    else if (arg === "--database") options.database = value();
    else if (arg === "--owner-file") options.ownerFile = value();
    else if (arg === "--public-url") options.publicUrl = value();
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else positional.push(arg);
  }
  if (!["status", "list", "revoke-client", "revoke-family", "cleanup"].includes(command)) {
    throw new Error(`Unknown command ${command ?? "(none)"}\n${MANAGE_USAGE}`);
  }
  if ((command === "revoke-client" || command === "revoke-family") && positional.length !== 1) {
    throw new Error(`${command} requires exactly one id\n${MANAGE_USAGE}`);
  }
  if (!["revoke-client", "revoke-family"].includes(command) && positional.length) {
    throw new Error(`${command} takes no positional arguments\n${MANAGE_USAGE}`);
  }
  if (options.olderThanDays !== null &&
      (!Number.isSafeInteger(options.olderThanDays) || options.olderThanDays < 0 || options.olderThanDays > 3650)) {
    throw new Error("--older-than-days must be an integer between 0 and 3650");
  }
  return { command, target: positional[0] ?? null, options };
}

function formatList(clients) {
  if (!clients.length) return "No registered clients.";
  const lines = [];
  for (const client of clients) {
    lines.push(
      `${client.clientId}`,
      `  name (self-reported, unverified): ${client.clientName ?? "(none recorded)"}`,
      `  method: ${client.method}  created: ${client.createdAt ?? "unknown"}  last grant/refresh: ${client.lastUsedAt ?? "never"}`,
      `  redirects: ${client.redirects.join(", ") || "(invalid)"}`,
      `  families: ${client.activeFamilyCount} active / ${client.familyCount} total`,
    );
    for (const family of client.families) {
      lines.push(`    family ${family.familyId}  ${family.active ? "active" : "expired"}` +
        `  created: ${family.createdAt ?? "unknown"}  deadline: ${family.deadlineAt}` +
        `  live access tokens: ${family.liveAccessTokens}  spent refresh tokens: ${family.spentRefreshTokens}`);
    }
  }
  return lines.join("\n");
}

export function runManage(argv, { store, ownerMeta = null, out = text => console.log(text) } = {}) {
  const { command, target, options } = parseManageArgs(argv);
  let result;
  let text;
  if (command === "status") {
    const clients = store.listClients();
    result = {
      issuer: store.issuer,
      secretSource: ownerMeta?.secretSource ?? null,
      hasPlaintextSecret: ownerMeta?.hasPlaintextSecret ?? null,
      clients: clients.length,
      activeFamilies: clients.reduce((sum, c) => sum + c.activeFamilyCount, 0),
      orphanRetentionDays: ORPHAN_CLIENT_RETENTION_SECONDS / 86400,
    };
    text = [
      `issuer: ${result.issuer}`,
      `owner secret storage: ${result.secretSource ?? "unknown"}` +
        (result.hasPlaintextSecret && result.secretSource === "dpapi"
          ? " (plaintext value also present in owner_file; remove it)" : ""),
      `registered clients: ${result.clients}`,
      `active families: ${result.activeFamilies}`,
      `orphan registration retention: ${result.orphanRetentionDays} days after last grant`,
    ].join("\n");
  } else if (command === "list") {
    result = { clients: store.listClients() };
    text = formatList(result.clients);
  } else if (command === "revoke-client") {
    result = store.revokeClient(target);
    text = result.revoked
      ? `Revoked client ${result.clientId} (${result.familiesRevoked} families, ${result.tokensRevoked} tokens). Other clients are unaffected.`
      : `No such client: ${target}`;
  } else if (command === "revoke-family") {
    result = store.revokeFamily(target);
    text = result.revoked
      ? `Revoked family ${result.familyId} of client ${result.clientId} (${result.tokensRevoked} tokens). The client registration and its other families remain.`
      : `No such family: ${target}`;
  } else {
    result = store.cleanupOrphanClients({
      olderThanSeconds: options.olderThanDays === null
        ? ORPHAN_CLIENT_RETENTION_SECONDS : options.olderThanDays * 86400,
      dryRun: options.dryRun,
    });
    text = result.dryRun
      ? `Dry run: ${result.removedClientIds.length} orphan registration(s) would be removed` +
        (result.removedClientIds.length ? `:\n${result.removedClientIds.join("\n")}` : ".")
      : `Removed ${result.removed} orphan registration(s). Clients with a live family are never removed.`;
  }
  out(options.json ? JSON.stringify(result, null, 2) : text);
  return result;
}

async function openStore(options) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  let config = null;
  if (!options.database || !options.ownerFile || !options.publicUrl) {
    const { loadConfig } = await import("../config.mjs");
    config = loadConfig({ rootDir, argv: [], env: process.env });
  }
  const ownerMeta = loadOwnerMetadata({
    ownerFile: options.ownerFile ? path.resolve(options.ownerFile) : config.ownerFile,
    public_url: options.publicUrl ?? config.public_url,
  });
  const database = options.database ? path.resolve(options.database) : config.ownerDatabase;
  if (!fs.existsSync(database)) throw new Error(`Owner database not found: ${database}`);
  const store = new AuthStore({ owner: ownerMeta, database, requireInitialized: true });
  return { store, ownerMeta };
}

const invokedAsScript = process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  let store;
  try {
    const parsed = parseManageArgs(process.argv.slice(2));
    const opened = await openStore(parsed.options);
    store = opened.store;
    runManage(process.argv.slice(2), { store, ownerMeta: opened.ownerMeta });
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}
