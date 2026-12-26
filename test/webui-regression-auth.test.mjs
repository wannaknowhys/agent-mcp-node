import test from "node:test";
import assert from "node:assert/strict";
import { AuthStore } from "../src/auth/store.mjs";
import { digest } from "../src/auth/owner.mjs";
import { createReadinessReporter } from "../src/readiness.mjs";
import { handleWebUiAuthRequest, verifyWebUiSession, UI_SESSION_COOKIE } from "../src/webui/auth.mjs";

const owner = { issuer: "https://issuer.example.test", clientId: "fixture", email: "test@example.test" };

test("public readiness keeps restart identity and live status, hiding workload and startup time", async t => {
  const authStore = new AuthStore({ owner, database: ":memory:" });
  t.after(() => authStore.close());
  const instanceId = "e".repeat(32);
  let draining = false;
  const reporter = createReadinessReporter({
    instanceId, pid: 42, authStore, isDraining: () => draining, inFlightCount: () => 3,
    config: { public_url: owner.issuer, collaboration: true },
    board: { startupRecovered: true, jobs: new Map([["fake", 1]]) },
    controllerManager: { isReady: () => true, probeReady: async () => true },
    browserRuntime: { statusSummary: () => ({ enabled: true, state: "idle", tabCount: 5, sessionCount: 2 }) },
  });
  assert.equal(reporter.healthResponse().body.instanceId, instanceId);
  for (const response of [reporter.readyResponse(), await reporter.probeReadyResponse()]) {
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.instance, { id: instanceId, pid: 42 });
    assert.equal(response.body.components.browser.state, "idle");
    assert.equal(response.body.components.browser.tabCount, 5);
    assert.equal(response.body.components.browser.sessionCount, 2);
    assert.doesNotMatch(JSON.stringify(response.body), /startedAt|inFlight|activeJobs/);
  }
  const full = await reporter.probeSnapshot();
  assert.equal(full.components.http.inFlight, 3);
  assert.equal(full.components.browser.tabCount, 5);
  assert.equal(full.components.collaboration.activeJobs, 1);
  authStore.close();
  assert.equal(authStore.closed, true);
  assert.equal(authStore.verifyBearer("amcp-access-SYNTHETIC"), null);
  assert.equal(authStore.activeFamily("a"), false);
  assert.equal(reporter.readyResponse().body.components.oauth.status, "closed");
  assert.equal((await reporter.probeReadyResponse()).statusCode, 503);
  assert.equal(reporter.healthResponse().statusCode, 200);
  draining = true;
  assert.equal(reporter.healthResponse().statusCode, 503);
  assert.equal(reporter.readyResponse().body.status, "draining");
});

test("UI-05 HttpOnly session expires at TTL and logout invalidates a fresh cookie", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const google = {
    owner,
    url: ({ state }) => owner.issuer + "/fixture?state=" + state,
    exchange: async () => "synthetic-subject",
  };
  const authStore = new AuthStore({ owner, database: ":memory:", google });
  t.after(() => authStore.close());
  const config = { public_url: owner.issuer, webui_session_ttl_ms: 1000 };
  async function call(route, cookie = "", method = "GET") {
    const req = { method, headers: { cookie, origin: owner.issuer } };
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end() {},
    };
    const sendJson = (response, status, payload, headers) => response.writeHead(status, headers);
    await handleWebUiAuthRequest(req, res, new URL(route, owner.issuer), { config, authStore, sendJson });
    return res;
  }
  async function login() {
    const redirect = await call("/ui/auth/login");
    assert.equal(redirect.status, 302);
    const state = new URL(redirect.headers.Location).searchParams.get("state");
    const callback = await call("/ui/auth/callback?code=ok&state=" + state, redirect.headers["Set-Cookie"].split(";")[0]);
    assert.equal(callback.status, 303);
    const raw = callback.headers["Set-Cookie"].find(line => line.startsWith(UI_SESSION_COOKIE + "="));
    assert.ok(raw.includes("HttpOnly"));
    return raw.split(";")[0];
  }
  const verify = cookie => verifyWebUiSession({ headers: { cookie } }, authStore);
  const first = await login();
  assert.ok(verify(first));
  now += 1000;
  assert.equal(verify(first), null);
  const next = await login();
  assert.ok(verify(next));
  const logout = await call("/ui/auth/logout", next, "POST");
  assert.equal(logout.status, 200);
  assert.ok(logout.headers["Set-Cookie"].includes("Max-Age=0"));
  assert.equal(verify(next), null);
});

test("an expired OAuth access token is rejected while its family remains live", t => {
  const store = new AuthStore({ owner, database: ":memory:" });
  t.after(() => store.close());
  const client = store.register({ redirect_uris: ["https://muse.ai/api/hatch/oauth/callback"] });
  const token = "amcp-access-SYNTHETIC";
  const at = Math.floor(Date.now() / 1000);
  store.db.prepare("INSERT INTO families VALUES(?,?,?)").run("a", client.client_id, at + 600);
  store.db.prepare("INSERT INTO tokens VALUES(?,?,?,?)").run(digest(token), "a", "access", at + 60);
  assert.equal(store.verifyBearer(token)?.family, "a");
  store.db.exec("UPDATE tokens SET expires=0");
  assert.equal(store.verifyBearer(token), null);
  assert.equal(store.activeFamily("a"), true);
});
