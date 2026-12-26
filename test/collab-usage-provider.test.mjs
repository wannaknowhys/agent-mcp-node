import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { accountFingerprint, createQuotaProvider, interpretQuota, quotaEnvironment, readCodexQuota } from "../src/collab/usage-provider.mjs";
import { quotaStatus } from "../src/collab/usage.mjs";

const identity = { account: { type: "chatgpt", email: "private@example.test", planType: "plus" }, userId: "private-user-1" };
const limits = { accountId: "private-workspace-1", ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: 100, resetsAt: 99999 } } };

function mockServer({ account = identity, after = account, quota = limits, failAt,
  notifyChange = false, notifyStartup = false, hang = false, oversized = false } = {}) {
  const calls = [];
  let spawned = 0;
  let killed = 0;
  function spawnProcess(binary, args, options) {
    spawned++;
    assert.equal(binary, "fake-codex");
    assert.equal(options.shell, false);
    assert.deepEqual(args, ["app-server", "--listen", "stdio://", "--forced-login-method", "chatgpt"]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.kill = () => { killed++; child.exitCode = 0; };
    child.stdin = new Writable({ write(chunk, _, done) {
      const msg = JSON.parse(chunk.toString());
      calls.push(msg);
      done();
      if (msg.id === undefined || hang) return;
      const response = msg.id === 1 ? {} : msg.id === 2 ? account : msg.id === 3 ? quota : after;
      setImmediate(() => {
        if (child.stdout.destroyed) return;
        if (oversized) return child.stdout.write("x".repeat(500));
        if (notifyStartup && msg.id === 2) child.stdout.write(JSON.stringify({ method: "account/updated", params: {} })+"\n");
        if (notifyChange && msg.id === 3) child.stdout.write(JSON.stringify({ method: "account/updated", params: {} })+"\n");
        child.stdout.write(JSON.stringify({ id: msg.id, ...(msg.id === failAt ?
          { error: { code: -32601, message: "private-secret-should-not-leak" } } : { result: response }) })+"\n");
      });
    } });
    return child;
  }
  return { spawnProcess, calls, counts: () => ({ spawned, killed }) };
}

test("app-server reads only account and quotas; explicit permission overrides misleading percentages", async () => {
  const fake = mockServer({ notifyStartup: true });
  const reading = await readCodexQuota({ binary: "fake-codex", spawnProcess: fake.spawnProcess, clock: () => 1000 });
  const accountKey = accountFingerprint(limits.accountId, identity.userId);
  assert.deepEqual(reading, { accountKey, usage: { source: "quota", accountKey, observedAt: 1000, status: "available" }, reason: null });
  assert.deepEqual(fake.calls.map(c => c.method), ["initialize", "initialized", "account/read", "account/rateLimits/read", "account/read"]);
  assert.ok(fake.calls.filter(c => c.method === "account/read").every(c => c.params.refreshToken === false));
  assert.deepEqual(fake.counts(), { spawned: 1, killed: 1 });
  assert.doesNotMatch(JSON.stringify(reading), /private-user|private-workspace|private@example/);
  const exhausted = interpretQuota(identity, { ...limits, ordinaryUsageAllowed: false,
    rateLimits:{ primary:{ usedPercent:0 } } }, identity, 1000);
  assert.equal(exhausted.usage.status, "exhausted");
  assert.equal(exhausted.usage.resetAt, undefined);
  assert.deepEqual(quotaEnvironment({ CODEX_HOME: "unrelated", OPENAI_API_KEY: "secret", HOME: "home" }), { HOME: "home" });
});

test("absent permission, reset-only, stale, mismatched, or missing identity never imply recovery", () => {
  for (const value of [undefined, null, "true", 1]) {
    const reading = interpretQuota(identity, { ...limits, ordinaryUsageAllowed: value }, identity, 1000);
    assert.equal(reading.usage, null);
  }
  assert.equal(interpretQuota(identity, limits, identity, 1000, 61001).usage, null);
  assert.equal(interpretQuota(identity, limits, { ...identity, userId: "other" }, 1000).accountKey, undefined);
  assert.equal(interpretQuota(identity, { ...limits, accountId: null }, identity, 1000).usage, null);
  assert.notEqual(accountFingerprint(limits.accountId, identity.userId), accountFingerprint("new-workspace", identity.userId));
  const reading = interpretQuota(identity, limits, identity, 1000);
  assert.equal(quotaStatus(reading.usage, reading.accountKey, 61001).status, "unknown");
  assert.equal(quotaStatus(reading.usage, "wrong-account", 1000).status, "unknown");
});

test("RPC permission failures, mid-observation account change, oversized output and timeout fail closed", async () => {
  const cases = [
    [{ failAt: 3 }, "quota_source_unavailable"],
    [{ after: { ...identity, userId: "other" } }, "cli_account_unverifiable"],
    [{ notifyChange: true }, "cli_account_changed"],
    [{ oversized: true }, "quota_source_response_too_large"],
    [{ hang: true }, "quota_source_timeout"],
    [{ account: { account: { type: "apiKey" } } }, "cli_account_unverifiable"]
  ];
  for (const [options, reason] of cases) {
    const fake = mockServer(options);
    const result = await readCodexQuota({ binary: "fake-codex", spawnProcess: fake.spawnProcess,
      timeoutMs: options.hang ? 10 : 1000, maxBytes: options.oversized ? 100 : 1024 * 1024 });
    assert.deepEqual(result, { accountKey: undefined, usage: null, reason });
    assert.equal(fake.counts().killed, 1);
    assert.doesNotMatch(JSON.stringify(result), /private-secret/);
  }
});

test("simultaneous observers use one probe; completed results are never reused", async () => {
  const fake = mockServer();
  const provider = createQuotaProvider({ binary: "fake-codex", spawnProcess: fake.spawnProcess });
  const [first, second] = await Promise.all([provider(), provider()]);
  assert.deepEqual(first, second);
  assert.equal(fake.counts().spawned, 1);
  await provider();
  assert.equal(fake.counts().spawned, 2);
});
