import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHttpServer } from "../src/http/server.mjs";
import { AuthStore, sanitizeClientName } from "../src/auth/store.mjs";
import {
  loadOwner, loadOwnerMetadata, digest, CALLBACK, GoogleLogin,
  JWKS_STALE_GRACE_MS, JWKS_MAX_MAX_AGE_MS, JWKS_MIN_MAX_AGE_MS,
} from "../src/auth/owner.mjs";
import { runManage, parseManageArgs } from "../src/auth/manage.mjs";
import { fixture, signed, jwk, owner, issuer, muse, gemini, begin, tokens, post } from "./owner-fixture.mjs";

const MANAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/auth/manage.mjs");

async function start(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-lifecycle-"));
  const database = path.join(root, "state.sqlite");
  const { config, authStore: store } = fixture(root, root, { database });
  const events = [];
  const server = createHttpServer({ config, authStore: store, audit: { log: e => events.push(e) } });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, base, database, events };
}

function memoryStore(t) {
  const store = new AuthStore({ owner, database: ":memory:" });
  t.after(() => store.close());
  return store;
}

function registerClient(store, name, redirect = muse) {
  const result = store.register({
    redirect_uris: [redirect], token_endpoint_auth_method: "none", client_name: name,
  });
  assert.ok(result.client_id, JSON.stringify(result));
  return result;
}

// Issue a pair through the real code-exchange path with a synthetic code.
function grantPair(store, clientId, redirect = muse) {
  const verifier = "v".repeat(48);
  const code = "amcp-code-test-" + Math.random().toString(36).slice(2);
  store.codes.set(digest(code), {
    clientId, redirect, challenge: digest(verifier, "base64url"), expires: Date.now() + 60_000,
  });
  const pair = store.exchange(clientId, new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier,
  }));
  assert.ok(pair?.access_token);
  return pair;
}

function refresh(store, clientId, refreshToken) {
  return store.exchangeDetailed(clientId, new URLSearchParams({
    grant_type: "refresh_token", refresh_token: refreshToken,
  }));
}

test("client_name is sanitized, persisted, listed as self-reported, and shown escaped on consent", async t => {
  const { base, store } = await start(t);
  assert.equal(sanitizeClientName("  a\u0001b\u007f c  "), "a b c");
  assert.equal(sanitizeClientName(""), null);
  assert.equal(sanitizeClientName(42), null);
  assert.equal(sanitizeClientName("x".repeat(200)).length, 120);

  const response = await fetch(base + "/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [gemini], token_endpoint_auth_method: "client_secret_post",
      client_name: "Gemini <script>alert(1)</script>",
    }),
  });
  assert.equal(response.status, 201);
  const client = await response.json();
  assert.equal(client.client_name, "Gemini <script>alert(1)</script>");

  const listed = store.listClients().find(c => c.clientId === client.client_id);
  assert.equal(listed.clientName, "Gemini <script>alert(1)</script>");
  assert.equal(listed.clientNameSelfReported, true);
  assert.equal(listed.method, "client_secret_post");
  assert.ok(listed.createdAt);
  assert.equal(listed.lastUsedAt, null);
  assert.equal(listed.familyCount, 0);
  const listingJson = JSON.stringify(store.listClients());
  assert.equal(listingJson.includes(client.client_secret), false);
  assert.equal(listingJson.includes(digest(client.client_secret)), false);

  // Consent page shows the self-reported name (escaped, labelled unverified)
  // plus the registration id, next to the exact callback.
  const verifier = "v".repeat(48);
  const startParams = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: gemini,
    code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256",
    resource: issuer + "/mcp", state: "s", scope: "mcp",
  });
  const auth = await fetch(base + "/authorize?" + startParams, { redirect: "manual" });
  assert.equal(auth.status, 302);
  const google = new URL(auth.headers.get("location"));
  const headers = { Cookie: auth.headers.get("set-cookie").split(";")[0] };
  const callback = await fetch(base + CALLBACK + "?state=" + google.searchParams.get("state") + "&code=ok",
    { headers, redirect: "manual" });
  assert.equal(callback.status, 303);
  const review = await fetch(base + "/oauth/review", { headers, redirect: "manual" });
  assert.equal(review.status, 200);
  const html = await review.text();
  assert.match(html, /自报名称（未经验证）/);
  assert.ok(html.includes("Gemini &lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.ok(html.includes(client.client_id));
  assert.ok(html.includes(gemini));
});

