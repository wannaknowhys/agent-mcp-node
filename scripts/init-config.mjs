#!/usr/bin/env node
// Interactive and CLI-driven configuration and secret initializer for agent-mcp-node.
// Generates config/server.json, secrets/auth.json (hashes only), and secrets/oauth-clients.json.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { hashPasswordScrypt, hashTokenSha256, randomToken } from "../src/auth/crypto.mjs";
import { DEFAULT_CONFIG } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    redirectUris: [],
    bearerTokens: [],
    importBearerFiles: [],
  };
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
    switch (key) {
      case "root-dir":
        opts.rootDir = val;
        break;
      case "public-url":
        opts.publicUrl = val;
        break;
      case "host":
        opts.host = val;
        break;
      case "port":
        opts.port = Number(val);
        break;
      case "work-dir":
        opts.workDir = val;
        break;
      case "password":
        opts.password = val;
        break;
      case "import-bearer-file":
        opts.importBearerFiles.push(val);
        break;
      case "add-bearer":
        opts.bearerTokens.push(val);
        break;
      case "client-name":
        opts.clientName = val;
        break;
      case "client-id":
        opts.clientId = val;
        break;
      case "client-secret":
        opts.clientSecret = val;
        break;
      case "redirect-uri":
        for (const u of val.split(",")) {
          if (u.trim()) opts.redirectUris.push(u.trim());
        }
        break;
      case "non-interactive":
        opts.nonInteractive = val !== "false" && val !== "0";
        break;
      case "skip-oauth":
        opts.skipOAuth = val !== "false" && val !== "0";
        break;
      case "help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/init-config.mjs [options]

Options:
  --root-dir <path>            Project root directory (default: repo root)
  --public-url <url>           Public HTTPS base URL (e.g. https://mcp.example.com)
  --host <addr>                Listen address (default: 127.0.0.1)
  --port <num>                 Listen port (default: 8766)
  --work-dir <path>            Workspace root directory for tools (default: .)
  --password <secret>          Admin password for OAuth /authorize (prompted if omitted)
  --import-bearer-file <path>  Import existing static Bearer token file (hashed with SHA-256)
  --add-bearer <token>         Hash and add an additional static Bearer token
  --client-name <name>         Static OAuth client display name (default: Gemini Web)
  --client-id <id>             Explicit OAuth client_id (auto-generated if omitted)
  --client-secret <secret>     Explicit OAuth client_secret (auto-generated if omitted)
  --redirect-uri <uri>         Allowed OAuth redirect_uri (repeatable or comma-separated)
  --skip-oauth                 Do not create/modify OAuth clients or admin password
  --non-interactive            Never prompt on stdin; fail if required inputs are missing
  --help                       Show this help message
`);
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonUtf8NoBom(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8" });
}

function promptLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptPassword(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Cannot prompt for password without a TTY. Pass --password or run interactively."));
      return;
    }
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (ch) => {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value);
      } else if (ch === "\u0003") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        reject(new Error("Aborted by user."));
      } else if (ch === "\u007f" || ch === "\b") {
        if (value.length > 0) {
          value = value.slice(0, -1);
        }
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export async function runInitConfig(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const rootDir = path.resolve(opts.rootDir ?? DEFAULT_ROOT);
  const configPath = path.join(rootDir, "config", "server.json");
  const authPath = path.join(rootDir, "secrets", "auth.json");
  const clientsPath = path.join(rootDir, "secrets", "oauth-clients.json");

  const existingCfg = readJsonIfExists(configPath) ?? {};
  const existingAuth = readJsonIfExists(authPath) ?? {};
  const existingClients = readJsonIfExists(clientsPath) ?? { version: 1, clients: [] };

  const interactive = !opts.nonInteractive && process.stdin.isTTY;

  // 1. Server configuration (non-secret)
  let publicUrl = opts.publicUrl ?? existingCfg.public_url ?? "";
  if (interactive && opts.publicUrl === undefined) {
    const ans = await promptLine(`Public HTTPS base URL [${publicUrl || "skip for local test"}]: `);
    if (ans) publicUrl = ans;
  }
  if (publicUrl) {
    publicUrl = publicUrl.replace(/\/+$/, "");
  }

  let port = opts.port ?? existingCfg.port ?? DEFAULT_CONFIG.port;
  if (interactive && opts.port === undefined) {
    const ans = await promptLine(`Listen port [${port}]: `);
    if (ans) port = Number(ans);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  let workDir = opts.workDir ?? existingCfg.work_dir ?? DEFAULT_CONFIG.work_dir;
  if (interactive && opts.workDir === undefined) {
    const ans = await promptLine(`Workspace root directory [${workDir}]: `);
    if (ans) workDir = ans;
  }

  const serverConfig = {
    ...DEFAULT_CONFIG,
    ...existingCfg,
    host: opts.host ?? existingCfg.host ?? DEFAULT_CONFIG.host,
    port,
    public_url: publicUrl,
    work_dir: workDir,
  };
  writeJsonUtf8NoBom(configPath, serverConfig);

  // 2. Static Bearer token hashes (never store plaintext)
  const bearerHashSet = new Set(
    Array.isArray(existingAuth.static_bearer_hashes) ? existingAuth.static_bearer_hashes : [],
  );

  let importedCount = 0;
  for (const filePath of opts.importBearerFiles) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Bearer token file not found: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved, "utf8").trim();
    if (!raw) {
      throw new Error(`Bearer token file is empty: ${resolved}`);
    }
    bearerHashSet.add(hashTokenSha256(raw));
    importedCount += 1;
  }

  for (const token of opts.bearerTokens) {
    const trimmed = token.trim();
    if (trimmed) {
      bearerHashSet.add(hashTokenSha256(trimmed));
      importedCount += 1;
    }
  }

  // 3. Admin password hash (scrypt with random salt)
  let adminPasswordHash = existingAuth.admin_password_hash ?? null;
  let passwordUpdated = false;
  if (!opts.skipOAuth) {
    let password = opts.password;
    if (password === undefined && interactive) {
      const label = adminPasswordHash
        ? "Admin password for OAuth login (leave blank to keep existing): "
        : "Admin password for OAuth login (min 8 chars): ";
      const first = await promptPassword(label);
      if (first) {
        const confirm = await promptPassword("Confirm admin password: ");
        if (first !== confirm) {
          throw new Error("Passwords do not match.");
        }
        password = first;
      }
    }
    if (password !== undefined) {
      if (password.length < 8) {
        throw new Error("Admin password must be at least 8 characters long.");
      }
      adminPasswordHash = await hashPasswordScrypt(password);
      passwordUpdated = true;
    }
  }

  const authDoc = {
    version: 1,
    updated_at: new Date().toISOString(),
    admin_password_hash: adminPasswordHash,
    static_bearer_hashes: Array.from(bearerHashSet),
  };
  writeJsonUtf8NoBom(authPath, authDoc);

  // 4. Static OAuth 2.0 client (client_secret stored in plaintext inside secrets/ for self-inspection)
  let createdClient = null;
  if (!opts.skipOAuth) {
    let redirectUris = [...opts.redirectUris];
    let clientName = opts.clientName;

    if (interactive && redirectUris.length === 0 && (!existingClients.clients || existingClients.clients.length === 0)) {
      clientName = (clientName ?? (await promptLine("OAuth client name [Gemini Web]: "))) || "Gemini Web";
      const uriAns = await promptLine("Allowed OAuth redirect_uri (comma-separated, leave blank to skip): ");
      if (uriAns) {
        redirectUris = uriAns
          .split(",")
          .map((u) => u.trim())
          .filter(Boolean);
      }
    }

    if (redirectUris.length > 0 || opts.clientId || opts.clientSecret) {
      for (const uri of redirectUris) {
        try {
          const parsed = new URL(uri);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            throw new Error("must be http(s)");
          }
        } catch {
          throw new Error(`Invalid redirect_uri: ${uri}`);
        }
      }
      const client = {
        name: clientName || "Gemini Web",
        client_id: opts.clientId || `mcp_${randomToken(12)}`,
        client_secret: opts.clientSecret || `mcs_${randomToken(24)}`,
        redirect_uris: redirectUris,
        created_at: new Date().toISOString(),
      };
      const clients = Array.isArray(existingClients.clients) ? [...existingClients.clients] : [];
      const idx = clients.findIndex((c) => c.client_id === client.client_id);
      if (idx >= 0) {
        clients[idx] = client;
      } else {
        clients.push(client);
      }
      writeJsonUtf8NoBom(clientsPath, {
        version: 1,
        updated_at: new Date().toISOString(),
        clients,
      });
      createdClient = client;
    } else if (!fs.existsSync(clientsPath)) {
      writeJsonUtf8NoBom(clientsPath, {
        version: 1,
        updated_at: new Date().toISOString(),
        clients: [],
      });
    }
  }

  // Ensure isolated runtime directories exist.
  fs.mkdirSync(path.join(rootDir, "data", "logs"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "temp"), { recursive: true });

  process.stdout.write(`Configuration initialized in ${rootDir}:\n`);
  process.stdout.write(`  - config/server.json (port=${port}, public_url=${publicUrl || "(unset)"})\n`);
  process.stdout.write(
    `  - secrets/auth.json (password=${passwordUpdated ? "updated (scrypt)" : adminPasswordHash ? "kept" : "unset"}, static_bearer_hashes=${bearerHashSet.size}, newly_imported=${importedCount})\n`,
  );
  if (createdClient) {
    process.stdout.write(`  - secrets/oauth-clients.json (saved client "${createdClient.name}")\n`);
    process.stdout.write(`      client_id    : ${createdClient.client_id}\n`);
    process.stdout.write(`      client_secret: ${createdClient.client_secret}\n`);
    process.stdout.write(`      redirect_uris: ${createdClient.redirect_uris.join(", ")}\n`);
  } else {
    process.stdout.write(`  - secrets/oauth-clients.json (unchanged)\n`);
  }

  return {
    configPath,
    authPath,
    clientsPath,
    createdClient,
  };
}

// Run when invoked directly from CLI.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runInitConfig(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[init-config] ${err?.message ?? String(err)}\n`);
    process.exit(1);
  });
}
