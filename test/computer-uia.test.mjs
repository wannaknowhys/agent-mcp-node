import test from "node:test";
import assert from "node:assert/strict";

import { COMPUTER_OPS, ControllerError, runComputerOp } from "../src/tools/computer.mjs";
import { registerAllTools } from "../src/tools/index.mjs";

function createMockManager(handler) {
  const calls = [];
  let ensureCount = 0;
  return {
    calls,
    get ensureCount() {
      return ensureCount;
    },
    async ensure() {
      ensureCount += 1;
      return { pid: 4321, version: "0.2.0", elevated: false, transport: "mock" };
    },
    async rpc(method, params) {
      calls.push({ method, params });
      return handler(method, params);
    },
  };
}

function parseToolResult(res) {
  assert.equal(res.content.length, 1);
  assert.equal(res.content[0].type, "text");
  return JSON.parse(res.content[0].text);
}

function sampleElement(overrides = {}) {
  return {
    name: "OK",
    controlType: "Button",
    automationId: "btnOk",
    className: "Button",
    rect: { x: 10, y: 20, width: 80, height: 30 },
    enabled: true,
    offscreen: false,
    focused: false,
    patterns: ["invoke", "focus"],
    runtimeId: [42, 1, 2],
    ...overrides,
  };
}

test("COMPUTER_OPS exposes all five uia-* ops", () => {
  for (const op of ["uia-tree", "uia-find", "uia-invoke", "uia-set-value", "uia-focus"]) {
    assert.ok(COMPUTER_OPS.includes(op), `missing ${op} in COMPUTER_OPS`);
  }
});

test("UIA validation rejects illegal op and bad params before contacting controller", async () => {
  const manager = createMockManager(() => {
    throw new Error("should not be called");
  });

  await assert.rejects(
    runComputerOp(manager, { op: "uia-bogus" }),
    /unknown op: 'uia-bogus'/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: {} }),
    /selector.*object/i,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { controlType: "Button" } } }),
    /name.*automationId/i,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { name: "   " } } }),
    /name.*automationId/i,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree", params: { maxDepth: 13 } }),
    /maxDepth.*1 and 12/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree", params: { maxDepth: 0 } }),
    /maxDepth.*1 and 12/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree", params: { maxNodes: 2001 } }),
    /maxNodes.*1 and 2000/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree", params: { hwnd: "123" } }),
    /hwnd.*integer/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "uia-find",
      params: { selector: { automationId: "id1" }, maxResults: 101 },
    }),
    /maxResults.*1 and 100/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "uia-set-value",
      params: { selector: { name: "Input" }, value: 42 },
    }),
    /value.*string/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "uia-set-value",
      params: { selector: { name: "Input" }, value: "a".repeat(10_001) },
    }),
    /10000 cap/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "uia-invoke",
      params: { selector: { name: "Save", hwnd: "not-int" } },
    }),
    /selector\.hwnd.*integer/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "uia-focus",
      params: { selector: { name: "Save", controlType: 99 } },
    }),
    /selector\.controlType.*string/,
  );

  assert.equal(manager.ensureCount, 0);
  assert.equal(manager.calls.length, 0);
});