test("revoking one family or one client does not kick other clients", t => {
  const store = memoryStore(t);
  const a = registerClient(store, "Client A");
  const b = registerClient(store, "Client B");
  const a1 = grantPair(store, a.client_id);
  const a2 = grantPair(store, a.client_id);
  const b1 = grantPair(store, b.client_id);
  const familyA1 = store.verifyBearer(a1.access_token).family;
  const familyA2 = store.verifyBearer(a2.access_token).family;
  assert.notEqual(familyA1, familyA2);

  const listed = store.listClients();
  assert.equal(listed.find(c => c.clientId === a.client_id).activeFamilyCount, 2);
  assert.ok(listed.find(c => c.clientId === a.client_id).lastUsedAt);

  assert.deepEqual(store.revokeFamily("no-such-family"), { revoked: false, familyId: "no-such-family" });
  const revokedFamily = store.revokeFamily(familyA1);
  assert.equal(revokedFamily.revoked, true);
  assert.equal(revokedFamily.clientId, a.client_id);
  assert.equal(store.verifyBearer(a1.access_token), null);
  assert.ok(store.verifyBearer(a2.access_token), "sibling family survives");
  assert.ok(store.verifyBearer(b1.access_token), "other client survives");
  assert.ok(refresh(store, a.client_id, a2.refresh_token).pair, "sibling family can still refresh");

  const revokedClient = store.revokeClient(a.client_id);
  assert.equal(revokedClient.revoked, true);
  assert.equal(revokedClient.familiesRevoked, 1);
  assert.equal(store.verifyBearer(a2.access_token), null);
  assert.equal(store.authenticate(new URLSearchParams({ client_id: a.client_id })), null);
  assert.ok(store.verifyBearer(b1.access_token), "other client still survives client revocation");
  assert.equal(store.revokeClient(a.client_id).revoked, false);
  assert.deepEqual(store.listClients().map(c => c.clientId), [b.client_id]);
});

