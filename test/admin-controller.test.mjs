import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { AdminController } from "../src/tools/admin-controller.mjs";
import { runComputerOp } from "../src/tools/computer.mjs";

const instance = () => randomBytes(16).toString("hex");
const name = id => "\\\\.\\pipe\\mcp-lin-" + id;
const stagedTestExe = "temp/desktop-build/staging/ping-test.exe";
const testExe = existsSync(stagedTestExe) ? stagedTestExe : "temp/desktop-build/ping-test.exe";
const windows = process.platform === "win32";
const native = { skip: !windows || !existsSync(testExe), timeout: 12000 };

test("computer cannot trigger an elevated launch or TCP fallback", async () => {
  const c = new AdminController();
  await assert.rejects(runComputerOp(c, { op: "ping" }), /unavailable/);
  await assert.rejects(c.rpc("ping"), /unavailable/);
  await assert.rejects(c.attach("bad", 50), /unavailable/);
});

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

test("private transport checks helper identity, elevation, framing and request ids", { skip: !windows, timeout: 15000 }, async t => {
  for (const mode of ["normal", "pid", "elevation", "id", "oversize"]) {
    const id = instance(), c = new AdminController();
    const server = net.createServer(socket => {
      socket.on("error", () => {});
      const hello = frame({ version: "0.1.0", elevated: mode !== "elevation", pid: mode === "pid" ? 10 : 11 });
      socket.write(hello.subarray(0, 2));
      setImmediate(() => socket.write(hello.subarray(2)));
      let buf = Buffer.alloc(0);
      socket.on("data", chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 4 || buf.length < buf.readUInt32LE() + 4) return;
        const req = JSON.parse(buf.subarray(4));
        buf = Buffer.alloc(0);
        if (mode === "oversize") return socket.write(Buffer.alloc(4, 255));
        socket.write(frame({ jsonrpc: "2.0", id: mode === "id" ? 99 : req.id, result: "pong" }));
      });
    });
    t.after(() => { c.close(); server.close(); });
    server.listen(name(id));
    await once(server, "listening");
    if (mode !== "normal") {
      await assert.rejects(c.attach(id, 11));
      assert.throws(() => c.ensure());
      continue;
    }
    await c.attach(id, 11);
    const results = await Promise.all([1, 2].map(() => runComputerOp(c, { op: "ping" })));
    for (const res of results) {
      const out = JSON.parse(res.content[0].text);
      assert.equal(out.result, "pong");
      assert.equal(out.controller.elevated, true);
    }
    c.close();
    assert.throws(() => c.ensure());
  }
});

test("native ping-only build accepts its Node peer and exits on disconnect", native, async t => {
  const data = readFileSync(testExe).toString("latin1");
  assert.match(data, /requestedExecutionLevel level='asInvoker'/);
  const id = instance();
  const child = spawn(testExe, [String(process.pid), id], { windowsHide: true, stdio: 'inherit' });
  const exit = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const sock = await connectTest(t, id, child);
  const stream = sock[Symbol.asyncIterator]();
  async function receive() {
    let buf = Buffer.alloc(0);
    while (buf.length < 4 || buf.length < buf.readUInt32LE() + 4) {
      const { value, done } = await stream.next();
      assert.ok(!done, "unexpected EOF, exit " + child.exitCode);
      buf = Buffer.concat([buf, value]);
    }
    return JSON.parse(buf.subarray(4));
  }
  assert.equal((await receive()).pid, child.pid);
  sock.write(frame({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }));
  assert.deepEqual(await receive(), { jsonrpc: "2.0", id: 1, result: "pong" });
  sock.destroy();
  assert.equal((await exit)[0], 0);
});

async function connectTest(t, id, child) {
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const sock = net.createConnection(name(id));
    try {
      await once(sock, "connect");
      t.after(() => sock.destroy());
      return sock;
    } catch (err) {
      sock.destroy();
      if (err.code !== "ENOENT") throw err;
      await sleep(50);
    }
  }
  assert.fail("pipe unavailable, exit " + child.exitCode);
}

for (const mode of ["wrong client", "parent exit"]) {
  test("native ping-only transport closes on " + mode, native, async t => {
    const id = instance();
    const owner = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"], { windowsHide: true });
    t.after(() => { if (owner.exitCode === null) owner.kill(); });
    const child = spawn(testExe, [String(owner.pid), id], { windowsHide: true });
    const exit = once(child, "exit");
    t.after(() => { if (child.exitCode === null) child.kill(); });
    if (mode === "wrong client") {
      const sock = await connectTest(t, id, child);
      sock.on("error", () => {});
      assert.equal((await exit)[0], 6);
    } else {
      await sleep(300);
      assert.equal(child.exitCode, null);
      owner.kill();
      assert.equal((await exit)[0], 0);
    }
  });
}

test("owned helper recovers once after timeout without replay or a new elevation prompt", { skip: !windows, timeout: 10000 }, async t => {
  const launches = [], requests = [], servers = [];
  const c = new AdminController({
    maxRestarts: 1, cooldownMs: 60000,
    launch: async (_, args) => {
      const script = args.at(-1);
      const id = script.match(/'([a-f0-9]{32})'/)[1];
      launches.push(script);
      const pid = 9000 + launches.length;
      const server = net.createServer(socket => {
        socket.on("error", () => {});
        socket.write(frame({ version: "0.1.0", elevated: true, pid }));
        let buf = Buffer.alloc(0);
        socket.on("data", chunk => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 4 || buf.length < 4 + buf.readUInt32LE()) return;
          const req = JSON.parse(buf.subarray(4));
          buf = Buffer.alloc(0);
          requests.push(req.method);
          if (req.method === "ping") socket.write(frame({ jsonrpc: "2.0", id: req.id, result: "pong" }));
        });
      });
      servers.push(server);
      server.listen(name(id));
      await once(server, "listening");
      return { stdout: String(pid) };
    },
  });
  t.after(() => { c.close(); for (const server of servers) server.close(); });
  await c.start(process.cwd());
  await assert.rejects(c.rpc("uia-invoke", {}, 80), { code: "CONTROLLER_TIMEOUT" });
  for (let i = 0; i < 100 && !c.isReady(); i++) await sleep(20);
  assert.equal(c.ensure().pid, 9002);
  assert.match(launches[1], /-not \$elevated -and \$true\) \{ exit 43/);
  assert.deepEqual(requests, ["ping", "uia-invoke", "ping"]);
  await assert.rejects(c.rpc("uia-invoke", {}, 80), { code: "CONTROLLER_TIMEOUT" });
  await assert.rejects(c.recover(), { code: "CONTROLLER_RESTART_EXHAUSTED" });
  assert.equal(launches.length, 2);
  c.close();
  await assert.rejects(c.recover(), /unavailable/);
});