test("all five uia-* ops forward params with defaults and return expected payloads", async () => {
  const el = sampleElement();
  const manager = createMockManager((method) => {
    switch (method) {
      case "uia-tree":
        return { root: sampleElement({ name: "Win", controlType: "Window", children: [el] }), nodeCount: 2, truncated: false };
      case "uia-find":
        return { matches: [el] };
      case "uia-invoke":
        return { ok: true, method: "invoke", element: sampleElement({ children: [el] }) };
      case "uia-set-value":
        return { ok: true, verified: true, element: sampleElement({ name: "Edit", controlType: "Edit", patterns: ["value", "focus"], value: "hello", children: [el] }) };
      case "uia-focus":
        return { ok: true, element: sampleElement({ focused: true, children: [el] }) };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });

  const treeRes = parseToolResult(await runComputerOp(manager, { op: "uia-tree", params: { windowTitle: "Notepad" } }));
  assert.equal(treeRes.ok, true);
  assert.equal(treeRes.result.nodeCount, 2);
  assert.equal(treeRes.result.truncated, false);
  assert.deepEqual(manager.calls[0], {
    method: "uia-tree",
    params: { windowTitle: "Notepad", maxDepth: 6, maxNodes: 500 },
  });

  const findRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-find",
      params: { selector: { name: "OK", controlType: "Button" } },
    }),
  );
  assert.equal(findRes.result.matches.length, 1);
  assert.deepEqual(manager.calls[1], {
    method: "uia-find",
    params: { selector: { name: "OK", controlType: "Button" }, maxResults: 20 },
  });

  const invokeRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-invoke",
      params: { selector: { automationId: "btnOk", hwnd: 100 } },
    }),
  );
  assert.equal(invokeRes.result.method, "invoke");
  assert.equal("children" in invokeRes.result.element, false);
  assert.deepEqual(manager.calls[2], {
    method: "uia-invoke",
    params: { selector: { automationId: "btnOk", hwnd: 100 } },
  });

  const setValRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-set-value",
      params: { selector: { name: "Edit" }, value: "hello" },
    }),
  );
  assert.equal(setValRes.result.verified, true);
  assert.equal(setValRes.result.element.value, "hello");
  assert.equal("children" in setValRes.result.element, false);
  assert.deepEqual(manager.calls[3], {
    method: "uia-set-value",
    params: { selector: { name: "Edit" }, value: "hello" },
  });

  const focusRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-focus",
      params: { selector: { name: "OK" } },
    }),
  );
  assert.equal(focusRes.result.element.focused, true);
  assert.equal("children" in focusRes.result.element, false);
  assert.deepEqual(manager.calls[4], {
    method: "uia-focus",
    params: { selector: { name: "OK" } },
  });
});

