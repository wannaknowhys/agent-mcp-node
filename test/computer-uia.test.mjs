// Unit and integration tests for UI Automation (uia-*) ops and private Named Pipe transport.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  COMPUTER_OPS,
  ControllerError,
  ControllerManager,
  runComputerOp,
} from "../src/tools/computer.mjs";

function makeRecordingManager(handler) {
  const calls = [];
  return {
    calls,
    async ensure() {
      calls.push({ op: "ensure" });
      return { pid: 42, transport: "pipe", started: false };
    },
    async rpc(method, params) {
      calls.push({ op: "rpc", method, params });
      return handler(method, params);
    },
  };
}

test("COMPUTER_OPS exposes all five uia-* operations", () => {
  for (const op of ["uia-tree", "uia-find", "uia-invoke", "uia-set-value", "uia-focus"]) {
    assert.ok(COMPUTER_OPS.includes(op), `missing op ${op}`);
  }
});

test("UIA parameter validation rejects bad inputs before touching controller", async () => {
  const mgr = makeRecordingManager(() => {
    throw new Error("should not be called");
  });

  await assert.rejects(
    runComputerOp(mgr, { op: "uia-find", params: {} }),
    /computer param 'selector' must be an object/,
  );
  await assert.rejects(
    runComputerOp(mgr, { op: "uia-find", params: { selector: { controlType: "Button" } } }),
    /requires at least one non-empty 'name' or 'automationId'/,
  );
  await assert.rejects(
    runComputerOp(mgr, { op: "uia-tree", params: { maxDepth: 99 } }),
    /must be between 1 and 12/,
  );
  await assert.rejects(
    runComputerOp(mgr, { op: "uia-tree", params: { maxNodes: 5000 } }),
    /must be between 1 and 2000/,
  );
  await assert.rejects(
    runComputerOp(mgr, {
      op: "uia-set-value",
      params: { selector: { automationId: "edit1" }, value: 123 },
    }),
    /must be a string/,
  );
  assert.equal(mgr.calls.length, 0);
});

test("UIA tree clipping, text truncation, and matches cap work defensively", async () => {
  const longText = "A".repeat(700);
  const mgr = makeRecordingManager((method) => {
    if (method === "uia-tree") {
      return {
        root: {
          name: longText,
          children: [
            { name: "child-1", children: [{ name: "grandchild-1" }] },
            { name: "child-2" },
            { name: "child-3" },
          ],
        },
        nodeCount: 5,
        truncated: false,
      };
    }
    if (method === "uia-find") {
      return {
        matches: [
          { name: "m1" },
          { name: "m2" },
          { name: "m3" },
        ],
      };
    }
    return {};
  });

  const treeRes = await runComputerOp(mgr, {
    op: "uia-tree",
    params: { maxDepth: 1, maxNodes: 3 },
  });
  const treePayload = JSON.parse(treeRes.content[0].text).result;
  assert.equal(treePayload.root.name.length, 500);
  assert.equal(treePayload.nodeCount, 3);
  assert.equal(treePayload.truncated, true);
  assert.equal(treePayload.root.children.length, 2);

  const findRes = await runComputerOp(mgr, {
    op: "uia-find",
    params: { selector: { name: "m1" }, maxResults: 2 },
  });
  const findPayload = JSON.parse(findRes.content[0].text).result;
  assert.equal(findPayload.matches.length, 2);
});

test("UIA password fields strip values and force verified=false", async () => {
  const mgr = makeRecordingManager((method) => {
    if (method === "uia-set-value") {
      return {
        ok: true,
        verified: true,
        value: "SuperSecret123!",
        echo: "SuperSecret123!",
        element: {
          name: "Password",
          isPassword: true,
          value: "SuperSecret123!",
          children: [{ name: "ignored" }],
        },
      };
    }
    return {};
  });

  const res = await runComputerOp(mgr, {
    op: "uia-set-value",
    params: { selector: { automationId: "pwd" }, value: "SuperSecret123!" },
  });
  const payload = JSON.parse(res.content[0].text).result;
  assert.equal(payload.verified, false);
  assert.equal(payload.value, undefined);
  assert.equal(payload.echo, undefined);
  assert.equal(payload.element.value, undefined);
  assert.equal(payload.element.children, undefined);
});

test("legacy controller unknown-method error is mapped to actionable upgrade guidance", async () => {
  const mgr = makeRecordingManager(() => {
    throw new ControllerError("method not found");
  });

  await assert.rejects(
    runComputerOp(mgr, { op: "uia-tree", params: {} }),
    /upgrade controller\.exe to win-computer-use >= v0\.2\.0/,
  );
});

test("ControllerManager private Named Pipe connects to v0.2.0 controller.exe when available", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows only");
    return;
  }
  const candidate = path.resolve("F:/Dev/computer-use/controller/controller.exe");
  if (!fs.existsSync(candidate)) {
    t.skip("win-computer-use v0.2.0 binary not present");
    return;
  }

  const mgr = new ControllerManager(candidate, { transport: "pipe" });
  try {
    const info = await mgr.ensure();
    assert.equal(info.transport, "pipe");
    assert.equal(info.started, true);
    assert.equal(typeof info.pid, "number");

    const ping = await mgr.rpc("ping");
    assert.equal(ping, "pong");

    const tree = await runComputerOp(mgr, {
      op: "uia-tree",
      params: { maxDepth: 1, maxNodes: 5 },
    });
    const parsed = JSON.parse(tree.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.controller.transport, "pipe");
    assert.ok(parsed.result.nodeCount >= 1);
  } finally {
    mgr.close();
  }
});
