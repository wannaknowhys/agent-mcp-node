import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { attachTabDiagnostics, DiagnosticBuffer, redactText, redactUrl } from "../src/browser/diagnostic.mjs";
import { dispatchArtifactAction } from "../src/browser/artifacts.mjs";

function fakePage() {
  const page = new EventEmitter();
  page.off = page.removeListener.bind(page);
  return page;
}

test("redaction strips credentials from URLs and free text", () => {
  assert.equal(
    redactUrl("https://user:hunter2@example.test/cb?token=abc123&next=/home&api_key=xyz"),
    "https://%5Bredacted%5D:%5Bredacted%5D@example.test/cb?token=%5Bredacted%5D&next=%2Fhome&api_key=%5Bredacted%5D",
  );
  const text = redactText("Authorization: Bearer abc.def password=hunter2 cookie: session=zzz ok");
  assert.ok(!text.includes("hunter2") && !text.includes("abc.def") && !text.includes("zzz"), text);
});

test("attach captures console/network without headers or bodies, dispose removes listeners", async () => {
  const page = fakePage();
  const dispose = attachTabDiagnostics(page, { maxEntries: 10 });
  page.emit("console", {
    type: () => "error",
    text: () => "login failed password=hunter2",
    location: () => ({ url: "https://example.test/login?token=abc", lineNumber: 3, columnNumber: 1 }),
  });
  page.emit("request", {
    method: () => "POST",
    url: () => "https://example.test/api?session=zzz",
    resourceType: () => "fetch",
    headers: () => { throw new Error("headers must not be read"); },
    postData: () => { throw new Error("body must not be read"); },
  });
  page.emit("response", { status: () => 200, url: () => "https://example.test/api", request: () => ({ resourceType: () => "fetch" }) });
  page.emit("pageerror", new Error("boom token=abc"));

  const ctx = { page, tabId: "t1", diagnostics: dispose };
  const consolePage = await dispatchArtifactAction("console", { offset: 0, limit: 1 }, ctx, {});
  assert.equal(consolePage.total, 2);
  assert.equal(consolePage.entries.length, 1);
  assert.equal(consolePage.nextOffset, 1);
  assert.ok(!JSON.stringify(consolePage).includes("hunter2"));
  const network = await dispatchArtifactAction("network", {}, ctx, {});
  assert.equal(network.total, 2);
  assert.ok(!JSON.stringify(network).includes("zzz"));

  dispose();
  dispose(); // idempotent
  assert.equal(page.listenerCount("console"), 0);
  assert.equal(page.listenerCount("request"), 0);
  page.emit("console", { type: () => "log", text: () => "after dispose", location: () => ({}) });
  assert.equal(dispose.buffer.list("console").total, 2);
});

test("ring buffer is bounded and pagination validates bounds", () => {
  const buffer = new DiagnosticBuffer({ maxEntries: 3 });
  for (let i = 0; i < 5; i++) buffer.push({ kind: "console", text: `m${i}` });
  const page = buffer.list("console", { offset: 0, limit: 2 });
  assert.equal(page.total, 3);
  assert.equal(page.dropped, 2);
  assert.equal(page.truncated, true);
  assert.deepEqual(page.entries.map((e) => e.text), ["m2", "m3"]);
  assert.throws(() => buffer.list("console", { limit: 0 }), /limit/);
  assert.throws(() => buffer.list("console", { offset: -1 }), /offset/);
});

test("console op without attached diagnostics reports attached:false, not an error", async () => {
  const page = fakePage();
  const result = await dispatchArtifactAction("console", {}, { page, tabId: "t1" }, {});
  assert.equal(result.attached, false);
  assert.deepEqual(result.entries, []);
});
