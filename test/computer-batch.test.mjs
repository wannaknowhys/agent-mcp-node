import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPUTER_OPS,
  COMPUTER_BATCH_MAX_STEPS,
  COMPUTER_BATCH_MAX_WAIT_MS,
  COMPUTER_BATCH_MAX_TOTAL_MS,
  ControllerError,
  runComputerOp,
} from "../src/tools/computer.mjs";

// Minimal valid 1x1 PNG buffer (signature + IHDR + IDAT + IEND).
const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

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
      return handler(method, params, calls);
    },
  };
}

function parseBatchSummary(res) {
  assert.ok(Array.isArray(res.content) && res.content.length >= 1);
  assert.equal(res.content[0].type, "text");
  return JSON.parse(res.content[0].text);
}

test("COMPUTER_OPS exposes batch while keeping all 28 original single-step ops", () => {
  const original28 = [
    "ping",
    "screen-info",
    "mouse-pos",
    "screenshot",
    "mouse-move",
    "mouse-click",
    "mouse-drag",
    "mouse-wheel",
    "key-press",
    "key-combo",
    "key-type",
    "clipboard-get",
    "clipboard-set",
    "window-list",
    "foreground",
    "window-focus",
    "window-info",
    "window-find",
    "window-move",
    "window-minimize",
    "window-maximize",
    "window-restore",
    "window-close",
    "uia-tree",
    "uia-find",
    "uia-invoke",
    "uia-set-value",
    "uia-focus",
  ];
  assert.equal(original28.length, 28);
  for (const op of original28) {
    assert.ok(COMPUTER_OPS.includes(op), `missing ${op}`);
  }
  assert.ok(COMPUTER_OPS.includes("batch"), "missing batch");
  assert.equal(COMPUTER_OPS.length, 29);
});

test("happy-path batch: key-combo -> wait -> type -> press -> wait -> screenshot", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 1001, title: "Notepad" };
    if (method === "capture") return { format: "png", data: VALID_1X1_PNG.toString("base64") };
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      actions: [
        { op: "key-combo", keys: ["ctrl", "a"] },
        { op: "wait", ms: 10 },
        { op: "type", text: "hello batch" },
        { op: "press", key: "Enter" },
        { op: "wait", ms: 5 },
        { op: "screenshot" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, true);
  assert.equal(summary.op, "batch");
  assert.equal(summary.completed, 6);
  assert.equal(summary.total, 6);
  assert.equal(summary.failedIndex, null);
  assert.equal(summary.stoppedReason, null);
  assert.equal(summary.expectedHwnd, 1001);
  assert.equal(summary.continued, false);
  assert.equal(typeof summary.durationMs, "number");
  assert.equal(manager.ensureCount, 1);

  assert.equal(summary.results.length, 6);
  assert.equal(summary.results[0].action, "key-combo");
  assert.equal(summary.results[0].op, "key-combo");
  assert.equal(summary.results[0].status, "ok");
  assert.equal(summary.results[1].op, "wait");
  assert.deepEqual(summary.results[1].result, { waitedMs: 10 });
  assert.equal(summary.results[2].action, "type");
  assert.equal(summary.results[2].op, "key-type");
  assert.equal(summary.results[3].action, "press");
  assert.equal(summary.results[3].op, "key-press");
  assert.equal(summary.results[4].op, "wait");
  assert.equal(summary.results[5].op, "screenshot");
  assert.equal(summary.results[5].result.hasImage, true);
  assert.equal(summary.results[5].result.mimeType, "image/png");

  // Image block is attached to MCP response content, not duplicated as base64 in summary JSON.
  assert.equal(res.content.length, 2);
  assert.equal(res.content[1].type, "image");
  assert.equal(res.content[1].mimeType, "image/png");
  assert.equal(res.content[1].data, VALID_1X1_PNG.toString("base64"));
  assert.doesNotMatch(res.content[0].text, new RegExp(VALID_1X1_PNG.toString("base64").slice(0, 24)));

  const nonFgCalls = manager.calls.filter((c) => c.method !== "foreground");
  assert.deepEqual(
    nonFgCalls.map((c) => c.method),
    ["key_combo", "key_type", "key_press", "capture"],
  );
  assert.deepEqual(nonFgCalls[0].params, { keys: ["ctrl", "a"] });
  assert.deepEqual(nonFgCalls[1].params, { text: "hello batch" });
  assert.deepEqual(nonFgCalls[2].params, { key: "Enter" });
});