test("revocation from a second store instance takes effect in the first without restart", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-revoke-xproc-"));
  const database = path.join(root, "state.sqlite");
  const server = new AuthStore({ owner, database });
  const manager = new AuthStore({ owner, database, requireInitialized: true });
  t.after(() => {
    server.close(); manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const client = registerClient(server, "Cross process");
  const pair = grantPair(server, client.client_id);
  assert.ok(server.verifyBearer(pair.access_token));
  assert.equal(manager.revokeClient(client.client_id).revoked, true);
  assert.equal(server.verifyBearer(pair.access_token), null);
  assert.equal(refresh(server, client.client_id, pair.refresh_token).pair, null);
});

test("a client revoked after the Google callback cannot reach consent", async t => {
  const { base, store } = await start(t);
  const login = await begin(base);
  assert.equal((await login.callback()).status, 303);
  assert.equal(store.revokeClient(login.client.client_id).revoked, true);
  const review = await fetch(base + "/oauth/review", { headers: login.headers, redirect: "manual" });
  assert.equal(review.status, 403);
  assert.equal(store.codes.size, 0);
});

test("orphan cleanup removes only no-session registrations past retention", t => {
  const store = memoryStore(t);
  const at = Math.floor(Date.now() / 1000);
  const unusedOld = registerClient(store, "unused old");
  const usedOrphanOld = registerClient(store, "used orphan old");
  const usedOrphanRecent = registerClient(store, "used orphan recent");
  const liveOld = registerClient(store, "live old");
  const orphanPair = grantPair(store, usedOrphanOld.client_id);
  grantPair(store, usedOrphanRecent.client_id);
  const livePair = grantPair(store, liveOld.client_id);
  // Turn the two used orphans into no-session registrations.
  store.revokeFamily(store.verifyBearer(orphanPair.access_token).family);
  const recentFamily = store.listClients()
    .find(c => c.clientId === usedOrphanRecent.client_id).families[0].familyId;
  store.revokeFamily(recentFamily);
  store.db.prepare("UPDATE clients SET created=? WHERE id=?").run(at - 2 * 86400, unusedOld.client_id);
  store.db.prepare("UPDATE client_lifecycle SET last_used=? WHERE client=?").run(at - 40 * 86400, usedOrphanOld.client_id);
  store.db.prepare("UPDATE client_lifecycle SET last_used=? WHERE client=?").run(at - 40 * 86400, liveOld.client_id);

  const dry = store.cleanupOrphanClients({ dryRun: true });
  assert.deepEqual(new Set(dry.removedClientIds), new Set([unusedOld.client_id, usedOrphanOld.client_id]));
  assert.equal(dry.removed, 0);
  assert.equal(store.listClients().length, 4, "dry run removes nothing");

  const done = store.cleanupOrphanClients({});
  assert.deepEqual(new Set(done.removedClientIds), new Set([unusedOld.client_id, usedOrphanOld.client_id]));
  assert.ok(store.verifyBearer(livePair.access_token), "live family is never cleanup material");
  assert.deepEqual(
    new Set(store.listClients().map(c => c.clientId)),
    new Set([usedOrphanRecent.client_id, liveOld.client_id]),
    "recent no-session registration is retained by default");

  const immediate = store.cleanupOrphanClients({ olderThanSeconds: 0 });
  assert.deepEqual(immediate.removedClientIds, [usedOrphanRecent.client_id]);
  assert.ok(store.verifyBearer(livePair.access_token));
  assert.throws(() => store.cleanupOrphanClients({ olderThanSeconds: -1 }));
});

test("register opportunistically cleans expired families and stale orphans", t => {
  const store = memoryStore(t);
  const at = Math.floor(Date.now() / 1000);
  const stale = registerClient(store, "stale");
  const pair = grantPair(store, stale.client_id);
  store.db.prepare("UPDATE families SET deadline=? WHERE client=?").run(at - 1, stale.client_id);
  store.db.prepare("UPDATE client_lifecycle SET last_used=? WHERE client=?").run(at - 40 * 86400, stale.client_id);
  assert.equal(store.verifyBearer(pair.access_token), null);
  registerClient(store, "newcomer");
  assert.equal(store.client(stale.client_id), null);
});

test("legacy database without lifecycle columns migrates in place and keeps working", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-legacy-"));
  const database = path.join(root, "state.sqlite");
  const at = Math.floor(Date.now() / 1000);
  const binding = digest(JSON.stringify([issuer + "/mcp", owner.clientId, owner.email]).replaceAll(",", ", "));
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, pin TEXT);
    CREATE TABLE clients (id TEXT PRIMARY KEY, method TEXT NOT NULL, secret TEXT NOT NULL,
      redirects TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL);
    CREATE TABLE families (id TEXT PRIMARY KEY, client TEXT REFERENCES clients(id) ON DELETE CASCADE,
      deadline INTEGER NOT NULL);
    CREATE TABLE tokens (hash TEXT PRIMARY KEY, family TEXT REFERENCES families(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  db.prepare("INSERT INTO owner VALUES(1,?,?)").run(binding, digest("owner-sub"));
  db.prepare("INSERT INTO clients VALUES(?,?,?,?,?,1)")
    .run("amcp-client-legacy", "none", "", JSON.stringify([muse]), at - 86400);
  db.prepare("INSERT INTO families VALUES(?,?,?)").run("legacy-family", "amcp-client-legacy", at + 86400);
  db.prepare("INSERT INTO tokens VALUES(?,?,?,?)")
    .run(digest("amcp-access-legacy"), "legacy-family", "access", at + 600);
  db.prepare("INSERT INTO tokens VALUES(?,?,?,?)")
    .run(digest("amcp-refresh-legacy"), "legacy-family", "refresh", at + 86400);
  db.close();

  const store = new AuthStore({ owner, database, requireInitialized: true, requirePin: true });
  assert.equal(store.verifyBearer("amcp-access-legacy").clientId, "amcp-client-legacy");
  const listed = store.listClients()[0];
  assert.equal(listed.clientName, null, "legacy registration has no recorded name");
  assert.equal(listed.families[0].createdAt, null);
  assert.equal(listed.activeFamilyCount, 1);
  const rotated = refresh(store, "amcp-client-legacy", "amcp-refresh-legacy");
  assert.ok(rotated.pair, "legacy refresh still rotates after migration");
  assert.ok(store.listClients()[0].lastUsedAt);
  // Reopening is idempotent.
  const reopened = new AuthStore({ owner, database, requireInitialized: true });
  t.after(() => {
    reopened.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.ok(reopened.verifyBearer(rotated.pair.access_token));
});

test("spent refresh retry revokes the family; cross-client, access and unknown tokens do not", t => {
  const store = memoryStore(t);
  const a = registerClient(store, "A");
  const b = registerClient(store, "B");
  const other = grantPair(store, b.client_id);

  // Sequential retry after a lost response: indistinguishable from replay,
  // so the family is revoked and recovery is a fresh authorization.
  const first = grantPair(store, a.client_id);
  const rotated = refresh(store, a.client_id, first.refresh_token);
  assert.equal(rotated.outcome, "refresh_rotated");
  assert.ok(store.verifyBearer(rotated.pair.access_token));
  const spent = store.listClients().find(c => c.clientId === a.client_id).families[0];
  assert.equal(spent.spentRefreshTokens, 1);
  const retry = refresh(store, a.client_id, first.refresh_token);
  assert.equal(retry.pair, null);
  assert.equal(retry.outcome, "refresh_replay_family_revoked");
  assert.equal(store.verifyBearer(rotated.pair.access_token), null);
  assert.equal(refresh(store, a.client_id, rotated.pair.refresh_token).pair, null);
  assert.ok(store.verifyBearer(other.access_token), "other client unaffected by replay revocation");
  // Recovery: a fresh grant for the same registration works immediately.
  assert.ok(grantPair(store, a.client_id).access_token);

  // A spent token replayed under a different client must not kill the family.
  const second = grantPair(store, a.client_id);
  const secondRotated = refresh(store, a.client_id, second.refresh_token).pair;
  assert.equal(refresh(store, b.client_id, second.refresh_token).outcome, "invalid_grant");
  assert.ok(store.verifyBearer(secondRotated.access_token));
  // Access token or unknown token presented as refresh: reject attempt only.
  assert.equal(refresh(store, a.client_id, secondRotated.access_token).pair, null);
  assert.equal(refresh(store, a.client_id, "amcp-refresh-unknown").pair, null);
  assert.ok(store.verifyBearer(secondRotated.access_token));
  assert.ok(refresh(store, a.client_id, secondRotated.refresh_token).pair);
});

test("refresh replay over HTTP is invalid_grant with a constant audit outcome and no token leakage", async t => {
  const { base, store, events } = await start(t);
  const pair = await tokens(base);
  const renew = token => post(base + "/token", {
    ...pair.auth, grant_type: "refresh_token", refresh_token: token,
  });
  const rotated = await (await renew(pair.refresh_token)).json();
  assert.ok(store.verifyBearer(rotated.access_token));
  const replay = await renew(pair.refresh_token);
  assert.equal(replay.status, 400);
  assert.deepEqual(await replay.json(), { error: "invalid_grant" });
  assert.equal(store.verifyBearer(rotated.access_token), null);
  assert.ok(events.some(e => e.event === "oauth" && e.path === "/token" &&
    e.outcome === "refresh_replay_family_revoked"));
  const auditJson = JSON.stringify(events);
  for (const token of [pair.access_token, pair.refresh_token, rotated.access_token, rotated.refresh_token]) {
    assert.equal(auditJson.includes(token), false);
  }
});

test("JWKS fetch failure uses a kid-matching cached key only within the stale grace", async t => {
  let nowMs = Date.now();
  const google = new GoogleLogin(owner, { now: () => nowMs });
  let fetches = 0;
  let failing = false;
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    if (failing) throw new Error("network down");
    return Response.json({ keys: [jwk] });
  });
  assert.equal(await google.verifyIdToken(signed("nonce"), "nonce"), "owner-sub");
  assert.equal(fetches, 1);

  // Past fresh expiry, inside stale grace: fetch fails, cached key still works.
  failing = true;
  nowMs = google.expires + 60_000;
  assert.equal(await google.verifyIdToken(signed("nonce"), "nonce"), "owner-sub");
  assert.equal(fetches, 2);
  // Throttled: no new fetch, stale key still served inside grace.
  assert.equal(await google.verifyIdToken(signed("nonce"), "nonce"), "owner-sub");
  assert.equal(fetches, 2);
  // Claim checks are not relaxed by the stale fallback.
  await assert.rejects(google.verifyIdToken(signed("nonce", { exp: 1 }), "nonce"));
  await assert.rejects(google.verifyIdToken(signed("nonce", { email: "other@example.test" }), "nonce"));

  // Beyond the grace window the expired cache is never trusted.
  nowMs = google.expires + JWKS_STALE_GRACE_MS + 1;
  await assert.rejects(google.verifyIdToken(signed("nonce"), "nonce"));
});

test("JWKS unknown kid, malformed payload and key replacement fail closed", async t => {
  let nowMs = Date.now();
  const google = new GoogleLogin(owner, { now: () => nowMs });
  let payload = { keys: [jwk] };
  let failing = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (failing) throw new Error("network down");
    return Response.json(payload);
  });
  await google.key("fixture");

  // Unknown kid with a failing fetch: no fallback to a different key.
  failing = true;
  nowMs += 20_000;
  await assert.rejects(google.key("unknown-kid"));

  // Malformed payload does not evict the cache inside the grace window...
  failing = false;
  payload = { keys: "not-an-array" };
  nowMs = google.expires + 60_000;
  assert.ok(await google.key("fixture"));
  // ...but past the grace window it fails closed.
  nowMs = google.expires + JWKS_STALE_GRACE_MS + 20_000;
  await assert.rejects(google.key("fixture"));

  // A successful fetch replaces the set: a key Google stops publishing is
  // rejected even though it was cached before (revocation takes effect).
  payload = { keys: [{ ...jwk, kid: "rotated" }] };
  nowMs += 20_000;
  await assert.rejects(google.key("fixture"), /Unknown signing key/);
  assert.ok(await google.key("rotated"));
});

