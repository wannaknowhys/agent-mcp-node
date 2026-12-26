import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { ShellRunner } from "../src/tools/shell.mjs";

test("HTTP instances isolate shell confirmation and keep pending approvals across stateless requests", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-confirm-http-"));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(workDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(workDir, "a"));
  fs.mkdirSync(path.join(workDir, "b"));

  const run = t.mock.method(ShellRunner.prototype, "run", async () => ({
    content: [{ type: "text", text: "fixture execution" }],
  }));
  const defaults = loadConfig({
    rootDir: workDir,
    argv: ["--public-url", "https://fixture.example.test", "--browser-enabled=off"],
    env: {},
  });
  const authStore = {
    issuer: defaults.public_url,
    verifyBearer: (token) => ({ token, clientId: "fixture-client", family: token, mode: "oauth", scopes: ["mcp"] }),
  };
  async function start(name, enabled) {
    const events = [];
    const server = createHttpServer({
      config: {
        ...defaults,
        dataDir: path.join(workDir, name),
        dangerous_confirm: enabled,
      },
      authStore,
      audit: { log: (event) => events.push(event) },
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    async function request(method, params, token = "fixture-grant-a") {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.result, "MCP request must return a result");
      return body.result;
    }
    return {
      events,
      listShell: async () => (await request("tools/list", {})).tools.find(({ name }) => name === "shell"),
      shell: (args, token) => request("tools/call", { name: "shell", arguments: args }, token),
    };
  }

  const guarded = await start("guarded", true);
  const independent = await start("independent", true);
  const unrestricted = await start("unrestricted", false);

  const guardedTool = await guarded.listShell();
  assert.match(guardedTool.description, /blocked on first call/);
  assert.doesNotMatch(guardedTool.description, /popup/i);
  assert.match(guardedTool.inputSchema.properties.confirm_code.description, /One-time code/);
  const unrestrictedTool = await unrestricted.listShell();
  assert.match(unrestrictedTool.description, /confirmation is disabled/);
  assert.doesNotMatch(unrestrictedTool.description, /blocked|popup/i);
  assert.match(unrestrictedTool.inputSchema.properties.confirm_code.description, /Ignored/);

  const args = { command: "Remove-Item fixture.txt", workdir: "a" };
  const first = await guarded.shell(args);
  assert.equal(first.isError, true);
  const [, code] = first.content[0].text.match(/确认码：([A-Z2-9]{8})/);
  const retry = { ...args, confirm_code: code };
  assert.equal((await independent.shell(retry)).isError, true);
  assert.equal((await guarded.shell(retry, "fixture-grant-b")).isError, true);
  assert.equal((await guarded.shell({ ...retry, workdir: "b" })).isError, true);
  assert.equal(run.mock.callCount(), 0);

  assert.equal((await unrestricted.shell(retry)).content[0].text, "fixture execution");
  assert.equal((await guarded.shell({ ...retry, workdir: "./a/." })).content[0].text, "fixture execution");
  assert.equal((await guarded.shell(retry)).isError, true);
  assert.equal(run.mock.callCount(), 2);
  assert.equal(guarded.events.filter(({ event }) => event === "dangerous_approved_code").length, 1);
  assert.ok(unrestricted.events.every(({ event }) => !event.startsWith("dangerous_")));
});