test("Gemini screenshot step inside batch returns embedded JPEG resource", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 55 };
    if (method === "capture") return { format: "png", data: VALID_1X1_PNG.toString("base64") };
    return { ok: true };
  });

  const res = await runComputerOp(
    manager,
    {
      op: "batch",
      params: {
        actions: [{ op: "screenshot" }],
      },
    },
    {
      userAgent: "Google",
      convertScreenshotForGemini: async () => ({
        jpeg: VALID_JPEG,
        original: { width: 1, height: 1 },
        scaled: { width: 1, height: 1 },
      }),
    },
  );

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, true);
  assert.equal(summary.results[0].result.hasImage, true);
  assert.equal(summary.results[0].result.mimeType, "image/jpeg");
  assert.equal(res.content.length, 3);
  assert.equal(res.content[1].type, "text");
  assert.equal(res.content[2].type, "resource");
  assert.equal(res.content[2].resource.mimeType, "image/jpeg");
  assert.equal(res.content[2].resource.blob, VALID_JPEG.toString("base64"));
});

test("window-focus refreshes tracked expected hwnd for subsequent steps", async () => {
  let activeHwnd = 100;
  const manager = createMockManager((method, params) => {
    if (method === "foreground") return { hwnd: activeHwnd };
    if (method === "window_focus") {
      activeHwnd = params.hwnd;
      return { ok: true };
    }
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      actions: [
        { op: "window-focus", hwnd: 200 },
        { op: "key-type", text: "focused!" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, true);
  assert.equal(summary.completed, 2);
  assert.equal(summary.expectedHwnd, 200);
});

test("early stop on step error skips remaining steps", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 42 };
    if (method === "key_type") {
      throw new ControllerError("target control rejected input");
    }
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      actions: [
        { op: "mouse-move", x: 10, y: 20 },
        { op: "key-type", text: "boom" },
        { op: "key-press", key: "Enter" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, false);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failedIndex, 1);
  assert.equal(summary.stoppedReason, "step_error");
  assert.equal(summary.results[0].status, "ok");
  assert.equal(summary.results[1].status, "error");
  assert.equal(summary.results[1].stoppedReason, "step_error");
  assert.match(summary.results[1].error.message, /target control rejected input/);
  assert.equal(summary.results[2].status, "skipped");
  assert.equal(summary.results[2].skipped, true);

  assert.equal(manager.calls.filter((c) => c.method === "key_press").length, 0);
});

test("unknown-outcome error stops immediately without replaying", async () => {
  let typeAttempts = 0;
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 77 };
    if (method === "key_type") {
      typeAttempts += 1;
      throw new ControllerError("controller RPC timed out", {
        code: "CONTROLLER_TIMEOUT",
        retryable: false,
        unknownOutcome: true,
      });
    }
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      actions: [
        { op: "key-type", text: "once only" },
        { op: "key-press", key: "Enter" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, false);
  assert.equal(summary.failedIndex, 0);
  assert.equal(summary.stoppedReason, "unknown_outcome");
  assert.equal(summary.results[0].error.code, "CONTROLLER_TIMEOUT");
  assert.equal(summary.results[0].error.unknownOutcome, true);
  assert.equal(summary.results[0].error.retryable, false);
  assert.equal(summary.results[1].skipped, true);
  assert.equal(typeAttempts, 1);
});

test("early stop on unexpected foreground window change", async () => {
  let fgHwnd = 500;
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: fgHwnd };
    if (method === "key_combo") {
      // Simulate an unexpected popup stealing focus right after step 0.
      fgHwnd = 999;
      return { ok: true };
    }
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      actions: [
        { op: "key-combo", keys: ["ctrl", "n"] },
        { op: "key-type", text: "must not type into wrong window" },
        { op: "key-press", key: "Enter" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, false);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failedIndex, 1);
  assert.equal(summary.stoppedReason, "foreground_changed");
  assert.equal(summary.results[0].status, "ok");
  assert.equal(summary.results[1].status, "stopped");
  assert.equal(summary.results[1].error.code, "FOREGROUND_CHANGED");
  assert.match(summary.results[1].error.message, /expected hwnd 500, got 999/);
  assert.equal(summary.results[2].status, "skipped");
  assert.equal(manager.calls.filter((c) => c.method === "key_type").length, 0);
});

