import test from "node:test";
import assert from "node:assert/strict";
import { registerAllTools } from "../src/tools/index.mjs";

test("transfer_issue uses per-call family for both lease and transfer, even without a fallback context", async () => {
  for (const authContext of [null, { mode: "oauth", clientId: "old", family: "old" }]) {
    const calls = [];
    let issue;
    const writeGuard = {
      authorizeUpload(_file, { auth }) { calls.push([auth.clientId, auth.family]); return null; },
    };
    const transferStore = {
      issue(op, _files, family) { calls.push([op, family]); return {}; },
    };
    registerAllTools({}, (_server, _audit, spec) => {
      if (spec.name === "transfer_issue") issue = spec.handler;
    }, {
      config: { work_dir: process.cwd(), allow_outside_root: false },
      audit: { log() {} }, authContext, board: { writeGuard }, transferStore,
    });
    for (const op of ["upload", "download"]) {
      await issue({ op, files: [{ path: "sample" }] }, {
        authInfo: { clientId: "current", extra: { mode: "oauth", family: "new" } },
      });
    }
    assert.deepEqual(calls, [["current", "new"], ["upload", "new"], ["download", "new"]]);
  }
});
