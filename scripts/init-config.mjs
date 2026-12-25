// Provision a separate owner database. Never modify the source installation.
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { loadOwner } from "../src/auth/owner.mjs";
import { AuthStore } from "../src/auth/store.mjs";

export function initialize(config, { check = false, pythonStore } = {}) {
  const owner = loadOwner(config);
  const database = config.ownerDatabase;
  const exists = fs.existsSync(database);
  if (exists && pythonStore) throw new Error("Refusing to overwrite initialized Node data");
  const seed = pythonStore ? JSON.parse(fs.readFileSync(pythonStore, "utf8")) : undefined;
  if (!seed && !exists && config.require_pin) throw new Error("Initial import requires --from-python <oauth.json>");
  if (seed && !check) {
    // Validate the entire snapshot before creating any persistent database.
    new AuthStore({ owner, database: ":memory:", seed, requirePin: config.require_pin }).close();
  }
  if (!check) fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new AuthStore({ owner, database: check && !exists ? ":memory:" : database,
    seed, requireInitialized: exists, requirePin: config.require_pin });
  try {
    const clients = store.db.prepare("SELECT count(*) n FROM clients").get().n;
    const pinned = Boolean(store.db.prepare("SELECT pin FROM owner").get().pin);
    return { clients, pinned, checked: check };
  } finally {
    store.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    const args = parseArgs({ args: argv, options: {
      check: { type: "boolean" }, "from-python": { type: "string" }, config: { type: "string" },
    } }).values;
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const config = loadConfig({ rootDir, argv: args.config ? ["--config", args.config] : [] });
    const result = initialize(config, { check: args.check, pythonStore: args["from-python"] });
    console.log(`Owner ${result.checked ? "check" : "setup"} OK. Pinned=${result.pinned}, clients=${result.clients}`);
  } catch {
    console.error("Owner setup failed. Check config, DPAPI user, existing database and Python binding. See HANDOFF.md.");
    process.exitCode = 1;
  }
}
