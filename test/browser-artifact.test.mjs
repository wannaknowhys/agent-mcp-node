import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { dispatchArtifactAction } from "../src/browser/artifacts.mjs";

function makePng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function fakePage(overrides = {}) {
  const page = new EventEmitter();
  page.off = page.removeListener.bind(page);
  page.screenshotCalls = [];
  page.screenshot = async (opts) => {
    page.screenshotCalls.push(opts);
    return makePng(opts.fullPage ? 1280 : 800, opts.fullPage ? 3000 : 600);
  };
  return Object.assign(page, overrides);
}

test("screenshot viewport/fullPage/element returns MCP image + JSON metadata", async () => {
  const page = fakePage();
  const ctx = { page, tabId: "t1", sessionId: "s1", generation: 2 };
  const view = await dispatchArtifactAction("screenshot", {}, ctx, {});
  assert.equal(view.content[1].type, "image");
  assert.equal(view.content[1].mimeType, "image/png");
  const meta = JSON.parse(view.content[0].text);
  assert.equal(meta.scope, "viewport");
  assert.equal(meta.width, 800);
  assert.equal(meta.sha256, crypto.createHash("sha256").update(makePng(800, 600)).digest("hex"));
  assert.match(meta.gemini.requirement, /1280/);

  const full = await dispatchArtifactAction("screenshot", { fullPage: true }, ctx, {});
  assert.equal(full.metadata.scope, "fullPage");
  assert.equal(page.screenshotCalls.at(-1).fullPage, true);

  const locator = { screenshot: async () => makePng(200, 100) };
  const element = await dispatchArtifactAction(
    "screenshot", { ref: "e3" }, ctx, { resolveTarget: async () => locator },
  );
  assert.equal(element.metadata.scope, "element");
  assert.equal(element.metadata.width, 200);
  await assert.rejects(
    dispatchArtifactAction("screenshot", { ref: "e3", fullPage: true }, ctx, { resolveTarget: async () => locator }),
    /fullPage/,
  );
  await assert.rejects(
    dispatchArtifactAction("screenshot", { tabId: "nope" }, ctx, {}),
    /does not match/,
  );
});

test("Gemini screenshot uses injected converter and embedded JPEG resource", async () => {
  const page = fakePage();
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const result = await dispatchArtifactAction(
    "screenshot", {}, { page, tabId: "t1", userAgent: "Google" },
    {
      convertScreenshotForGemini: async (png) => {
        assert.ok(Buffer.isBuffer(png));
        return { jpeg, original: { width: 800, height: 600 }, scaled: { width: 800, height: 600 } };
      },
    },
  );
  assert.equal(result.metadata.gemini.client, true);
  assert.match(result.metadata.gemini.requirement, /embedded resource/);
  assert.equal(result.content[1].type, "resource");
  assert.equal(result.content[1].resource.mimeType, "image/jpeg");
  assert.equal(result.metadata.gemini.converted, true);
});

test("upload resolves through injected guard, echoes names/sizes only", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pw03-upload-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "fixture.txt");
  await fs.promises.writeFile(file, "fixture-bytes");
  let uploaded = null;
  const locator = { setInputFiles: async (paths) => { uploaded = paths; } };
  const page = fakePage();
  const result = await dispatchArtifactAction(
    "upload",
    { selector: "input[type=file]", paths: ["fixture.txt"] },
    { page, tabId: "t1" },
    {
      resolveTarget: async () => locator,
      resolveUploadPath: async (p) => path.join(dir, path.basename(p)),
    },
  );
  assert.deepEqual(uploaded, [file]);
  assert.deepEqual(result.files, [{ name: "fixture.txt", size: 13 }]);
  assert.ok(!JSON.stringify(result).includes(dir));

  await assert.rejects(
    dispatchArtifactAction("upload", { selector: "input", paths: ["x"] }, { page }, { resolveTarget: async () => locator }),
    (err) => err.code === "UNSUPPORTED",
  );
  await assert.rejects(
    dispatchArtifactAction(
      "upload", { selector: "input", paths: ["missing.txt"] }, { page },
      { resolveTarget: async () => locator, resolveUploadPath: async (p) => path.join(dir, p) },
    ),
    /not found/,
  );
});