test("explicit expectedHwnd mismatch stops before step 0", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 300 };
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      expectedHwnd: 123,
      actions: [{ op: "key-type", text: "hello" }],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, false);
  assert.equal(summary.completed, 0);
  assert.equal(summary.failedIndex, 0);
  assert.equal(summary.stoppedReason, "foreground_changed");
  assert.equal(manager.calls.filter((c) => c.method === "key_type").length, 0);
});

test("stopOnForegroundChange=false skips foreground check", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") throw new Error("foreground should not be called");
    return { ok: true };
  });

  const res = await runComputerOp(manager, {
    op: "batch",
    params: {
      stopOnForegroundChange: false,
      actions: [
        { op: "mouse-move", x: 1, y: 2 },
        { op: "mouse-click", button: "left" },
      ],
    },
  });

  const summary = parseBatchSummary(res);
  assert.equal(summary.ok, true);
  assert.equal(summary.completed, 2);
  assert.equal(manager.calls.filter((c) => c.method === "foreground").length, 0);
});

test("dangerous-action and confirmation gates block step without executing", async () => {
  const manager = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 11 };
    return { ok: true };
  });

  // window-close blocked by default
  const closeRes = parseBatchSummary(
    await runComputerOp(manager, {
      op: "batch",
      params: {
        actions: [{ op: "window-close", hwnd: 11 }],
      },
    }),
  );
  assert.equal(closeRes.ok, false);
  assert.equal(closeRes.stoppedReason, "confirmation_required");
  assert.equal(closeRes.results[0].error.code, "CONFIRMATION_REQUIRED");
  assert.equal(manager.calls.filter((c) => c.method === "window_close").length, 0);

  // alt+f4 blocked by default
  const altF4Res = parseBatchSummary(
    await runComputerOp(manager, {
      op: "batch",
      params: {
        actions: [{ op: "key-combo", keys: ["Alt", "F4"] }],
      },
    }),
  );
  assert.equal(altF4Res.ok, false);
  assert.equal(altF4Res.stoppedReason, "confirmation_required");

  // ctrl+alt+delete blocked even if allowDangerous=true
  const cadRes = parseBatchSummary(
    await runComputerOp(manager, {
      op: "batch",
      params: {
        allowDangerous: true,
        actions: [{ op: "key-combo", keys: ["ctrl", "alt", "delete"] }],
      },
    }),
  );
  assert.equal(cadRes.ok, false);
  assert.equal(cadRes.stoppedReason, "confirmation_required");

  // custom confirmAction hook stops batch cleanly
  const hookRes = parseBatchSummary(
    await runComputerOp(
      manager,
      {
        op: "batch",
        params: {
          actions: [
            { op: "mouse-move", x: 5, y: 5 },
            { op: "key-type", text: "needs approval" },
            { op: "key-press", key: "Enter" },
          ],
        },
      },
      {
        confirmAction: async ({ op }) => {
          if (op === "key-type") {
            return { allowed: false, code: "CONFIRMATION_REQUIRED", reason: "approval pending" };
          }
          return { allowed: true };
        },
      },
    ),
  );
  assert.equal(hookRes.ok, false);
  assert.equal(hookRes.completed, 1);
  assert.equal(hookRes.failedIndex, 1);
  assert.equal(hookRes.stoppedReason, "confirmation_required");
  assert.equal(hookRes.results[2].skipped, true);
});

