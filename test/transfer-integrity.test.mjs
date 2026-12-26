import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { InflightOperationStore } from "../src/collab/lease-inflight.mjs";
import { WorktreeWriteGuard } from "../src/collab/lease-guard.mjs";
import { newLease, sessionIdentity } from "../src/collab/lease.mjs";
import { TransferStore } from "../src/tools/transfer.mjs";
import { Workspace } from "../src/tools/workspace.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");
const headers = grant => ({ authorization: "Bearer " + grant.bearer });
const spec = (file, body) => ({ path: file, size: body.length, sha256: sha(body) });

async function setup(t, { guard, authStore, beforeHeaders } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "transfer-test-"));
  const staging = path.join(root, "stage");
  const events = [];
  const requests = [];
  const store = new TransferStore(new Workspace(root, false, { guard }), staging, {
    audit: { log: event => events.push(event) },
  });
  const server = http.createServer((req, res) => {
    if (beforeHeaders) {
      const writeHead = res.writeHead;
      res.writeHead = function (...args) {
        beforeHeaders(root);
        return writeHead.apply(this, args);
      };
    }
    requests.push(store.handleHttpRequest(req, res, req.url, { authStore }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await Promise.all(requests);
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  });
  const url = grant => "http://127.0.0.1:" + server.address().port + grant.files[0].url;
  const get = (grant, extra) => fetch(url(grant), { headers: { ...headers(grant), ...extra } });
  const post = (grant, body) => fetch(url(grant), { method: "POST", headers: headers(grant), body });
  return { store, root, staging, get, post, url, events, requests };
}

test("GET and Range reject a same-size rewrite before sending file headers", async t => {
  const { store, root, get, events, requests } = await setup(t);
  const file = path.join(root, "sample.txt");
  fs.writeFileSync(file, "abc");
  const grant = await store.issue("download", [{ path: file }]);
  fs.writeFileSync(file, "abd");
  for (const extra of [{}, { range: "bytes=0-1" }]) {
    const res = await get(grant, extra);
    assert.equal(res.status, 409);
    assert.equal(res.headers.has("x-file-sha256"), false);
  }
  await Promise.all(requests);
  assert.deepEqual(events.map(e => e.status), [409, 409]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ["duration_ms", "event", "method", "status"]);
  }
});

test("full and partial responses use the verified bytes even when source changes at writeHead", async t => {
  const { store, root, get } = await setup(t, {
    beforeHeaders: dir => fs.writeFileSync(path.join(dir, "f"), "changed"),
  });
  const data = Buffer.alloc(700000).map((_, i) => i % 251);
  const file = path.join(root, "f");
  fs.writeFileSync(file, data);
  const grant = await store.issue("download", [{ path: file }]);
  const part = await get(grant, { range: "bytes=262140-262150" });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("x-file-sha256"), sha(data));
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), data.subarray(262140, 262151));
  fs.writeFileSync(file, data);
  const full = await get(grant);
  assert.equal(full.status, 200);
  assert.equal(sha(Buffer.from(await full.arrayBuffer())), full.headers.get("x-file-sha256"));
});

