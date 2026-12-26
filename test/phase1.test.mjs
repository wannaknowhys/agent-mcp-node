import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { checkDenial } from "../scripts/check-consent.mjs";
import { trialConfig, sameMachinePeer } from "../src/http/trial.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { loadOwner, digest, CALLBACK, GoogleLogin } from "../src/auth/owner.mjs";
import { TransferStore } from "../src/tools/transfer.mjs";
import { Workspace } from "../src/tools/workspace.mjs";
import { fixture, signed, jwk, owner, issuer, chat, muse, gemini, register, post, begin, consentPage, codeGrant, tokens } from "./owner-fixture.mjs";

async function start(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-test-"));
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

test("requires exact HTTPS owner callback, verifies binding before importing Python clients, ignores grants", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownerFile = path.join(root, "owner.json");
  assert.throws(() => loadOwner({ ownerFile, public_url: issuer }));
  fs.writeFileSync(ownerFile, JSON.stringify({ owner_email: owner.email, web: {
    client_id: owner.clientId, client_secret: owner.secret, redirect_uris: [issuer + CALLBACK],
  } }));
  const warnings = [];
  const loaded = loadOwner({ ownerFile, public_url: issuer }, { warn: m => warnings.push(m) });
  assert.equal(loaded.email, owner.email);
  assert.equal(loaded.secretSource, "plaintext", "plaintext secret compat is explicit, not silent");
  assert.equal(warnings.length, 1);
  for (const public_url of ["", "http://example.test", issuer + "/mcp", "https://wrong.example.test"]) {
    assert.throws(() => loadOwner({ ownerFile, public_url }));
  }
  const seed = { owner: { binding: digest(JSON.stringify([issuer + "/mcp", owner.clientId, owner.email]).replaceAll(",", ", ")),
    subject: "owner-sub" }, clients: {
    "amcp-client-a": { redirect_uris: [gemini], secret_hash: digest("secret") },
    "amcp-client-b": { redirect_uris: [muse], method: "none", secret_hash: "" },
  }, access: { legacy: {} }, refresh: { old: {} } };
  const args = { owner, seed, database: ":memory:", requirePin: true };
  assert.throws(() => new AuthStore({ ...args, owner: { ...owner, email: "other@example.test" } }));
  assert.throws(() => new AuthStore({ ...args, seed: undefined }));
  const store = new AuthStore(args);
  t.after(() => store.close());
  assert.equal(store.pin("wrong"), false);
  assert.equal(store.authenticate(new URLSearchParams({ client_id: "amcp-client-a" })), null);
  assert.equal(store.authenticate(new URLSearchParams({ client_id: "amcp-client-a", client_secret: "secret" })), "amcp-client-a");
  assert.equal(store.authenticate(new URLSearchParams({ client_id: "amcp-client-b" })), "amcp-client-b");
  assert.equal(store.db.prepare("SELECT count(*) n FROM tokens").get().n, 0);
});