test("defensive trimming caps oversized trees, matches, and long text", async () => {
  const longName = "X".repeat(750);
  const children = Array.from({ length: 10 }, (_, idx) =>
    sampleElement({
      name: `Child-${idx}`,
      automationId: `c${idx}`,
      children: [sampleElement({ name: `Grand-${idx}` })],
    }),
  );

  const manager = createMockManager((method) => {
    if (method === "uia-tree") {
      return {
        root: sampleElement({ name: longName, controlType: "Window", children }),
        nodeCount: 21,
        truncated: false,
      };
    }
    if (method === "uia-find") {
      return {
        matches: Array.from({ length: 5 }, (_, idx) =>
          sampleElement({ name: `${idx}-${longName}` }),
        ),
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const treeRes = parseToolResult(
    await runComputerOp(manager, { op: "uia-tree", params: { maxDepth: 1, maxNodes: 4 } }),
  );
  assert.equal(treeRes.result.truncated, true);
  assert.equal(treeRes.result.nodeCount, 4);
  assert.equal(treeRes.result.root.name.length, 500);
  assert.equal(treeRes.result.root.children.length, 3);
  assert.equal("children" in treeRes.result.root.children[0], false);

  const findRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-find",
      params: { selector: { name: "Child" }, maxResults: 2 },
    }),
  );
  assert.equal(findRes.result.matches.length, 2);
  assert.equal(findRes.result.matches[0].name.length, 500);
});

test("password fields always strip value and force verified=false on uia-set-value", async () => {
  const manager = createMockManager((method) => {
    const pwdEl = sampleElement({
      name: "Password",
      controlType: "Edit",
      isPassword: true,
      value: "super-secret-value",
      Value: "super-secret-value",
      text: "super-secret-value",
    });
    if (method === "uia-tree") {
      return { root: pwdEl, nodeCount: 1, truncated: false };
    }
    if (method === "uia-find") {
      return { matches: [pwdEl] };
    }
    if (method === "uia-set-value") {
      return {
        ok: true,
        verified: true,
        value: "super-secret-value",
        echo: "super-secret-value",
        element: pwdEl,
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const treeRes = parseToolResult(await runComputerOp(manager, { op: "uia-tree" }));
  assert.equal("value" in treeRes.result.root, false);
  assert.equal("Value" in treeRes.result.root, false);
  assert.equal("text" in treeRes.result.root, false);

  const findRes = parseToolResult(
    await runComputerOp(manager, { op: "uia-find", params: { selector: { name: "Password" } } }),
  );
  assert.equal("value" in findRes.result.matches[0], false);

  const setValRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-set-value",
      params: { selector: { name: "Password" }, value: "super-secret-value" },
    }),
  );
  assert.equal(setValRes.result.verified, false);
  assert.equal("value" in setValRes.result, false);
  assert.equal("echo" in setValRes.result, false);
  assert.equal("value" in setValRes.result.element, false);
  assert.doesNotMatch(JSON.stringify(setValRes), /super-secret-value/);
});

test("legacy controller unknown method errors produce readable upgrade message", async () => {
  const manager = createMockManager(() => {
    throw new ControllerError("unknown method: uia-tree");
  });

  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree" }),
    (err) => {
      assert.ok(err instanceof ControllerError);
      assert.match(err.message, /does not support 'uia-tree'/);
      assert.match(err.message, /upgrade/i);
      return true;
    },
  );

  const otherErrManager = createMockManager(() => {
    throw new ControllerError("multiple matches found (3); refine selector");
  });
  await assert.rejects(
    runComputerOp(otherErrManager, { op: "uia-invoke", params: { selector: { name: "OK" } } }),
    /multiple matches found \(3\); refine selector/,
  );
});

test("index.mjs registers computer tool description with all five uia-* ops and selector rules", () => {
  const registered = [];
  registerAllTools(
    {},
    (_server, _audit, spec) => {
      registered.push(spec);
    },
    {
      config: { work_dir: process.cwd(), allow_outside_root: false },
      audit: { log() {} },
    },
  );

  const computerTool = registered.find((t) => t.name === "computer");
  assert.ok(computerTool, "computer tool should be registered");
  for (const op of ["uia-tree", "uia-find", "uia-invoke", "uia-set-value", "uia-focus"]) {
    assert.match(computerTool.description, new RegExp(op));
  }
  assert.match(computerTool.description, /selector/i);
  assert.match(computerTool.description, /name or automationId/i);
  assert.match(computerTool.description, /fallback/i);
});

test("R2-05: rejects invalid hwnd bounds and NUL characters before contacting controller", async () => {
  const manager = createMockManager(() => {
    throw new Error("should not be called");
  });

  for (const badHwnd of [0, -1, 0x1_0000_0000, 1.5, NaN, Infinity]) {
    await assert.rejects(
      runComputerOp(manager, { op: "uia-tree", params: { hwnd: badHwnd } }),
      /hwnd/,
    );
    await assert.rejects(
      runComputerOp(manager, { op: "uia-find", params: { selector: { name: "OK", hwnd: badHwnd } } }),
      /selector\.hwnd/,
    );
  }

  await assert.rejects(
    runComputerOp(manager, { op: "uia-tree", params: { windowTitle: "Note\0pad" } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { name: "Save\0As" } } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { automationId: "id\0bad" } } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { name: "OK", controlType: "But\0ton" } } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-find", params: { selector: { name: "OK", windowTitle: "Win\0Title" } } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-set-value", params: { selector: { name: "Edit" }, value: "abc\0def" } }),
    /NUL/,
  );
  await assert.rejects(
    runComputerOp(manager, { op: "uia-invoke", params: { selector: { name: "OK" }, allowOffscreen: "yes" } }),
    /allowOffscreen.*boolean/,
  );

  assert.equal(manager.ensureCount, 0);
  assert.equal(manager.calls.length, 0);
});

