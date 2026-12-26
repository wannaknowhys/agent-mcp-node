import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import zlib from "node:zlib";
import { safeFetch, isPrivateIp } from "../src/tools/web.mjs";

const local = { allowPrivate: true };
async function server(t, handler) {
  const instance = http.createServer(handler);
  await new Promise(resolve => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    instance.closeAllConnections();
    instance.close();
  });
  return "http://127.0.0.1:" + instance.address().port;
}

test("private policy and final URL survive redirects and compressed responses", async t => {
  for (const ip of ["192.0.0.8", "192.0.2.1", "198.19.0.1", "198.51.100.1",
    "203.0.113.5", "2001::1", "2002::1", "2001:2::1", "2001:21::1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  const codecs = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };
  const base = await server(t, (req, res) => {
    if (req.url === "/") return res.writeHead(302, { location: "/gzip" }).end();
    const enc = req.url.slice(1);
    res.setHeader("Content-Encoding", enc);
    res.end(codecs[enc]("hello"));
  });
  await assert.rejects(safeFetch(base), /Blocked/);
  for (const suffix of ["", "/br", "/deflate"]) {
    const result = await safeFetch(base.replace("//", "//fixture:fake@") + suffix, local);
    assert.equal(result.body.toString(), "hello");
    assert.equal(result.finalUrl, base + (suffix || "/gzip"));
  }
});

test("wire size, decoded size, corrupt encoding and premature close fail", async t => {
  const large = Buffer.alloc(20 * 1024 * 1024 + 1);
  const compressed = zlib.gzipSync(large);
  const base = await server(t, (req, res) => {
    if (req.url === "/raw") return res.end(large);
    if (req.url === "/short") return res.writeHead(200, { "content-length": 20 }).end("abc");
    res.setHeader("Content-Encoding", "gzip");
    res.end(req.url === "/large" ? compressed : "invalid");
  });
  await assert.rejects(safeFetch(base + "/large", local), /Decoded body exceeds/);
  await assert.rejects(safeFetch(base + "/raw", local), /Download exceeds/);
  await assert.rejects(safeFetch(base + "/bad", local), /Fetch failed/);
  await assert.rejects(safeFetch(base + "/short", local), /Fetch failed/);
});

test("slow drip and redirects share an absolute deadline", async t => {
  const base = await server(t, (req, res) => {
    if (req.url === "/drip") {
      const timer = setInterval(() => res.write("x"), 10);
      res.on("close", () => clearInterval(timer));
    } else {
      const n = Number(req.url.slice(1));
      setTimeout(() => n === 5 ? res.end("ok") :
        res.writeHead(302, { location: "/" + (n + 1) }).end(), 60);
    }
  });
  for (const suffix of ["/drip", "/1"]) {
    const start = Date.now();
    await assert.rejects(safeFetch(base + suffix, { ...local, timeoutMs: 160 }), /timed out/);
    assert.ok(Date.now() - start < 1500);
  }
});

test("stalled DNS times out before connecting", async t => {
  t.mock.method(dns.promises, "lookup", () => new Promise(() => {}));
  await assert.rejects(safeFetch("http://fixture.invalid", { timeoutMs: 50 }), /timed out/);
});