test("OAuth discovery and DCR allow only registered callback patterns and S256", async t => {
  const { base } = await start(t);
  const info = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
  assert.equal(info.registration_endpoint, issuer + "/register");
  assert.deepEqual(info.code_challenge_methods_supported, ["S256"]);
  const resource = await (await fetch(base + "/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(resource.resource, issuer + "/mcp");
  for (const uri of ["https://unknown.invalid/cb", muse + "?other=1", chat + "#test", gemini + "/other", 2]) {
    assert.equal((await register(base, uri)).status, 400);
  }
  assert.equal((await register(base, chat, "password")).status, 400);
  const { client, start: q } = await begin(base);
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.equal(client.client_secret, undefined);
  for (const [field, value] of [["redirect_uri", chat], ["resource", issuer], ["code_challenge_method", "plain"],
    ["scope", "other"], ["code_challenge", "short"]]) {
    const p = new URLSearchParams(q);
    p.set(field, value);
    assert.equal((await fetch(base + "/authorize?" + p, { redirect: "manual" })).status, 400);
  }
});

test("Google signature, claims, email and pinned subject are required", async t => {
  const { store, base } = await start(t);
  const verify = token => store.google.verifyIdToken(token, "nonce");
  const jwt = signed("nonce");
  assert.equal(await verify(jwt), "owner-sub");
  for (const bad of [{ aud: "other" }, { email_verified: false }, { email: "other@example.test" },
    { sub: "" }, { iat: 9999999999 }, { exp: 1 }, { iss: "other" }, { nonce: "wrong" }, { azp: "other" }]) {
    await assert.rejects(verify(signed("nonce", bad)));
  }
  await assert.rejects(verify(signed("nonce", {}, { alg: "none" })));
  await assert.rejects(verify(jwt.slice(0, -8) + "abcdefgh"));
  assert.equal((await (await begin(base)).callback("wrong")).status, 403);
  await tokens(base);
  assert.equal((await (await begin(base)).callback("changed")).status, 403);
});

test("consent binds browser, state, CSRF, exact origin, expiry and explicit approval", async t => {
  const { base, store } = await start(t);
  const login = await begin(base);
  assert.equal((await login.callback("ok", {})).status, 403);
  const form = await consentPage(login);
  assert.equal((await login.callback()).status, 403);
  const submit = (data, origin = issuer) => post(base + "/oauth/consent", data, { ...login.headers, Origin: origin });
  assert.equal((await submit(form, "https://gemini.google.com")).status, 403);
  assert.equal((await submit({ ...form, csrf: "x" })).status, 403);
  const deny = await submit({ ...form, decision: "deny" });
  assert.equal(deny.status, 200);
  const back = await fetch(base + "/oauth/continue", { headers: login.headers, redirect: "manual" });
  const location = new URL(back.headers.get("location"));
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.has("code"), false);
  assert.equal(store.codes.size, 0);
  assert.equal((await submit(form)).status, 403);
  const other = await begin(base);
  for (const entry of store.pending.values()) entry.expires = 1;
  assert.equal((await other.callback()).status, 403);
});

test("Muse, Gemini and ChatGPT callbacks, exact token methods, PKCE and one-time codes", async t => {
  const { base, store, events } = await start(t);
  for (const [uri, method] of [[muse, "none"], [gemini, "client_secret_post"], [chat, "client_secret_basic"]]) {
    const grant = await codeGrant(base, uri, method);
    const bad = await post(base + "/token", { ...grant.data, client_secret: "wrong" }, grant.headers);
    assert.equal(bad.status, 401);
    assert.equal((await post(base + "/token", { ...grant.data, resource: issuer }, grant.headers)).status, 400);
    const answer = await post(base + "/token", grant.data, grant.headers);
    assert.equal(answer.status, 200);
    const pair = await answer.json();
    assert.equal(pair.expires_in, 900);
    assert.equal(store.verifyBearer(pair.access_token).clientId, grant.client.client_id);
    assert.equal(store.verifyBearer(pair.refresh_token), null);
    assert.equal((await post(base + "/token", grant.data, grant.headers)).status, 400);
    for (const value of [pair.access_token, pair.refresh_token, grant.data.code, grant.client.client_secret].filter(Boolean)) {
      assert.equal(JSON.stringify(events).includes(value), false);
    }
  }
  const grant = await codeGrant(base);
  assert.equal((await post(base + "/token", { ...grant.data, code_verifier: "x".repeat(48) })).status, 400);
});

test("rotation survives reopening, does not extend 30 days, reuse revokes just one family and transfer", async t => {
  const { base, store, database, root } = await start(t);
  const first = await tokens(base);
  const other = await tokens(base);
  const family = store.verifyBearer(first.access_token).family;
  const transfers = new TransferStore(new Workspace(root, false), path.join(root, "stage"));
  t.after(() => transfers.close());
  fs.writeFileSync(path.join(root, "test.txt"), "ok");
  const grant = await transfers.issue("download", [{ path: "test.txt" }], family);
  const access = token => transfers._authenticate({ headers: { authorization: "Bearer " + token } }, grant.transfer_id, store);
  assert.ok(access(grant.bearer));
  assert.equal(access(other.access_token), null);
  assert.equal(access("old-static"), null);
  const refresh = { ...first.auth, grant_type: "refresh_token", refresh_token: first.refresh_token };
  const deadline = Math.floor(Date.now() / 1000) + 65;
  store.db.prepare("UPDATE families SET deadline=? WHERE id=?").run(deadline, family);
  assert.equal((await post(base + "/token", { ...refresh, ...other.auth })).status, 400);
  const next = await (await post(base + "/token", refresh)).json();
  assert.notEqual(next.refresh_token, first.refresh_token);
  assert.ok(next.expires_in > 0 && next.expires_in <= 65);
  assert.ok(access(next.access_token));
  const reopened = new AuthStore({ database, owner, requireInitialized: true, requirePin: true });
  try {
    assert.ok(reopened.verifyBearer(next.access_token));
    assert.equal(reopened.exchange(first.client.client_id, new URLSearchParams(refresh)), null);
  } finally { reopened.close(); }
  assert.equal(store.verifyBearer(first.access_token), null);
  assert.equal(store.verifyBearer(next.access_token), null);
  assert.equal(access(grant.bearer), null);
  assert.equal((await post(base + "/token", { ...refresh, refresh_token: next.refresh_token })).status, 400);
  assert.ok(store.verifyBearer(other.access_token));
  for (const token of [first.access_token, first.refresh_token, next.refresh_token]) assert.ok(!fs.readFileSync(database).includes(token));
});

test("concurrent refresh attempts fail closed on replay", async t => {
  const { base, store } = await start(t);
  const pair = await tokens(base);
  const renew = () => post(base + "/token", { ...pair.auth, grant_type: "refresh_token", refresh_token: pair.refresh_token });
  const both = await Promise.all([renew(), renew()]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 400]);
  assert.equal(store.verifyBearer((await both.find(r => r.ok).json()).access_token), null);
});