test("R2-05: uia-find returns total/truncated metadata and element sanitizer enforces field allowlist", async () => {
  const noisyEl = sampleElement({
    name: "User",
    value: "alice",
    text: "should-be-stripped",
    Text: "should-be-stripped",
    Value: "should-be-stripped",
    secret: "should-be-stripped",
    isPassword: false,
    nameTruncated: true,
  });

  const manager = createMockManager((method) => {
    if (method === "uia-find") {
      return { matches: [noisyEl, sampleElement({ name: "User2" })], total: 5, truncated: true };
    }
    if (method === "uia-invoke") {
      return { ok: true, method: "invoke", element: noisyEl };
    }
    throw new Error(`unexpected ${method}`);
  });

  const findRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-find",
      params: { selector: { name: "User" }, maxResults: 1 },
    }),
  );
  assert.equal(findRes.result.matches.length, 1);
  assert.equal(findRes.result.total, 5);
  assert.equal(findRes.result.truncated, true);
  assert.equal(findRes.result.matches[0].value, "alice");
  assert.equal(findRes.result.matches[0].nameTruncated, true);
  assert.equal("text" in findRes.result.matches[0], false);
  assert.equal("Text" in findRes.result.matches[0], false);
  assert.equal("Value" in findRes.result.matches[0], false);
  assert.equal("secret" in findRes.result.matches[0], false);

  const invokeRes = parseToolResult(
    await runComputerOp(manager, {
      op: "uia-invoke",
      params: { selector: { name: "User" }, allowOffscreen: true },
    }),
  );
  assert.deepEqual(manager.calls[1], {
    method: "uia-invoke",
    params: { selector: { name: "User" }, allowOffscreen: true },
  });
  assert.equal("secret" in invokeRes.result.element, false);
  assert.equal("text" in invokeRes.result.element, false);
});

test("R2-05: AdminController timeout marks unknownOutcome without replay or killing unowned PID", { skip: process.platform !== "win32", timeout: 10000 }, async (t) => {
  const { AdminController } = await import("../src/tools/admin-controller.mjs");
  const { randomBytes } = await import("node:crypto");
  const { once } = await import("node:events");
  const net = (await import("node:net")).default;

  const id = randomBytes(16).toString("hex");
  const pipeName = "\\\\.\\pipe\\mcp-lin-" + id;
  let receivedCount = 0;
  let killedPids = [];

  const frame = (value) => {
    const body = Buffer.from(JSON.stringify(value));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(body.length);
    return Buffer.concat([len, body]);
  };

  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.write(frame({ version: "0.1.0", elevated: true, pid: 12345 }));
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4 || buf.length < buf.readUInt32LE() + 4) return;
      const req = JSON.parse(buf.subarray(4));
      buf = Buffer.alloc(0);
      receivedCount += 1;
      if (req.method === "ping") {
        socket.write(frame({ jsonrpc: "2.0", id: req.id, result: "pong" }));
      }
      // Intentionally hang on uia-invoke
    });
  });

  const c = new AdminController({
    terminateOwned: (pid) => { killedPids.push(pid); },
  });
  t.after(() => {
    c.close();
    server.close();
  });

  server.listen(pipeName);
  await once(server, "listening");
  await c.attach(id, 12345);
  assert.equal(receivedCount, 1);

  await assert.rejects(
    c.rpc("uia-invoke", { selector: { name: "Hang" } }, 150),
    (err) => {
      assert.ok(err instanceof ControllerError);
      assert.equal(err.code, "CONTROLLER_TIMEOUT");
      assert.equal(err.unknownOutcome, true);
      assert.equal(err.retryable, false);
      return true;
    },
  );
  // Must not replay timed-out request and must not kill unowned attached PID.
  assert.equal(receivedCount, 2);
  assert.deepEqual(killedPids, []);
  assert.equal(c.isReady(), false);
});