test("JWKS Cache-Control max-age is honoured within clamps", async t => {
  let nowMs = Date.now();
  const google = new GoogleLogin(owner, { now: () => nowMs });
  let cacheControl = "public, max-age=999999";
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ keys: [jwk] }), {
    headers: { "content-type": "application/json", "cache-control": cacheControl },
  }));
  await google.key("fixture");
  assert.equal(google.expires, nowMs + JWKS_MAX_MAX_AGE_MS);

  cacheControl = "public, max-age=1";
  nowMs = google.expires + 1;
  await google.key("fixture");
  assert.equal(google.expires, nowMs + JWKS_MIN_MAX_AGE_MS);

  cacheControl = "no-store";
  nowMs = google.expires + 1;
  await google.key("fixture");
  assert.equal(google.expires, nowMs + 300_000, "missing max-age keeps the 5 minute default");
});

test("owner secret source is explicit: DPAPI authoritative, plaintext warned, metadata never decrypts", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-secret-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownerFile = path.join(root, "owner.json");
  const write = web => fs.writeFileSync(ownerFile, JSON.stringify({
    owner_email: owner.email,
    web: { client_id: owner.clientId, redirect_uris: [issuer + CALLBACK], ...web },
  }));

  write({ client_secret: "synthetic-plaintext" });
  const warnings = [];
  const loaded = loadOwner({ ownerFile, public_url: issuer }, { warn: m => warnings.push(m) });
  assert.equal(loaded.secretSource, "plaintext");
  assert.equal(loaded.secret, "synthetic-plaintext");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /plaintext/);
  assert.equal(warnings[0].includes("synthetic-plaintext"), false);

  // DPAPI present: metadata reports it without decrypting, and a broken DPAPI
  // blob never downgrades to the plaintext value sitting next to it.
  write({ client_secret_dpapi: Buffer.from("not-a-dpapi-blob").toString("base64"),
    client_secret: "synthetic-plaintext" });
  const meta = loadOwnerMetadata({ ownerFile, public_url: issuer });
  assert.equal(meta.secretSource, "dpapi");
  assert.equal(meta.hasPlaintextSecret, true);
  assert.equal(JSON.stringify(meta).includes("synthetic-plaintext"), false);
  assert.throws(() => loadOwner({ ownerFile, public_url: issuer }, { warn: () => {} }));

  write({});
  assert.throws(() => loadOwnerMetadata({ ownerFile, public_url: issuer }));
});

