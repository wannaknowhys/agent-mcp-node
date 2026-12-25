// No registration, authorization code, token or tool call is sent to the public endpoint.
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { SERVER_NAME, SERVER_VERSION } from "../src/version.mjs";

async function request(base, route, status) {
  let response;
  try {
    response = await fetch(base + route, {
      redirect: "manual", signal: AbortSignal.timeout(7000), cache: "no-store",
      ...(route === "/mcp" ? {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
          protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "muse-check", version: "1" },
        } }),
      } : {}),
    });
  } catch (err) {
    throw new Error(route + " unreachable (" + (err.cause?.code ?? err.name) + ")");
  }
  if (response.status !== status) throw new Error(route + " expected HTTP " + status + ", got " + response.status);
  if (route === "/mcp") {
    await response.body?.cancel();
    return response.headers.get("www-authenticate") ?? "";
  }
  try { return await response.json(); }
  catch { throw new Error(route + " did not return JSON"); }
}

export async function checkMuse(base, issuer) {
  if (!issuer.startsWith("https://") || new URL(issuer).origin !== issuer) throw new Error("Invalid HTTPS public_url");
  const protectedPath = "/.well-known/oauth-protected-resource";
  const checks = [
    ["/healthz", 200, v => v?.status === "ok" && v.server === SERVER_NAME && v.version === SERVER_VERSION],
    ["/mcp", 401, h => h.includes('resource_metadata="' + issuer + protectedPath + '"')],
    ...[protectedPath, protectedPath + "/mcp"].map(p => [p, 200, v =>
      v?.resource === issuer + "/mcp" && v.authorization_servers?.includes(issuer)]),
    ["/.well-known/oauth-authorization-server", 200, v =>
      v?.issuer === issuer && v.registration_endpoint === issuer + "/register" &&
      v.authorization_endpoint === issuer + "/authorize" && v.token_endpoint === issuer + "/token" &&
      v.code_challenge_methods_supported?.includes("S256") && v.token_endpoint_auth_methods_supported?.includes("none")],
  ];
  let failures = 0;
  for (const [route, status, matches] of checks) {
    try {
      if (!matches(await request(base, route, status))) throw new Error(route + " returned unexpected metadata or version");
      console.log("OK", status, route);
    } catch (err) {
      failures++;
      console.error("FAIL", err.message);
    }
  }
  if (failures) throw new Error("Check proxy routing and Node version before connecting Muse.");
}

async function main() {
  const rootDir = fileURLToPath(new URL("../", import.meta.url));
  const config = loadConfig({ rootDir, env: {} });
  if (process.argv[2] === "--local") {
    await checkMuse("http://127.0.0.1:8766", config.public_url);
    console.log("LOCAL NODE OK. The listener is ready for frpc.");
    return;
  }
  if (process.argv[2] === "--public") {
    await checkMuse(config.public_url, config.public_url);
    console.log("PUBLIC ROUTES OK. Complete OAuth in Muse and call health.");
    return;
  }
  if (process.argv[2] !== "--preflight") throw new Error("Choose --preflight, --local or --public");
  const { initialize } = await import("./init-config.mjs");
  const result = initialize(config, { check: true });
  if (!config.require_pin || !result.pinned || config.host !== "127.0.0.1" || config.port !== 8766 ||
      config.work_dir === config.rootDir) throw new Error("Expected pinned, isolated local config.");
  console.log("Owner pinned. Registered clients:", result.clients);
  // Exercise the real HTTP routes on a temporary port with an empty, in-memory database.
  const { AuthStore } = await import("../src/auth/store.mjs");
  const { createHttpServer } = await import("../src/http/server.mjs");
  const authStore = new AuthStore({ database: ":memory:", owner: {
    issuer: config.public_url, email: "fixture@example.test", clientId: "fixture.apps.googleusercontent.com",
  } });
  // A temporary preflight must never open or recover the live collaboration board.
  const server = createHttpServer({ config: { ...config, collaboration: false }, authStore, audit: { log() {} }, controllerManager: null });
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    await checkMuse("http://127.0.0.1:" + server.address().port, config.public_url);
    console.log("PREFLIGHT OK. Temporary listener closed after this check. No MCP SDK or live Google call tested.");
  } finally {
    await new Promise(resolve => server.close(resolve));
    authStore.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error("STOP:", e.message); process.exitCode = 1; });
}