test("empty files, family fallback, family revocation and rejection of other families", async t => {
  let active = true;
  const authStore = {
    activeFamily: family => active && family === "a",
    verifyBearer: token => active ? { family: token } : null,
  };
  const { store, root, get } = await setup(t, { authStore });
  const file = path.join(root, "empty");
  fs.writeFileSync(file, "");
  const grant = await store.issue("download", [{ path: file }], "a");
  assert.equal((await get(grant, { authorization: "Bearer b" })).status, 401);
  assert.equal((await get(grant, { range: "bytes=-1" })).status, 416);
  const res = await get(grant, { authorization: "Bearer a" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-file-sha256"), sha(await res.text()));
  active = false;
  assert.equal((await get(grant)).status, 401);
});

test("upload validates digest and detects a replaced or newly created target, but allows intended overwrite", async t => {
  const { store, root, post } = await setup(t);
  const file = path.join(root, "out");
  const issue = () => store.issue("upload", [spec("out", "new")]);
  const first = await issue();
  fs.writeFileSync(file, "old");
  assert.equal((await post(first, "new")).status, 409);
  const second = await issue();
  fs.renameSync(file, file + ".bak");
  fs.writeFileSync(file, "alt");
  assert.equal((await post(second, "new")).status, 409);
  assert.equal((await post(await issue(), "bad")).status, 400);
  assert.equal(fs.readFileSync(file, "utf8"), "alt");
  const final = await issue();
  assert.equal((await post(final, "new")).status, 200);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.equal((await post(final, "new")).status, 409);
});

test("ordinary upload re-resolves its original path and checks for new protection at commit", async t => {
  let protectedNow = false;
  const guard = { assertWriteAllowed() { if (protectedNow) throw Error("new lease"); } };
  const { store, root } = await setup(t, { guard });
  const resolve = store.workspace.resolve.bind(store.workspace);
  let redirect = false;
  store.workspace.resolve = (file, opts) => resolve(redirect ? "another" : file, opts);
  for (const change of ["redirect", "protected", "replace"]) {
    protectedNow = redirect = false;
    const grant = await store.issue("upload", [spec("file", "content")]);
    const { req, res, done } = startUpload(store, grant);
    req.write("cont");
    if (change === "redirect") redirect = true;
    if (change === "protected") protectedNow = true;
    if (change === "replace") fs.writeFileSync(path.join(root, "file"), "existing");
    req.end("ent");
    await done;
    assert.equal(res.statusCode, 409);
    assert.equal(fs.existsSync(path.join(root, "another")), false);
  }
  assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "existing");
});

test("oversized chunked request stops writing and returns 413 without committing", { timeout: 4000 }, async t => {
  const { store, root, staging, url, requests } = await setup(t);
  const grant = await store.issue("upload", [spec("out", "ok")]);
  const req = http.request(url(grant), { method: "POST", headers: headers(grant) });
  const response = once(req, "response");
  req.write("ok");
  req.end("excess");
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 413);
  await Promise.all(requests);
  assert.equal(fs.existsSync(path.join(root, "out")), false);
  assert.deepEqual(fs.readdirSync(staging), []);
});

test("cross-device fallback revalidates before rename and preserves a concurrent edit", async t => {
  const { store, root, post } = await setup(t);
  fs.writeFileSync(path.join(root, "file"), "original");
  // grant.path is canonical (realpath); compare against the same form so
  // the EXDEV mock triggers on 8.3/junction temp paths too.
  const target = fs.realpathSync.native(path.join(root, "file"));
  const grant = await store.issue("upload", [spec("file", "upload")]);
  const copy = fs.copyFileSync;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (path.dirname(from) !== root && to === target) throw Object.assign(Error(), { code: "EXDEV" });
    return rename(from, to);
  });
  t.mock.method(fs, "copyFileSync", (...args) => {
    copy(...args);
    fs.writeFileSync(target, "concurrent change");
  });
  assert.equal((await post(grant, "upload")).status, 409);
  assert.equal(fs.readFileSync(target, "utf8"), "concurrent change");
  assert.ok(!fs.readdirSync(root).some(file => file.endsWith(".part")));
});

function startUpload(store, grant, authStore) {
  const req = Object.assign(new PassThrough(), { headers: headers(grant), method: "POST" });
  const res = new PassThrough();
  res.writeHead = status => { res.statusCode = status; res.headersSent = true; };
  const done = store.handleHttpRequest(req, res, grant.files[0].url, { authStore });
  return { req, res, done };
}