test("evaluate: value, arg function, truncation, timeout without replay, error redaction", async () => {
  let calls = 0;
  const page = fakePage({
    evaluate: async (fnOrExpr, arg) => {
      calls += 1;
      if (typeof fnOrExpr === "string") {
        if (fnOrExpr.includes("hang")) return new Promise(() => {});
        if (fnOrExpr.includes("throw")) throw new Error("page blew up token=secret123");
        return { title: "fixture" };
      }
      // Simulate the browser running the wrapper function.
      return fnOrExpr(arg);
    },
  });
  const ctx = { page, tabId: "t1" };
  assert.deepEqual((await dispatchArtifactAction("evaluate", { expression: "document.title" }, ctx, {})).value, { title: "fixture" });
  assert.equal((await dispatchArtifactAction("evaluate", { expression: "x => x + 1", arg: 41 }, ctx, {})).value, 42);

  const bigPage = fakePage({ evaluate: async () => "x".repeat(5000) });
  const truncated = await dispatchArtifactAction(
    "evaluate", { expression: "big", maxResultChars: 500 }, { page: bigPage }, {},
  );
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.value, null);
  assert.ok(truncated.preview.length <= 500);

  const before = calls;
  await assert.rejects(
    dispatchArtifactAction("evaluate", { expression: "hang()", timeoutMs: 30 }, ctx, {}),
    (err) => err.code === "TIMEOUT" && err.outcomeUnknown === true && err.retryable === false,
  );
  assert.equal(calls, before + 1, "timed-out evaluate must not be replayed");

  await assert.rejects(
    dispatchArtifactAction("evaluate", { expression: "throw token" }, ctx, {}),
    (err) => !err.message.includes("secret123"),
  );
});

test("trace is off by default, explicit start/stop commits bounded artifact", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pw03-trace-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const tracing = {
    start: async (opts) => { calls.push(["start", opts]); },
    stop: async (opts) => {
      calls.push(["stop", opts]);
      if (opts?.path) await fs.promises.writeFile(opts.path, "trace-bytes");
    },
  };
  const page = fakePage({ context: () => ({ tracing }) });
  const ctx = { page, tabId: "t1" };
  const services = {
    async prepareTrace() {
      return { stagingPath: path.join(dir, "staging-trace.zip"), finalPath: path.join(dir, "trace.zip") };
    },
    async commitTrace({ stagingPath, destination }) {
      await fs.promises.rename(stagingPath, destination);
      return { path: destination };
    },
  };
  await assert.rejects(dispatchArtifactAction("trace-stop", {}, ctx, services), /no trace is recording/);
  const started = await dispatchArtifactAction("trace-start", {}, ctx, services);
  assert.equal(started.status, "recording");
  assert.equal(started.screenshots, false);
  assert.equal(calls[0][1].snapshots, false);
  await assert.rejects(dispatchArtifactAction("trace-start", {}, ctx, services), /already recording/);
  const stopped = await dispatchArtifactAction("trace-stop", {}, ctx, services);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.size, 11);
  assert.equal(stopped.sha256, crypto.createHash("sha256").update("trace-bytes").digest("hex"));
  assert.equal(await fs.promises.readFile(path.join(dir, "trace.zip"), "utf8"), "trace-bytes");
});

test("unknown op and missing page fail with shared codes", async () => {
  await assert.rejects(
    dispatchArtifactAction("click", {}, { page: fakePage() }, {}),
    (err) => err.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    dispatchArtifactAction("evaluate", { expression: "1" }, {}, {}),
    (err) => err.code === "BROWSER_OFFLINE",
  );
});
