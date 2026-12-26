import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { dispatchArtifactAction } from "../src/browser/artifacts.mjs";
import { performDownload, sanitizeDownloadFilename } from "../src/browser/download.mjs";

async function fixture(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pw03-download-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

// Integrator-style guarded services: staging in dir/staging, commit is an
// atomic rename that refuses to overwrite an existing destination.
function services(dir, overrides = {}) {
  return {
    async prepareDownload({ suggestedFilename }) {
      const stagingDir = path.join(dir, "staging");
      await fs.promises.mkdir(stagingDir, { recursive: true });
      return {
        stagingPath: path.join(stagingDir, `${crypto.randomUUID()}-${suggestedFilename}`),
        finalPath: path.join(dir, suggestedFilename),
        downloadId: "dl-1",
      };
    },
    async commitDownload({ stagingPath, destination }) {
      await fs.promises.link(stagingPath, destination); // fails if destination exists
      await fs.promises.rm(stagingPath, { force: true });
      return { path: destination, downloadId: "dl-1" };
    },
    ...overrides,
  };
}

function fakeDownload(chunks, name = "report.txt") {
  return {
    suggestedFilename: () => name,
    url: () => "https://example.test/report?token=secret",
    createReadStream: async () => Readable.from(chunks),
    failure: async () => null,
    cancel: async () => { fakeDownload.cancelled = true; },
  };
}

test("download streams to staging, commits, verifies size and sha256", async (t) => {
  const dir = await fixture(t);
  const payload = Buffer.from("hello download\n".repeat(100));
  const result = await performDownload({
    download: fakeDownload([payload.subarray(0, 500), payload.subarray(500)]),
    params: {},
    tabContext: { tabId: "t1" },
    services: services(dir),
  });
  assert.equal(result.status, "completed");
  assert.equal(result.size, payload.length);
  assert.equal(result.sha256, crypto.createHash("sha256").update(payload).digest("hex"));
  assert.deepEqual(await fs.promises.readFile(path.join(dir, "report.txt")), payload);
  assert.ok(!result.sourceUrl.includes("secret"));
  assert.deepEqual(await fs.promises.readdir(path.join(dir, "staging")), []);
});

test("over-limit download cleans staging and does not create destination", async (t) => {
  const dir = await fixture(t);
  await assert.rejects(
    performDownload({
      download: fakeDownload([Buffer.alloc(2048)]),
      params: { maxBytes: 1024 },
      tabContext: {},
      services: services(dir),
    }),
    (err) => err.code === "RESOURCE_LIMIT",
  );
  assert.equal(fs.existsSync(path.join(dir, "report.txt")), false);
  assert.deepEqual(await fs.promises.readdir(path.join(dir, "staging")), []);
});

test("broken stream and commit rejection clean staging and never overwrite", async (t) => {
  const dir = await fixture(t);
  const existing = path.join(dir, "report.txt");
  await fs.promises.writeFile(existing, "original");

  const broken = {
    suggestedFilename: () => "report.txt",
    url: () => "https://example.test/x",
    createReadStream: async () => Readable.from((async function* () {
      yield Buffer.from("partial");
      throw new Error("connection reset");
    })()),
    failure: async () => null,
    cancel: async () => {},
  };
  await assert.rejects(
    performDownload({ download: broken, params: {}, tabContext: {}, services: services(dir) }),
    (err) => err.code === "ACTION_OUTCOME_UNKNOWN" && err.outcomeUnknown === true,
  );
  assert.equal(await fs.promises.readFile(existing, "utf8"), "original");
  assert.deepEqual(await fs.promises.readdir(path.join(dir, "staging")), []);

  // Commit refuses (destination exists) -> staging removed, original intact.
  await assert.rejects(
    performDownload({
      download: fakeDownload([Buffer.from("new content")]),
      params: {},
      tabContext: {},
      services: services(dir),
    }),
  );
  assert.equal(await fs.promises.readFile(existing, "utf8"), "original");
  assert.deepEqual(await fs.promises.readdir(path.join(dir, "staging")), []);
});

test("cancelled download cleans staging", async (t) => {
  const dir = await fixture(t);
  const controller = new AbortController();
  const slow = {
    suggestedFilename: () => "report.txt",
    url: () => "https://example.test/x",
    createReadStream: async () => Readable.from((async function* () {
      yield Buffer.from("chunk");
      controller.abort();
      await new Promise((r) => setTimeout(r, 50));
      yield Buffer.from("more");
    })()),
    failure: async () => null,
    cancel: async () => {},
  };
  await assert.rejects(
    performDownload({
      download: slow, params: {},
      tabContext: { signal: controller.signal },
      services: services(dir),
    }),
    (err) => err.code === "ABORTED",
  );
  assert.equal(fs.existsSync(path.join(dir, "report.txt")), false);
  assert.deepEqual(await fs.promises.readdir(path.join(dir, "staging")), []);
});

test("download without injected guarded services is refused, filename sanitized", async () => {
  assert.equal(sanitizeDownloadFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeDownloadFilename("..\\evil:name?.txt"), "evil_name_.txt");
  await assert.rejects(
    performDownload({ download: fakeDownload([Buffer.from("x")]), params: {}, tabContext: {}, services: {} }),
    (err) => err.code === "UNSUPPORTED",
  );
});

test("dispatch download arms listener before click and completes via services", async (t) => {
  const dir = await fixture(t);
  const order = [];
  const page = {
    waitForEvent: async (event) => {
      order.push(`wait:${event}`);
      return fakeDownload([Buffer.from("clicked")], "clicked.txt");
    },
  };
  const locator = { click: async () => { order.push("click"); } };
  const result = await dispatchArtifactAction(
    "download",
    { selector: { role: "link", name: "Download" } },
    { page, tabId: "t1" },
    { ...services(dir), resolveTarget: async () => locator },
  );
  assert.deepEqual(order, ["wait:download", "click"]);
  assert.equal(result.filename, "clicked.txt");
  assert.equal(await fs.promises.readFile(path.join(dir, "clicked.txt"), "utf8"), "clicked");
});