for (const interruption of ["close", "aborted", "response close", "shutdown", "idle timeout", "lease", "family"]) {
  test("in-flight upload releases once on " + interruption, { timeout: 4000 }, async t => {
    const outcomes = [];
    let active = true, lease = true;
    const guard = {
      revalidateUploadBinding() { if (!lease) throw Error("expired"); },
      beginUpload() { return { id: 1 }; },
      finishInflight(handle, outcome) { outcomes.push([handle.id, outcome]); },
    };
    const { store, root, staging, events } = await setup(t, { guard });
    const canonicalTarget = path.join(root, "keep");
    fs.writeFileSync(canonicalTarget, "original");
    const grant = await store.issue("upload", [spec("keep", "new")], "a", { bindings: [{ canonicalTarget }] });
    const { req, res, done } = startUpload(store, grant, { activeFamily: () => active });
    req.write("n");
    if (interruption === "response close") res.emit("close");
    else if (interruption === "shutdown") store.close();
    else if (interruption === "idle timeout") {
      store._byId.get(grant.transfer_id).lastActivityMs = 0;
      store._sweepOnce();
    } else if (interruption === "lease" || interruption === "family") {
      lease = interruption !== "lease";
      active = interruption !== "family";
      req.end("ew");
    } else req.emit(interruption);
    await done;
    assert.deepEqual(outcomes, [[1, "failed"]]);
    assert.equal(fs.readFileSync(canonicalTarget, "utf8"), "original");
    assert.deepEqual(fs.readdirSync(staging), []);
    assert.equal(events.length, 1);
    assert.equal(events[0].status, lease && active ? 499 : 409);
  });
}

test("response close during download cancels the pipeline and discards staging", { timeout: 4000 }, async t => {
  const { store, root, staging, events } = await setup(t);
  fs.writeFileSync(path.join(root, "big"), Buffer.alloc(1048576));
  const grant = await store.issue("download", [{ path: "big" }]);
  const req = Object.assign(new PassThrough(), { headers: headers(grant), method: "GET", complete: true });
  const res = new PassThrough();
  res.writeHead = () => { res.headersSent = true; };
  res.once("data", () => res.destroy());
  await store.handleHttpRequest(req, res, grant.files[0].url);
  assert.equal(events[0].status, 499);
  assert.deepEqual(fs.readdirSync(staging), []);
});

test("socket disconnect releases the SQLite operation under the actual lease guard", { timeout: 5000 }, async t => {
  const auth = { mode: "oauth", clientId: "client", family: "family" };
  const authStore = { activeFamily: family => family === auth.family };
  const { store, root, url, staging, requests } = await setup(t, { authStore });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE tasks (body TEXT)");
  const directory = path.join(root, "task");
  fs.mkdirSync(directory);
  const task = {
    directory, id: "task", owner: "a".repeat(24), state: "claimed",
    lease: newLease(Date.now(), 60000, "gen", sessionIdentity(auth.clientId, auth.family)),
  };
  db.prepare("INSERT INTO tasks VALUES(?)").run(JSON.stringify(task));
  const inflightStore = new InflightOperationStore(db);
  const board = { db, root, clock: Date.now, jobs: new Map(), inflightStore };
  const guard = new WorktreeWriteGuard(board, () => task.owner);
  store.workspace.setGuard(guard);
  store.uploadGuard = guard;
  const file = path.join(directory, "out");
  const binding = guard.authorizeUpload(file, { auth });
  const grant = await store.issue("upload", [spec(file, "body")], auth.family, { bindings: [binding] });
  const started = Promise.withResolvers();
  const begin = inflightStore.begin.bind(inflightStore);
  t.mock.method(inflightStore, "begin", input => {
    const handle = begin(input);
    started.resolve(handle);
    return handle;
  });
  const req = http.request(url(grant), { method: "POST", headers: { ...headers(grant), "content-length": 4 } });
  req.on("error", () => {});
  req.write("b");
  const handle = await started.promise;
  assert.equal(inflightStore.listActive(task.id).length, 1);
  req.destroy();
  await Promise.all(requests);
  assert.equal(inflightStore.listActive(task.id).length, 0);
  assert.equal(inflightStore.get(handle.id).state, "failed");
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(staging), []);
});