test("invalid step validation and caps fail before contacting controller", async () => {
  const manager = createMockManager(() => {
    throw new Error("should not be called");
  });

  await assert.rejects(
    runComputerOp(manager, { op: "batch", params: { actions: [] } }),
    /non-empty 'actions'/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: {
        actions: Array.from({ length: COMPUTER_BATCH_MAX_STEPS + 1 }, () => ({ op: "ping" })),
      },
    }),
    new RegExp(`${COMPUTER_BATCH_MAX_STEPS} limit`),
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { maxSteps: COMPUTER_BATCH_MAX_STEPS + 1, actions: [{ op: "ping" }] },
    }),
    /maxSteps/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { maxSteps: 2, actions: [{ op: "ping" }, { op: "ping" }, { op: "ping" }] },
    }),
    /2 limit/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { timeoutMs: COMPUTER_BATCH_MAX_TOTAL_MS + 1, actions: [{ op: "ping" }] },
    }),
    /timeoutMs/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "batch", actions: [{ op: "ping" }] }] },
    }),
    /nested 'batch'/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "bogus-op" }] },
    }),
    /not allowed in batch/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "wait" }] },
    }),
    /ms.*integer/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "wait", ms: COMPUTER_BATCH_MAX_WAIT_MS + 1 }] },
    }),
    new RegExp(`0 and ${COMPUTER_BATCH_MAX_WAIT_MS}`),
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "wait", ms: -5 }] },
    }),
    /0 and/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "key-type", text: 123 }] },
    }),
    /text.*string/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "key-combo", keys: [] }] },
    }),
    /keys.*non-empty/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { actions: [{ op: "uia-find", selector: {} }] },
    }),
    /name.*automationId/,
  );
  await assert.rejects(
    runComputerOp(manager, {
      op: "batch",
      params: { expectedHwnd: 0, actions: [{ op: "ping" }] },
    }),
    /expectedHwnd/,
  );

  assert.equal(manager.ensureCount, 0);
  assert.equal(manager.calls.length, 0);
});

test("total batch timeout stops wait exceeding budget and slow RPC without replay", async () => {
  const managerWait = createMockManager((method) => {
    if (method === "foreground") return { hwnd: 1 };
    return { ok: true };
  });

  const waitRes = parseBatchSummary(
    await runComputerOp(managerWait, {
      op: "batch",
      params: {
        timeoutMs: 100,
        actions: [
          { op: "wait", ms: 500 },
          { op: "key-press", key: "Enter" },
        ],
      },
    }),
  );
  assert.equal(waitRes.ok, false);
  assert.equal(waitRes.failedIndex, 0);
  assert.equal(waitRes.stoppedReason, "timeout");
  assert.equal(waitRes.results[0].error.code, "TIMEOUT");
  assert.equal(waitRes.results[1].skipped, true);

  let slowCalls = 0;
  const managerSlow = createMockManager(async (method) => {
    if (method === "foreground") return { hwnd: 1 };
    if (method === "key_type") {
      slowCalls += 1;
      await new Promise((r) => setTimeout(r, 250));
      return { ok: true };
    }
    return { ok: true };
  });

  const slowRes = parseBatchSummary(
    await runComputerOp(managerSlow, {
      op: "batch",
      params: {
        timeoutMs: 60,
        actions: [
          { op: "key-type", text: "slow" },
          { op: "key-press", key: "Enter" },
        ],
      },
    }),
  );
  assert.equal(slowRes.ok, false);
  assert.equal(slowRes.failedIndex, 0);
  assert.equal(slowRes.stoppedReason, "unknown_outcome");
  assert.equal(slowRes.results[0].error.code, "TIMEOUT");
  assert.equal(slowRes.results[0].error.unknownOutcome, true);
  assert.equal(slowRes.results[1].skipped, true);
  assert.equal(slowCalls, 1);
});