test("legacy fixed tokens and password login cannot be used through loopback or a proxy", async t => {
  const { base } = await start(t);
  for (const extra of [{}, { "X-Forwarded-For": "127.0.0.1", "X-Forwarded-Proto": "https" }]) {
    const response = await fetch(base + "/mcp", { headers: { Authorization: "Bearer legacy-token", ...extra } });
    assert.equal(response.status, 401);
    assert.ok(response.headers.get("www-authenticate").includes(issuer));
  }
  assert.equal((await post(base + "/authorize", { password: "legacy" })).status, 405);
  assert.equal((await fetch(base + "/mcp", { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
});

test("Google exchange uses fixed endpoints, binds PKCE, and shares concurrent JWKS fetches", async t => {
  const google = new GoogleLogin(owner);
  let requests = 0;
  const login = { nonce: "test-nonce", verifier: "v".repeat(43) };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.redirect, "error");
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(opts.method, "POST");
      assert.equal(opts.body.get("code_verifier"), login.verifier);
      assert.equal(opts.body.get("redirect_uri"), issuer + CALLBACK);
      return Response.json({ id_token: signed(login.nonce) });
    }
    assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
    requests++;
    return Response.json({ keys: [jwk] });
  });
  const results = await Promise.all([google.exchange("one", login), google.exchange("two", login)]);
  assert.deepEqual(results, ["owner-sub", "owner-sub"]);
  assert.equal(requests, 1);
});

test("registration throttling ignores untrusted forwarded addresses", async t => {
  const { base } = await start(t);
  const req = n => fetch(base + "/register", { method: "POST", headers: {
    "Content-Type": "application/json", "X-Forwarded-For": "192.0.2." + n,
  }, body: JSON.stringify({ redirect_uris: [muse] }) });
  let response;
  for (let i = 0; i < 42; i++) {
    response = await req(i);
    if (response.status === 429) break;
    assert.equal(response.status, 201);
  }
  assert.equal(response.status, 429);
  assert.ok(response.headers.has("retry-after"));
});

test("existing endpoint trial requires pinned configuration, local NIC and same-host TCP source", () => {
  const base = { require_pin: true, host: "127.0.0.1", port: 8766, allow_outside_root: false,
    rootDir: "/app", work_dir: "/work" };
  const address = "192.168.1.2";
  const interfaces = { ethernet: [{ address, internal: false }] };
  const trial = trialConfig(base, address, interfaces);
  assert.equal(trial.host, address);
  assert.equal(trial.port, 8765);
  assert.equal(trial.sameMachineOnly, true);
  assert.equal(base.host, "127.0.0.1");
  assert.equal(base.port, 8766);
  assert.ok(sameMachinePeer(address, trial.host));
  assert.ok(sameMachinePeer("127.0.0.1", trial.host));
  assert.equal(sameMachinePeer("192.168.1.3", trial.host), false);
  assert.throws(() => trialConfig(base, address, {}));
  assert.throws(() => trialConfig(base, "0.0.0.0", interfaces));
  assert.equal(trialConfig({...base, allow_outside_root: true}, address, interfaces).allow_outside_root, true);
  for (const change of [{require_pin: false}, {work_dir: "/app"}]) {
    assert.throws(() => trialConfig({...base, ...change}, address, interfaces));
  }
});

