// Unit tests for UA-gated Gemini screenshot JPEG/EmbeddedResource conversion.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  formatGeminiScreenshotText,
  isGeminiUserAgent,
  runComputerOp,
} from "../src/tools/computer.mjs";
import { Workspace } from "../src/tools/workspace.mjs";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBuffer.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 8 + data.length);
  return chunk;
}

function makePng(width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = x % 251;
    row[2 + x * 3] = (x * 3) % 241;
    row[3 + x * 3] = (x * 7) % 239;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function fakeManager(png) {
  return {
    async ensure() {
      return { pid: 123, started: false };
    },
    async rpc(method) {
      assert.equal(method, "capture");
      return { format: "png", data: png.toString("base64") };
    },
  };
}

test("Gemini User-Agent matching is exact after trim and case folding", () => {
  assert.equal(isGeminiUserAgent("Google"), true);
  assert.equal(isGeminiUserAgent("  google  "), true);
  assert.equal(isGeminiUserAgent("Googlebot"), false);
  assert.equal(isGeminiUserAgent("Mozilla/5.0 Google"), false);
  assert.equal(isGeminiUserAgent(undefined), false);
});

test("Gemini full-screen screenshot is a 1280px JPEG embedded resource", async () => {
  const png = makePng(2560, 1440);
  const result = await runComputerOp(
    fakeManager(png),
    { op: "screenshot" },
    { userAgent: "Google" },
  );

  assert.equal(result.content.length, 2);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /scaled to 1280x720 \(JPEG\)/);
  assert.match(result.content[0].text, /Original screen is 2560x1440/);
  assert.match(result.content[0].text, /Multiply image coordinates by 2\.00/);

  assert.equal(result.content[1].type, "resource");
  assert.match(
    result.content[1].resource.uri,
    /^urn:agent-mcp:screenshot:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  assert.equal(result.content[1].resource.mimeType, "image/jpeg");
  const jpeg = Buffer.from(result.content[1].resource.blob, "base64");
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(jpeg.length < 300_000, `JPEG unexpectedly large: ${jpeg.length} bytes`);
});

test("Gemini region screenshot is not upscaled and explains the offset", async () => {
  const png = makePng(800, 600);
  const result = await runComputerOp(
    fakeManager(png),
    { op: "screenshot", params: { region: { x: 100, y: 50, w: 800, h: 600 } } },
    { userAgent: " google " },
  );

  assert.match(result.content[0].text, /region scaled to 800x600 \(JPEG\)/);
  assert.match(result.content[0].text, /Original region is 800x600 at screen offset \(100, 50\)/);
  assert.match(result.content[0].text, /screenX = 100 \+ imageX \* 1\.00/);
  assert.match(result.content[0].text, /screenY = 50 \+ imageY \* 1\.00/);
  const jpeg = Buffer.from(result.content[1].resource.blob, "base64");
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
});

test("non-Gemini screenshot remains the original PNG image content", async () => {
  const png = makePng(320, 200);
  const result = await runComputerOp(
    fakeManager(png),
    { op: "screenshot" },
    { userAgent: "Mozilla/5.0" },
  );

  assert.deepEqual(result, {
    content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
  });
});

test("Gemini conversion failure is explicit and never falls back to the PNG", async () => {
  const png = makePng(2560, 1440);
  await assert.rejects(
    runComputerOp(
      fakeManager(png),
      { op: "screenshot" },
      {
        userAgent: "Google",
        convertScreenshotForGemini: async () => {
          throw new Error("converter unavailable");
        },
      },
    ),
    /Gemini screenshot conversion failed: converter unavailable; the original PNG was not returned/,
  );
});

test("coordinate text keeps enough precision for non-integer scale factors", () => {
  const text = formatGeminiScreenshotText({
    original: { width: 1366, height: 768 },
    scaled: { width: 1280, height: 720 },
  });
  assert.match(text, /Multiply image coordinates by 1\.0672/);
});

test("screenshot savePath writes JPEG/PNG inside workspace and rejects escapes before RPC", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-shot-save-"));
  const workspace = new Workspace(tmpRoot, false);
  const png = makePng(32, 18);
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  let rpcCalls = 0;
  const manager = {
    async ensure() {
      return { pid: 1, version: "0.2.0", elevated: false, started: false };
    },
    async rpc() {
      rpcCalls += 1;
      return { format: "png", data: png.toString("base64") };
    },
  };
  const fakeConvert = async () => ({
    jpeg: fakeJpeg,
    original: { width: 32, height: 18 },
    scaled: { width: 32, height: 18 },
  });

  try {
    // Reject workspace escape before calling controller RPC.
    await assert.rejects(
      () =>
        runComputerOp(
          manager,
          { op: "screenshot", params: { savePath: "../escape.jpg" } },
          { userAgent: "Google", workspace, convertScreenshotForGemini: fakeConvert },
        ),
      /outside workspace root/i,
    );
    assert.equal(rpcCalls, 0);

    // Gemini client saves scaled JPEG for .jpg and original PNG for .png.
    const resJpg = await runComputerOp(
      manager,
      { op: "screenshot", params: { savePath: "shots/cap.jpg" } },
      { userAgent: "Google", workspace, convertScreenshotForGemini: fakeConvert },
    );
    assert.match(resJpg.content[0].text, /Saved to 'shots\/cap\.jpg'/);
    assert.deepEqual(fs.readFileSync(path.join(tmpRoot, "shots", "cap.jpg")), fakeJpeg);

    const resPng = await runComputerOp(
      manager,
      { op: "screenshot", params: { savePath: "shots/cap.png" } },
      { userAgent: "Google", workspace, convertScreenshotForGemini: fakeConvert },
    );
    assert.match(resPng.content[0].text, /Saved to 'shots\/cap\.png'/);
    assert.deepEqual(fs.readFileSync(path.join(tmpRoot, "shots", "cap.png")), png);

    // Non-Gemini client keeps image content and writes raw PNG.
    const resRaw = await runComputerOp(
      manager,
      { op: "screenshot", params: { savePath: "shots/raw.png" } },
      { userAgent: "Muse/1.0", workspace },
    );
    assert.equal(resRaw.content[0].type, "image");
    assert.match(resRaw.content[1].text, /Saved screenshot to 'shots\/raw\.png'/);
    assert.deepEqual(fs.readFileSync(path.join(tmpRoot, "shots", "raw.png")), png);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