test("manage CLI lists, revokes and cleans up against a synthetic database", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-manage-"));
  const database = path.join(root, "state.sqlite");
  const ownerFile = path.join(root, "owner.json");
  fs.writeFileSync(ownerFile, JSON.stringify({
    owner_email: owner.email,
    web: { client_id: owner.clientId, client_secret: "synthetic", redirect_uris: [issuer + CALLBACK] },
  }));
  const store = new AuthStore({ owner, database });
  const keep = registerClient(store, "Keep Me");
  const drop = registerClient(store, "Drop Me");
  const keepPair = grantPair(store, keep.client_id);
  const dropPair = grantPair(store, drop.client_id);
  store.close();

  const run = (...args) => execFileSync(process.execPath,
    [MANAGE, ...args, "--database", database, "--owner-file", ownerFile, "--public-url", issuer],
    { encoding: "utf8", env: { ...process.env, DANGEROUS_CONFIRM: "false", DANGEROUS_CONFIRM_POPUP: "false" } });

  const status = JSON.parse(run("status", "--json"));
  assert.equal(status.clients, 2);
  assert.equal(status.activeFamilies, 2);
  assert.equal(status.secretSource, "plaintext");

  const listed = JSON.parse(run("list", "--json"));
  assert.deepEqual(listed.clients.map(c => c.clientName).sort(), ["Drop Me", "Keep Me"]);
  assert.equal(JSON.stringify(listed).includes("synthetic"), false);

  const revoked = JSON.parse(run("revoke-client", drop.client_id, "--json"));
  assert.equal(revoked.revoked, true);
  const cleanup = JSON.parse(run("cleanup", "--dry-run", "--older-than-days", "0", "--json"));
  assert.deepEqual(cleanup.removedClientIds, [], "live family client is not an orphan");

  const reopened = new AuthStore({ owner, database, requireInitialized: true });
  t.after(() => {
    reopened.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(reopened.verifyBearer(dropPair.access_token), null);
  assert.ok(reopened.verifyBearer(keepPair.access_token));

  assert.throws(() => parseManageArgs(["revoke-client"]));
  assert.throws(() => parseManageArgs(["bogus"]));
  assert.throws(() => parseManageArgs(["cleanup", "--older-than-days", "-1"]));
  const lines = [];
  const result = runManage(["list"], { store: reopened, out: text => lines.push(text) });
  assert.equal(result.clients.length, 1);
  assert.match(lines[0], /Keep Me/);
  assert.match(lines[0], /self-reported, unverified/);
});