test("consent diagnostics distinguish request filtering and session errors without exposing credentials", async t => {
  const { base, events, store } = await start(t);
  const login = await begin(base);
  const form = await consentPage(login);
  const endpoint = base + "/oauth/consent?private=do-not-record";
  const submit = (value, headers) => post(endpoint, value, headers);
  const correct = { ...login.headers, Origin: issuer };
  const check = async (value, headers, expected) => {
    const r = await submit(value, headers);
    assert.equal(r.status, 403);
    await r.text();
    assert.equal(events.at(-2).event, "consent_received");
    const e = events.at(-1);
    assert.equal(e.reason ?? e.outcome, expected);
  };
  await check(form, { Origin: "https://other.invalid" }, "invalid_origin");
  await check(form, login.headers, "missing_origin");
  await check(form, { ...login.headers, Origin: "https://gemini.google.com" }, "origin_mismatch");
  await check({ decision: "deny" }, correct, "missing_csrf");
  await check(form, { Origin: issuer }, "browser_mismatch");
  await check({ ...form, csrf: "bogus" }, correct, "unknown_or_spent");
  store.pending.get("consent:" + form.csrf).expires = 1;
  await check(form, correct, "expired");
  const records = JSON.stringify(events);
  for (const secret of [login.headers.Cookie, form.csrf, "do-not-record", "other.invalid"]) {
    assert.equal(records.includes(secret), false);
  }
});

test("negative consent control requires no login and leaves pending browser approvals intact", async t => {
  const { base, store, events, root } = await start(t);
  const login = await begin(base);
  const approval = await consentPage(login);
  const file = path.join(root, "fixture.jsonl");
  fs.writeFileSync(file, "");
  const push = events.push.bind(events);
  events.push = event => {
    fs.appendFileSync(file, JSON.stringify(event) + "\n");
    return push(event);
  };
  assert.deepEqual(await checkDenial(base, issuer, file),
    { status: 403, format: "access_denied", audit: "missing_csrf" });
  assert.equal(store.codes.size, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM families").get().n, 0);
  assert.ok(store.pending.has("consent:" + approval.csrf));
});

test("Muse returns through a browser-bound GET after consent, with no credentials in the page", async t => {
  const { base, events, store } = await start(t);
  const login = await begin(base);
  const headers = { ...login.headers, Origin: issuer };
  const get = (route, h = login.headers) => fetch(base + route, { headers: h, redirect: "manual" });
  const submit = data => post(base + "/oauth/consent", data, headers);
  assert.equal((await get("/oauth/continue")).status, 403);
  const google = await login.callback();
  assert.equal(google.headers.get("location"), "/oauth/review");
  assert.equal((await get("/oauth/review", {})).status, 403);
  const review = await get("/oauth/review");
  assert.equal(review.status, 200);
  assert.equal(review.headers.get("referrer-policy"), "same-origin");
  const csrf = (await review.text()).match(/name="csrf" value="([^"]+)"/)[1];
  const form = { decision: "allow", csrf };
  const first = await submit(form);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("referrer-policy"), "same-origin");
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(first.headers.has("location"), false);
  const html = await first.text();
  assert.match(html, /content="0;url=\/oauth\/continue"/);
  assert.match(html, /href="\/oauth\/continue"/);
  for (const secret of [csrf, "caller-state", "amcp-code-", "agent.meta.ai", login.headers.Cookie]) {
    assert.equal(html.includes(secret), false);
  }
  assert.equal((await submit(form)).status, 200);
  assert.equal((await submit({ ...form, decision: "deny" })).status, 403);
  assert.equal((await get("/oauth/continue", {})).status, 403);
  assert.equal((await get("/oauth/continue?redirect_uri=https://other.invalid")).status, 403);
  assert.equal(store.codes.size, 0);
  const back = await get("/oauth/continue");
  assert.equal(back.status, 302);
  const location = new URL(back.headers.get("location"));
  assert.equal(location.origin + location.pathname, muse);
  assert.equal(location.searchParams.get("state"), "caller-state");
  assert.ok(location.searchParams.get("code"));
  assert.equal((await get("/oauth/continue")).status, 403);
  assert.equal((await submit(form)).status, 403);
  assert.equal(store.codes.size, 1);
  assert.ok(events.some(e => e.outcome === "duplicate_return_page"));
  assert.equal(JSON.stringify(events).includes(location.searchParams.get("code")), false);
});

test("expired Muse handoff cannot issue a code or be renewed by a second click", async t => {
  const { base, store } = await start(t);
  const login = await begin(base);
  const form = await consentPage(login);
  const submit = () => post(base + "/oauth/consent", form, { ...login.headers, Origin: issuer });
  assert.equal((await submit()).status, 200);
  for (const entry of store.pending.values()) entry.expires = Date.now() - 1;
  assert.equal((await submit()).status, 403);
  const back = await fetch(base + "/oauth/continue", { headers: login.headers, redirect: "manual" });
  assert.equal(back.status, 403);
  assert.equal(store.codes.size, 0);
});

test("Gemini returns through the same-origin handoff after consent, duplicate click redisplays it", async t => {
  const { base, events, store } = await start(t);
  const login = await begin(base, gemini, "client_secret_post");
  const headers = { ...login.headers, Origin: issuer };
  const get = (route, h = login.headers) => fetch(base + route, { headers: h, redirect: "manual" });
  const submit = data => post(base + "/oauth/consent", data, headers);
  const form = await consentPage(login);
  const first = await submit(form);
  assert.equal(first.status, 200);
  assert.equal(first.headers.has("location"), false);
  const html = await first.text();
  assert.match(html, /content="0;url=\/oauth\/continue"/);
  assert.match(html, /返回 Gemini/);
  for (const secret of [form.csrf, "caller-state", "amcp-code-", "googleusercontent.com", login.headers.Cookie]) {
    assert.equal(html.includes(secret), false);
  }
  // The reported failure: a second click used to hit a spent form with 403.
  const duplicate = await submit(form);
  assert.equal(duplicate.status, 200);
  assert.match(await duplicate.text(), /href="\/oauth\/continue"/);
  assert.equal((await submit({ ...form, decision: "deny" })).status, 403);
  assert.equal(store.codes.size, 0);
  const back = await get("/oauth/continue");
  assert.equal(back.status, 302);
  const location = new URL(back.headers.get("location"));
  assert.equal(location.origin + location.pathname, gemini);
  assert.equal(location.searchParams.get("iss"), issuer);
  assert.equal(location.searchParams.get("state"), "caller-state");
  assert.ok(location.searchParams.get("code"));
  assert.equal((await get("/oauth/continue")).status, 403);
  const answer = await post(base + "/token", {
    client_id: login.client.client_id, client_secret: login.client.client_secret,
    code: location.searchParams.get("code"), redirect_uri: gemini,
    grant_type: "authorization_code", code_verifier: login.verifier,
  });
  assert.equal(answer.status, 200);
  const pair = await answer.json();
  assert.equal(store.verifyBearer(pair.access_token).clientId, login.client.client_id);
  assert.ok(events.some(e => e.outcome === "duplicate_return_page"));
  assert.ok(events.some(e => e.outcome === "approved_return"));

  // Deny path uses the same handoff and issues no code.
  const denied = await begin(base, gemini, "client_secret_post");
  const denyForm = await consentPage(denied);
  const denyHeaders = { ...denied.headers, Origin: issuer };
  const denyAnswer = await post(base + "/oauth/consent", { ...denyForm, decision: "deny" }, denyHeaders);
  assert.equal(denyAnswer.status, 200);
  assert.match(await denyAnswer.text(), /已拒绝授权，正在返回 Gemini/);
  const denyBack = await fetch(base + "/oauth/continue", { headers: denied.headers, redirect: "manual" });
  assert.equal(denyBack.status, 302);
  const denyLocation = new URL(denyBack.headers.get("location"));
  assert.equal(denyLocation.origin + denyLocation.pathname, gemini);
  assert.equal(denyLocation.searchParams.get("error"), "access_denied");
  assert.equal(denyLocation.searchParams.get("iss"), issuer);
  assert.equal(denyLocation.searchParams.has("code"), false);
});
